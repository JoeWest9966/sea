import type { Database } from "bun:sqlite";
import {
  countByStatus,
  getJob,
  getSetting,
  insertJob,
  listJobs,
  markFinished,
  markRunning,
  openSchedulerDb,
  setSetting,
  type Job,
  type StatusCounts,
} from "./db.ts";
import { isKind, loadCommand, ROOT, validDomain, type Kind } from "./config.ts";

export interface SchedulerOptions {
  dbPath: string;
  /** 测试可注入；默认读 scheduler/<kind>.json */
  commandFor?: (kind: Kind) => Promise<string>;
  cwd?: string;
}

export interface Status {
  concurrency: number;
  counts: StatusCounts;
  running: number;
  active: boolean;
  jobs: Job[];
}

export class Scheduler {
  readonly db: Database;
  private queue: number[] = [];
  private running = new Map<number, ReturnType<typeof Bun.spawn> | null>();
  private cancelled = new Set<number>();
  private commandFor: (kind: Kind) => Promise<string>;
  private cwd: string;
  private concurrency: number;

  constructor(opts: SchedulerOptions) {
    this.db = openSchedulerDb(opts.dbPath);
    this.commandFor = opts.commandFor ?? loadCommand;
    this.cwd = opts.cwd ?? ROOT;
    this.concurrency = this.readConcurrency();

    // 上次进程退出时没跑完的任务标记失败
    this.db
      .query("UPDATE jobs SET status = 'failed', error = '服务重启中断', finished_at = ? WHERE status IN ('queued', 'running')")
      .run(new Date().toISOString());
  }

  private readConcurrency(): number {
    const raw = Number(getSetting(this.db, "concurrency") ?? 2);
    return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 32) : 2;
  }

  setConcurrency(n: number): number {
    if (!Number.isInteger(n) || n < 1) throw new Error("并发数必须是 >= 1 的整数");
    this.concurrency = Math.min(n, 32);
    setSetting(this.db, "concurrency", String(this.concurrency));
    this.pump();
    return this.concurrency;
  }

  enqueue(kind: Kind, domains: string[]): number[] {
    if (!isKind(kind)) throw new Error(`未知任务类型: ${String(kind)}`);
    const clean = domains.map((d) => d.trim()).filter(Boolean);
    if (clean.length === 0) throw new Error("没有域名");
    for (const d of clean) {
      if (!validDomain(d)) throw new Error(`非法域名: ${d}`);
    }
    const ids = clean.map((d) => {
      const id = insertJob(this.db, kind, d);
      this.queue.push(id);
      return id;
    });
    this.pump();
    return ids;
  }

  getStatus(): Status {
    const counts = countByStatus(this.db);
    return {
      concurrency: this.concurrency,
      counts,
      running: this.running.size,
      active: this.running.size > 0 || this.queue.length > 0,
      jobs: listJobs(this.db),
    };
  }

  stop(): void {
    for (const id of this.queue) {
      this.db.query("DELETE FROM jobs WHERE id = ? AND status = 'queued'").run(id);
    }
    this.queue = [];
    for (const [id, proc] of this.running) {
      this.cancelled.add(id);
      if (proc) proc.kill("SIGTERM");
      markFinished(this.db, id, "failed", null, "已停止", null);
    }
    this.running.clear();
  }

  close(): void {
    this.stop();
    this.db.close();
  }

  private pump(): void {
    while (this.running.size < this.concurrency && this.queue.length > 0) {
      const id = this.queue.shift()!;
      const job = getJob(this.db, id);
      if (!job || job.status !== "queued") continue;
      this.running.set(id, null); // 先占位，避免 await 期间超并发
      void this.runJob(job);
    }
  }

  private async runJob(job: Job): Promise<void> {
    markRunning(this.db, job.id);
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      const template = await this.commandFor(job.kind);
      const command = template.replaceAll("{domain}", job.domain);
      proc = Bun.spawn(["bash", "-lc", command], {
        cwd: this.cwd,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
      });
    } catch (err) {
      this.running.delete(job.id);
      markFinished(this.db, job.id, "failed", null, err instanceof Error ? err.message : String(err), null);
      this.pump();
      return;
    }

    if (this.cancelled.has(job.id)) {
      proc.kill("SIGTERM");
      this.running.delete(job.id);
      this.pump();
      return;
    }
    this.running.set(job.id, proc);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout as ReadableStream).text(),
        new Response(proc.stderr as ReadableStream).text(),
        proc.exited,
      ]);
      if (this.cancelled.delete(job.id)) return;
      const output = `${stdout}${stderr}`.trim().slice(-2000) || null;
      if (code === 0) {
        markFinished(this.db, job.id, "done", code, null, output);
      } else {
        markFinished(this.db, job.id, "failed", code, (stderr.trim() || `退出码 ${code}`).slice(-500), output);
      }
    } finally {
      this.running.delete(job.id);
      this.pump();
    }
  }
}
