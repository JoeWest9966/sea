import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readPinscan, readPinterest, readStats } from "../panel/db.ts";
import { startPanel } from "../panel/server.ts";
import { PAGES } from "../panel/pages.ts";
import { chooseGrid } from "../panel/public/grid.ts";

function tempDb(pages: number, audits: number, tools = 0): { file: string; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "sea-panel-"));
  const file = join(dir, "sea.db");
  const db = new Database(file, { create: true });
  db.exec("CREATE TABLE pages (url TEXT PRIMARY KEY); CREATE TABLE audits (id INTEGER PRIMARY KEY, url TEXT, verdict TEXT);");
  for (let i = 0; i < pages; i++) db.query("INSERT INTO pages (url) VALUES (?)").run(`https://p${i}.com`);
  for (let i = 0; i < audits; i++) {
    db.query("INSERT INTO audits (id, url, verdict) VALUES (?, ?, ?)").run(
      i + 1,
      `https://a${i}.com`,
      i < tools ? "1" : "0",
    );
  }
  db.close();
  return { file, dir };
}

test("panel：readStats 数 pages / audits 行数 / 工具站数", () => {
  const { file, dir } = tempDb(3, 2, 1);
  try {
    expect(readStats(file)).toEqual({
      pages: 3,
      audits: 2,
      tools: 1,
      ai_related: 0,
      rejects: { content: 0, ecommerce_saas: 0, directory: 0, company: 0, login_saas: 0, other: 0 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：缺库或缺表返回 0", () => {
  expect(readStats("/tmp/sea-panel-no-such.db")).toEqual({
    pages: 0,
    audits: 0,
    tools: 0,
    ai_related: 0,
    rejects: { content: 0, ecommerce_saas: 0, directory: 0, company: 0, login_saas: 0, other: 0 },
  });
});

test("panel：首页方块按 PAGES 清单自动生成", async () => {
  const { file, dir } = tempDb(0, 0);
  const server = startPanel({ dbFile: file, port: 0, hostname: "127.0.0.1", remote: null });
  try {
    const base = `http://${server.hostname}:${server.port}`;
    const home = await (await fetch(`${base}/`)).text();
    expect(home).toContain(`${PAGES.length} 个页面`);
    for (const p of PAGES) expect(home).toContain(`href="${p.path}"`);
    expect(home).toContain("data-stat=\"pages\"");
    expect(home).toContain("data-stat=\"audits\"");
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：格子列行自动排布（每块尽量方）", () => {
  expect(chooseGrid(2, 1600, 800)?.cols).toBe(2);
  expect(chooseGrid(2, 800, 1200)?.cols).toBe(1);
  expect(chooseGrid(4, 1600, 800)?.cols).toBe(2);
  expect(chooseGrid(0, 100, 100)).toBeNull();
});

test("panel：scheduler 页面 + 代理 /api/scheduler", async () => {
  const fake = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/status") return Response.json({ concurrency: 2, counts: { queued: 0, running: 0, done: 0, failed: 0 }, running: 0, active: false, jobs: [] });
      return new Response("nope", { status: 404 });
    },
  });
  const { file, dir } = tempDb(0, 0);
  const server = startPanel({ dbFile: file, port: 0, hostname: "127.0.0.1", schedulerUrl: `http://127.0.0.1:${fake.port}`, remote: null });
  try {
    const base = `http://${server.hostname}:${server.port}`;
    const page = await fetch(`${base}/scheduler`);
    expect(page.status).toBe(200);
    const schedHtml = await page.text();
    expect(schedHtml).toContain('data-page="scheduler"');
    expect(schedHtml).toContain('start-pinscan');
    expect(schedHtml).toContain('pinscan-concurrency');
    const proxied = await fetch(`${base}/api/scheduler/status`);
    expect(proxied.status).toBe(200);
    expect(((await proxied.json()) as { concurrency: number }).concurrency).toBe(2);
  } finally {
    server.stop(true);
    fake.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：pinterest 页面 + 汇总", async () => {
  const { file, dir } = tempDb(0, 0);
  const db = new Database(file);
  db.exec(`CREATE TABLE pinterest_checks (
    domain TEXT PRIMARY KEY, url TEXT NOT NULL, has_pin INTEGER, recent_3m INTEGER,
    latest_pin_at TEXT, found_pins INTEGER NOT NULL DEFAULT 0, recent_pins INTEGER NOT NULL DEFAULT 0,
    account_url TEXT, status TEXT NOT NULL, reason TEXT, checked_at TEXT NOT NULL
  );`);
  db.query(
    "INSERT INTO pinterest_checks (domain, url, has_pin, recent_3m, latest_pin_at, found_pins, recent_pins, account_url, status, reason, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("marymaxim.com", "https://marymaxim.com", 1, 1, "2026-12-07T10:00:00.000Z", 1, 1, "https://www.pinterest.com/craftlover/", "ok", "ok", "2026-12-16T00:00:00.000Z");
  db.close();
  const server = startPanel({ dbFile: file, port: 0, hostname: "127.0.0.1", remote: null });
  try {
    expect(readPinterest(file).has_pin).toBe(1);
    const base = `http://${server.hostname}:${server.port}`;
    const page = await fetch(`${base}/pinterest`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('data-page="pinterest"');
    const data = (await (await fetch(`${base}/api/pinterest`)).json()) as { has_pin: number; recent_3m: number; rows: { domain: string }[] };
    expect(data.has_pin).toBe(1);
    expect(data.recent_3m).toBe(1);
    expect(data.rows[0]?.domain).toBe("marymaxim.com");
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：两页 HTML + /api/stats", async () => {
  const { file, dir } = tempDb(5, 1);
  const server = startPanel({ dbFile: file, port: 0, hostname: "127.0.0.1", remote: null });
  try {
    const base = `http://${server.hostname}:${server.port}`;
    expect(readPinterest(file).total).toBe(0);
    const blender = await fetch(`${base}/blender`);
    expect(blender.status).toBe(200);
    expect(await blender.text()).toContain('data-page="blender"');
    const auditor = await fetch(`${base}/auditor`);
    expect(auditor.status).toBe(200);
    const auditorHtml = await auditor.text();
    expect(auditorHtml).toContain('data-page="auditor"');
    expect(auditorHtml).toContain('id="tool-count"');
    expect(auditorHtml).toContain('data-reject="content"');
    expect(auditorHtml).toContain('id="ai-count"');
    expect(await (await fetch(`${base}/api/stats`)).json()).toEqual({
      pages: 5,
      audits: 1,
      tools: 0,
      ai_related: 0,
      rejects: { content: 0, ecommerce_saas: 0, directory: 0, company: 0, login_saas: 0, other: 0 },
    });
    expect((await fetch(`${base}/`)).status).toBe(200);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：pinscan 页面 + 汇总", async () => {
  const { file, dir } = tempDb(0, 0);
  const db = new Database(file);
  db.exec(`CREATE TABLE pin_scans (
    domain TEXT PRIMARY KEY, url TEXT NOT NULL, has_pinterest INTEGER, status TEXT NOT NULL,
    reason TEXT, checked_at TEXT NOT NULL
  );`);
  db.query(
    "INSERT INTO pin_scans (domain, url, has_pinterest, status, reason, checked_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("marymaxim.com", "https://marymaxim.com", 1, "ok", "发现 Pinterest 相关线索", "2026-12-16T00:00:00.000Z");
  db.query(
    "INSERT INTO pin_scans (domain, url, has_pinterest, status, reason, checked_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("clean.com", "https://clean.com", 0, "ok", "未发现 Pinterest 相关线索", "2026-12-16T00:00:00.000Z");
  db.close();
  const server = startPanel({ dbFile: file, port: 0, hostname: "127.0.0.1", remote: null });
  try {
    expect(readPinscan(file).has_pinterest).toBe(1);
    expect(readPinscan(file).no_pinterest).toBe(1);
    const base = `http://${server.hostname}:${server.port}`;
    const page = await fetch(`${base}/pinscan`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('data-page="pinscan"');
    const data = (await (await fetch(`${base}/api/pinscan`)).json()) as {
      total: number;
      has_pinterest: number;
      no_pinterest: number;
      rows: { domain: string }[];
    };
    expect(data.total).toBe(2);
    expect(data.has_pinterest).toBe(1);
    expect(data.no_pinterest).toBe(1);
    expect(data.rows.length).toBe(2);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：sites 页面 + 规则标签 + 日期筛选", async () => {
  const { file, dir } = tempDb(0, 0);
  const db = new Database(file);
  db.exec(`DROP TABLE audits;`);
  db.exec(`DROP TABLE pages;
    CREATE TABLE pages (url TEXT PRIMARY KEY, title TEXT, domain TEXT);`);
  db.exec(`CREATE TABLE audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT NOT NULL, fingerprint TEXT, html_hash TEXT,
    prompt_version TEXT NOT NULL, model TEXT NOT NULL, verdict TEXT NOT NULL,
    confidence REAL, reason TEXT, tool_kind TEXT, reject_kind TEXT, ai_related INTEGER, judged_at TEXT NOT NULL
  );`);
  db.exec(`CREATE TABLE pin_scans (
    domain TEXT PRIMARY KEY, url TEXT NOT NULL, has_pinterest INTEGER, status TEXT NOT NULL,
    reason TEXT, checked_at TEXT NOT NULL
  );`);
  db.query(
    `INSERT INTO pages (url, title, domain) VALUES (?, ?, ?)`,
  ).run("https://www.bakery-calc.com", "Bakery Calculator", "www.bakery-calc.com");
  db.query(
    `INSERT INTO audits (url, prompt_version, model, verdict, confidence, reason, tool_kind, judged_at)
     VALUES (?, 'v1', 'm1', '1', 0.91, '烘焙换算工具', 'converter', '2026-12-16T10:00:00.000Z')`,
  ).run("https://www.bakery-calc.com");
  db.query(
    `INSERT INTO audits (url, prompt_version, model, verdict, confidence, reason, tool_kind, judged_at)
     VALUES (?, 'v1', 'm1', '1', 0.95, '重复判定应去重', 'converter', '2026-12-16T11:00:00.000Z')`,
  ).run("https://www.bakery-calc.com");
  db.query(
    `INSERT INTO audits (url, prompt_version, model, verdict, confidence, reason, tool_kind, ai_related, judged_at)
     VALUES (?, 'v1', 'm1', '1', 0.7, 'JSON 格式化工具', 'formatter', 1, '2026-12-15T09:00:00.000Z')`,
  ).run("https://json-tool.io");
  db.query(
    `INSERT INTO audits (url, prompt_version, model, verdict, confidence, reason, tool_kind, reject_kind, judged_at)
     VALUES (?, 'v1', 'm1', '0', 0.9, '文章内容站', NULL, 'content', '2026-12-16T12:00:00.000Z')`,
  ).run("https://blog.example.com");
  db.query(
    `INSERT INTO pin_scans (domain, url, has_pinterest, status, reason, checked_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("marymaxim.com", "https://marymaxim.com", 1, "ok", "发现 Pinterest 线索", "2026-12-14T00:00:00.000Z");
  db.query(
    `INSERT INTO pin_scans (domain, url, has_pinterest, status, reason, checked_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run("clean.com", "https://clean.com", 0, "ok", "无 Pinterest", "2026-12-14T00:00:00.000Z");
  db.close();

  const server = startPanel({ dbFile: file, port: 0, hostname: "127.0.0.1", remote: null });
  try {
    const base = `http://${server.hostname}:${server.port}`;
    const page = await fetch(`${base}/sites`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('data-page="sites"');
    expect(html).toContain('id="site-dates"');
    expect(html).not.toContain('id="site-search"');

    const overview = (await (await fetch(`${base}/api/sites`)).json()) as {
      rules: { id: string; name: string; count: number }[];
    };
    expect(overview.rules.map((r) => [r.id, r.count])).toEqual([
      ["tools", 2],
      ["pinterest", 1],
      ["ai", 1],
      ["content", 1],
      ["ecommerce_saas", 0],
      ["directory", 0],
      ["company", 0],
      ["login_saas", 0],
      ["other", 0],
    ]);

    const all = (await (await fetch(`${base}/api/sites/tools`)).json()) as {
      total: number;
      matched: number;
      dates: { date: string; count: number }[];
      items: { url: string; domain: string; reason: string | null }[];
    };
    expect(all.total).toBe(2);
    expect(all.matched).toBe(2);
    expect(all.dates).toEqual([
      { date: "2026-12-16", count: 1 },
      { date: "2026-12-15", count: 1 },
    ]);
    expect(all.items[0]?.domain).toBe("bakery-calc.com");
    expect(all.items[0]?.reason).toBe("重复判定应去重");
    expect(all.items[1]?.url).toBe("https://json-tool.io");

    const filtered = (await (await fetch(`${base}/api/sites/tools?date=2026-12-15`)).json()) as {
      matched: number;
      dates: unknown[];
      items: { domain: string }[];
    };
    expect(filtered.matched).toBe(1);
    expect(filtered.items[0]?.domain).toBe("json-tool.io");
    expect(filtered.dates.length).toBe(2);

    const pin = (await (await fetch(`${base}/api/sites/pinterest`)).json()) as {
      total: number;
      items: { domain: string; url: string }[];
    };
    expect(pin.total).toBe(1);
    expect(pin.items[0]?.domain).toBe("marymaxim.com");

    const ai = (await (await fetch(`${base}/api/sites/ai`)).json()) as {
      total: number;
      items: { domain: string; tool_kind: string | null }[];
    };
    expect(ai.total).toBe(1);
    expect(ai.items[0]?.domain).toBe("json-tool.io");
    expect(ai.items[0]?.tool_kind).toBe("formatter");

    const content = (await (await fetch(`${base}/api/sites/content`)).json()) as {
      total: number;
      items: { domain: string; tool_kind: string | null }[];
    };
    expect(content.total).toBe(1);
    expect(content.items[0]?.domain).toBe("blog.example.com");
    expect(content.items[0]?.tool_kind).toBe("content");

    const paged = (await (await fetch(`${base}/api/sites/tools?limit=1&offset=1`)).json()) as {
      items: { domain: string }[];
    };
    expect(paged.items.length).toBe(1);
    expect(paged.items[0]?.domain).toBe("json-tool.io");

    expect((await fetch(`${base}/api/sites/nope`)).status).toBe(404);
    expect((await fetch(`${base}/api/sites/tools?date=2026-13-99`)).status).toBe(422);
    expect((await fetch(`${base}/api/sites/tools?limit=0`)).status).toBe(422);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
