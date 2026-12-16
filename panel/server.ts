import { join } from "node:path";
import { readPinscan, readPinterest, readSiteList, readSitesOverview, readStats } from "./db.ts";
import { PAGES } from "./pages.ts";
import { dbPath, loadConfig } from "../blender/config.ts";
import { loadRemoteDb, type RemoteDb } from "../shared/remote.ts";

export const PUBLIC_DIR = join(import.meta.dir, "public");

export interface PanelOptions {
  dbFile?: string;
  port?: number;
  hostname?: string;
  schedulerUrl?: string;
  /** undefined = 读 data/remote.json；null = 强制本机库 */
  remote?: RemoteDb | null;
}

const PAGE_FILES = new Map(PAGES.map((p) => [p.path, p.file]));

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** 首页方块由 PAGES 清单生成：加页面只改 pages.ts。 */
async function renderHome(): Promise<string> {
  const template = await Bun.file(join(PUBLIC_DIR, "index.html")).text();
  const tiles = PAGES.map((p, i) => {
    const no = String(i + 1).padStart(2, "0");
    const desc = p.statKey
      ? `<span class="tile__desc" data-stat="${escapeHtml(p.statKey)}">— 条</span>`
      : `<span class="tile__desc">${escapeHtml(p.desc)}</span>`;
    return [
      `    <a class="tile" href="${escapeHtml(p.path)}">`,
      `      <span class="tile__no">${no}</span>`,
      `      <span class="tile__name">${escapeHtml(p.name)}</span>`,
      `      ${desc}`,
      `    </a>`,
    ].join("\n");
  }).join("\n");
  return template.replace("{{tiles}}", tiles).replace("{{count}}", String(PAGES.length));
}

function html(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

export function startPanel(opts: PanelOptions = {}) {
  const dbFile = opts.dbFile ?? dbPath(loadConfig());
  const hostname = opts.hostname ?? "0.0.0.0";
  const port = opts.port ?? Number(process.env.SEA_PANEL_PORT ?? 8100);
  const schedulerUrl = (opts.schedulerUrl ?? process.env.SEA_SCHEDULER_URL ?? "http://127.0.0.1:8101").replace(/\/$/, "");
  const remote = opts.remote === undefined ? loadRemoteDb() : opts.remote;

  return Bun.serve({
    hostname,
    port,
    async fetch(req) {
      const url = new URL(req.url);
      const { pathname } = url;

      if (pathname === "/") return html(await renderHome());
      if (pathname.startsWith("/api/scheduler/")) {
        const target = `${schedulerUrl}/api${pathname.slice("/api/scheduler".length)}${url.search}`;
        const method = req.method;
        const init: RequestInit = {
          method,
          headers: { "content-type": req.headers.get("content-type") ?? "application/json" },
          body: method === "GET" || method === "HEAD" ? undefined : await req.text(),
        };
        try {
          const res = await fetch(target, init);
          return new Response(res.body, {
            status: res.status,
            headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
          });
        } catch {
          return Response.json({ error: "scheduler 服务未启动" }, { status: 502 });
        }
      }
      if (pathname === "/api/stats") {
        if (!remote) return Response.json(readStats(dbFile));
        try {
          const res = await fetch(`${remote.url}/api/stats`, {
            headers: { authorization: `Bearer ${remote.token}` },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) return Response.json({ error: `远程 dbapi 返回 ${res.status}` }, { status: 502 });
          return Response.json(await res.json());
        } catch {
          return Response.json({ error: "远程 dbapi 不可用" }, { status: 502 });
        }
      }

      if (pathname === "/api/pinterest") {
        if (!remote) return Response.json(readPinterest(dbFile));
        try {
          const res = await fetch(`${remote.url}/api/pinterest/overview`, {
            headers: { authorization: `Bearer ${remote.token}` },
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) return Response.json({ error: `远程 dbapi 返回 ${res.status}` }, { status: 502 });
          return Response.json(await res.json());
        } catch {
          return Response.json({ error: "远程 dbapi 不可用" }, { status: 502 });
        }
      }

      if (pathname === "/api/pinscan") {
        if (!remote) return Response.json(readPinscan(dbFile));
        try {
          const res = await fetch(`${remote.url}/api/pinscan/overview`, {
            headers: { authorization: `Bearer ${remote.token}` },
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) return Response.json({ error: `远程 dbapi 返回 ${res.status}` }, { status: 502 });
          return Response.json(await res.json());
        } catch {
          return Response.json({ error: "远程 dbapi 不可用" }, { status: 502 });
        }
      }

      if (pathname === "/api/sites") {
        if (!remote) return Response.json(readSitesOverview(dbFile));
        try {
          const res = await fetch(`${remote.url}/api/sites`, {
            headers: { authorization: `Bearer ${remote.token}` },
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) return Response.json({ error: `远程 dbapi 返回 ${res.status}` }, { status: 502 });
          return Response.json(await res.json());
        } catch {
          return Response.json({ error: "远程 dbapi 不可用" }, { status: 502 });
        }
      }

      if (pathname.startsWith("/api/sites/")) {
        if (!remote) {
          const ruleId = decodeURIComponent(pathname.slice("/api/sites/".length));
          if (!ruleId || ruleId.includes("/")) return Response.json({ error: "规则不存在" }, { status: 404 });
          const limit = Number(url.searchParams.get("limit") ?? 60);
          if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
            return Response.json({ error: "limit 必须是 1–200 的整数" }, { status: 422 });
          }
          const offset = Number(url.searchParams.get("offset") ?? 0);
          if (!Number.isInteger(offset) || offset < 0) {
            return Response.json({ error: "offset 必须是非负整数" }, { status: 422 });
          }
          const date = (url.searchParams.get("date") ?? "").trim();
          if (date && !isValidDate(date)) {
            return Response.json({ error: "date 格式应为 YYYY-MM-DD" }, { status: 422 });
          }
          const result = readSiteList(dbFile, ruleId, { date, limit, offset });
          if (!result) return Response.json({ error: "规则不存在" }, { status: 404 });
          return Response.json(result);
        }
        try {
          const target = `${remote.url}/api${pathname.slice("/api".length)}${url.search}`;
          const res = await fetch(target, {
            headers: { authorization: `Bearer ${remote.token}` },
            signal: AbortSignal.timeout(10000),
          });
          if (!res.ok) return Response.json({ error: `远程 dbapi 返回 ${res.status}` }, { status: 502 });
          return Response.json(await res.json());
        } catch {
          return Response.json({ error: "远程 dbapi 不可用" }, { status: 502 });
        }
      }

      const file = PAGE_FILES.get(pathname);
      if (file) return html(await Bun.file(join(PUBLIC_DIR, file)).text());
      if (pathname === "/style.css") return new Response(Bun.file(join(PUBLIC_DIR, "style.css")), { headers: { "content-type": "text/css; charset=utf-8" } });
      if (pathname === "/app.js") return new Response(Bun.file(join(PUBLIC_DIR, "app.js")), { headers: { "content-type": "text/javascript; charset=utf-8" } });

      return new Response("not found", { status: 404 });
    },
  });
}

async function buildFrontend(): Promise<void> {
  const result = await Bun.build({ entrypoints: [join(PUBLIC_DIR, "app.ts")], outdir: PUBLIC_DIR, naming: "app.js" });
  if (!result.success) {
    for (const log of result.logs) console.error(log);
    process.exit(1);
  }
}

if (import.meta.main) {
  await buildFrontend();
  const server = startPanel();
  console.log(`sea panel: http://${server.hostname}:${server.port}/`);
}
