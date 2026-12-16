import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { dbPath, loadConfig } from "./config.ts";
import type { PageRecord } from "./models.ts";

export interface UpsertResult {
  stored: boolean;
  changed: boolean;
  fetch_count: number;
}

// 排序字段与 PageRecord 对应；headers/dom 存 JSON
const PAGE_COLUMNS = [
  "url",
  "final_url",
  "domain",
  "http_status",
  "headers",
  "title",
  "excerpt",
  "sitename",
  "author",
  "pagetype",
  "language",
  "date",
  "text",
  "text_len",
  "tables_count",
  "links_count",
  "dom",
  "fingerprint",
  "html_hash",
  "error",
] as const;

export function openDb(path = dbPath(loadConfig())): Database {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (
      url          TEXT PRIMARY KEY,
      final_url    TEXT,
      domain       TEXT,
      http_status  INTEGER,
      headers      TEXT,
      title        TEXT,
      excerpt      TEXT,
      sitename     TEXT,
      author       TEXT,
      pagetype     TEXT,
      language     TEXT,
      date         TEXT,
      text         TEXT,
      text_len     INTEGER,
      tables_count INTEGER,
      links_count  INTEGER,
      dom          TEXT,
      fingerprint  TEXT,
      html_hash    TEXT,
      error        TEXT,
      first_seen   TEXT NOT NULL,
      last_checked TEXT NOT NULL,
      fetch_count  INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS idx_pages_domain ON pages(domain);
  `);
  return db;
}

const INSERT_SQL = `
  INSERT INTO pages (${PAGE_COLUMNS.join(", ")}, first_seen, last_checked, fetch_count)
  VALUES (${PAGE_COLUMNS.map((_, i) => `?${i + 1}`).join(", ")}, ?, ?, 1)
`;

const UPDATE_SQL = `
  UPDATE pages SET
    ${PAGE_COLUMNS.map((c, i) => `${c} = ?${i + 1}`).join(", ")},
    last_checked = ?, fetch_count = fetch_count + 1
  WHERE url = ?${PAGE_COLUMNS.length + 2}
`;

function values(rec: PageRecord): Array<string | number | null> {
  return [
    rec.requested_url,
    rec.url,
    rec.domain,
    rec.http_status,
    rec.headers ? JSON.stringify(rec.headers) : null,
    rec.title,
    rec.excerpt,
    rec.sitename,
    rec.author,
    rec.pagetype,
    rec.language,
    rec.date,
    rec.text,
    rec.text_len,
    rec.tables_count,
    rec.links_count,
    JSON.stringify(rec.dom),
    rec.fingerprint,
    rec.html_hash,
    rec.error,
  ];
}

/** 指纹/HTML 哈希没变就只更新 last_checked + fetch_count，不重写内容。 */
export function upsertPage(db: Database, rec: PageRecord): UpsertResult {
  const now = new Date().toISOString();
  const existing = db
    .query("SELECT fingerprint, html_hash, error, fetch_count FROM pages WHERE url = ?1")
    .get(rec.requested_url) as
    | { fingerprint: string | null; html_hash: string | null; error: string | null; fetch_count: number }
    | null;

  if (!existing) {
    db.query(INSERT_SQL).run(...values(rec), now, now);
    return { stored: true, changed: true, fetch_count: 1 };
  }

  // 内容签名优先用 trafilatura fingerprint（正文指纹）；指纹不可用时才退回 html_hash。
  // 很多站每次请求 HTML 都不同（nonce/动态脚本），html_hash 变化不代表内容变化。
  let sameSig: boolean;
  if (existing.error !== rec.error) {
    sameSig = false;
  } else if (existing.fingerprint && rec.fingerprint) {
    sameSig = existing.fingerprint === rec.fingerprint;
  } else {
    sameSig = existing.html_hash === rec.html_hash;
  }

  if (sameSig) {
    db.query("UPDATE pages SET last_checked = ?1, fetch_count = fetch_count + 1 WHERE url = ?2").run(
      now,
      rec.requested_url,
    );
    return { stored: true, changed: false, fetch_count: existing.fetch_count + 1 };
  }

  db.query(UPDATE_SQL).run(...values(rec), now, rec.requested_url);
  return { stored: true, changed: true, fetch_count: existing.fetch_count + 1 };
}

export function getPage(db: Database, url: string): PageRecord | null {
  const row = db.query("SELECT * FROM pages WHERE url = ?1").get(url) as Record<string, unknown> | null;
  if (!row) return null;
  const rec = {
    requested_url: row.url,
    url: row.final_url,
    domain: row.domain,
    http_status: row.http_status,
    headers: row.headers ? JSON.parse(row.headers as string) : null,
    title: row.title,
    excerpt: row.excerpt,
    sitename: row.sitename,
    author: row.author,
    pagetype: row.pagetype,
    language: row.language,
    date: row.date,
    text: row.text ?? "",
    text_len: row.text_len ?? 0,
    tables_count: row.tables_count ?? 0,
    links_count: row.links_count ?? 0,
    dom: row.dom ? JSON.parse(row.dom as string) : null,
    fingerprint: row.fingerprint,
    html_hash: row.html_hash,
    error: row.error,
  } as unknown as PageRecord;
  return rec;
}

export function pageStats(db: Database): { total: number; ok: number; failed: number } {
  const row = db
    .query(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN error IS NULL THEN 1 ELSE 0 END) AS ok,
              SUM(CASE WHEN error IS NOT NULL THEN 1 ELSE 0 END) AS failed
       FROM pages`,
    )
    .get() as { total: number; ok: number | null; failed: number | null };
  return { total: row.total, ok: row.ok ?? 0, failed: row.failed ?? 0 };
}
