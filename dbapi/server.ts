/**
 * dbapi —— 部署在数据库所在机器（999）上的 HTTP 访问层。
 * 让本机 auditor 扩展 / panel 能远程读写同一个 SQLite（audits / pages），
 * 而 blender 仍直接读写本地 SQLite。
 */

import { Database } from "bun:sqlite";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { dbPath, loadConfig } from "../blender/config.ts";
import {
  ensurePinterestTable,
  listPinterestTools,
  readPinterestOverview,
  savePinterestCheck,
  type PinterestCheckInput,
} from "../pinterest/store.ts";
import {
  claimPinScanPending,
  ensurePinScanTable,
  listPinScanTools,
  readPinScanOverview,
  releasePinScanLease,
  savePinScan,
  type PinScanInput,
} from "../pinscan/store.ts";
import { isRejectKind, REJECT_KIND_IDS } from "../sites/kinds.ts";
import { aiRelatedCount, getSiteRule, listSiteRules, rejectKindCounts } from "../sites/store.ts";

const TEXT_LIMIT = 1500;
const LIST_LIMIT = 20;
const DEFAULT_PROMPT_VERSION = "v1";
const DEFAULT_LEASE_TTL_MS = 5 * 60 * 1000;

export interface DbApiOptions {
  dbPath?: string;
  token?: string;
  port?: number;
  hostname?: string;
  trancoCsv?: string;
  leaseTtlMs?: number;
}

interface TrancoCache {
  file: string;
  excludeTop: number;
  mtimeMs: number;
  domains: string[];
}

let trancoCache: TrancoCache | null = null;

async function loadTrancoDomains(file: string, excludeTop: number): Promise<string[]> {
  if (!existsSync(file)) throw new Error(`tranco 文件不存在: ${file}`);
  const stat = statSync(file);
  if (trancoCache && trancoCache.file === file && trancoCache.excludeTop === excludeTop && trancoCache.mtimeMs === stat.mtimeMs) {
    return trancoCache.domains;
  }
  const domains: string[] = [];
  const rl = createInterface({ input: createReadStream(file, "utf-8"), crlfDelay: Infinity });
  for await (const line of rl) {
    const i = line.indexOf(",");
    if (i <= 0) continue;
    const rank = Number(line.slice(0, i));
    if (!Number.isFinite(rank) || rank <= excludeTop) continue;
    const domain = line.slice(i + 1).trim().toLowerCase();
    if (domain) domains.push(domain);
  }
  trancoCache = { file, excludeTop, mtimeMs: stat.mtimeMs, domains };
  return domains;
}

interface PageRow {
  url: string;
  domain: string | null;
  title: string | null;
  excerpt: string | null;
  sitename: string | null;
  author: string | null;
  pagetype: string | null;
  language: string | null;
  text: string | null;
  text_len: number | null;
  fingerprint: string | null;
  html_hash: string | null;
  tables_count: number | null;
  links_count: number | null;
  dom: string | null;
  error: string | null;
}

const PENDING_WHERE = `
  p.error IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM audits a
    WHERE a.url = p.url
      AND a.prompt_version = ?
      AND a.model = ?
      AND COALESCE(a.fingerprint, a.html_hash, '') = COALESCE(p.fingerprint, p.html_hash, '')
  )
`;

const PAGE_COLUMNS = `p.url, p.domain, p.title, p.excerpt, p.sitename, p.author, p.pagetype, p.language,
  p.text, p.text_len, p.fingerprint, p.html_hash, p.tables_count, p.links_count, p.dom, p.error`;

function targetOf(params: { domain?: unknown; url?: unknown }): { url: string; domain: string } | null {
  const raw = String(params.url ?? params.domain ?? "").trim().toLowerCase();
  if (!raw) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  const host = parsed.hostname.replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "");
  return { url: `${parsed.protocol}//${parsed.host}${path}`, domain: host };
}

function pendingCount(db: Database, promptVersion: string, model: string): number {
  const row = db
    .query(`SELECT COUNT(*) AS n FROM pages p WHERE ${PENDING_WHERE}`)
    .get(promptVersion, model) as { n: number } | null;
  return Number(row?.n ?? 0);
}

