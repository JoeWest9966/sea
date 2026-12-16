import type { Database } from "bun:sqlite";
import { loadConfig } from "../blender/config.ts";
import { openDb } from "../blender/store.ts";
import { scanUrls } from "./scan.ts";
import { ensurePinScanTable, savePinScan, type PinScanInput, type PinScanRow, type PinScanOverview, ToolTarget } from "./store.ts";
import type { PinScanOptions, PinScanRecord, PinScanResult } from "./models.ts";

export type { PinScanRecord, PinScanResult, PinScanOptions } from "./models.ts";
export type { PinScanInput, PinScanRow, PinScanOverview, ToolTarget, PinScanPendingItem } from "./store.ts";
export { scanUrls, loadPinScanConfig } from "./scan.ts";
export { openDb } from "../blender/store.ts";
export {
  ensurePinScanTable,
  savePinScan,
  listPinScanTools,
  readPinScanOverview,
  normalizeDomain,
  claimPinScanPending,
  releasePinScanLease,
} from "./store.ts";

function toInput(rec: PinScanRecord): PinScanInput {
  return {
    domain: rec.domain,
    url: rec.url ?? rec.requested_url,
    has_pinterest: rec.has_pinterest,
    status: rec.status,
    reason: rec.reason,
    checked_at: rec.checked_at,
  };
}

/** 扫一批域名/URL；默认写入 pin_scans（只存 0/1/unknown 结论）。 */
export async function scanMany(inputs: string[], opts: PinScanOptions = {}): Promise<PinScanResult[]> {
  if (inputs.length === 0) return [];
  const records = await scanUrls(inputs, opts);
  if (opts.store === false) return records.map((r) => ({ ...r, stored: false }));
  const db: Database = openDb(opts.dbPath ?? loadConfig().db);
  try {
    ensurePinScanTable(db);
    return records.map((r) => {
      savePinScan(db, toInput(r));
      return { ...r, stored: true };
    });
  } finally {
    db.close();
  }
}

export async function scanOne(input: string, opts: PinScanOptions = {}): Promise<PinScanResult> {
  const [r] = await scanMany([input], opts);
  if (!r) throw new Error("pinscan: no result");
  return r;
}
