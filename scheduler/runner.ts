import type { Database } from "bun:sqlite";
import {
  countByStatus,
  createRun,
  currentRun,
  deleteQueuedJobs,
  finishRun,
  getJob,
  getRun,
  getSetting,
  insertJob,
  listJobs,
  markFinished,
  markRunning,
  openSchedulerDb,
  pruneJobs,
  setSetting,
  type Job,
  type Run,
  type StatusCounts,
} from "./db.ts";
import { isKind, loadCommand, ROOT, validDomain, type Kind } from "./config.ts";
import { loadRemoteDb } from "../shared/remote.ts";

export interface TrancoSampleOptions {
  excludeTop: number;
  count: number;
  exclude: string[];
}

export interface SchedulerOptions {
  dbPath: string;
  /** 测试可注入；默认读 scheduler/<kind>.json */
  commandFor?: (kind: Kind) => Promise<string>;
  /** 测试可注入；默认调远程 dbapi 的 /api/tranco/sample */
  sampleTranco?: (opts: TrancoSampleOptions) => Promise<string[]>;
  cwd?: string;
}

export interface TrancoStatus {
  active: boolean;
  exclude_top: number;
  limit: number | null;
  enqueued: number;
  error: string | null;
}

export interface Status {
  concurrency: number;
  counts: StatusCounts;
  running: number;
  active: boolean;
  run: Run | null;
  tranco: TrancoStatus | null;
  jobs: Job[];
}

