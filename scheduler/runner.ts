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

export interface PendingSampleOptions {
  model: string;
  promptVersion: string;
  count: number;
}

export interface PinPendingSampleOptions {
  count: number;
}

export interface SchedulerOptions {
  dbPath: string;
  /** 测试可注入；默认读 scheduler/<kind>.json */
  commandFor?: (kind: Kind) => Promise<string>;
  /** 测试可注入；默认调远程 dbapi 的 /api/tranco/sample */
  sampleTranco?: (opts: TrancoSampleOptions) => Promise<string[]>;
  /** 测试可注入；默认调远程 dbapi 的 /api/audit/pending */
  samplePending?: (opts: PendingSampleOptions) => Promise<string[]>;
  /** 测试可注入；默认调远程 dbapi 的 /api/audit/release */
  releasePending?: (domain: string) => Promise<void>;
  /** 测试可注入；默认调远程 dbapi 的 /api/pinscan/pending */
  samplePinPending?: (opts: PinPendingSampleOptions) => Promise<string[]>;
  /** 测试可注入；默认调远程 dbapi 的 /api/pinscan/release */
  releasePinPending?: (domain: string) => Promise<void>;
  /** 待判为空时的轮询间隔（毫秒） */
  pendingPollMs?: number;
  /** 临时网络错误重试的初始/最大退避（毫秒） */
  retryBaseMs?: number;
  retryMaxMs?: number;
  cwd?: string;
}

export interface TrancoStatus {
  active: boolean;
  exclude_top: number;
  limit: number | null;
  enqueued: number;
  error: string | null;
}

export interface PendingStatus {
  active: boolean;
  limit: number | null;
  enqueued: number;
  waiting: boolean;
  error: string | null;
}

export interface PinPendingStatus {
  active: boolean;
  limit: number | null;
  enqueued: number;
  waiting: boolean;
  error: string | null;
}

export interface Status {
  concurrency: number;
  auditor_concurrency: number;
  pinscan_concurrency: number;
  counts: StatusCounts;
  running: number;
  active: boolean;
  run: Run | null;
  tranco: TrancoStatus | null;
  pending: PendingStatus | null;
  pin_pending: PinPendingStatus | null;
  jobs: Job[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface FetchRetryOptions {
  timeoutMs: number;
  retries?: number;
  baseMs?: number;
}

/** dbapi 请求统一加超时 + 对连接中断/5xx/429 做指数退避重试。 */
async function fetchJsonWithRetry(url: string, init: RequestInit, opts: FetchRetryOptions): Promise<unknown> {
  const retries = opts.retries ?? 3;
  const baseMs = opts.baseMs ?? 500;
  let lastErr: Error | null = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(opts.timeoutMs) });
    } catch (err) {
      lastErr = new Error(errorMessage(err));
      if (attempt < retries) {
        await sleep(baseMs * 2 ** attempt + Math.random() * baseMs * 0.25);
        continue;
      }
      break;
    }

    let data: unknown;
    try {
      data = await res.json();
    } catch (err) {
      lastErr = new Error(errorMessage(err));
      if (attempt < retries) {
        await sleep(baseMs * 2 ** attempt + Math.random() * baseMs * 0.25);
        continue;
      }
      break;
    }

    if (!res.ok) {
      const message =
        data && typeof data === "object" && "error" in data && typeof (data as { error?: unknown }).error === "string"
          ? (data as { error: string }).error
          : `dbapi HTTP ${res.status}`;
      lastErr = new Error(message);
      if ((res.status >= 500 || res.status === 429) && attempt < retries) {
        await sleep(baseMs * 2 ** attempt + Math.random() * baseMs * 0.25);
        continue;
      }
      throw lastErr;
    }
    return data;
  }
  throw lastErr ?? new Error("dbapi 请求失败");
}