function nextPending(db: Database, promptVersion: string, model: string): PageRow | undefined {
  return (
    (db
      .query(
        `SELECT ${PAGE_COLUMNS}
         FROM pages p
         WHERE ${PENDING_WHERE}
         ORDER BY p.first_seen ASC, p.url ASC
         LIMIT 1`,
      )
      .get(promptVersion, model) as PageRow | null) ?? undefined
  );
}

function findTarget(db: Database, target: { url: string; domain: string }): PageRow | undefined {
  return (
    (db
      .query(
        `SELECT ${PAGE_COLUMNS}
         FROM pages p
         WHERE p.url = ?1 OR p.domain = ?2
         ORDER BY CASE WHEN p.url = ?1 THEN 0 ELSE 1 END, p.first_seen ASC
         LIMIT 1`,
      )
      .get(target.url, target.domain) as PageRow | null) ?? undefined
  );
}

function alreadyJudged(db: Database, page: PageRow, promptVersion: string, model: string): boolean {
  const row = db
    .query(
      `SELECT 1 AS hit FROM audits a
       WHERE a.url = ?1
         AND COALESCE(a.fingerprint, a.html_hash, '') = ?2
         AND a.prompt_version = ?3
         AND a.model = ?4
       LIMIT 1`,
    )
    .get(page.url, page.fingerprint ?? page.html_hash ?? "", promptVersion, model);
  return Boolean(row);
}

function parseDom(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const dom = JSON.parse(raw) as Record<string, unknown>;
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.slice(0, LIST_LIMIT).map(String) : []);
    return {
      input: dom.input ?? 0,
      select: dom.select ?? 0,
      textarea: dom.textarea ?? 0,
      button: dom.button ?? 0,
      form: dom.form ?? 0,
      placeholders: list(dom.placeholders),
      button_texts: list(dom.button_texts),
      tables: dom.tables ?? 0,
      links: dom.links ?? 0,
    };
  } catch {
    return null;
  }
}

function toEvidence(row: PageRow): Record<string, unknown> {
  const text = row.text ?? "";
  return {
    url: row.url,
    title: row.title,
    excerpt: row.excerpt,
    sitename: row.sitename,
    author: row.author,
    pagetype: row.pagetype,
    language: row.language,
    text: text.slice(0, TEXT_LIMIT),
    text_truncated: text.length > TEXT_LIMIT,
    text_len: row.text_len ?? text.length,
    tables_count: row.tables_count ?? 0,
    links_count: row.links_count ?? 0,
    dom: parseDom(row.dom),
  };
}

