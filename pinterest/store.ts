import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeDomain } from "./parse.ts";

const SCHEMA = readFileSync(join(import.meta.dir, "schema.sql"), "utf-8");

export interface PinterestCheckInput {
  domain: string;
  url: string;
  has_pin: number | null;
  recent_3m: number | null;
  latest_pin_at: string | null;
  found_pins: number;
  recent_pins: number;
  account_url: string | null;
  status: "ok" | "unknown";
  reason: string;
  checked_at: string;
}

export interface PinterestRow {
  domain: string;
  url: string;
  has_pin: number | null;
  recent_3m: number | null;
  latest_pin_at: string | null;
  found_pins: number;
  recent_pins: number;
  account_url: string | null;
  status: "ok" | "unknown";
  reason: string | null;
  checked_at: string;
}

export interface PinterestOverview {
  total: number;
  ok: number;
  has_pin: number;
  recent_3m: number;
  unknown: number;
  rows: PinterestRow[];
}

export interface ToolTarget {
  domain: string;
  url: string;
}

export function ensurePinterestTable(db: Database): void {
  db.exec(SCHEMA);
}

export function savePinterestCheck(db: Database, input: PinterestCheckInput): void {
  ensurePinterestTable(db);
  db.query(
    `INSERT INTO pinterest_checks
       (domain, url, has_pin, recent_3m, latest_pin_at, found_pins, recent_pins, account_url, status, reason, checked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET
       url = excluded.url,
       has_pin = excluded.has_pin,
       recent_3m = excluded.recent_3m,
       latest_pin_at = excluded.latest_pin_at,
       found_pins = excluded.found_pins,
       recent_pins = excluded.recent_pins,
       account_url = excluded.account_url,
       status = excluded.status,
       reason = excluded.reason,
       checked_at = excluded.checked_at`,
  ).run(
    normalizeDomain(input.domain),
    input.url,
    input.has_pin,
    input.recent_3m,
    input.latest_pin_at,
    input.found_pins,
    input.recent_pins,
    input.account_url,
    input.status,
    input.reason,
    input.checked_at,
  );
}

/** 取 audits 里 verdict='1' 的工具站；force=true 时包含已查过的。 */
export function listPinterestTools(db: Database, limit = 20, force = false): { tools: ToolTarget[]; remaining: number } {
  ensurePinterestTable(db);
  const rows = db
    .query(
      `SELECT url, MAX(judged_at) AS judged_at
       FROM audits
       WHERE verdict = '1'
       GROUP BY url
       ORDER BY judged_at DESC, url ASC`,
    )
    .all() as { url: string; judged_at: string | null }[];
  const checked = new Set<string>();
  const checkedRows = db.query("SELECT domain FROM pinterest_checks WHERE status = 'ok'").all() as { domain: string }[];
  if (!force) for (const r of checkedRows) checked.add(normalizeDomain(r.domain));
  const byDomain = new Map<string, string>();
  for (const row of rows) {
    let domain = "";
    try {
      domain = normalizeDomain(new URL(row.url).hostname);
    } catch {
      domain = normalizeDomain(row.url);
    }
    if (!domain) continue;
    if (!force && checked.has(domain)) continue;
    if (!byDomain.has(domain)) byDomain.set(domain, row.url);
  }
  const all = [...byDomain.entries()].map(([domain, url]) => ({ domain, url }));
  return { tools: all.slice(0, limit), remaining: Math.max(0, all.length - limit) };
}

export function readPinterestOverview(db: Database, limit = 50): PinterestOverview {
  ensurePinterestTable(db);
  const counts = db
    .query(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0) AS ok,
         COALESCE(SUM(CASE WHEN status = 'ok' AND has_pin = 1 THEN 1 ELSE 0 END), 0) AS has_pin,
         COALESCE(SUM(CASE WHEN status = 'ok' AND recent_3m = 1 THEN 1 ELSE 0 END), 0) AS recent_3m,
         COALESCE(SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown
       FROM pinterest_checks`,
    )
    .get() as Omit<PinterestOverview, "rows"> | null;
  const rows = db
    .query(
      `SELECT domain, url, has_pin, recent_3m, latest_pin_at, found_pins, recent_pins, account_url, status, reason, checked_at
       FROM pinterest_checks
       ORDER BY checked_at DESC, domain ASC
       LIMIT ?`,
    )
    .all(limit) as PinterestRow[];
  return {
    total: Number(counts?.total ?? 0),
    ok: Number(counts?.ok ?? 0),
    has_pin: Number(counts?.has_pin ?? 0),
    recent_3m: Number(counts?.recent_3m ?? 0),
    unknown: Number(counts?.unknown ?? 0),
    rows,
  };
}