async function remoteSampleTranco(opts: TrancoSampleOptions): Promise<string[]> {
  const remote = loadRemoteDb();
  if (!remote) throw new Error("未配置远程 dbapi（data/remote.json），无法从 Tranco 采样");
  const data = (await fetchJsonWithRetry(
    `${remote.url}/api/tranco/sample`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${remote.token}` },
      body: JSON.stringify({ exclude_top: opts.excludeTop, count: opts.count, exclude: opts.exclude }),
    },
    { timeoutMs: 20000, retries: 3, baseMs: 500 },
  )) as { domains?: unknown; error?: string };
  if (!Array.isArray(data.domains)) throw new Error(data.error ?? "dbapi 返回的 domains 不合法");
  return data.domains.map(String);
}

function parseAuditModel(command: string): { model: string; promptVersion: string } {
  const provider = command.match(/--provider\s+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
  const model = command.match(/--model\s+(\S+)/)?.[1]?.replace(/^['"]|['"]$/g, "");
  return {
    model: provider && model ? `${provider}/${model}` : (model ?? "unknown"),
    promptVersion: process.env.SEA_PROMPT_VERSION ?? "v1",
  };
}

async function remoteSamplePending(opts: PendingSampleOptions): Promise<string[]> {
  const remote = loadRemoteDb();
  if (!remote) throw new Error("未配置远程 dbapi（data/remote.json），无法领取待判定域名");
  const data = (await fetchJsonWithRetry(
    `${remote.url}/api/audit/pending`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${remote.token}` },
      body: JSON.stringify({
        model: opts.model,
        prompt_version: opts.promptVersion,
        count: opts.count,
      }),
    },
    { timeoutMs: 20000, retries: 3, baseMs: 500 },
  )) as { domains?: unknown; error?: string };
  if (!Array.isArray(data.domains)) throw new Error(data.error ?? "dbapi 返回的 domains 不合法");
  return data.domains.map(String);
}

async function remoteReleasePending(domain: string): Promise<void> {
  const remote = loadRemoteDb();
  if (!remote) return;
  await fetchJsonWithRetry(
    `${remote.url}/api/audit/release`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${remote.token}` },
      body: JSON.stringify({ domain }),
    },
    { timeoutMs: 5000, retries: 2, baseMs: 300 },
  ).catch(() => undefined);
}

async function remoteSamplePinPending(opts: PinPendingSampleOptions): Promise<string[]> {
  const remote = loadRemoteDb();
  if (!remote) throw new Error("未配置远程 dbapi（data/remote.json），无法领取待预筛域名");
  const data = (await fetchJsonWithRetry(
    `${remote.url}/api/pinscan/pending`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${remote.token}` },
      body: JSON.stringify({ count: opts.count }),
    },
    { timeoutMs: 20000, retries: 3, baseMs: 500 },
  )) as { domains?: unknown; error?: string };
  if (!Array.isArray(data.domains)) throw new Error(data.error ?? "dbapi 返回的 domains 不合法");
  return data.domains.map(String);
}

