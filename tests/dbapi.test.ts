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
  const server = startDbApiServer({ dbPath: file, token: "secret", port: 0, hostname: "127.0.0.1", trancoCsv: csv, leaseTtlMs: 500 });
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
      tools: number;
      ai_related: number;
      rejects: Record<string, number>;
    };
    expect(stats).toEqual({
      pages: 2,
      audits: 0,
      tools: 0,
      ai_related: 0,
      rejects: { content: 0, ecommerce_saas: 0, directory: 0, company: 0, login_saas: 0, other: 0 },
    });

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
      reject_kind: "content",
      ai_related: true,
    });
    expect(close2.status).toBe(200);
    const db = new Database(file);
    const rows = db.query("SELECT verdict, reject_kind, ai_related FROM audits WHERE url = 'https://a.com' AND model = ?").all(model) as {
      verdict: string;
      reject_kind: string | null;
      ai_related: number | null;
    }[];
    expect(rows).toEqual([{ verdict: "0", reject_kind: "content", ai_related: 1 }]);
    db.close();

    const badReject = await post("/api/audit/close", {
      model,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "0",
      confidence: 0.8,
      reason: "changed",
      reject_kind: "blog",
    });
    expect(badReject.status).toBe(422);

    const badAi = await post("/api/audit/close", {
      model,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "0",
      confidence: 0.8,
      reason: "changed",
      reject_kind: "content",
      ai_related: "yes",
    });
    expect(badAi.status).toBe(422);

    const statsAfter = (await (await fetch(`${base}/api/stats`, { headers: { authorization: "Bearer secret" } })).json()) as {
      ai_related: number;
      rejects: Record<string, number>;
    };
    expect(statsAfter.rejects.content).toBe(1);
    expect(statsAfter.ai_related).toBe(1);
    const contentRule = (await (await fetch(`${base}/api/sites/content`, { headers: { authorization: "Bearer secret" } })).json()) as {
      total: number;
      items: { url: string; tool_kind: string | null }[];
    };
    expect(contentRule.total).toBe(1);
    expect(contentRule.items[0]?.url).toBe("https://a.com");
    expect(contentRule.items[0]?.tool_kind).toBe("content");

    const badVerdict = await post("/api/audit/close", {
      model,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "2",
      confidence: 0.5,
      reason: "x",
    });
    expect(badVerdict.status).toBe(422);

    // 待判定队列 + 租约：原子占位、释放、超时回收、close 释放
    const leaseModel = "lease/model";
    const claim1 = (await (
      await post("/api/audit/pending", { model: leaseModel, prompt_version: "v1", count: 5 })
    ).json()) as { domains: string[]; items: { domain: string; url: string; lease_token: string }[] };
    expect(claim1.domains).toEqual(["a.com"]);
    expect(claim1.items[0]?.url).toBe("https://a.com");
    const claim2 = (await (
      await post("/api/audit/pending", { model: leaseModel, prompt_version: "v1", count: 5 })
    ).json()) as { domains: string[] };
    expect(claim2.domains).toEqual([]);

    const rel = (await (await post("/api/audit/release", { domain: "a.com" })).json()) as { ok: boolean; released: number };
    expect(rel.released).toBe(1);
    const claim3 = (await (
      await post("/api/audit/pending", { model: leaseModel, prompt_version: "v1", count: 5 })
    ).json()) as { domains: string[] };
    expect(claim3.domains).toEqual(["a.com"]);

    // 等租约过期后可重新领取
    await Bun.sleep(650);
    const claim4 = (await (
      await post("/api/audit/pending", { model: leaseModel, prompt_version: "v1", count: 5 })
    ).json()) as { domains: string[] };
    expect(claim4.domains).toEqual(["a.com"]);

    // close 会释放租约且已判后不再待判
    const closeLease = await post("/api/audit/close", {
      model: leaseModel,
      prompt_version: "v1",
      url: "https://a.com",
      verdict: "1",
      confidence: 0.9,
      reason: "ok",
      tool_kind: "calculator",
    });
    expect(closeLease.status).toBe(200);
    const claim5 = (await (
      await post("/api/audit/pending", { model: leaseModel, prompt_version: "v1", count: 5 })
    ).json()) as { domains: string[] };
    expect(claim5.domains).toEqual([]);

    // Tranco 采样：排除前 2 名（a,b），排除库里已有（a.com, b.com 已在 pages，再加 d.com 进 pages）
    addPage(file, { url: "https://d.com", domain: "d.com" });
    const sampled = (await (
      await post("/api/tranco/sample", { exclude_top: 2, count: 10, exclude: ["e.com"] })
    ).json()) as { domains: string[] };
    expect(sampled.domains).toEqual(["c.com"]);
    const badTop = await post("/api/tranco/sample", { exclude_top: -1, count: 1 });
    expect(badTop.status).toBe(422);

    // pinterest 验证层：工具站队列 / 保存结果 / 汇总
    const ptools = (await (
      await fetch(`${base}/api/pinterest/tools?limit=5`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { tools: { domain: string; url: string }[]; remaining: number };
    expect(ptools.tools.some((t) => t.domain === "a.com")).toBe(true);
    const saveBad = await post("/api/pinterest/save", {
      domain: "a.com",
      url: "https://a.com",
      status: "ok",
      has_pin: 2,
      recent_3m: 0,
      checked_at: "2026-12-16T00:00:00.000Z",
    });
    expect(saveBad.status).toBe(422);
    const saveOk = await post("/api/pinterest/save", {
      domain: "a.com",
      url: "https://a.com",
      status: "ok",
      has_pin: 1,
      recent_3m: 1,
      latest_pin_at: "2026-12-07T10:00:00.000Z",
      found_pins: 1,
      recent_pins: 1,
      account_url: "https://www.pinterest.com/craftlover/",
      reason: "找到 1 个 Pin",
      checked_at: "2026-12-16T00:00:00.000Z",
    });
    expect(saveOk.status).toBe(200);
    const overview = (await (
      await fetch(`${base}/api/pinterest/overview`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { total: number; has_pin: number; recent_3m: number; rows: { domain: string }[] };
    expect(overview.total).toBe(1);
    expect(overview.has_pin).toBe(1);
    expect(overview.recent_3m).toBe(1);
    expect(overview.rows[0]?.domain).toBe("a.com");
    const ptoolsAfter = (await (
      await fetch(`${base}/api/pinterest/tools?limit=5`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { tools: { domain: string }[] };
    expect(ptoolsAfter.tools.some((t) => t.domain === "a.com")).toBe(false);
    const ptoolsForce = (await (
      await fetch(`${base}/api/pinterest/tools?limit=5&force=1`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { tools: { domain: string }[] };
    expect(ptoolsForce.tools.some((t) => t.domain === "a.com")).toBe(true);
    // sites 规则视图：汇总 + 工具站列表 + 搜索 + 不存在规则
    const sites = (await (
      await fetch(`${base}/api/sites`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { rules: { id: string; count: number }[] };
    expect(sites.rules[0]?.id).toBe("tools");
    expect(sites.rules[0]?.count).toBe(1);
    expect(sites.rules.map((r) => r.id)).toEqual([
      "tools",
      "pinterest",
      "ai",
      "content",
      "ecommerce_saas",
      "directory",
      "company",
      "login_saas",
      "other",
    ]);
    const sitesTool = (await (
      await fetch(`${base}/api/sites/tools`, { headers: { authorization: "Bearer secret" } })
    ).json()) as {
      total: number;
      matched: number;
      dates: { date: string; count: number }[];
      items: { url: string; domain: string; tool_kind: string; judged_at: string }[];
    };
    expect(sitesTool.total).toBe(1);
    expect(sitesTool.matched).toBe(1);
    expect(sitesTool.items[0]?.url).toBe("https://a.com");
    expect(sitesTool.items[0]?.tool_kind).toBe("calculator");
    const day = sitesTool.items[0]?.judged_at.slice(0, 10) ?? "";
    expect(sitesTool.dates[0]?.date).toBe(day);
    const sitesDay = (await (
      await fetch(`${base}/api/sites/tools?date=${day}`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { matched: number; items: { url: string }[] };
    expect(sitesDay.matched).toBe(1);
    const sitesNone = (await (
      await fetch(`${base}/api/sites/tools?date=1999-01-01`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { matched: number; dates: unknown[] };
    expect(sitesNone.matched).toBe(0);
    expect(sitesNone.dates.length).toBe(1);
    expect((await fetch(`${base}/api/sites/tools?date=bad`, { headers: { authorization: "Bearer secret" } })).status).toBe(422);
    expect((await fetch(`${base}/api/sites/nope`, { headers: { authorization: "Bearer secret" } })).status).toBe(404);

    // pinscan 站点侧预筛：工具站队列 / 保存结果 / 汇总
    const stoolsBefore = (await (
      await fetch(`${base}/api/pinscan/tools?limit=5`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { tools: { domain: string }[] };
    expect(stoolsBefore.tools.some((t) => t.domain === "a.com")).toBe(true);
    // pinscan 待预筛队列：领取带租约，重复领取为空，释放后可再领
    const sp1 = (await (await post("/api/pinscan/pending", { count: 5 })).json()) as { domains: string[] };
    expect(sp1.domains).toEqual(["a.com"]);
    const sp2 = (await (await post("/api/pinscan/pending", { count: 5 })).json()) as { domains: string[] };
    expect(sp2.domains).toEqual([]);
    const srel = (await (await post("/api/pinscan/release", { domain: "a.com" })).json()) as { ok: boolean; released: number };
    expect(srel.released).toBe(1);
    const sp3 = (await (await post("/api/pinscan/pending", { count: 5 })).json()) as { domains: string[] };
    expect(sp3.domains).toEqual(["a.com"]);
    const spBad = await post("/api/pinscan/pending", { count: 0 });
    expect(spBad.status).toBe(422);
    const scanBad1 = await post("/api/pinscan/save", {
      domain: "a.com",
      url: "https://a.com",
      status: "ok",
      has_pinterest: null,
      reason: "x",
    });
    expect(scanBad1.status).toBe(422);
    const scanBad2 = await post("/api/pinscan/save", {
      domain: "a.com",
      url: "https://a.com",
      status: "ok",
      has_pinterest: 2,
      reason: "x",
    });
    expect(scanBad2.status).toBe(422);
    const scanBad3 = await post("/api/pinscan/save", {
      domain: "a.com",
      url: "https://a.com",
      status: "unknown",
      has_pinterest: 0,
      reason: "x",
    });
    expect(scanBad3.status).toBe(422);
    const scanOk = await post("/api/pinscan/save", {
      domain: "a.com",
      url: "https://a.com",
      status: "ok",
      has_pinterest: 1,
      reason: "发现 Pinterest 相关线索",
      checked_at: "2026-12-16T00:00:00.000Z",
    });
    expect(scanOk.status).toBe(200);
    const spAfterSave = (await (await post("/api/pinscan/pending", { count: 5 })).json()) as { domains: string[] };
    expect(spAfterSave.domains).toEqual([]);
    const scanOverview = (await (
      await fetch(`${base}/api/pinscan/overview`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { total: number; has_pinterest: number; no_pinterest: number; unknown: number; rows: { domain: string }[] };
    expect(scanOverview.total).toBe(1);
    expect(scanOverview.has_pinterest).toBe(1);
    expect(scanOverview.no_pinterest).toBe(0);
    expect(scanOverview.unknown).toBe(0);
    expect(scanOverview.rows[0]?.domain).toBe("a.com");
    const stoolsAfter = (await (
      await fetch(`${base}/api/pinscan/tools?limit=5`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { tools: { domain: string }[] };
    expect(stoolsAfter.tools.some((t) => t.domain === "a.com")).toBe(false);
    const stoolsForce = (await (
      await fetch(`${base}/api/pinscan/tools?limit=5&force=1`, { headers: { authorization: "Bearer secret" } })
    ).json()) as { tools: { domain: string }[] };
    expect(stoolsForce.tools.some((t) => t.domain === "a.com")).toBe(true);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
