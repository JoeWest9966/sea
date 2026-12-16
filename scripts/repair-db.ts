#!/usr/bin/env bun
/**
 * 一次性数据整改：
 * 1) pages.domain 回填为请求 URL 的 hostname（去 www.，小写），修复跨域跳转域名污染
 * 2) 作废当前模型 verdict=0/unknown 的判定 + 跨域跳转页的所有旧判定，备份到 audits_void 后删除
 * 3) 清空 audit_leases
 *
 * 用法：bun run scripts/repair-db.ts <dbPath> [--dry-run]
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
const CURRENT_MODEL = "wb2api/cn:hy4flash-free";
const CURRENT_PROMPT_VERSION = "v1";

function hostOf(url: string | null): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return "";
  }
}

const db = new Database(dbPath);
db.exec("PRAGMA busy_timeout = 10000;");

const pages = db.query("SELECT url, domain, final_url FROM pages").all() as {
  url: string;
  domain: string | null;
  final_url: string | null;
}[];

const domainFixes: { url: string; domain: string }[] = [];
const crossDomainUrls = new Set<string>();
for (const p of pages) {
  const requestedDomain = hostOf(p.url);
  if (!requestedDomain) continue;
  if ((p.domain ?? "").toLowerCase() !== requestedDomain) {
    domainFixes.push({ url: p.url, domain: requestedDomain });
  }
  const finalDomain = hostOf(p.final_url);
  if (finalDomain && finalDomain !== requestedDomain) crossDomainUrls.add(p.url);
}

const audits = db.query("SELECT id, url, model, prompt_version, verdict FROM audits").all() as {
  id: number;
  url: string;
  model: string;
  prompt_version: string;
  verdict: string;
}[];
const voidAudits = audits.filter(
  (a) =>
    crossDomainUrls.has(a.url) ||
    (a.model === CURRENT_MODEL &&
      a.prompt_version === CURRENT_PROMPT_VERSION &&
      (a.verdict === "0" || a.verdict === "unknown")),
);
const leases = (db.query("SELECT COUNT(*) AS n FROM audit_leases").get() as { n: number }).n;

console.log(
  JSON.stringify(
    {
      dbPath,
      dryRun,
      pages: pages.length,
      domainFixes: domainFixes.length,
      crossDomainPages: crossDomainUrls.size,
      auditsToVoid: voidAudits.length,
      leasesToClear: leases,
    },
    null,
    2,
  ),
);
if (dryRun) process.exit(0);

db.exec("BEGIN IMMEDIATE");
try {
  const update = db.query("UPDATE pages SET domain = ?1 WHERE url = ?2");
  for (const fix of domainFixes) update.run(fix.domain, fix.url);

  db.exec(
    "CREATE TABLE IF NOT EXISTS audits_void AS SELECT *, NULL AS voided_at FROM audits WHERE 0",
  );
  const insertVoid = db.query(
    `INSERT INTO audits_void (id, url, fingerprint, html_hash, prompt_version, model, verdict, confidence, reason, tool_kind, judged_at, voided_at)
     SELECT id, url, fingerprint, html_hash, prompt_version, model, verdict, confidence, reason, tool_kind, judged_at, ?1
     FROM audits WHERE id = ?2 AND id NOT IN (SELECT id FROM audits_void)`,
  );
  const voidedAt = new Date().toISOString();
  const delAudit = db.query("DELETE FROM audits WHERE id = ?1");
  for (const a of voidAudits) {
    insertVoid.run(voidedAt, a.id);
    delAudit.run(a.id);
  }
  db.exec("DELETE FROM audit_leases");
  db.exec("COMMIT");
} catch (err) {
  db.exec("ROLLBACK");
  throw err;
} finally {
  db.close();
}

console.log(
  JSON.stringify({
    done: true,
    domainFixed: domainFixes.length,
    voided: voidAudits.length,
    leasesCleared: leases,
    crossDomainPages: crossDomainUrls.size,
  }),
);