async function remoteReleasePinPending(domain: string): Promise<void> {
  const remote = loadRemoteDb();
  if (!remote) return;
  await fetchJsonWithRetry(
    `${remote.url}/api/pinscan/release`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${remote.token}` },
      body: JSON.stringify({ domain }),
    },
    { timeoutMs: 5000, retries: 2, baseMs: 300 },
  ).catch(() => undefined);
}

interface TrancoState {
  active: boolean;
  excludeTop: number;
  limit: number | null;
  enqueued: number;
  seen: Set<string>;
  fetching: boolean;
  error: string | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryDelayMs: number;
  runId: number;
}

interface PendingState {
  active: boolean;
  limit: number | null;
  enqueued: number;
  waiting: boolean;
  fetching: boolean;
  error: string | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  retryDelayMs: number;
  runId: number;
}

export class Scheduler {
  readonly db: Database;
  private queue: number[] = [];
  private queueKinds = new Map<number, Kind>();
  private running = new Map<number, ReturnType<typeof Bun.spawn> | null>();
  private runningKinds = new Map<number, Kind>();
  private cancelled = new Set<number>();
  private commandFor: (kind: Kind) => Promise<string>;
  private sampleTranco: (opts: TrancoSampleOptions) => Promise<string[]>;
  private samplePending: (opts: PendingSampleOptions) => Promise<string[]>;
  private releasePending: (domain: string) => Promise<void>;
  private samplePinPending: (opts: PinPendingSampleOptions) => Promise<string[]>;
  private releasePinPending: (domain: string) => Promise<void>;
  private pendingPollMs: number;
  private retryBaseMs: number;
  private retryMaxMs: number;
  private cwd: string;
  private concurrency: number;
  private auditorConcurrency: number;
  private pinscanConcurrency: number;
  private tranco: TrancoState | null = null;
  private pending: PendingState | null = null;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private pinPending: PendingState | null = null;
  private pinPendingTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(opts: SchedulerOptions) {
    this.db = openSchedulerDb(opts.dbPath);
    this.commandFor = opts.commandFor ?? loadCommand;
    this.sampleTranco = opts.sampleTranco ?? remoteSampleTranco;
    this.samplePending = opts.samplePending ?? remoteSamplePending;
    this.releasePending = opts.releasePending ?? remoteReleasePending;
    this.samplePinPending = opts.samplePinPending ?? remoteSamplePinPending;
    this.releasePinPending = opts.releasePinPending ?? remoteReleasePinPending;
    this.pendingPollMs = opts.pendingPollMs ?? 2000;
    this.retryBaseMs = opts.retryBaseMs ?? 1000;
    this.retryMaxMs = opts.retryMaxMs ?? 30000;
    this.cwd = opts.cwd ?? ROOT;
    this.concurrency = this.readConcurrency("concurrency", 2);
    this.auditorConcurrency = this.readConcurrency("auditor_concurrency", 2);
    this.pinscanConcurrency = this.readConcurrency("pinscan_concurrency", 2);

    // 上次进程退出时没跑完的任务标记失败，并修正 run 计数避免页面显示幽灵 running/queued
    const nowIso = new Date().toISOString();
    this.db
      .query("UPDATE jobs SET status = 'failed', error = '服务重启中断', finished_at = ? WHERE status IN ('queued', 'running')")
      .run(nowIso);
    this.db
      .query(
        "UPDATE runs SET status = 'failed', finished_at = ?, failed = failed + queued + running, queued = 0, running = 0 WHERE status = 'running'",
      )
      .run(nowIso);
    pruneJobs(this.db);
  }

  private readConcurrency(key: string, fallback: number): number {
    const raw = Number(getSetting(this.db, key) ?? fallback);
    return Number.isInteger(raw) && raw >= 1 ? Math.min(raw, 32) : fallback;
  }

  setConcurrency(n: number): number {
    if (!Number.isInteger(n) || n < 1) throw new Error("并发数必须是 >= 1 的整数");
    this.concurrency = Math.min(n, 32);
    setSetting(this.db, "concurrency", String(this.concurrency));
    this.pump();
    return this.concurrency;
  }

  setAuditorConcurrency(n: number): number {
    if (!Number.isInteger(n) || n < 1) throw new Error("auditor 并发数必须是 >= 1 的整数");
    this.auditorConcurrency = Math.min(n, 32);
    setSetting(this.db, "auditor_concurrency", String(this.auditorConcurrency));
    this.pump();
    return this.auditorConcurrency;
  }

  setPinscanConcurrency(n: number): number {
    if (!Number.isInteger(n) || n < 1) throw new Error("pinscan 并发数必须是 >= 1 的整数");
    this.pinscanConcurrency = Math.min(n, 32);
    setSetting(this.db, "pinscan_concurrency", String(this.pinscanConcurrency));
    this.pump();
    return this.pinscanConcurrency;
  }

  private inFlight(kind: Kind): number {
    let n = 0;
    for (const k of this.queueKinds.values()) if (k === kind) n += 1;
    for (const k of this.runningKinds.values()) if (k === kind) n += 1;
    return n;
  }

  private runningOf(kind: Kind): number {
    let n = 0;
    for (const k of this.runningKinds.values()) if (k === kind) n += 1;
    return n;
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
      this.queueKinds.set(id, kind);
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
      retryTimer: null,
      retryDelayMs: this.retryBaseMs,
      runId,
    };
    return this.fillTranco();
  }

  private scheduleTrancoRetry(t: TrancoState): void {
    if (!t.active || t.retryTimer || this.closed) return;
    const delay = t.retryDelayMs;
    t.retryDelayMs = Math.min(Math.max(t.retryDelayMs * 2, this.retryBaseMs), this.retryMaxMs);
    t.retryTimer = setTimeout(() => {
      t.retryTimer = null;
      if (!this.closed && t.active) void this.fillTranco();
    }, delay);
  }

  private async fillTranco(): Promise<number[]> {
    const t = this.tranco;
    if (!t?.active || t.fetching || t.retryTimer) return [];
    const pending = this.inFlight("blender");
    const target = Math.max(2, this.concurrency * 2);
    if (pending >= target) return [];
    const batch = target - pending;
    t.fetching = true;
    const ids: number[] = [];
    try {
      const domains = await this.sampleTranco({ excludeTop: t.excludeTop, count: batch, exclude: [...t.seen] });
      if (!t.active) return ids;
      t.error = null;
      t.retryDelayMs = this.retryBaseMs;
      for (const d of domains) {
        if (!validDomain(d) || t.seen.has(d)) continue;
        t.seen.add(d);
        const id = insertJob(this.db, "blender", d, t.runId);
        this.queue.push(id);
        this.queueKinds.set(id, "blender");
        ids.push(id);
        t.enqueued += 1;
      }
    } catch (err) {
      // 无限来源遇临时网络错误不退出，保持 active 并指数退避重试
      t.error = errorMessage(err);
      this.scheduleTrancoRetry(t);
    } finally {
      t.fetching = false;
      if (!this.closed) this.pumpJobs();
    }
    return ids;
  }

  /** auditor 待判定队列：limit=null 表示无限（没待判就轮询等待新页面，直到 stop）。 */
  async startPending(opts: { limit: number | null }): Promise<number[]> {
    const limit = opts.limit;
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) throw new Error("数量必须是 >= 1 的整数，或留空表示无限");
    if (this.pending?.active) throw new Error("已有待判定无限任务运行中，请先停止");

    if (limit !== null) {
      if (limit > 10000) throw new Error("单次数量最多 10000");
      const runId = createRun(this.db, { kind: "auditor", source: "audit_pending", total: limit, limit });
      try {
        const domains = await this.claimPending(limit);
        if (domains.length === 0) {
          finishRun(this.db, runId, "done");
          return [];
        }
        return this.enqueue("auditor", domains, runId);
      } catch (err) {
        finishRun(this.db, runId, "failed");
        throw err;
      }
    }

    const runId = createRun(this.db, { kind: "auditor", source: "audit_pending", total: null, limit: null });
    this.pending = {
      active: true,
      limit: null,
      enqueued: 0,
      waiting: false,
      fetching: false,
      error: null,
      retryTimer: null,
      retryDelayMs: this.retryBaseMs,
      runId,
    };
    return this.fillPending();
  }

  private async claimPending(count: number): Promise<string[]> {
    const template = await this.commandFor("auditor");
    const { model, promptVersion } = parseAuditModel(template);
    return this.samplePending({ model, promptVersion, count });
  }

  private schedulePendingPoll(): void {
    if (this.pendingTimer || !this.pending?.active) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      if (this.pending?.active) {
        this.pending.waiting = false;
        void this.fillPending();
      }
    }, this.pendingPollMs);
  }

  private schedulePendingRetry(p: PendingState): void {
    if (!p.active || p.retryTimer || this.closed) return;
    const delay = p.retryDelayMs;
    p.retryDelayMs = Math.min(Math.max(p.retryDelayMs * 2, this.retryBaseMs), this.retryMaxMs);
    p.retryTimer = setTimeout(() => {
      p.retryTimer = null;
      if (!this.closed && p.active) {
        p.waiting = false;
        void this.fillPending();
      }
    }, delay);
  }

  private async fillPending(): Promise<number[]> {
    const p = this.pending;
    if (!p?.active || p.fetching || p.waiting || p.retryTimer) return [];
    const pending = this.inFlight("auditor");
    const target = Math.max(2, this.auditorConcurrency * 2);
    if (pending >= target) return [];
    const batch = target - pending;
    p.fetching = true;
    const ids: number[] = [];
    try {
      const domains = await this.claimPending(batch);
      if (!p.active) return ids;
      p.error = null;
      p.retryDelayMs = this.retryBaseMs;
      for (const d of domains) {
        if (!validDomain(d)) continue;
        const id = insertJob(this.db, "auditor", d, p.runId);
        this.queue.push(id);
        this.queueKinds.set(id, "auditor");
        ids.push(id);
        p.enqueued += 1;
      }
      if (domains.length === 0) {
        p.waiting = true;
        this.schedulePendingPoll();
      }
    } catch (err) {
      // 无限来源遇临时网络错误不退出，保持 active 并指数退避重试
      p.error = errorMessage(err);
      this.schedulePendingRetry(p);
    } finally {
      p.fetching = false;
      if (!this.closed) this.pumpJobs();
    }
    return ids;
  }

  private releaseAuditor(job: Job): void {
    if (job.kind !== "auditor") return;
    void this.releasePending(job.domain).catch(() => undefined);
  }

  private releasePinScanJob(job: Job): void {
    if (job.kind !== "pinscan") return;
    void this.releasePinPending(job.domain).catch(() => undefined);
  }

  /** pinscan 待预筛队列：limit=null 表示无限（没待预筛就轮询等待新工具站，直到 stop）。 */
  async startPinPending(opts: { limit: number | null }): Promise<number[]> {
    const limit = opts.limit;
    if (limit !== null && (!Number.isInteger(limit) || limit < 1)) throw new Error("数量必须是 >= 1 的整数，或留空表示无限");
    if (this.pinPending?.active) throw new Error("已有待预筛无限任务运行中，请先停止");

    if (limit !== null) {
      if (limit > 10000) throw new Error("单次数量最多 10000");
      const runId = createRun(this.db, { kind: "pinscan", source: "pin_pending", total: limit, limit });
      try {
        const domains = await this.samplePinPending({ count: limit });
        if (domains.length === 0) {
          finishRun(this.db, runId, "done");
          return [];
        }
        return this.enqueue("pinscan", domains, runId);
      } catch (err) {
        finishRun(this.db, runId, "failed");
        throw err;
      }
    }

    const runId = createRun(this.db, { kind: "pinscan", source: "pin_pending", total: null, limit: null });
    this.pinPending = {
      active: true,
      limit: null,
      enqueued: 0,
      waiting: false,
      fetching: false,
      error: null,
      retryTimer: null,
      retryDelayMs: this.retryBaseMs,
      runId,
    };
    return this.fillPinPending();
  }

  private schedulePinPendingPoll(): void {
    if (this.pinPendingTimer || !this.pinPending?.active) return;
    this.pinPendingTimer = setTimeout(() => {
      this.pinPendingTimer = null;
      if (this.pinPending?.active) {
        this.pinPending.waiting = false;
        void this.fillPinPending();
      }
    }, this.pendingPollMs);
  }

  private schedulePinPendingRetry(p: PendingState): void {
    if (!p.active || p.retryTimer || this.closed) return;
    const delay = p.retryDelayMs;
    p.retryDelayMs = Math.min(Math.max(p.retryDelayMs * 2, this.retryBaseMs), this.retryMaxMs);
    p.retryTimer = setTimeout(() => {
      p.retryTimer = null;
      if (!this.closed && p.active) {
        p.waiting = false;
        void this.fillPinPending();
      }
    }, delay);
  }

  private async fillPinPending(): Promise<number[]> {
    const p = this.pinPending;
    if (!p?.active || p.fetching || p.waiting || p.retryTimer) return [];
    const pending = this.inFlight("pinscan");
    const target = Math.max(2, this.pinscanConcurrency * 2);
    if (pending >= target) return [];
    const batch = target - pending;
    p.fetching = true;
    const ids: number[] = [];
    try {
      const domains = await this.samplePinPending({ count: batch });
      if (!p.active) return ids;
      p.error = null;
      p.retryDelayMs = this.retryBaseMs;
      for (const d of domains) {
        if (!validDomain(d)) continue;
        const id = insertJob(this.db, "pinscan", d, p.runId);
        this.queue.push(id);
        this.queueKinds.set(id, "pinscan");
        ids.push(id);
        p.enqueued += 1;
      }
      if (domains.length === 0) {
        p.waiting = true;
        this.schedulePinPendingPoll();
      }
    } catch (err) {
      p.error = errorMessage(err);
      this.schedulePinPendingRetry(p);
    } finally {
      p.fetching = false;
      if (!this.closed) this.pumpJobs();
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
    const pending = this.pending
      ? {
          active: this.pending.active,
          limit: this.pending.limit,
          enqueued: this.pending.enqueued,
          waiting: this.pending.waiting,
          error: this.pending.error,
        }
      : null;
    const pinPending = this.pinPending
      ? {
          active: this.pinPending.active,
          limit: this.pinPending.limit,
          enqueued: this.pinPending.enqueued,
          waiting: this.pinPending.waiting,
          error: this.pinPending.error,
        }
      : null;
    return {
      concurrency: this.concurrency,
      auditor_concurrency: this.auditorConcurrency,
      pinscan_concurrency: this.pinscanConcurrency,
      counts,
      running: this.running.size,
      active: this.running.size > 0 || this.queue.length > 0,
      run,
      tranco,
      pending,
      pin_pending: pinPending,
      jobs: listJobs(this.db),
    };
  }

  /** 不传 kind = 全部停止；传 kind 只停该类型（无限来源、排队、运行中）。 */
  stop(kind?: Kind): void {
    if (kind !== undefined && !isKind(kind)) throw new Error(`未知任务类型: ${String(kind)}`);
    const stopBlender = kind === undefined || kind === "blender";
    const stopAuditor = kind === undefined || kind === "auditor";
    const stopPinscan = kind === undefined || kind === "pinscan";

    if (stopPinscan && this.pinPendingTimer) {
      clearTimeout(this.pinPendingTimer);
      this.pinPendingTimer = null;
    }
    if (stopAuditor && this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (stopBlender && this.tranco) {
      if (this.tranco.retryTimer) clearTimeout(this.tranco.retryTimer);
      this.tranco.retryTimer = null;
      this.tranco.active = false;
      finishRun(this.db, this.tranco.runId, "stopped");
    }
    if (stopAuditor && this.pending) {
      if (this.pending.retryTimer) clearTimeout(this.pending.retryTimer);
      this.pending.retryTimer = null;
      this.pending.active = false;
      finishRun(this.db, this.pending.runId, "stopped");
    }
    if (stopPinscan && this.pinPending) {
      if (this.pinPending.retryTimer) clearTimeout(this.pinPending.retryTimer);
      this.pinPending.retryTimer = null;
      this.pinPending.active = false;
      finishRun(this.db, this.pinPending.runId, "stopped");
    }

    // 停止前把要删掉的 auditor / pinscan 排队任务租约释放
    const queued = (
      kind
        ? this.db.query("SELECT id, kind, domain FROM jobs WHERE status = 'queued' AND kind = ?").all(kind)
        : this.db.query("SELECT id, kind, domain FROM jobs WHERE status = 'queued'").all()
    ) as Job[];
    for (const job of queued) {
      this.releaseAuditor(job);
      this.releasePinScanJob(job);
    }

    deleteQueuedJobs(this.db, kind);
    if (kind) {
      this.queue = this.queue.filter((id) => this.queueKinds.get(id) !== kind);
      for (const [id, k] of [...this.queueKinds]) {
        if (k === kind) this.queueKinds.delete(id);
      }
    } else {
      this.queue = [];
      this.queueKinds.clear();
    }

    const runningIds: number[] = [];
    for (const id of this.running.keys()) {
      const job = getJob(this.db, id);
      if (!job) continue;
      if (kind && job.kind !== kind) continue;
      runningIds.push(id);
    }
    for (const id of runningIds) {
      const proc = this.running.get(id) ?? null;
      const job = getJob(this.db, id);
      this.cancelled.add(id);
      if (proc) proc.kill("SIGTERM");
      if (job) {
        this.releaseAuditor(job);
        this.releasePinScanJob(job);
      }
      markFinished(this.db, id, "failed", null, "已停止", null);
      this.running.delete(id);
      this.runningKinds.delete(id);
    }

    const run = currentRun(this.db);
    if (run && run.status === "running") {
      const activeInfinite =
        (this.tranco?.active && this.tranco.runId === run.id) ||
        (this.pending?.active && this.pending.runId === run.id) ||
        (this.pinPending?.active && this.pinPending.runId === run.id);
      if (!activeInfinite && (kind === undefined || run.kind === kind)) {
        finishRun(this.db, run.id, "stopped");
      }
    }
    pruneJobs(this.db);
    if (!this.closed) this.pump();
  }

  close(): void {
    this.stop();
    this.closed = true;
    this.db.close();
  }

  private maybeFinishRun(): void {
    const run = currentRun(this.db);
    if (!run || run.status !== "running") return;
    const activeInfinite =
      (this.tranco?.active && this.tranco.runId === run.id) ||
      (this.pending?.active && this.pending.runId === run.id) ||
      (this.pinPending?.active && this.pinPending.runId === run.id);
    if (activeInfinite) return;
    if (run.queued === 0 && run.running === 0) {
      const latest = getRun(this.db, run.id);
      if (latest && latest.queued === 0 && latest.running === 0) finishRun(this.db, run.id, "done");
    }
  }

  private pump(): void {
    if (this.tranco?.active && !this.tranco.retryTimer) void this.fillTranco();
    if (this.pending?.active && !this.pending.fetching && !this.pending.waiting && !this.pending.retryTimer) {
      void this.fillPending();
    }
    if (this.pinPending?.active && !this.pinPending.fetching && !this.pinPending.waiting && !this.pinPending.retryTimer) {
      void this.fillPinPending();
    }
    this.pumpJobs();
  }

  private canRun(kind: Kind): boolean {
    const limit =
      kind === "auditor" ? this.auditorConcurrency : kind === "pinscan" ? this.pinscanConcurrency : this.concurrency;
    return this.runningOf(kind) < limit;
  }

  private pumpJobs(): void {
    for (;;) {
      let pick = -1;
      // 各类任务各占自己的槽位，避免互相挡住
      for (const prefer of ["auditor", "pinscan", "blender"] as Kind[]) {
        if (!this.canRun(prefer)) continue;
        const idx = this.queue.findIndex((id) => this.queueKinds.get(id) === prefer);
        if (idx >= 0) {
          pick = idx;
          break;
        }
      }
      if (pick < 0) break;
      const id = this.queue.splice(pick, 1)[0]!;
      const kind = this.queueKinds.get(id);
      this.queueKinds.delete(id);
      const job = getJob(this.db, id);
      if (!job || job.status !== "queued") continue;
      if (kind && !this.canRun(kind)) {
        this.queue.push(id);
        this.queueKinds.set(id, kind);
        break;
      }
      this.running.set(id, null); // 先占位，避免 await 期间超并发
      this.runningKinds.set(id, job.kind);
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
      this.runningKinds.delete(job.id);
      if (this.closed) return;
      markFinished(this.db, job.id, "failed", null, err instanceof Error ? err.message : String(err), null);
      this.releaseAuditor(job);
      this.releasePinScanJob(job);
      this.maybeFinishRun();
      this.pump();
      return;
    }

    if (this.cancelled.has(job.id)) {
      proc.kill("SIGTERM");
      this.running.delete(job.id);
      this.runningKinds.delete(job.id);
      this.releaseAuditor(job);
      this.releasePinScanJob(job);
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
      this.runningKinds.delete(job.id);
      this.releaseAuditor(job);
      this.releasePinScanJob(job);
      if (!this.closed) {
        this.maybeFinishRun();
        this.pump();
      }
    }
  }
}
