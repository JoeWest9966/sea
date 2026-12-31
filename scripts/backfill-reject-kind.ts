#!/usr/bin/env bun
/**
 * 给历史 verdict=0 的最新判定按 reason 关键词规则补 reject_kind。
 * 只处理「同一 URL 最新一次判定为 verdict=0 且 reject_kind IS NULL」的行；
 * 规则命中的写入 reject_kind，未命中的留空（供后续模型补标）。
 *
 * 用法：bun run scripts/backfill-reject-kind.ts [dbPath] [--dry-run]
 * 默认 dbPath = SEA_DB 或 /opt/sea/data/sea.db（在 999 上执行）。
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { emptyRejectCounts, type RejectKind } from "../sites/kinds.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dbPath = args.find((a) => !a.startsWith("--")) ?? process.env.SEA_DB ?? "/opt/sea/data/sea.db";
if (!existsSync(dbPath)) {
  console.error(`db not found: ${dbPath}`);
  process.exit(1);
}

// 顺序即优先级：directory > login_saas > ecommerce_saas > company > content > other
const RULES: { kind: RejectKind; pattern: RegExp }[] = [
  {
    kind: "directory",
    pattern: /目录|聚合|导航|大全|合集|工具集|索引|列表页|资源站|directory|aggregat|portal|list of|link directory/i,
  },
  {
    kind: "login_saas",
    pattern:
      /登录后|需登录|需要登录|注册后|需注册|登录才|sign.?in|log.?in|dashboard|account required|requires? (an? )?account|login required|付费墙|paywall|subscription|saas/i,
  },
  {
    kind: "ecommerce_saas",
    pattern:
      /电商|购物|商城|shop|store|e-?commerce|产品官网|产品落地页|官网|卖|购买|cart|checkout|pricing|软件产品|app 下载|扩展|插件|extension|app store|google play|下载 ?app|推广落地页|landing page|marketing|博彩|赌场|投注|推广页|下载页|产品页/i,
  },
  {
    kind: "company",
    pattern:
      /公司|企业|医院|机构|政务|政府|官网|主页|about us|company|corporate|institution|official site|brand|诊所|中介|房地产|学校|大学|协会|基金|fund|宣传网站|官方网站/i,
  },
  {
    kind: "content",
    pattern:
      /内容站|文章|资讯|博客|新闻|教程|指南|百科|问答|论坛|社区|杂志|小说|影视|视频|直播|游戏|blog|news|article|magazine|wiki|forum|tutorial|guide|content|门户|文档|docs|知识|信息站|信息页|散文|名言|纪录片|影视资源|视频网站|阅读/i,
  },
  {
    kind: "other",
    pattern:
      /停放|待售|过期|占位|404|not found|错误页|未发布|出售|for sale|expired|parked|默认|站点创建成功|主机商|hosting|plesk|cpanel|nginx|apache|welcome|index of|无任何|无法访问|空白|出售页/i,
  },
];

function classify(reason: string): RejectKind | null {
  for (const rule of RULES) {
    if (rule.pattern.test(reason)) return rule.kind;
  }
  return null;
}

const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout = 10000;");

const cols = db.query("PRAGMA table_info(audits)").all() as { name: string }[];
if (!cols.some((c) => c.name === "reject_kind")) {
  if (dryRun) {
    console.log("audits 缺 reject_kind 列（dry-run 不改表）");
  } else {
    db.exec("ALTER TABLE audits ADD COLUMN reject_kind TEXT");
    console.log("已给 audits 补 reject_kind 列");
  }
}

type Row = { id: number; url: string; reason: string | null };

const rows = db
  .query(
    `WITH ranked AS (
       SELECT a.id, a.url, a.reason, a.verdict, a.reject_kind,
              ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
       FROM audits a
     )
     SELECT id, url, reason FROM ranked
     WHERE rn = 1 AND verdict = '0' AND reject_kind IS NULL`,
  )
  .all() as Row[];

const counts = emptyRejectCounts();
const updates: { id: number; kind: RejectKind }[] = [];
for (const row of rows) {
  const kind = classify(row.reason ?? "");
  if (!kind) continue;
  counts[kind] += 1;
  updates.push({ id: row.id, kind });
}

if (!dryRun && updates.length > 0) {
  const stmt = db.prepare("UPDATE audits SET reject_kind = ? WHERE id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const u of updates) stmt.run(u.kind, u.id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

const unmatched = rows.length - updates.length;
console.log(
  JSON.stringify(
    {
      db: dbPath,
      dryRun,
      candidates: rows.length,
      updated: dryRun ? 0 : updates.length,
      matched: updates.length,
      unmatched,
      byKind: counts,
    },
    null,
    2,
  ),
);
db.close();
