import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";

export interface Stats {
  pages: number;
  audits: number;
}

function count(db: Database, table: string): number {
  try {
    const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number } | null;
    return row?.n ?? 0;
  } catch {
    return 0; // 表还没建
  }
}

/** 只读统计 data/sea.db 里的 pages / audits 行数。 */
export function readStats(dbFile: string): Stats {
  if (!existsSync(dbFile)) return { pages: 0, audits: 0 };
  const db = new Database(dbFile, { readonly: true });
  try {
    return { pages: count(db, "pages"), audits: count(db, "audits") };
  } finally {
    db.close();
  }
}
