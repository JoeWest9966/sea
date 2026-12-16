import { readFileSync } from "node:fs";
import { join } from "node:path";

export const ROOT = join(import.meta.dir, "..");

export interface Config {
  db: string;
  python: string;
  processTimeoutMs: number;
  extract: {
    timeoutSec: number;
    maxBytes: number;
    maxTextChars: number;
  };
}

const DEFAULTS: Config = {
  db: "data/sea.db",
  python: ".venv/bin/python",
  processTimeoutMs: 30000,
  extract: { timeoutSec: 15, maxBytes: 10000000, maxTextChars: 200000 },
};

export function loadConfig(): Config {
  let file: Partial<Config> = {};
  try {
    file = JSON.parse(readFileSync(join(ROOT, "config.json"), "utf-8")) as Partial<Config>;
  } catch {
    /* 用默认值 */
  }
  const cfg: Config = {
    ...DEFAULTS,
    ...file,
    extract: { ...DEFAULTS.extract, ...(file.extract ?? {}) },
  };
  if (process.env.SEA_DB) cfg.db = process.env.SEA_DB;
  if (process.env.SEA_PYTHON) cfg.python = process.env.SEA_PYTHON;
  return cfg;
}

export function dbPath(cfg = loadConfig()): string {
  return cfg.db.startsWith("/") ? cfg.db : join(ROOT, cfg.db);
}

export function pythonPath(cfg = loadConfig()): string {
  if (process.env.SEA_PYTHON) return process.env.SEA_PYTHON;
  return cfg.python.startsWith("/") ? cfg.python : join(ROOT, cfg.python);
}
