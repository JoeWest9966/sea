#!/usr/bin/env bun
/**
 * 给历史判定补 ai_related（0/1）：按页面是否明确出现 AI 相关字样/内容判断。
 * 只看「同一 URL 最新一次判定」且 ai_related IS NULL 的行；有明确 AI 字样写 1，否则写 0。
 *
 * 用法：bun run scripts/backfill-ai-related.ts [dbPath] [--dry-run]
 * 默认 dbPath = SEA_DB 或 /opt/sea/data/sea.db（在 999 上执行）。
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const dbPath = args.find((a) => !a.startsWith("--")) ?? process.env.SEA_DB ?? "/opt/sea/data/sea.db";
if (!existsSync(dbPath)) {
  console.error(`db not found: ${dbPath}`);
  process.exit(1);
}

// 明确的 AI 字样；不含泛泛的「智能」。
// 英文 AI/LLM/GPT 等要求大写或词边界，避免意大利语/越南语的 "ai" 误命中；
// 中文语境里的 "ai"（如 ai绘画、ai生成）允许小写。
const AI_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9])AI(?![A-Za-z0-9])|A\.I\.|(?<![A-Za-z0-9])LLM(?![A-Za-z0-9])|(?<![A-Za-z0-9])GPT(?![A-Za-z0-9])|AIGC|ChatGPT|Midjourney|Stable Diffusion/,
  /人工智能|大模型|语言模型|生成式|机器学习|深度学习|神经网络|machine learning|deep learning|neural network/i,
  /(?<![A-Za-z])ai(?=[\u4e00-\u9fff])|(?<=[\u4e00-\u9fff])ai(?![A-Za-z])/,
  /(?<![A-Za-z])ai\s+(image|art|photo|video|voice|music|text|writer|writing|chat|chatbot|tool|tools|generator|model|assistant|prompt|content|detector|checker|humanizer|summar|translat|code|coding|avatar|girl|character|search|agent|api)\b/i,
];

const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout = 10000;");

const cols = db.query("PRAGMA table_info(audits)").all() as { name: string }[];
if (!cols.some((c) => c.name === "ai_related")) {
  if (dryRun) {
    console.log("audits 缺 ai_related 列（dry-run 不改表）");
  } else {
    db.exec("ALTER TABLE audits ADD COLUMN ai_related INTEGER");
    console.log("已给 audits 补 ai_related 列");
  }
}

type Row = {
  id: number;
  url: string;
  reason: string | null;
  title: string | null;
  excerpt: string | null;
  sitename: string | null;
  text: string | null;
  dom: string | null;
};

const rows = db
  .query(
    `WITH ranked AS (
       SELECT a.id, a.url, a.reason, a.ai_related,
              ROW_NUMBER() OVER (PARTITION BY a.url ORDER BY a.judged_at DESC, a.id DESC) AS rn
       FROM audits a
     )
     SELECT r.id, r.url, r.reason,
            p.title, p.excerpt, p.sitename, substr(p.text, 1, 100000) AS text, p.dom
     FROM ranked r
     LEFT JOIN pages p ON p.url = r.url
     WHERE r.rn = 1 AND r.ai_related IS NULL`,
  )
  .all() as Row[];

let aiYes = 0;
let aiNo = 0;
const updates: { id: number; value: number }[] = [];
const samples: string[] = [];
for (const row of rows) {
  const haystack = [row.title, row.excerpt, row.sitename, row.reason, row.dom, row.text]
    .filter((v): v is string => typeof v === "string" && v.length > 0)
    .join("\n");
  const hit = AI_PATTERNS.some((pattern) => pattern.test(haystack));
  if (hit) {
    aiYes += 1;
    if (samples.length < 10) samples.push(`${row.url} | ${(row.title ?? "").slice(0, 80)}`);
  } else {
    aiNo += 1;
  }
  updates.push({ id: row.id, value: hit ? 1 : 0 });
}

if (!dryRun && updates.length > 0) {
  const stmt = db.prepare("UPDATE audits SET ai_related = ? WHERE id = ?");
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const u of updates) stmt.run(u.value, u.id);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

console.log(
  JSON.stringify(
    {
      db: dbPath,
      dryRun,
      candidates: rows.length,
      updated: dryRun ? 0 : updates.length,
      ai_related_true: aiYes,
      ai_related_false: aiNo,
      samples,
    },
    null,
    2,
  ),
);
db.close();
