import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../blender/store.ts";
import { startDbApiServer } from "../dbapi/server.ts";

function tempDb(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), "sea-dbapi-"));
  const file = join(dir, "sea.db");
  const db = openDb(file);
  db.exec(readFileSync("auditor/schema.sql", "utf-8"));
  db.close();
  return { dir, file };
}

function addPage(file: string, row: { url: string; domain: string; fingerprint?: string; error?: string | null; title?: string }) {
  const db = new Database(file);
  db.query(
    `INSERT INTO pages (url, domain, title, text, text_len, dom, fingerprint, html_hash, error, first_seen, last_checked, fetch_count)
     VALUES (?, ?, ?, 'hello text', 10, '{"input":1,"button":2,"placeholders":["x"]}', ?, 'hash1', ?, '2026-01-01', '2026-01-01', 1)`,
  ).run(row.url, row.domain, row.title ?? "Title", row.fingerprint ?? "fp1", row.error ?? null);
  db.close();
}

test("dbapi：鉴权 + stats + audit_next 各分支", async () => {
  const { dir, file } = tempDb();
  const csv = join(dir, "tranco.csv");
  writeFileSync(csv, "1,a.com\n2,b.com\n3,c.com\n4,d.com\n5,e.com\n");
  const server = startDbApiServer({ dbPath: file, token: "secret", port: 0, hostname: "127.0.0.1", trancoCsv: csv });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const post = (path: string, body: unknown, token = "secret") =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });

    expect((await fetch(`${base}/api/health`)).status).toBe(401);
    const health = await fetch(`${base}/api/health`, { headers: { authorization: "Bearer secret" } });
    expect(health.status).toBe(200);

    addPage(file, { url: "https://a.com", domain: "a.com", fingerprint: "fpA" });
    addPage(file, { url: "https://b.com", domain: "b.com", fingerprint: "fpB", error: "http_403" });

    const stats = (await (await fetch(`${base}/api/stats`, { headers: { authorization: "Bearer secret" } })).json()) as {
      pages: number;
      audits: number;
    };
    expect(stats).toEqual({ pages: 2, audits: 0 });

    const model = "test/model";
    const nf = (await (await post("/api/audit/next", { model, prompt_version: "v1", domain: "nope.com" })).json()) as {
      done: boolean;
      reason: string;
    };
    expect(nf.done).toBe(true);
    expect(nf.reason).toBe("not_found");

    const pe = (await (await post("/api/audit/next", { model, prompt_version: "v1", domain: "b.com" })).json()) as {
      reason: string;
    };
    expect(pe.reason).toBe("page_error");

    const next = (await (await post("/api/audit/next", { model, prompt_version: "v1", domain: "a.com" })).json()) as {
      done: boolean;
      url: string;
      payload: { page: { url: string; dom: { input: number; placeholders: string[] } } };
    };
    expect(next.done).toBe(false);
    expect(next.url).toBe("https://a.com");
    expect(next.payload.page.dom.input).toBe(1);
    expect(next.payload.page.dom.placeholders).toEqual(["x"]);

    const close = await post("/api/audit/close", {
      model,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "1",
      confidence: 0.9,
      reason: "ok",
      tool_kind: "calculator",
    });
    expect(close.status).toBe(200);
    const closed = (await close.json()) as { payload: { remaining: number; verdict: string } };
    expect(closed.payload.verdict).toBe("1");
    expect(closed.payload.remaining).toBe(0);

    const cached = (await (await post("/api/audit/next", { model, prompt_version: "v1", domain: "a.com" })).json()) as {
      done: boolean;
      remaining: number;
      url: string;
      reason: string;
      payload: unknown;
    };
    expect(cached).toEqual({ done: true, remaining: 0, url: "https://a.com", reason: "cached", payload: { done: true, remaining: 0, reason: "cached" } });

    // 换 model 重新变成待判
    const again = (await (await post("/api/audit/next", { model: "other/model", prompt_version: "v1", domain: "a.com" })).json()) as {
      done: boolean;
    };
    expect(again.done).toBe(false);

    // 同签名覆盖
    const close2 = await post("/api/audit/close", {
      model,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "0",
      confidence: 0.8,
      reason: "changed",
    });
    expect(close2.status).toBe(200);
    const db = new Database(file);
    const rows = db.query("SELECT verdict FROM audits WHERE url = 'https://a.com' AND model = ?").all(model) as { verdict: string }[];
    expect(rows).toEqual([{ verdict: "0" }]);
    db.close();

    const badVerdict = await post("/api/audit/close", {
      model,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "2",
      confidence: 0.5,
      reason: "x",
    });
    expect(badVerdict.status).toBe(422);

    // Tranco 采样：排除前 2 名（a,b），排除库里已有（a.com, b.com 已在 pages，再加 d.com 进 pages）
    addPage(file, { url: "https://d.com", domain: "d.com" });
    const sampled = (await (
      await post("/api/tranco/sample", { exclude_top: 2, count: 10, exclude: ["e.com"] })
    ).json()) as { domains: string[] };
    expect(sampled.domains).toEqual(["c.com"]);
    const badTop = await post("/api/tranco/sample", { exclude_top: -1, count: 1 });
    expect(badTop.status).toBe(422);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
