import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import type { PinterestOverview, PinterestRow } from "../pinterest/store.ts";
import type { PinScanOverview, PinScanRow } from "../pinscan/store.ts";
import { emptyRejectCounts, type RejectKind } from "../sites/kinds.ts";
import {
  aiRelatedCount,
  getSiteRule,
  listSiteRules,
  rejectKindCounts,
  type SiteListOptions,
  type SiteListResult,
  type SitesOverview,
} from "../sites/store.ts";

export interface Stats {
  pages: number;
  audits: number;
  tools: number;
  ai_related: number;
  rejects: Record<RejectKind, number>;
}

function count(db: Database, table: string): number {
  try {
    const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | null;
    return row?.n ?? 0;
  } catch {
    return 0; // 表还没建
  }
}

function countTools(db: Database): number {
  try {
    const row = db.query("SELECT COUNT(DISTINCT url) AS n FROM audits WHERE verdict = '1'").get() as { n: number } | null;
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

/** 只读统计 data/sea.db 里的 pages / audits 行数 / 工具站数（verdict=1 的去重域名数）/ 非工具站分类计数。 */
export function readStats(dbFile: string): Stats {
  if (!existsSync(dbFile)) return { pages: 0, audits: 0, tools: 0, ai_related: 0, rejects: emptyRejectCounts() };
  const db = new Database(dbFile, { readonly: true });
  try {
    return {
      pages: count(db, "pages"),
      audits: count(db, "audits"),
      tools: countTools(db),
      ai_related: aiRelatedCount(db),
      rejects: rejectKindCounts(db),
    };
  } finally {
    db.close();
  }
}

const EMPTY_PINTEREST: PinterestOverview = { total: 0, ok: 0, has_pin: 0, recent_3m: 0, unknown: 0, rows: [] };

/** 只读面板的 pinterest_checks 汇总；表还没建时返回全 0。 */
export function readPinterest(dbFile: string, limit = 50): PinterestOverview {
  if (!existsSync(dbFile)) return EMPTY_PINTEREST;
  const db = new Database(dbFile, { readonly: true });
  try {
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
  } catch {
    return EMPTY_PINTEREST;
  } finally {
    db.close();
  }
}

const EMPTY_PINSCAN: PinScanOverview = {
  total: 0,
  ok: 0,
  has_pinterest: 0,
  no_pinterest: 0,
  unknown: 0,
  rows: [],
};

/** 只读面板的 pin_scans 汇总；表还没建时返回全 0。 */
export function readPinscan(dbFile: string, limit = 50): PinScanOverview {
  if (!existsSync(dbFile)) return EMPTY_PINSCAN;
  const db = new Database(dbFile, { readonly: true });
  try {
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
  } catch {
    return EMPTY_PINSCAN;
  } finally {
    db.close();
  }
}

const EMPTY_SITES: SitesOverview = { rules: [] };

/** 只读面板的站点规则汇总；库/表不存在时返回空规则列表。 */
export function readSitesOverview(dbFile: string): SitesOverview {
  if (!existsSync(dbFile)) return EMPTY_SITES;
  const db = new Database(dbFile, { readonly: true });
  try {
    return listSiteRules(db);
  } catch {
    return EMPTY_SITES;
  } finally {
    db.close();
  }
}

/** 只读面板按规则查站点；库不存在或规则不存在返回 null。 */
export function readSiteList(dbFile: string, ruleId: string, opts: SiteListOptions = {}): SiteListResult | null {
  if (!existsSync(dbFile)) return null;
  const db = new Database(dbFile, { readonly: true });
  try {
    return getSiteRule(db, ruleId, opts);
  } catch {
    return null;
  } finally {
    db.close();
  }
}