function ensureLeaseTable(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_leases (
      url            TEXT NOT NULL,
      domain         TEXT NOT NULL,
      model          TEXT NOT NULL,
      prompt_version TEXT NOT NULL,
      signature      TEXT NOT NULL,
      token          TEXT NOT NULL,
      expires_at     INTEGER NOT NULL,
      created_at     TEXT NOT NULL,
      PRIMARY KEY (url, model, prompt_version)
    );
  `);
}

function ensureAuditColumns(db: Database): void {
  try {
    const cols = db.query("PRAGMA table_info(audits)").all() as { name: string }[];
    if (cols.length === 0) return;
    if (!cols.some((c) => c.name === "reject_kind")) {
      db.exec("ALTER TABLE audits ADD COLUMN reject_kind TEXT");
    }
    if (!cols.some((c) => c.name === "ai_related")) {
      db.exec("ALTER TABLE audits ADD COLUMN ai_related INTEGER");
    }
  } catch {
    // 表还没建时忽略，后续 schema 会建带列的 audits
  }
}

function openDb(path: string): Database {
  if (!existsSync(path)) throw new Error(`dbapi: 数据库不存在 ${path}`);
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout = 5000;");
  return db;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

function resolveToken(explicit: string | undefined, dbFile: string): string {
  if (explicit !== undefined) return explicit.trim();
  const env = process.env.SEA_DBAPI_TOKEN?.trim();
  if (env) return env;
  const file = process.env.SEA_DBAPI_TOKEN_FILE?.trim() || join(dirname(dbFile), "dbapi.token");
  try {
    return readFileSync(file, "utf-8").trim();
  } catch {
    return "";
  }
}

export function startDbApiServer(opts: DbApiOptions = {}) {
  const dbFile = opts.dbPath ?? dbPath(loadConfig());
  const token = resolveToken(opts.token, dbFile);
  if (!token) throw new Error("dbapi: 缺少 token（SEA_DBAPI_TOKEN 或 dbapi.token 文件）");
  const hostname = opts.hostname ?? "0.0.0.0";
  const port = opts.port ?? Number(process.env.SEA_DBAPI_PORT ?? 8110);
  const trancoCsv = opts.trancoCsv ?? process.env.SEA_TRANCO_CSV ?? join(dirname(dbFile), "tranco_Q2ZV4.csv");
  const leaseTtlMs = opts.leaseTtlMs ?? Number(process.env.SEA_AUDIT_LEASE_TTL_MS ?? DEFAULT_LEASE_TTL_MS);
  {
    const db = openDb(dbFile);
    try {
      ensureLeaseTable(db);
      ensurePinterestTable(db);
      ensurePinScanTable(db);
      ensureAuditColumns(db);
    } finally {
      db.close();
    }
  }

  return Bun.serve({
    hostname,
    port,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      if (auth !== `Bearer ${token}`) return json({ error: "unauthorized" }, 401);

      try {
        if (req.method === "GET" && pathname === "/api/health") return json({ ok: true });

        if (req.method === "GET" && pathname === "/api/stats") {
          const db = openDb(dbFile);
          try {
            const count = (table: string): number => {
              try {
                const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | null;
                return Number(row?.n ?? 0);
              } catch {
                return 0;
              }
            };
            let tools = 0;
            try {
              const row = db.query("SELECT COUNT(DISTINCT url) AS n FROM audits WHERE verdict = '1'").get() as { n: number } | null;
              tools = Number(row?.n ?? 0);
            } catch {
              tools = 0;
            }
            return json({
              pages: count("pages"),
              audits: count("audits"),
              tools,
              ai_related: aiRelatedCount(db),
              rejects: rejectKindCounts(db),
            });
          } finally {
            db.close();
          }
        }

        if (req.method === "GET" && pathname === "/api/sites") {
          const db = openDb(dbFile);
          try {
            return json(listSiteRules(db));
          } finally {
            db.close();
          }
        }

        if (req.method === "GET" && pathname.startsWith("/api/sites/")) {
          const ruleId = decodeURIComponent(pathname.slice("/api/sites/".length));
          if (!ruleId || ruleId.includes("/")) return json({ error: "规则不存在" }, 404);
          const url = new URL(req.url);
          const limit = Number(url.searchParams.get("limit") ?? 60);
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
            return json({ error: "limit 必须是 1–200 的整数" }, 422);
          }
          const offset = Number(url.searchParams.get("offset") ?? 0);
          if (!Number.isInteger(offset) || offset < 0) {
            return json({ error: "offset 必须是非负整数" }, 422);
          }
          const date = (url.searchParams.get("date") ?? "").trim();
          if (date && !isValidDate(date)) {
            return json({ error: "date 格式应为 YYYY-MM-DD" }, 422);
          }
          const db = openDb(dbFile);
          try {
            const result = getSiteRule(db, ruleId, { date, limit, offset });
            if (!result) return json({ error: "规则不存在" }, 404);
            return json(result);
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/tranco/sample") {
          const body = (await req.json()) as { exclude_top?: unknown; count?: unknown; exclude?: unknown };
          const excludeTop = Number(body.exclude_top ?? 100000);
          if (!Number.isInteger(excludeTop) || excludeTop < 0) return json({ error: "exclude_top 必须是非负整数" }, 422);
          const count = Number(body.count ?? 10);
          if (!Number.isInteger(count) || count < 1 || count > 10000) {
            return json({ error: "count 必须是 1–10000 的整数" }, 422);
          }
          const excludeList = Array.isArray(body.exclude) ? body.exclude.map((d) => String(d).trim().toLowerCase()) : [];

          const all = await loadTrancoDomains(trancoCsv, excludeTop);
          const db = openDb(dbFile);
          let existing: string[] = [];
          try {
            const rows = db.query("SELECT domain FROM pages WHERE domain IS NOT NULL").all() as { domain: string }[];
            existing = rows.map((r) => r.domain.toLowerCase());
          } finally {
            db.close();
          }
          const blocked = new Set<string>([...existing, ...excludeList]);
          const picked: string[] = [];
          const pickedSet = new Set<string>();
          const maxAttempts = Math.min(all.length * 2, count * 100 + 1000);
          for (let attempts = 0; picked.length < count && attempts < maxAttempts; attempts += 1) {
            const d = all[Math.floor(Math.random() * all.length)];
            if (!d || blocked.has(d) || pickedSet.has(d)) continue;
            picked.push(d);
            pickedSet.add(d);
          }
          return json({ domains: picked });
        }

        if (req.method === "POST" && pathname === "/api/audit/pending") {
          const body = (await req.json()) as {
            model?: unknown;
            prompt_version?: unknown;
            count?: unknown;
          };
          const model = String(body.model ?? "").trim();
          if (!model) return json({ error: "缺少 model" }, 422);
          const promptVersion = String(body.prompt_version ?? DEFAULT_PROMPT_VERSION).trim() || DEFAULT_PROMPT_VERSION;
          const count = Number(body.count ?? 1);
          if (!Number.isInteger(count) || count < 1 || count > 10000) {
            return json({ error: "count 必须是 1–10000 的整数" }, 422);
          }

          const db = openDb(dbFile);
          try {
            const items: { domain: string; url: string; lease_token: string; expires_at: number }[] = [];
            db.exec("BEGIN IMMEDIATE");
            try {
              const now = Date.now();
              const nowIso = new Date(now).toISOString();
              db.query("DELETE FROM audit_leases WHERE expires_at <= ?").run(now);
              const rows = db
                .query(
                  `SELECT ${PAGE_COLUMNS}
                   FROM pages p
                   WHERE ${PENDING_WHERE}
                     AND NOT EXISTS (
                       SELECT 1 FROM audit_leases l
                       WHERE l.url = p.url AND l.model = ? AND l.prompt_version = ? AND l.expires_at > ?
                     )
                   ORDER BY p.first_seen ASC, p.url ASC
                   LIMIT ?`,
                )
                .all(promptVersion, model, model, promptVersion, now, count) as PageRow[];
              for (const row of rows) {
                let domain = row.domain?.toLowerCase() ?? "";
                if (!domain) {
                  try {
                    domain = new URL(row.url).hostname.replace(/^www\./, "").toLowerCase();
                  } catch {
                    domain = row.url;
                  }
                }
                const token = crypto.randomUUID();
                const expiresAt = now + leaseTtlMs;
                const signature = row.fingerprint ?? row.html_hash ?? "";
                db.query(
                  `INSERT INTO audit_leases (url, domain, model, prompt_version, signature, token, expires_at, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT(url, model, prompt_version) DO UPDATE SET
                     domain = excluded.domain,
                     signature = excluded.signature,
                     token = excluded.token,
                     expires_at = excluded.expires_at,
                     created_at = excluded.created_at`,
                ).run(row.url, domain, model, promptVersion, signature, token, expiresAt, nowIso);
                items.push({ domain, url: row.url, lease_token: token, expires_at: expiresAt });
              }
              db.exec("COMMIT");
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }

            const remaining = pendingCount(db, promptVersion, model);
            return json({
              domains: items.map((i) => i.domain),
              items,
              remaining,
            });
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/audit/release") {
          const body = (await req.json()) as {
            domain?: unknown;
            url?: unknown;
            lease_token?: unknown;
            model?: unknown;
            prompt_version?: unknown;
          };
          const token = String(body.lease_token ?? "").trim();
          const url = String(body.url ?? "").trim();
          const domain = String(body.domain ?? "").trim().toLowerCase();
          if (!token && !url && !domain) return json({ error: "需要 lease_token / url / domain 之一" }, 422);

          const db = openDb(dbFile);
          try {
            let changes = 0;
            if (token) {
              changes = db.query("DELETE FROM audit_leases WHERE token = ?").run(token).changes;
            } else if (url) {
              changes = db.query("DELETE FROM audit_leases WHERE url = ?").run(url).changes;
            } else {
              changes = db.query("DELETE FROM audit_leases WHERE domain = ?").run(domain).changes;
            }
            return json({ ok: true, released: Number(changes) });
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/audit/next") {
          const body = (await req.json()) as {
            domain?: unknown;
            url?: unknown;
            model?: unknown;
            prompt_version?: unknown;
          };
          const model = String(body.model ?? "").trim();
          if (!model) return json({ error: "缺少 model" }, 422);
          const promptVersion = String(body.prompt_version ?? DEFAULT_PROMPT_VERSION).trim() || DEFAULT_PROMPT_VERSION;
          const target = targetOf({ domain: body.domain, url: body.url });

          const db = openDb(dbFile);
          try {
            const remaining = pendingCount(db, promptVersion, model);

            if (target) {
              const page = findTarget(db, target);
              if (!page) {
                return json({
                  done: true,
                  remaining,
                  url: null,
                  reason: "not_found",
                  payload: { done: true, remaining, reason: "not_found", target: target.url, domain: target.domain },
                });
              }
              if (page.error) {
                return json({
                  done: true,
                  remaining,
                  url: page.url,
                  reason: "page_error",
                  payload: { done: true, remaining, reason: "page_error", error: page.error },
                });
              }
              if (alreadyJudged(db, page, promptVersion, model)) {
                return json({
                  done: true,
                  remaining,
                  url: page.url,
                  reason: "cached",
                  payload: { done: true, remaining, reason: "cached" },
                });
              }
              return json({
                done: false,
                remaining,
                url: page.url,
                reason: null,
                payload: { done: false, remaining, prompt_version: promptVersion, model, page: toEvidence(page) },
              });
            }

            const row = nextPending(db, promptVersion, model);
            if (!row) {
              return json({
                done: true,
                remaining,
                url: null,
                reason: "empty",
                payload: { done: true, remaining, reason: "empty", model, prompt_version: promptVersion },
              });
            }
            return json({
              done: false,
              remaining,
              url: row.url,
              reason: null,
              payload: { done: false, remaining, prompt_version: promptVersion, model, page: toEvidence(row) },
            });
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/audit/close") {
          const body = (await req.json()) as {
            url?: unknown;
            verdict?: unknown;
            confidence?: unknown;
            reason?: unknown;
            tool_kind?: unknown;
            reject_kind?: unknown;
            ai_related?: unknown;
            model?: unknown;
            prompt_version?: unknown;
          };
          const url = String(body.url ?? "").trim();
          if (!url) return json({ error: "url 不能为空" }, 422);
          const verdict = body.verdict;
          if (verdict !== "0" && verdict !== "1" && verdict !== "unknown") {
            return json({ error: "verdict 只能是 0 / 1 / unknown" }, 422);
          }
          const confidence = Number(body.confidence);
          if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
            return json({ error: "confidence 必须是 0–1 的数字" }, 422);
          }
          const reason = String(body.reason ?? "").trim();
          if (!reason) return json({ error: "reason 不能为空" }, 422);
          const toolKind = typeof body.tool_kind === "string" && body.tool_kind.trim() ? body.tool_kind.trim() : null;
          const rejectRaw = typeof body.reject_kind === "string" ? body.reject_kind.trim() : "";
          if (rejectRaw && !isRejectKind(rejectRaw)) {
            return json({ error: `reject_kind 只能是 ${REJECT_KIND_IDS.join(" / ")}` }, 422);
          }
          const rejectKind = verdict === "0" && rejectRaw ? rejectRaw : null;
          let aiRelated: number | null = null;
          if (typeof body.ai_related === "boolean") aiRelated = body.ai_related ? 1 : 0;
          else if (body.ai_related === 0 || body.ai_related === 1) aiRelated = body.ai_related;
          else if (body.ai_related === "0" || body.ai_related === "1") aiRelated = Number(body.ai_related);
          else if (body.ai_related !== undefined && body.ai_related !== null && body.ai_related !== "") {
            return json({ error: "ai_related 只能是 0/1 或布尔值" }, 422);
          }
          const model = String(body.model ?? "").trim();
          if (!model) return json({ error: "缺少 model" }, 422);
          const promptVersion = String(body.prompt_version ?? DEFAULT_PROMPT_VERSION).trim() || DEFAULT_PROMPT_VERSION;

          const db = openDb(dbFile);
          try {
            const page = db
              .query("SELECT url, fingerprint, html_hash FROM pages WHERE url = ?")
              .get(url) as { url: string; fingerprint: string | null; html_hash: string | null } | null;
            if (!page) return json({ error: `pages 里没有 url=${url}（先跑 blender 采集）` }, 422);

            const now = new Date().toISOString();
            db.exec("BEGIN IMMEDIATE");
            try {
              const existing = db
                .query(
                  `SELECT id FROM audits
                   WHERE url = ? AND COALESCE(fingerprint, html_hash, '') = ? AND prompt_version = ? AND model = ?`,
                )
                .get(url, page.fingerprint ?? page.html_hash ?? "", promptVersion, model) as { id: number } | null;

              if (existing) {
                db.query(
                  `UPDATE audits
                   SET fingerprint = ?, html_hash = ?, verdict = ?, confidence = ?, reason = ?, tool_kind = ?, reject_kind = ?, ai_related = ?, judged_at = ?
                   WHERE id = ?`,
                ).run(
                  page.fingerprint ?? null,
                  page.html_hash ?? null,
                  verdict,
                  confidence,
                  reason,
                  toolKind,
                  rejectKind,
                  aiRelated,
                  now,
                  existing.id,
                );
              } else {
                db.query(
                  `INSERT INTO audits (url, fingerprint, html_hash, prompt_version, model, verdict, confidence, reason, tool_kind, reject_kind, ai_related, judged_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                ).run(
                  url,
                  page.fingerprint ?? null,
                  page.html_hash ?? null,
                  promptVersion,
                  model,
                  verdict,
                  confidence,
                  reason,
                  toolKind,
                  rejectKind,
                  aiRelated,
                  now,
                );
              }
              db.query("DELETE FROM audit_leases WHERE url = ? AND model = ? AND prompt_version = ?").run(
                url,
                model,
                promptVersion,
              );
              db.exec("COMMIT");
            } catch (error) {
              db.exec("ROLLBACK");
              throw error;
            }

            const remaining = pendingCount(db, promptVersion, model);
            return json({
              payload: {
                ok: true,
                url,
                verdict,
                confidence,
                tool_kind: toolKind,
                reject_kind: rejectKind,
                ai_related: aiRelated === null ? null : aiRelated === 1,
                remaining,
                model,
                prompt_version: promptVersion,
              },
            });
          } finally {
            db.close();
          }
        }

        if (req.method === "GET" && pathname === "/api/pinterest/tools") {
          const url = new URL(req.url);
          const limit = Number(url.searchParams.get("limit") ?? 20);
          if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
            return json({ error: "limit 必须是 1–1000 的整数" }, 422);
          }
          const force = ["1", "true", "yes"].includes((url.searchParams.get("force") ?? "").toLowerCase());
          const db = openDb(dbFile);
          try {
            return json(listPinterestTools(db, limit, force));
          } finally {
            db.close();
          }
        }

        if (req.method === "GET" && pathname === "/api/pinterest/overview") {
          const url = new URL(req.url);
          const limit = Number(url.searchParams.get("limit") ?? 50);
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
            return json({ error: "limit 必须是 1–500 的整数" }, 422);
          }
          const db = openDb(dbFile);
          try {
            return json(readPinterestOverview(db, limit));
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/pinterest/save") {
          const body = (await req.json()) as Record<string, unknown>;
          const domain = String(body.domain ?? "").trim().toLowerCase();
          if (!domain) return json({ error: "domain 不能为空" }, 422);
          const url = String(body.url ?? "").trim();
          if (!url) return json({ error: "url 不能为空" }, 422);
          const status = body.status;
          if (status !== "ok" && status !== "unknown") return json({ error: "status 只能是 ok / unknown" }, 422);
          const hasPin = body.has_pin === null || body.has_pin === undefined ? null : Number(body.has_pin);
          const recent3m = body.recent_3m === null || body.recent_3m === undefined ? null : Number(body.recent_3m);
          if (hasPin !== null && hasPin !== 0 && hasPin !== 1) return json({ error: "has_pin 只能是 0 / 1 / null" }, 422);
          if (recent3m !== null && recent3m !== 0 && recent3m !== 1) {
            return json({ error: "recent_3m 只能是 0 / 1 / null" }, 422);
          }
          const input: PinterestCheckInput = {
            domain,
            url,
            has_pin: hasPin,
            recent_3m: recent3m,
            latest_pin_at: typeof body.latest_pin_at === "string" && body.latest_pin_at ? body.latest_pin_at : null,
            found_pins: Number.isFinite(Number(body.found_pins)) ? Number(body.found_pins) : 0,
            recent_pins: Number.isFinite(Number(body.recent_pins)) ? Number(body.recent_pins) : 0,
            account_url: typeof body.account_url === "string" && body.account_url.trim() ? body.account_url.trim() : null,
            status,
            reason: String(body.reason ?? "").trim(),
            checked_at: typeof body.checked_at === "string" && body.checked_at ? body.checked_at : new Date().toISOString(),
          };
          const db = openDb(dbFile);
          try {
            savePinterestCheck(db, input);
            return json({ ok: true });
          } finally {
            db.close();
          }
        }

        if (req.method === "GET" && pathname === "/api/pinscan/tools") {
          const url = new URL(req.url);
          const limit = Number(url.searchParams.get("limit") ?? 20);
          if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
            return json({ error: "limit 必须是 1–1000 的整数" }, 422);
          }
          const force = ["1", "true", "yes"].includes((url.searchParams.get("force") ?? "").toLowerCase());
          const db = openDb(dbFile);
          try {
            return json(listPinScanTools(db, limit, force));
          } finally {
            db.close();
          }
        }

        if (req.method === "GET" && pathname === "/api/pinscan/overview") {
          const url = new URL(req.url);
          const limit = Number(url.searchParams.get("limit") ?? 50);
          if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
            return json({ error: "limit 必须是 1–500 的整数" }, 422);
          }
          const db = openDb(dbFile);
          try {
            return json(readPinScanOverview(db, limit));
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/pinscan/pending") {
          const body = (await req.json()) as { count?: unknown };
          const count = Number(body.count ?? 1);
          if (!Number.isInteger(count) || count < 1 || count > 10000) {
            return json({ error: "count 必须是 1–10000 的整数" }, 422);
          }
          const db = openDb(dbFile);
          try {
            return json(claimPinScanPending(db, count, leaseTtlMs));
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/pinscan/release") {
          const body = (await req.json()) as { domain?: unknown; lease_token?: unknown };
          const domain = String(body.domain ?? "").trim().toLowerCase();
          const leaseToken = String(body.lease_token ?? "").trim();
          if (!domain && !leaseToken) return json({ error: "需要 domain 或 lease_token" }, 422);
          const db = openDb(dbFile);
          try {
            const released = releasePinScanLease(db, leaseToken ? { token: leaseToken } : { domain });
            return json({ ok: true, released });
          } finally {
            db.close();
          }
        }

        if (req.method === "POST" && pathname === "/api/pinscan/save") {
          const body = (await req.json()) as Record<string, unknown>;
          const domain = String(body.domain ?? "").trim().toLowerCase();
          if (!domain) return json({ error: "domain 不能为空" }, 422);
          const url = String(body.url ?? "").trim();
          if (!url) return json({ error: "url 不能为空" }, 422);
          const status = body.status;
          if (status !== "ok" && status !== "unknown") return json({ error: "status 只能是 ok / unknown" }, 422);
          const hasPinterest =
            body.has_pinterest === null || body.has_pinterest === undefined ? null : Number(body.has_pinterest);
          if (hasPinterest !== null && hasPinterest !== 0 && hasPinterest !== 1) {
            return json({ error: "has_pinterest 只能是 0 / 1 / null" }, 422);
          }
          if (status === "ok" && hasPinterest === null) {
            return json({ error: "status=ok 时 has_pinterest 必须是 0 或 1" }, 422);
          }
          if (status === "unknown" && hasPinterest !== null) {
            return json({ error: "status=unknown 时 has_pinterest 必须是 null" }, 422);
          }
          const input: PinScanInput = {
            domain,
            url,
            has_pinterest: hasPinterest,
            status,
            reason: String(body.reason ?? "").trim(),
            checked_at: typeof body.checked_at === "string" && body.checked_at ? body.checked_at : new Date().toISOString(),
          };
          const db = openDb(dbFile);
          try {
            savePinScan(db, input);
            return json({ ok: true });
          } finally {
            db.close();
          }
        }

        return json({ error: "not found" }, 404);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
    },
  });
}

if (import.meta.main) {
  const server = startDbApiServer();
  console.log(`sea dbapi: http://${server.hostname}:${server.port}/`);
}
