import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT, loadConfig, pythonPath } from "../blender/config.ts";
import type { PinScanRecord } from "./models.ts";

const PY_SCRIPT = join(ROOT, "pinscan", "py", "scan.py");

export interface PinScanConfig {
  timeoutSec?: number;
  proxy?: string;
}

export function loadPinScanConfig(): PinScanConfig {
  try {
    return JSON.parse(readFileSync(join(ROOT, "pinscan", "config.json"), "utf-8")) as PinScanConfig;
  } catch {
    return {};
  }
}

export interface ScanUrlsOptions {
  timeoutSec?: number;
  proxy?: string;
  timeoutMs?: number;
}

/** 调 Python/Scrapling 入口扫一批 URL，返回每 URL 的最小判断结果。 */
export async function scanUrls(urls: string[], opts: ScanUrlsOptions = {}): Promise<PinScanRecord[]> {
  if (urls.length === 0) return [];
  const cfg = loadConfig();
  const moduleCfg = loadPinScanConfig();
  const timeoutSec = opts.timeoutSec ?? moduleCfg.timeoutSec ?? 15;
  const proxy = (opts.proxy ?? process.env.SEA_PINSCAN_PROXY ?? moduleCfg.proxy ?? "").trim();
  const timeoutMs =
    opts.timeoutMs ??
    Math.max(cfg.processTimeoutMs, (timeoutSec + 5) * 1000 * urls.length);

  const args = [PY_SCRIPT, "--timeout", String(timeoutSec)];
  if (proxy) args.push("--proxy", proxy);

  return new Promise((resolve, reject) => {
    const proc = spawn(pythonPath(cfg), args, {
      cwd: ROOT,
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let killed = false;
    const timer = setTimeout(() => {
      killed = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    proc.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf-8");
    });
    proc.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf-8");
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(`spawn python failed: ${err.message}`));
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (killed) {
        reject(new Error(`pinscan timeout after ${timeoutMs}ms`));
        return;
      }
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const records: PinScanRecord[] = [];
      const now = new Date().toISOString();
      for (const line of lines) {
        try {
          const raw = JSON.parse(line) as Omit<PinScanRecord, "checked_at"> & { checked_at?: string };
          records.push({ ...raw, checked_at: raw.checked_at ?? now });
        } catch {
          stderr += `\nbad json line: ${line.slice(0, 200)}`;
        }
      }
      if (records.length === 0 && code !== 0) {
        reject(new Error(`pinscan failed (code ${code}): ${stderr.slice(-500)}`));
        return;
      }
      if (records.length !== urls.length && code !== 0) {
        reject(
          new Error(
            `pinscan returned ${records.length}/${urls.length} records (code ${code}): ${stderr.slice(-300)}`,
          ),
        );
        return;
      }
      resolve(records);
    });

    proc.stdin.write(JSON.stringify(urls));
    proc.stdin.end();
  });
}
