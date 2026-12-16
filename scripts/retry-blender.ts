#!/usr/bin/env bun
/**
 * 重跑 blender 错杀（可重试的 error 白名单）：分批 captureMany，按并发参数抓取。
 * 成功的页面 error 自动变 NULL，随后进入 auditor 待判。
 *
 * 用法：bun run scripts/retry-blender.ts <dbPath>
 * 环境变量：RETRY_CONCURRENCY（默认 8）、RETRY_BATCH（默认 120）
 */
import { captureMany, openDb } from "../blender/index.ts";

const dbPath = process.argv[2] ?? process.env.SEA_DB ?? "/opt/sea/data/sea.db";
const concurrency = Math.max(1, Number(process.env.RETRY_CONCURRENCY ?? 8));
const batchSize = Math.max(1, Number(process.env.RETRY_BATCH ?? 120));

const db = openDb(dbPath);
let rows: { url: string }[];
try {
  rows = db
    .query(
      `SELECT url FROM pages
       WHERE error IN ('fetch_failed', 'no_extract', 'empty_html', 'http_403')
          OR error LIKE 'http_5%'
          OR error = 'http_429'
       ORDER BY first_seen ASC, url ASC`,
    )
    .all() as { url: string }[];
} finally {
  db.close();
}

console.log(`retry-blender: urls=${rows.length} concurrency=${concurrency} batch=${batchSize}`);
let done = 0;
let ok = 0;
let failed = 0;
let thrown = 0;
for (let i = 0; i < rows.length; i += batchSize) {
  const urls = rows.slice(i, i + batchSize).map((r) => r.url);
  try {
    const results = await captureMany(urls, { concurrency, dbPath });
    for (const r of results) {
      if (r.error) failed += 1;
      else ok += 1;
    }
  } catch (err) {
    thrown += 1;
    console.error(`batch ${i} failed: ${String(err).slice(0, 300)}`);
  }
  done += urls.length;
  if (done % 480 === 0 || done >= rows.length) {
    console.log(
      JSON.stringify({
        at: new Date().toISOString(),
        done,
        total: rows.length,
        ok,
        failed,
        thrown,
      }),
    );
  }
}
console.log(JSON.stringify({ finished: true, total: rows.length, done, ok, failed, thrown }));
