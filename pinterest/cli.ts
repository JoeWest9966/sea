/**
 * pinterest 验证层 CLI：
 *   bun run pinterest/cli.ts check --domain marymaxim.com
 *   bun run pinterest/cli.ts check --limit 20 --proxy-pool "http://127.0.0.1:31006,http://127.0.0.1:31009"
 *   bun run pinterest/cli.ts check --force
 * 不给 --domain 时从 audits 里取 verdict='1' 的工具站（未查过的优先）。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { dbPath, loadConfig } from "../blender/config.ts";
import { openDb } from "../blender/store.ts";
import { loadRemoteDb } from "../shared/remote.ts";
import { checkDomain } from "./checker.ts";
import { normalizeDomain } from "./parse.ts";
import {
  ensurePinterestTable,
  listPinterestTools,
  savePinterestCheck,
  type PinterestCheckInput,
  type ToolTarget,
} from "./store.ts";

interface PinterestConfig {
  proxyPool?: string[];
  maxCandidates?: number;
  timeoutMs?: number;
}

function readModuleConfig(): PinterestConfig {
  try {
    return JSON.parse(readFileSync(join(import.meta.dir, "config.json"), "utf-8")) as PinterestConfig;
  } catch {
    return {};
  }
}

interface Args {
  domains: string[];
  limit: number;
  force: boolean;
  dryRun: boolean;
  json: boolean;
  proxyPool: string[];
  maxCandidates?: number;
  timeoutMs?: number;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const cfg = readModuleConfig();
  const args: Args = {
    domains: [],
    limit: 20,
    force: false,
    dryRun: false,
    json: false,
    proxyPool: [...(cfg.proxyPool ?? [])],
    maxCandidates: cfg.maxCandidates,
    timeoutMs: cfg.timeoutMs,
    help: false,
  };
  const envProxy = process.env.SEA_PINTEREST_PROXY?.trim();
  const envPool = process.env.SEA_PINTEREST_PROXY_POOL?.trim();
  if (envProxy) args.proxyPool = [envProxy];
  if (envPool) args.proxyPool = envPool.split(",").map((s) => s.trim()).filter(Boolean);
  let positionalOnly = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i] ?? "";
    if (a === "check" && args.domains.length === 0) continue;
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
      args.proxyPool = [next];
      i += 1;
      continue;
    }
    if (a === "--proxy-pool") {
      if (!next) throw new Error("--proxy-pool 需要参数");
      args.proxyPool = next.split(",").map((s) => s.trim()).filter(Boolean);
      i += 1;
      continue;
    }
    if (a === "--max-candidates") {
      if (!next) throw new Error("--max-candidates 需要参数");
      args.maxCandidates = Number(next);
      i += 1;
      continue;
    }
    if (a === "--timeout-ms") {
      if (!next) throw new Error("--timeout-ms 需要参数");
      args.timeoutMs = Number(next);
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
    "用法: bun run pinterest/cli.ts check [选项]",
    "  --domain <域名>        可重复/逗号分隔；不给则从 audits verdict=1 取工具站",
    "  --limit <N>           从库里取多少个未查过的（默认 20）",
    "  --force               包含已经查过的域名",
    "  --proxy <url>         单个代理，如 http://127.0.0.1:31006",
    "  --proxy-pool <a,b>    代理池，验证码时轮换",
    "  --max-candidates <N>  每次搜索最多核对几个 Pin（默认 3）",
    "  --dry-run             只查不写库",
    "  --json                输出 JSON",
  ].join("\n");
}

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
      `/api/pinterest/tools?limit=${args.limit}&force=${args.force ? 1 : 0}`,
    );
    return res.tools;
  }
  const db = openDb(dbPath(loadConfig()));
  try {
    ensurePinterestTable(db);
    return listPinterestTools(db, args.limit, args.force).tools;
  } finally {
    db.close();
  }
}

async function saveResult(input: PinterestCheckInput, dryRun: boolean): Promise<void> {
  if (dryRun) return;
  if (remote) {
    await remoteJson("/api/pinterest/save", { method: "POST", body: JSON.stringify(input) });
    return;
  }
  const db = openDb(dbPath(loadConfig()));
  try {
    savePinterestCheck(db, input);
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
    console.log("没有需要检查的工具站（或都已查过，可加 --force）");
    return;
  }
  if (!args.json) console.log(`pinterest: 检查 ${targets.length} 个域名`);
  const results: Array<PinterestCheckInput> = [];
  for (const target of targets) {
    const result = await checkDomain(target.domain, {
      proxies: args.proxyPool.length > 0 ? args.proxyPool : [""],
      maxCandidates: args.maxCandidates,
      timeoutMs: args.timeoutMs,
    });
    const full: PinterestCheckInput = {
      ...result,
      domain: target.domain,
      url: target.url,
    };
    await saveResult(full, args.dryRun);
    results.push(full);
    if (!args.json) {
      const latest = full.latest_pin_at ? full.latest_pin_at.slice(0, 10) : "—";
      console.log(
        `${full.domain} status=${full.status} has_pin=${full.has_pin ?? "—"} recent_3m=${full.recent_3m ?? "—"} pins=${full.found_pins} latest=${latest} account=${full.account_url ?? "—"} reason=${full.reason}`,
      );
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
