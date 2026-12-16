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
    expect(readStats(file)).toEqual({ pages: 3, audits: 2, tools: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("panel：缺库或缺表返回 0", () => {
  expect(readStats("/tmp/sea-panel-no-such.db")).toEqual({ pages: 0, audits: 0, tools: 0 });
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
    expect(await page.text()).toContain('data-page="scheduler"');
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
    expect(await (await fetch(`${base}/api/stats`)).json()).toEqual({ pages: 5, audits: 1, tools: 0 });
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
