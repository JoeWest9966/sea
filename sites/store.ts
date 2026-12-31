import { Database } from "bun:sqlite";
import { emptyRejectCounts, isRejectKind, type RejectKind } from "./kinds.ts";
import { SITE_COLUMNS, SITE_RULES } from "./rules.ts";

export interface SiteItem {
  url: string;
  domain: string;
  title: string | null;
  tool_kind: string | null;
  confidence: number | null;
  reason: string | null;
  judged_at: string | null;
  model: string | null;
}

export interface SiteRuleSummary {
  id: string;
  name: string;
  description: string;
  count: number;
}

export interface SitesOverview {
  rules: SiteRuleSummary[];
}

export interface SiteDateCount {
  date: string;
  count: number;
}

export interface SiteListResult {
  rule: { id: string; name: string; description: string };
  total: number;
  matched: number;
  date: string | null;
  dates: SiteDateCount[];
  offset: number;
  limit: number;
  items: SiteItem[];
}

export interface SiteListOptions {
  date?: string;
  limit?: number;
  offset?: number;
}

function domainOf(url: string): string {
  try {
    const host = new URL(url).hostname;
    return host.replace(/^www\./, "") || url;
  } catch {
    return url.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }
}

function safeCount(db: Database, sql: string): number {
  try {
    const row = db.query(sql).get() as { n: number } | null;
    return Number(row?.n ?? 0);
  } catch {
    return 0; // 表还没建 / 规则字段缺失
  }
}

function selectedColumns(alias = "t"): string {
  return SITE_COLUMNS.map((c) => `${alias}.${c} AS ${c}`).join(", ");
}

function toItem(raw: Record<string, unknown>): SiteItem {
  const url = String(raw.url ?? "");
  const num = raw.confidence === null || raw.confidence === undefined ? null : Number(raw.confidence);
  return {
    url,
    domain: domainOf(url),
    title: typeof raw.title === "string" ? raw.title : null,
    tool_kind: typeof raw.tool_kind === "string" ? raw.tool_kind : null,
    confidence: num !== null && Number.isFinite(num) ? num : null,
    reason: typeof raw.reason === "string" ? raw.reason : null,
    judged_at: typeof raw.judged_at === "string" ? raw.judged_at : null,
    model: typeof raw.model === "string" ? raw.model : null,
  };
}

/** 按「同一 URL 最新一次判定」统计 verdict=0 的 reject_kind 分布；旧库缺列时全 0。 */
export function rejectKindCounts(db: Database): Record<RejectKind, number> {
  const counts = emptyRejectCounts();
  try {
    const rows = db
      .query(
        `WITH ranked AS (
           SELECT a.reject_kind AS reject_kind,
                  ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
           FROM audits a
           WHERE a.verdict = '0'
         )
         SELECT reject_kind, COUNT(*) AS n FROM ranked WHERE rn = 1 GROUP BY reject_kind`,
      )
      .all() as { reject_kind: string | null; n: number }[];
    for (const row of rows) {
      if (isRejectKind(row.reject_kind)) counts[row.reject_kind] = Number(row.n ?? 0);
    }
  } catch {
    // 旧库没有 reject_kind 列：按全 0 返回
  }
  return counts;
}

/** 按「同一 URL 最新一次判定」统计 ai_related=1 的站点数；旧库缺列时返回 0。 */
export function aiRelatedCount(db: Database): number {
  try {
    const row = db
      .query(
        `WITH ranked AS (
           SELECT a.ai_related AS ai_related,
                  ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
           FROM audits a
         )
         SELECT COUNT(*) AS n FROM ranked WHERE rn = 1 AND ai_related = 1`,
      )
      .get() as { n: number } | null;
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}

/** 返回所有规则及各自条数；表/字段缺失时按 0 处理。 */
export function listSiteRules(db: Database): SitesOverview {
  const rules: SiteRuleSummary[] = SITE_RULES.map((rule) => ({
    id: rule.id,
    name: rule.name,
    description: rule.description,
    count: safeCount(db, `SELECT COUNT(*) AS n FROM (${rule.sql})`),
  }));
  return { rules };
}

/** 查询某条规则下的站点，支持关键词过滤与分页；规则不存在返回 null。 */
export function getSiteRule(db: Database, ruleId: string, opts: SiteListOptions = {}): SiteListResult | null {
  const rule = SITE_RULES.find((r) => r.id === ruleId);
  if (!rule) return null;

  const limitRaw = Number(opts.limit ?? 60);
  const offsetRaw = Number(opts.offset ?? 0);
  const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 60;
  const offset = Number.isInteger(offsetRaw) && offsetRaw > 0 ? offsetRaw : 0;
  const base = `FROM (${rule.sql}) AS t`;
  const total = safeCount(db, `SELECT COUNT(*) AS n ${base}`);

  let dates: SiteDateCount[] = [];
  try {
    const dateRows = db
      .query(
        `SELECT substr(t.judged_at, 1, 10) AS date, COUNT(*) AS n
         ${base}
         WHERE t.judged_at IS NOT NULL AND t.judged_at <> ''
         GROUP BY date
         ORDER BY date DESC`,
      )
      .all() as { date: string; n: number }[];
    dates = dateRows.map((r) => ({ date: r.date, count: Number(r.n ?? 0) }));
  } catch {
    dates = [];
  }

  const date = String(opts.date ?? "").trim();
  let where = "";
  const params: string[] = [];
  if (date) {
    where = "WHERE substr(coalesce(t.judged_at, ''), 1, 10) = ?";
    params.push(date);
  }

  const matched = safeCountWithParams(db, `SELECT COUNT(*) AS n ${base} ${where}`, params);
  let rows: Record<string, unknown>[] = [];
  try {
    rows =
      (db
        .query(`SELECT ${selectedColumns("t")} ${base} ${where} ORDER BY t.judged_at DESC, t.url ASC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset) as Record<string, unknown>[]) ?? [];
  } catch {
    rows = [];
  }

  const meta = { id: rule.id, name: rule.name, description: rule.description };
  const activeDate = date || null;
  if (!rows.length && total === 0) return { rule: meta, total: 0, matched: 0, date: activeDate, dates, offset, limit, items: [] };
  return { rule: meta, total, matched, date: activeDate, dates, offset, limit, items: rows.map(toItem) };
}

function safeCountWithParams(db: Database, sql: string, params: unknown[]): number {
  try {
    const row = db.query(sql).get(...(params as string[])) as { n: number } | null;
    return Number(row?.n ?? 0);
  } catch {
    return 0;
  }
}
