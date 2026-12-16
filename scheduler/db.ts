import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Kind } from "./config.ts";

export type JobStatus = "queued" | "running" | "done" | "failed";

export interface Job {
  id: number;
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

export interface StatusCounts {
  queued: number;
  running: number;
  done: number;
  failed: number;
}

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
  `);
  return db;
}

export function insertJob(db: Database, kind: Kind, domain: string): number {
  const res = db
    .query("INSERT INTO jobs (kind, domain, status, created_at) VALUES (?, ?, 'queued', ?)")
    .run(kind, domain, new Date().toISOString());
  return Number(res.lastInsertRowid);
}

export function markRunning(db: Database, id: number): void {
  db.query("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?").run(new Date().toISOString(), id);
}

export function markFinished(
  db: Database,
  id: number,
  status: "done" | "failed",
  exitCode: number | null,
  error: string | null,
  output: string | null,
): void {
  db.query(
    "UPDATE jobs SET status = ?, exit_code = ?, error = ?, output = ?, finished_at = ? WHERE id = ?",
  ).run(status, exitCode, error, output, new Date().toISOString(), id);
}

export function getJob(db: Database, id: number): Job | null {
  return (db.query("SELECT * FROM jobs WHERE id = ?").get(id) as Job | null) ?? null;
}

export function listJobs(db: Database, limit = 100): Job[] {
  return db.query("SELECT * FROM jobs ORDER BY id DESC LIMIT ?").all(limit) as Job[];
}

export function countByStatus(db: Database): StatusCounts {
  const rows = db.query("SELECT status, COUNT(*) AS n FROM jobs GROUP BY status").all() as {
    status: JobStatus;
    n: number;
  }[];
  const counts: StatusCounts = { queued: 0, running: 0, done: 0, failed: 0 };
  for (const r of rows) counts[r.status] = r.n;
  return counts;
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
