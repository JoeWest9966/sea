import type { Database } from "bun:sqlite";
import { loadConfig } from "./config.ts";
import { extractUrls } from "./extract.ts";
import { openDb, upsertPage } from "./store.ts";
import type { CaptureOptions, CaptureResult, PageRecord } from "./models.ts";

export type { PageRecord, CaptureResult, CaptureOptions, DomSignals } from "./models.ts";
export { openDb, upsertPage, getPage, pageStats } from "./store.ts";
export { extractUrls } from "./extract.ts";

function decorate(rec: PageRecord, stored: boolean, changed: boolean, fetch_count: number): CaptureResult {
  return { ...rec, stored, changed, fetch_count };
}

function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/**
 * 主入口：输入域名或 URL → trafilatura 提取 → 写入 SQLite（默认写）。
 */
export async function capture(input: string, opts: CaptureOptions = {}): Promise<CaptureResult> {
  const [r] = await captureMany([input], opts);
  if (!r) throw new Error("capture: no result");
  return r;
}

export async function captureMany(
  inputs: string[],
  opts: CaptureOptions = {},
): Promise<CaptureResult[]> {
  if (inputs.length === 0) return [];
  const cfg = loadConfig();
  const urls = inputs.map((s) => s.trim()).filter(Boolean);
  const concurrency = Math.max(1, opts.concurrency ?? 1);

  let records: PageRecord[];
  if (concurrency === 1 || urls.length === 1) {
    records = await extractUrls(urls, { cfg });
  } else {
    // 按分片开多个 python 进程并行
    const parts = chunk(urls, Math.ceil(urls.length / concurrency));
    const results = await Promise.all(parts.map((p) => extractUrls(p, { cfg })));
    records = results.flat();
  }

  if (opts.store === false) {
    return records.map((r) => decorate(r, false, false, 0));
  }

  const db: Database = openDb(opts.dbPath);
  try {
    return records.map((r) => {
      const u = upsertPage(db, r);
      return decorate(r, u.stored, u.changed, u.fetch_count);
    });
  } finally {
    db.close();
  }
}
