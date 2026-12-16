/**
 * pinscan CLI：用 Scrapling 扫工具站首页，判断页面里有没有 Pinterest 相关痕迹。
 *   bun run pinscan scan --domain marymaxim.com
 *   bun run pinscan scan --limit 20 --force
 * 不给 --domain 时从 audits verdict='1' 取工具站（未扫过的优先）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dbPath, loadConfig } from "../blender/config.ts";
import { openDb } from "../blender/store.ts";
import { loadRemoteDb } from "../shared/remote.ts";
import { scanUrls, loadPinScanConfig } from "./scan.ts";
import {
  ensurePinScanTable,
  listPinScanTools,
  normalizeDomain,
  savePinScan,
  type PinScanInput,
  type ToolTarget,
} from "./store.ts";

const remote = loadRemoteDb();

async function remoteJson<T>(path: string, init?: RequestInit): Promise<T> {
  if (!remote) throw new Error("没有远程配置");
  const res = await fetch(`${remote.url}${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${remote.token}`,
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

interface Args {
  domains: string[];
  limit: number;
  force: boolean;
  dryRun: boolean;
  json: boolean;
  proxy?: string;
  timeoutSec?: number;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const cfg = loadPinScanConfig();
  const args: Args = {
    domains: [],
    limit: 20,
    force: false,
    dryRun: false,
    json: false,
    proxy: cfg.proxy || undefined,
    timeoutSec: cfg.timeoutSec,
    help: false,
  };
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "scan" && args.domains.length === 0) continue;
    if (a === "--") {
      positionalOnly = true;
      continue;
    }
    if (positionalOnly) {
      args.domains.push(a);
      continue;
    }
    if (a === "--help" || a === "-h") {
      args.help = true;
      continue;
    }
    if (a === "--force") {
      args.force = true;
      continue;
    }
    if (a === "--dry-run") {
      args.dryRun = true;
      continue;
    }
    if (a === "--json") {
      args.json = true;
      continue;
    }
    const next = argv[i + 1];
    if (a === "--domain" || a === "--domains") {
      if (!next) throw new Error(`${a} 需要参数`);
      for (const d of next.split(",")) args.domains.push(d);
      i += 1;
      continue;
    }
    if (a === "--limit") {
      if (!next) throw new Error("--limit 需要参数");
      args.limit = Number(next);
      i += 1;
      continue;
    }
    if (a === "--proxy") {
      if (!next) throw new Error("--proxy 需要参数");
      args.proxy = next;
      i += 1;
      continue;
    }
    if (a === "--timeout-sec") {
      if (!next) throw new Error("--timeout-sec 需要参数");
      args.timeoutSec = Number(next);
      i += 1;
      continue;
    }
    if (a.startsWith("--")) throw new Error(`未知参数: ${a}`);
    args.domains.push(a);
  }
  if (!Number.isInteger(args.limit) || args.limit < 1) throw new Error("--limit 必须是正整数");
  return args;
}

function usage(): string {
  return [
    "用法: bun run pinscan scan [选项]",
    "  --domain <域名>       可重复/逗号分隔；不给则从 audits verdict=1 取工具站",
    "  --limit <N>           从库里取多少个未扫过的（默认 20）",
    "  --force               包含已经扫过的域名",
    "  --dry-run             只扫不写库",
    "  --json                输出 JSON",
    "  --proxy <url>         Scrapling 抓取代理",
    "  --timeout-sec <N>     单站抓取超时秒数（默认 15）",
  ].join("\n");
}

async function loadTargets(args: Args): Promise<ToolTarget[]> {
  if (args.domains.length > 0) {
    const seen = new Set<string>();
    const out: ToolTarget[] = [];
    for (const raw of args.domains) {
      const domain = normalizeDomain(raw);
      if (!domain || seen.has(domain)) continue;
      seen.add(domain);
      out.push({ domain, url: `https://${domain}` });
    }
    return out;
  }
  if (remote) {
    const res = await remoteJson<{ tools: ToolTarget[]; remaining: number }>(
      `/api/pinscan/tools?limit=${args.limit}&force=${args.force ? 1 : 0}`,
    );
    return res.tools;
  }
  const db = openDb(dbPath(loadConfig()));
  try {
    ensurePinScanTable(db);
    return listPinScanTools(db, args.limit, args.force).tools;
  } finally {
    db.close();
  }
}

async function saveResult(input: PinScanInput, dryRun: boolean): Promise<void> {
  if (dryRun) return;
  if (remote) {
    await remoteJson("/api/pinscan/save", { method: "POST", body: JSON.stringify(input) });
    return;
  }
  const db = openDb(dbPath(loadConfig()));
  try {
    ensurePinScanTable(db);
    savePinScan(db, input);
  } finally {
    db.close();
  }
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }
  const targets = await loadTargets(args);
  if (targets.length === 0) {
    console.log("没有需要扫描的工具站（或都已扫过，可加 --force）");
    return;
  }
  if (!args.json) console.log(`pinscan: 扫描 ${targets.length} 个域名`);
  const records = await scanUrls(
    targets.map((t) => t.url),
    { proxy: args.proxy, timeoutSec: args.timeoutSec },
  );
  const results: PinScanInput[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i]!;
    const target = targets[i];
    const input: PinScanInput = {
      domain: normalizeDomain(target?.domain ?? rec.domain),
      url: rec.url ?? rec.requested_url,
      has_pinterest: rec.has_pinterest,
      status: rec.status,
      reason: rec.reason,
      checked_at: rec.checked_at,
    };
    await saveResult(input, args.dryRun);
    results.push(input);
    if (!args.json) {
      const verdict =
        input.status === "unknown" ? "未知" : input.has_pinterest === 1 ? "有 Pinterest" : "无 Pinterest";
      console.log(`${input.domain} status=${input.status} has_pinterest=${input.has_pinterest ?? "—"} (${verdict}) ${input.reason}`);
    }
  }
  if (args.json) console.log(JSON.stringify(results, null, 2));
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
