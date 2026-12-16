import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SCHEMA = readFileSync(join(import.meta.dir, "schema.sql"), "utf-8");

export function normalizeDomain(input: string): string {
  const raw = input.trim().toLowerCase();
  if (!raw) return "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
    return u.hostname.replace(/^www\./, "").replace(/\.$/, "");
  } catch {
    return raw.replace(/^www\./, "").replace(/\/.*$/, "");
  }
}

export interface PinScanInput {
  domain: string;
  url: string;
  has_pinterest: number | null;
  status: "ok" | "unknown";
  reason: string;
  checked_at: string;
}

export interface PinScanRow {
  domain: string;
  url: string;
  has_pinterest: number | null;
  status: "ok" | "unknown";
  reason: string | null;
  checked_at: string;
}

export interface PinScanOverview {
  total: number;
  ok: number;
  has_pinterest: number;
  no_pinterest: number;
  unknown: number;
  rows: PinScanRow[];
}

export interface ToolTarget {
  domain: string;
  url: string;
}

export function ensurePinScanTable(db: Database): void {
  db.exec(SCHEMA);
}

export function savePinScan(db: Database, input: PinScanInput): void {
  ensurePinScanTable(db);
  db.query(
    `INSERT INTO pin_scans (domain, url, has_pinterest, status, reason, checked_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET
       url = excluded.url,
       has_pinterest = excluded.has_pinterest,
       status = excluded.status,
       reason = excluded.reason,
       checked_at = excluded.checked_at`,
  ).run(
    normalizeDomain(input.domain),
    input.url,
    input.has_pinterest,
    input.status,
    input.reason,
    input.checked_at,
  );
}

/** 取 audits 里 verdict='1' 的工具站；status=ok 的跳过，unknown 允许重试；force=true 包含已扫过的。 */
export function listPinScanTools(db: Database, limit = 20, force = false): { tools: ToolTarget[]; remaining: number } {
  ensurePinScanTable(db);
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
  const checkedRows = db.query("SELECT domain FROM pin_scans WHERE status = 'ok'").all() as { domain: string }[];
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

export function readPinScanOverview(db: Database, limit = 50): PinScanOverview {
  ensurePinScanTable(db);
  const counts = db
    .query(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN status = 'ok' THEN 1 ELSE 0 END), 0) AS ok,
         COALESCE(SUM(CASE WHEN status = 'ok' AND has_pinterest = 1 THEN 1 ELSE 0 END), 0) AS has_pinterest,
         COALESCE(SUM(CASE WHEN status = 'ok' AND has_pinterest = 0 THEN 1 ELSE 0 END), 0) AS no_pinterest,
         COALESCE(SUM(CASE WHEN status = 'unknown' THEN 1 ELSE 0 END), 0) AS unknown
       FROM pin_scans`,
    )
    .get() as Omit<PinScanOverview, "rows"> | null;
  const rows = db
    .query(
      `SELECT domain, url, has_pinterest, status, reason, checked_at
       FROM pin_scans
       ORDER BY checked_at DESC, domain ASC
       LIMIT ?`,
    )
    .all(limit) as PinScanRow[];
  return {
    total: Number(counts?.total ?? 0),
    ok: Number(counts?.ok ?? 0),
    has_pinterest: Number(counts?.has_pinterest ?? 0),
    no_pinterest: Number(counts?.no_pinterest ?? 0),
    unknown: Number(counts?.unknown ?? 0),
    rows,
  };
}
