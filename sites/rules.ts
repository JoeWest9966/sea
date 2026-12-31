/**
 * 站点视图规则。
 *
 * 以后想多看一类站点：在 SITE_RULES 里加一条即可，页面左侧、/api/sites 都会自动出现。
 * rule.sql 必须返回这些列（不需要的列可以返回 NULL）：
 *   url, title, tool_kind, confidence, reason, judged_at, model
 * 其中 tool_kind 显示为卡片右上角标签，title/reason 显示正文，confidence/judged_at 显示底部信息。
 */
import { REJECT_KINDS } from "./kinds.ts";

export interface SiteRule {
  id: string;
  name: string;
  description: string;
  sql: string;
}

export const SITE_RULES: SiteRule[] = [
  {
    id: "tools",
    name: "工具站",
    description: "auditor 判定 verdict=1 的站点，按判定时间倒序；同一 URL 取最新一次 verdict=1 判定。",
    sql: `
      WITH ranked AS (
        SELECT a.*,
               ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
        FROM audits a
        WHERE a.verdict = '1'
      )
      SELECT r.url AS url,
             p.title AS title,
             r.tool_kind AS tool_kind,
             r.confidence AS confidence,
             r.reason AS reason,
             r.judged_at AS judged_at,
             r.model AS model
      FROM ranked r
      LEFT JOIN pages p ON p.url = r.url
      WHERE r.rn = 1
    `,
  },
  {
    id: "pinterest",
    name: "有 Pinterest",
    description: "pinscan 扫到站内有 Pinterest 痕迹的站点，按扫描时间倒序。",
    sql: `
      SELECT s.url AS url,
             NULL AS title,
             'pinterest' AS tool_kind,
             NULL AS confidence,
             s.reason AS reason,
             s.checked_at AS judged_at,
             NULL AS model
      FROM pin_scans s
      WHERE s.status = 'ok' AND s.has_pinterest = 1
    `,
  },
  {
    id: "ai",
    name: "AI 相关",
    description: "auditor 判定 ai_related=1 的站点（页面明确出现 AI/人工智能/AI 生成/AI 工具/模型/LLM 等），按判定时间倒序；同一 URL 取最新一次判定。",
    sql: `
      WITH ranked AS (
        SELECT a.*,
               ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
        FROM audits a
      )
      SELECT r.url AS url,
             p.title AS title,
             COALESCE(r.tool_kind, r.reject_kind) AS tool_kind,
             r.confidence AS confidence,
             r.reason AS reason,
             r.judged_at AS judged_at,
             r.model AS model
      FROM ranked r
      LEFT JOIN pages p ON p.url = r.url
      WHERE r.rn = 1 AND r.ai_related = 1
    `,
  },
  // 非工具站（verdict=0）按 reject_kind 细分的 6 条规则。
  ...REJECT_KINDS.map((kind): SiteRule => ({
    id: kind.id,
    name: kind.label,
    description: `auditor 判定 verdict=0 且 reject_kind=${kind.id}（${kind.label}）的站点，按判定时间倒序；同一 URL 取最新一次判定。`,
    sql: `
      WITH ranked AS (
        SELECT a.*,
               ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
        FROM audits a
      )
      SELECT r.url AS url,
             p.title AS title,
             r.reject_kind AS tool_kind,
             r.confidence AS confidence,
             r.reason AS reason,
             r.judged_at AS judged_at,
             r.model AS model
      FROM ranked r
      LEFT JOIN pages p ON p.url = r.url
      WHERE r.rn = 1 AND r.verdict = '0' AND r.reject_kind = '${kind.id}'
    `,
  })),
  // 示例（以后按这个模板加）：
  // {
  //   id: "high-confidence-tools",
  //   name: "高置信工具站",
  //   description: "置信度 >= 0.8 的工具站",
  //   sql: `SELECT url, NULL AS title, tool_kind, confidence, reason, judged_at, model
  //         FROM audits WHERE verdict = '1' AND confidence >= 0.8`,
  // },
];

/** 规则 SQL 里允许出现的字段，用于统一包装查询。 */
export const SITE_COLUMNS = ["url", "title", "tool_kind", "confidence", "reason", "judged_at", "model"] as const;
