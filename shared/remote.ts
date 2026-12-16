import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface RemoteDb {
  url: string;
  token: string;
}

/** 本机读取远程 dbapi 的配置：环境变量优先，其次 data/remote.json。 */
export function remoteConfigPath(): string {
  return process.env.SEA_REMOTE_CONFIG ?? join(import.meta.dir, "..", "data", "remote.json");
}

export function loadRemoteDb(): RemoteDb | null {
  const envUrl = process.env.SEA_DB_URL?.trim();
  if (envUrl) {
    return { url: envUrl.replace(/\/+$/, ""), token: (process.env.SEA_DB_TOKEN ?? "").trim() };
  }
  try {
    const raw = JSON.parse(readFileSync(remoteConfigPath(), "utf-8")) as { url?: unknown; token?: unknown };
    if (typeof raw.url === "string" && raw.url.trim()) {
      return { url: raw.url.trim().replace(/\/+$/, ""), token: typeof raw.token === "string" ? raw.token : "" };
    }
  } catch {
    // 没有配置文件 = 本机模式
  }
  return null;
}
