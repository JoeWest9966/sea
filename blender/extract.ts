import { spawn } from "node:child_process";
import { join } from "node:path";
import { ROOT, loadConfig, pythonPath, type Config } from "./config.ts";
import type { PageRecord } from "./models.ts";

const PY_SCRIPT = join(ROOT, "blender", "py", "extract.py");

/**
 * 调用 Python 侧 extract.py（trafilatura + lxml），返回每个 URL 的 PageRecord。
 * URL 通过 stdin JSON 数组传入，Python 输出 JSONL。
 */
export async function extractUrls(
  urls: string[],
  opts: { cfg?: Config; timeoutMs?: number } = {},
): Promise<PageRecord[]> {
  if (urls.length === 0) return [];
  const cfg = opts.cfg ?? loadConfig();
  const timeoutMs =
    opts.timeoutMs ??
    Math.max(cfg.processTimeoutMs, (cfg.extract.timeoutSec + 5) * 1000 * urls.length);

  const args = [
    PY_SCRIPT,
    "--timeout",
    String(cfg.extract.timeoutSec),
    "--max-bytes",
    String(cfg.extract.maxBytes),
    "--max-text",
    String(cfg.extract.maxTextChars),
  ];

  return new Promise((resolve, reject) => {
    const proc = spawn(pythonPath(cfg), args, {
      cwd: ROOT,
      env: {
        ...process.env,
        SEATIMEOUT: String(cfg.extract.timeoutSec),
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
        reject(new Error(`python extract timeout after ${timeoutMs}ms`));
        return;
      }
      const lines = stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const records: PageRecord[] = [];
      for (const line of lines) {
        try {
          records.push(JSON.parse(line) as PageRecord);
        } catch {
          stderr += `\nbad json line: ${line.slice(0, 200)}`;
        }
      }
      if (records.length === 0 && code !== 0) {
        reject(new Error(`python extract failed (code ${code}): ${stderr.slice(-500)}`));
        return;
      }
      if (records.length !== urls.length && code !== 0) {
        reject(
          new Error(
            `python extract returned ${records.length}/${urls.length} records (code ${code}): ${stderr.slice(-300)}`,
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
