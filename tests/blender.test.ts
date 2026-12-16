import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { capture, captureMany, getPage, openDb } from "../blender/index.ts";

// 测试用本地 HTTP server（127.0.0.1），关闭 trafilatura 的 SSRF 保护
process.env.SEA_SSRF_PROTECTION = "off";

const TOOL_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<title>BMI Calculator - Free Online Tool</title>
<meta name="description" content="Calculate your body mass index instantly.">
<meta property="og:type" content="website">
<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebApplication","name":"BMI Calculator"}</script>
</head><body>
<h1>BMI Calculator</h1>
<form action="/calc" method="get">
  <label>Height <input type="number" name="height" placeholder="Enter height (cm)"></label>
  <label>Weight <input type="number" name="weight" placeholder="Enter weight (kg)"></label>
  <label>Unit <select name="unit"><option>metric</option><option>imperial</option></select></label>
  <button type="submit">Calculate</button>
</form>
<table><tr><th>BMI</th><th>Category</th></tr><tr><td>18.5</td><td>Underweight</td></tr><tr><td>25</td><td>Overweight</td></tr></table>
<p>This free tool helps you understand your body mass index. Enter your height and weight, press calculate, and get your BMI category and healthy weight range immediately. The calculator uses the standard formula used by health organizations worldwide and works for both metric and imperial units.</p>
</body></html>`;

const TOOL_HTML_V2 = TOOL_HTML.replace("<h1>BMI Calculator</h1>", "<h1>BMI Calculator (Updated)</h1>");

const ARTICLE_HTML = `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<title>How I learned to cook - My Blog</title>
<meta name="description" content="A personal story about cooking.">
<meta property="og:type" content="article">
<meta name="author" content="Jane Doe">
</head><body>
<article>
<h1>How I learned to cook</h1>
<time datetime="2026-01-02">January 2, 2026</time>
<p>${"Cooking has been a long journey for me. ".repeat(20)}</p>
</article>
</body></html>`;

let server: ReturnType<typeof Bun.serve>;
let base = "";
let vary = false;
let noise = false;
let tmp = "";

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/tool.html") {
        const body = vary ? TOOL_HTML_V2 : TOOL_HTML;
        return new Response(noise ? body.replace("</body>", "<!-- dynamic nonce --></body>") : body, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (path === "/article.html") {
        return new Response(ARTICLE_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (path === "/redirect") return Response.redirect(`${base}/tool.html`, 302);
      if (path === "/403") return new Response("Forbidden", { status: 403 });
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://127.0.0.1:${server.port}`;
  tmp = mkdtempSync(join(tmpdir(), "sea-test-"));
});

afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

describe("blender capture", () => {
  test("tool page: metadata + DOM control signals + tables", async () => {
    const dbFile = join(tmp, "t1.db");
    const r = await capture(`${base}/tool.html`, { dbPath: dbFile });
    expect(r.http_status).toBe(200);
    expect(r.error).toBeNull();
    expect(r.title).toContain("BMI Calculator");
    expect(r.pagetype).toBe("website");
    expect(r.dom.input).toBeGreaterThanOrEqual(2);
    expect(r.dom.form).toBe(1);
    expect(r.dom.button).toBeGreaterThanOrEqual(1);
    expect(r.dom.placeholders).toContain("Enter height (cm)");
    expect(r.dom.button_texts).toContain("Calculate");
    expect(r.tables_count).toBeGreaterThanOrEqual(1);
    expect(r.text.length).toBeGreaterThan(50);
    expect(r.fingerprint).toBeTruthy();
    expect(r.stored).toBe(true);
    expect(r.changed).toBe(true);
    expect(r.fetch_count).toBe(1);

    const db = openDb(dbFile);
    const row = getPage(db, r.requested_url);
    expect(row?.title).toContain("BMI Calculator");
    db.close();
  });

  test("article page: author + article pagetype, zero inputs", async () => {
    const dbFile = join(tmp, "t2.db");
    const r = await capture(`${base}/article.html`, { dbPath: dbFile });
    expect(r.error).toBeNull();
    expect(r.pagetype).toBe("article");
    expect(r.author).toBe("Jane Doe");
    expect(r.dom.input).toBe(0);
    expect(r.dom.form).toBe(0);
  });

  test("dedupe: same content bumps fetch_count, changed content overwrites", async () => {
    const dbFile = join(tmp, "t3.db");
    const url = `${base}/tool.html`;
    const r1 = await capture(url, { dbPath: dbFile });
    expect(r1.changed).toBe(true);
    expect(r1.fetch_count).toBe(1);

    const r2 = await capture(url, { dbPath: dbFile });
    expect(r2.changed).toBe(false);
    expect(r2.fetch_count).toBe(2);

    vary = true;
    const r3 = await capture(url, { dbPath: dbFile });
    expect(r3.changed).toBe(true);
    expect(r3.fetch_count).toBe(3);
    expect(r3.title).toContain("BMI Calculator");
    vary = false;

    const db = openDb(dbFile);
    const row = getPage(db, r3.requested_url);
    expect(row?.dom.input).toBeGreaterThanOrEqual(2);
    db.close();
  });

  test("html hash noise (same text fingerprint) does not count as change", async () => {
    const dbFile = join(tmp, "t7.db");
    const url = `${base}/tool.html`;
    const r1 = await capture(url, { dbPath: dbFile });
    expect(r1.changed).toBe(true);
    noise = true;
    const r2 = await capture(url, { dbPath: dbFile });
    noise = false;
    expect(r2.html_hash).not.toBe(r1.html_hash);
    expect(r2.fingerprint).toBe(r1.fingerprint);
    expect(r2.changed).toBe(false);
    expect(r2.fetch_count).toBe(2);
  });

  test("跨域跳转：domain 保留请求域名，最终地址记 final_url", async () => {
    const dbFile = join(tmp, "t-redirect.db");
    const requested = `http://localhost:${server.port}/redirect`;
    const r = await capture(requested, { dbPath: dbFile });
    expect(r.error).toBeNull();
    expect(r.requested_url).toBe(requested);
    expect(r.url).toContain(`http://127.0.0.1:${server.port}/tool.html`);
    expect(r.domain).toBe("localhost");
    const db = openDb(dbFile);
    const row = getPage(db, requested);
    expect(row?.domain).toBe("localhost");
    expect(row?.url).toContain(`http://127.0.0.1:${server.port}/tool.html`);
    db.close();
  });

  test("403 is recorded, not fabricated", async () => {
    const dbFile = join(tmp, "t4.db");
    const r = await capture(`${base}/403`, { dbPath: dbFile });
    expect(r.http_status).toBe(403);
    expect(r.error).toBe("http_403");
    expect(r.title).toBeNull();
    expect(r.stored).toBe(true);
  });

  test("no-store skips DB", async () => {
    const dbFile = join(tmp, "t5.db");
    const r = await capture(`${base}/article.html`, { dbPath: dbFile, store: false });
    expect(r.stored).toBe(false);
    const db = openDb(dbFile);
    expect(getPage(db, r.requested_url)).toBeNull();
    db.close();
  });

  test("captureMany returns in order", async () => {
    const dbFile = join(tmp, "t6.db");
    const rs = await captureMany([`${base}/tool.html`, `${base}/article.html`], { dbPath: dbFile });
    expect(rs.length).toBe(2);
    expect(rs[0]?.domain).toBe("127.0.0.1");
    expect(rs[0]?.dom.input).toBeGreaterThan(0);
    expect(rs[1]?.dom.input).toBe(0);
  });
});
