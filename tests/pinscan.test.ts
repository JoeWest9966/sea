import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claimPinScanPending,
  listPinScanTools,
  releasePinScanLease,
  openDb,
  readPinScanOverview,
  savePinScan,
  scanMany,
  scanOne,
} from "../pinscan/index.ts";

let server: ReturnType<typeof Bun.serve>;
let base = "";
let tmp = "";

const HTML_HEAD = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tool</title>`;
const HTML_END = `</head><body><h1>Tool</h1></body></html>`;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/meta") {
        return new Response(`${HTML_HEAD}<meta name="p:domain_verify" content="abc123"/></head><body>tool</body></html>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (path === "/link") {
        return new Response(
          `${HTML_HEAD}</head><body><a href="https://www.pinterest.com/marymaxim/">Follow us on Pinterest</a></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (path === "/embed") {
        return new Response(
          `${HTML_HEAD}</head><body><a data-pin-do="embedPin" href="https://www.pinterest.com/pin/123/">Pin</a><script src="https://assets.pinterest.com/js/pinit.js"></script></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (path === "/pixel") {
        return new Response(
          `${HTML_HEAD}<script>pintrk('load', 'abc');</script></head><body>tool</body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (path === "/clean") {
        return new Response(
          `${HTML_HEAD}</head><body><p>This tool is not related to Pinterest. We just mention the word.</p><a href="https://example.com">home</a></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      if (path === "/403") return new Response("Forbidden", { status: 403 });
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  tmp = mkdtempSync(join(tmpdir(), "sea-pinscan-"));
});

afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

describe("pinscan", () => {
  test("识别 meta 验证 / 外链 / 嵌入 / pixel，普通文本提到不算", async () => {
    const dbFile = join(tmp, "scan.db");
    const results = await scanMany(
      [`${base}/meta`, `${base}/link`, `${base}/embed`, `${base}/pixel`, `${base}/clean`],
      { dbPath: dbFile, timeoutSec: 10 },
    );
    expect(results.length).toBe(5);
    expect(results.map((r) => r.status)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(results.map((r) => r.has_pinterest)).toEqual([1, 1, 1, 1, 0]);
    expect(results.every((r) => r.stored)).toBe(true);

    const db = openDb(dbFile);
    try {
      const overview = readPinScanOverview(db);
      // 同一个本地 IP 是同一个 domain，按 domain 主键只保留最新一条（clean -> 0）
      expect(overview.total).toBe(1);
      expect(overview.has_pinterest).toBe(0);
      expect(overview.no_pinterest).toBe(1);
    } finally {
      db.close();
    }
  });

  test("403 记 unknown，不记 0", async () => {
    const dbFile = join(tmp, "err.db");
    const r = await scanOne(`${base}/403`, { dbPath: dbFile, timeoutSec: 10 });
    expect(r.status).toBe("unknown");
    expect(r.has_pinterest).toBeNull();
    expect(r.reason).toContain("403");
    const db = openDb(dbFile);
    try {
      const ov = readPinScanOverview(db);
      expect(ov.total).toBe(1);
      expect(ov.unknown).toBe(1);
      expect(ov.ok).toBe(0);
      expect(ov.has_pinterest).toBe(0);
      expect(ov.no_pinterest).toBe(0);
      expect(ov.rows[0]?.status).toBe("unknown");
    } finally {
      db.close();
    }
  });

  test("工具站队列：跳过已扫过的，force 包含全部", () => {
    const dbFile = join(tmp, "queue.db");
    const db = openDb(dbFile);
    try {
      db.exec(`CREATE TABLE audits (id INTEGER PRIMARY KEY AUTOINCREMENT, url TEXT, verdict TEXT, judged_at TEXT);`);
      db.exec(`INSERT INTO audits (url, verdict, judged_at) VALUES ('https://a.com','1','2026-01-01'), ('https://b.com','1','2026-01-01'), ('https://c.com','1','2026-01-01')`);
      savePinScan(db, {
        domain: "a.com",
        url: "https://a.com",
        has_pinterest: 1,
        status: "ok",
        reason: "发现 Pinterest 相关线索",
        checked_at: "2026-01-02T00:00:00.000Z",
      });
      savePinScan(db, {
        domain: "b.com",
        url: "https://b.com",
        has_pinterest: null,
        status: "unknown",
        reason: "抓取失败",
        checked_at: "2026-01-02T00:00:00.000Z",
      });
      const first = listPinScanTools(db, 10, false);
      expect(first.tools.map((t) => t.domain).sort()).toEqual(["c.com"]);
      const forced = listPinScanTools(db, 10, true);
      expect(forced.tools.map((t) => t.domain).sort()).toEqual(["a.com", "b.com", "c.com"]);
      const ov = readPinScanOverview(db);
      expect(ov.total).toBe(2);
      expect(ov.has_pinterest).toBe(1);
      expect(ov.unknown).toBe(1);
      // 待预筛队列：只领取还没扫过的 c.com；租约占用后再次领取为空；释放后可再领
      const claim1 = claimPinScanPending(db, 10, 60000);
      expect(claim1.domains).toEqual(["c.com"]);
      const claim2 = claimPinScanPending(db, 10, 60000);
      expect(claim2.domains).toEqual([]);
      expect(releasePinScanLease(db, { domain: "c.com" })).toBe(1);
      const claim3 = claimPinScanPending(db, 10, 60000);
      expect(claim3.domains).toEqual(["c.com"]);
    } finally {
      db.close();
    }
  });
});