async function remoteSampleTranco(opts: TrancoSampleOptions): Promise<string[]> {
  const remote = loadRemoteDb();
  if (!remote) throw new Error("未配置远程 dbapi（data/remote.json），无法从 Tranco 采样");
  const res = await fetch(`${remote.url}/api/tranco/sample`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${remote.token}` },
    body: JSON.stringify({ exclude_top: opts.excludeTop, count: opts.count, exclude: opts.exclude }),
    signal: AbortSignal.timeout(30000),
  });
  const data = (await res.json().catch(() => ({}))) as { domains?: unknown; error?: string };
  if (!res.ok) throw new Error(data.error ?? `dbapi HTTP ${res.status}`);
  if (!Array.isArray(data.domains)) throw new Error("dbapi 返回的 domains 不合法");
  return data.domains.map(String);
}

interface TrancoState {
  active: boolean;
  excludeTop: number;
  limit: number | null;
  enqueued: number;
  seen: Set<string>;
  fetching: boolean;
  error: string | null;
  runId: number;
}

export class Scheduler {
  readonly db: Database;
  private queue: number[] = [];
  private running = new Map<number, ReturnType<typeof Bun.spawn> | null>();
  private cancelled = new Set<number>();
  private commandFor: (kind: Kind) => Promise<string>;
  private sampleTranco: (opts: TrancoSampleOptions) => Promise<string[]>;
  private cwd: string;
  private concurrency: number;
  private tranco: TrancoState | null = null;
  private closed = false;

  constructor(opts: SchedulerOptions) {
    this.db = openSchedulerDb(opts.dbPath);
    this.commandFor = opts.commandFor ?? loadCommand;
    this.sampleTranco = opts.sampleTranco ?? remoteSampleTranco;
    this.cwd = opts.cwd ?? ROOT;
    this.concurrency = this.readConcurrency();

    // 上次进程退出时没跑完的任务标记失败
    this.db
      .query("UPDATE jobs SET status = 'failed', error = '服务重启中断', finished_at = ? WHERE status IN ('queued', 'running')")
      .run(new Date().toISOString());
    this.db.query("UPDATE runs SET status = 'failed', finished_at = ? WHERE status = 'running'").run(new Date().toISOString());
    pruneJobs(this.db);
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

  enqueue(kind: Kind, domains: string[], runId?: number): number[] {
    if (!isKind(kind)) throw new Error(`未知任务类型: ${String(kind)}`);
    const clean = domains.map((d) => d.trim()).filter(Boolean);
    if (clean.length === 0) throw new Error("没有域名");
    for (const d of clean) {
      if (!validDomain(d)) throw new Error(`非法域名: ${d}`);
    }
    const rid = runId ?? createRun(this.db, { kind, source: "list", total: clean.length });
    const ids = clean.map((d) => {
      const id = insertJob(this.db, kind, d, rid);
      this.queue.push(id);
      return id;
    });
    this.pump();
    return ids;
  }

  /** Tranco 随机采样：limit=null 表示无限（直到 stop）。 */
  async startTranco(opts: { excludeTop: number; limit: number | null }): Promise<number[]> {
    const excludeTop = opts.excludeTop;
    if (!Number.isInteger(excludeTop) || excludeTop < 0) throw new Error("排除前 N 名必须是非负整数");
    const limit = opts.limit;
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) throw new Error("数量必须是 >= 1 的整数，或留空表示无限");
    if (this.tranco?.active) throw new Error("已有 Tranco 无限任务运行中，请先停止");

    if (limit !== null) {
      if (limit > 10000) throw new Error("单次数量最多 10000");
      const runId = createRun(this.db, {
        kind: "blender",
        source: "tranco",
        total: limit,
        excludeTop,
        limit,
      });
      try {
        const domains = await this.sampleTranco({ excludeTop, count: limit, exclude: [] });
        return this.enqueue("blender", domains, runId);
      } catch (err) {
        finishRun(this.db, runId, "failed");
        throw err;
      }
    }

    const runId = createRun(this.db, {
      kind: "blender",
      source: "tranco",
      total: null,
      excludeTop,
      limit: null,
    });
    this.tranco = {
      active: true,
      excludeTop,
      limit: null,
      enqueued: 0,
      seen: new Set<string>(),
      fetching: false,
      error: null,
      runId,
    };
    return this.fillTranco();
  }

  private async fillTranco(): Promise<number[]> {
    const t = this.tranco;
    if (!t?.active || t.fetching) return [];
    const pending = this.queue.length + this.running.size;
    const target = Math.max(2, this.concurrency * 2);
    if (pending >= target) return [];
    const batch = target - pending;
    t.fetching = true;
    const ids: number[] = [];
    try {
      const domains = await this.sampleTranco({ excludeTop: t.excludeTop, count: batch, exclude: [...t.seen] });
      if (!t.active) return ids;
      for (const d of domains) {
        if (!validDomain(d) || t.seen.has(d)) continue;
        t.seen.add(d);
        const id = insertJob(this.db, "blender", d, t.runId);
        this.queue.push(id);
        ids.push(id);
        t.enqueued += 1;
      }
    } catch (err) {
      t.error = err instanceof Error ? err.message : String(err);
      t.active = false;
      finishRun(this.db, t.runId, "failed");
    } finally {
      t.fetching = false;
      if (!this.closed) this.pump();
    }
    return ids;
  }

  getStatus(): Status {
    const counts = countByStatus(this.db);
    const run = currentRun(this.db);
    const tranco = this.tranco
      ? {
          active: this.tranco.active,
          exclude_top: this.tranco.excludeTop,
          limit: this.tranco.limit,
          enqueued: this.tranco.enqueued,
          error: this.tranco.error,
        }
      : null;
    return {
      concurrency: this.concurrency,
      counts,
      running: this.running.size,
      active: this.running.size > 0 || this.queue.length > 0,
      run,
      tranco,
      jobs: listJobs(this.db),
    };
  }

  stop(): void {
    if (this.tranco) {
      this.tranco.active = false;
      finishRun(this.db, this.tranco.runId, "stopped");
    }
    deleteQueuedJobs(this.db);
    this.queue = [];
    for (const [id, proc] of this.running) {
      this.cancelled.add(id);
      if (proc) proc.kill("SIGTERM");
      markFinished(this.db, id, "failed", null, "已停止", null);
    }
    this.running.clear();
    const run = currentRun(this.db);
    if (run && run.status === "running" && !this.tranco?.active) {
      finishRun(this.db, run.id, "stopped");
    }
    pruneJobs(this.db);
  }

  close(): void {
    this.stop();
    this.closed = true;
    this.db.close();
  }

  private maybeFinishRun(): void {
    if (this.tranco?.active) return;
    const run = currentRun(this.db);
    if (!run || run.status !== "running") return;
    if (run.queued === 0 && run.running === 0) {
      const latest = getRun(this.db, run.id);
      if (latest && latest.queued === 0 && latest.running === 0) finishRun(this.db, run.id, "done");
    }
  }

  private pump(): void {
    if (this.tranco?.active) void this.fillTranco();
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
      if (this.closed) return;
      markFinished(this.db, job.id, "failed", null, err instanceof Error ? err.message : String(err), null);
      this.maybeFinishRun();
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
      if (!this.closed) {
        this.maybeFinishRun();
        this.pump();
      }
    }
  }
}
