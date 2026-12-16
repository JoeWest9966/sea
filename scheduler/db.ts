import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Kind } from "./config.ts";

export type JobStatus = "queued" | "running" | "done" | "failed";
export type RunStatus = "running" | "done" | "stopped" | "failed";

export interface Job {
  id: number;
  run_id: number | null;
  kind: Kind;
  domain: string;
  status: JobStatus;
  exit_code: number | null;
  error: string | null;
  output: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface Run {
  id: number;
  kind: Kind;
  source: string;
  status: RunStatus;
  total: number | null;
  exclude_top: number | null;
  limit_count: number | null;
  queued: number;
  running: number;
  done: number;
  failed: number;
  created_at: string;
  finished_at: string | null;
}

export interface StatusCounts {
  queued: number;
  running: number;
  done: number;
  failed: number;
}

export const KEEP_TERMINAL_JOBS = 20;
export const KEEP_RUNS = 100;

export function openSchedulerDb(path: string): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT NOT NULL,
      domain      TEXT NOT NULL,
      status      TEXT NOT NULL,
      exit_code   INTEGER,
      error       TEXT,
      output      TEXT,
      created_at  TEXT NOT NULL,
      started_at  TEXT,
      finished_at TEXT
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS runs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      kind         TEXT NOT NULL,
      source       TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'running',
      total        INTEGER,
      exclude_top  INTEGER,
      limit_count  INTEGER,
      queued       INTEGER NOT NULL DEFAULT 0,
      running      INTEGER NOT NULL DEFAULT 0,
      done         INTEGER NOT NULL DEFAULT 0,
      failed       INTEGER NOT NULL DEFAULT 0,
      created_at   TEXT NOT NULL,
      finished_at  TEXT
    );
  `);
  const cols = db.query("PRAGMA table_info(jobs)").all() as { name: string }[];
  if (!cols.some((c) => c.name === "run_id")) {
    db.exec("ALTER TABLE jobs ADD COLUMN run_id INTEGER");
  }
  return db;
}

export function createRun(
  db: Database,
  opts: { kind: Kind; source: string; total: number | null; excludeTop?: number | null; limit?: number | null },
): number {
  const res = db
    .query(
      `INSERT INTO runs (kind, source, total, exclude_top, limit_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      opts.kind,
      opts.source,
      opts.total,
      opts.excludeTop ?? null,
      opts.limit ?? null,
      new Date().toISOString(),
    );
  const id = Number(res.lastInsertRowid);
  pruneRuns(db);
  return id;
}

export function getRun(db: Database, id: number): Run | null {
  return (db.query("SELECT * FROM runs WHERE id = ?").get(id) as Run | null) ?? null;
}

export function currentRun(db: Database): Run | null {
  return (db.query("SELECT * FROM runs ORDER BY id DESC LIMIT 1").get() as Run | null) ?? null;
}

export function insertJob(db: Database, kind: Kind, domain: string, runId: number | null): number {
  const res = db
    .query("INSERT INTO jobs (kind, domain, status, created_at, run_id) VALUES (?, ?, 'queued', ?, ?)")
    .run(kind, domain, new Date().toISOString(), runId);
  if (runId !== null) {
    db.query("UPDATE runs SET queued = queued + 1 WHERE id = ?").run(runId);
  }
  return Number(res.lastInsertRowid);
}

export function markRunning(db: Database, id: number): void {
  const job = getJob(db, id);
  if (!job || job.status !== "queued") return;
  db.query("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(new Date().toISOString(), id);
  if (job.run_id !== null) {
    db.query("UPDATE runs SET queued = MAX(queued - 1, 0), running = running + 1 WHERE id = ?").run(job.run_id);
  }
}

export function markFinished(
  db: Database,
  id: number,
  status: "done" | "failed",
  exitCode: number | null,
  error: string | null,
  output: string | null,
): void {
  const job = getJob(db, id);
  if (!job) return;
  if (job.status === "done" || job.status === "failed") return;
  db.query(
    "UPDATE jobs SET status = ?, exit_code = ?, error = ?, output = ?, finished_at = ? WHERE id = ?",
  ).run(status, exitCode, error, output, new Date().toISOString(), id);
  if (job.run_id !== null) {
    if (job.status === "running") {
      db.query(
        `UPDATE runs SET running = MAX(running - 1, 0), ${status} = ${status} + 1 WHERE id = ?`,
      ).run(job.run_id);
    } else {
      db.query(
        `UPDATE runs SET queued = MAX(queued - 1, 0), ${status} = ${status} + 1 WHERE id = ?`,
      ).run(job.run_id);
    }
  }
  pruneJobs(db);
}

/** 删除排队任务（停止/清理时用），可按任务类型过滤，并同步 run 计数。 */
export function deleteQueuedJobs(db: Database, kind?: Kind): void {
  const rows = (
    kind
      ? db.query("SELECT run_id, COUNT(*) AS n FROM jobs WHERE status = 'queued' AND kind = ? GROUP BY run_id").all(kind)
      : db.query("SELECT run_id, COUNT(*) AS n FROM jobs WHERE status = 'queued' GROUP BY run_id").all()
  ) as { run_id: number | null; n: number }[];
  for (const r of rows) {
    if (r.run_id !== null) {
      db.query("UPDATE runs SET queued = MAX(queued - ?, 0) WHERE id = ?").run(r.n, r.run_id);
    }
  }
  if (kind) db.query("DELETE FROM jobs WHERE status = 'queued' AND kind = ?").run(kind);
  else db.query("DELETE FROM jobs WHERE status = 'queued'").run();
}

export function finishRun(db: Database, id: number, status: RunStatus): void {
  db.query("UPDATE runs SET status = ?, finished_at = ? WHERE id = ? AND status = 'running'").run(
    status,
    new Date().toISOString(),
    id,
  );
}

export function pruneJobs(db: Database, keep = KEEP_TERMINAL_JOBS): void {
  db.query(
    `DELETE FROM jobs
     WHERE status IN ('done', 'failed')
       AND id NOT IN (
         SELECT id FROM jobs WHERE status IN ('done', 'failed') ORDER BY id DESC LIMIT ?
       )`,
  ).run(keep);
}

export function pruneRuns(db: Database, keep = KEEP_RUNS): void {
  db.query("DELETE FROM runs WHERE id NOT IN (SELECT id FROM runs ORDER BY id DESC LIMIT ?)").run(keep);
}

export function getJob(db: Database, id: number): Job | null {
  return (db.query("SELECT * FROM jobs WHERE id = ?").get(id) as Job | null) ?? null;
}

/** 当前保留的明细：全部运行中/排队 + 最近 20 条终态（pruneJobs 保证总量很小）。 */
export function listJobs(db: Database): Job[] {
  return db.query("SELECT * FROM jobs ORDER BY id DESC").all() as Job[];
}

/** 当前（最近一次）运行的计数，供页面状态栏使用。 */
export function countByStatus(db: Database): StatusCounts {
  const run = currentRun(db);
  if (!run) return { queued: 0, running: 0, done: 0, failed: 0 };
  return { queued: run.queued, running: run.running, done: run.done, failed: run.failed };
}

export function getSetting(db: Database, key: string): string | null {
  const row = db.query("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | null;
  return row?.value ?? null;
}

export function setSetting(db: Database, key: string, value: string): void {
  db.query("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}
