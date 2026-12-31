import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Kind = "blender" | "auditor" | "pinscan";
export const KINDS: Kind[] = ["blender", "auditor", "pinscan"];

export const ROOT = join(import.meta.dir, "..");

export function isKind(v: unknown): v is Kind {
  return v === "blender" || v === "auditor" || v === "pinscan";
}

function configFile(kind: Kind): string {
  const dir = process.env.SEA_COMMANDS_DIR;
  return dir ? join(dir, `${kind}.json`) : join(import.meta.dir, `${kind}.json`);
}

const PIFORME_API = (): string => (process.env.PIFORME_API ?? "http://127.0.0.1:8098").replace(/\/+$/, "");
const AUDITOR_TEMPLATE = (): string => process.env.SEA_AUDITOR_TEMPLATE ?? "sea-auditor";

/** 把模板命令改成 scheduler 可用形态：$1→{domain}，并在 pi 前清掉内层 PI_* 环境变量。 */
export function adaptTemplateCommand(command: string): string {
  let c = command.replaceAll("$1", "{domain}");
  const envPrefix = "env -u PI_SESSION_FILE -u PI_SESSION_ID -u PI_CODING_AGENT -u PI_REASONING_LEVEL";
  if (/(^|&&\s*)pi(?=\s)/.test(c)) {
    c = c.replace(/(^|&&\s*)pi(?=\s)/, `$1${envPrefix} pi`);
  }
  return c;
}

/**
 * 把本机模板命令包成 SSH 到 Debian13 执行的 auditor 命令。
 * DB 仍留在 999：cwd 改 /opt/sea，用 SEA_REMOTE_CONFIG 指向 999 dbapi 配置（不设 SEA_DB）。
 */
export function toRemoteAuditorCommand(localCommand: string): string {
  let remote = localCommand;
  remote = remote.replace(
    /cd\s+(?:'\/var\/项目\/sea\/?'|"\/var\/项目\/sea\/?"|\/var\/项目\/sea\/?)\s*&&\s*/,
    "cd '/opt/sea' && ",
  );
  if (!remote.startsWith("cd '/opt/sea'")) remote = `cd '/opt/sea' && ${remote}`;

  remote = remote.replace(/\bSEA_DB=[^\s]+\s+/, "");
  if (/\benv\s+-u\b/.test(remote)) {
    remote = remote.replace(/\benv\s+-u\b/, "SEA_REMOTE_CONFIG=/opt/sea/data/remote.json env -u");
  } else if (/&&\s*pi(?=\s)/.test(remote)) {
    remote = remote.replace(/&&\s*pi(?=\s)/, "&& SEA_REMOTE_CONFIG=/opt/sea/data/remote.json pi");
  } else if (/^SEA_REMOTE_CONFIG=/.test(remote) === false) {
    remote = `SEA_REMOTE_CONFIG=/opt/sea/data/remote.json ${remote}`;
  }

  const key = process.env.SEA_AUDITOR_SSH_KEY ?? process.env.SEA_SSH_KEY ?? "/root/.ssh/sea_debian13";
  const port = process.env.SEA_AUDITOR_SSH_PORT ?? process.env.SEA_SSH_PORT ?? "22";
  const host = process.env.SEA_AUDITOR_SSH_HOST ?? process.env.SEA_SSH_HOST ?? "root@100.114.84.54";
  const sshOpts = [
    `-i ${key}`,
    "-o IdentitiesOnly=yes",
    "-o BatchMode=yes",
    "-o StrictHostKeyChecking=no",
    "-o ConnectTimeout=10",
    "-o ConnectionAttempts=2",
    "-o ServerAliveInterval=5",
    "-o ServerAliveCountMax=3",
    "-o ControlMaster=auto",
    "-o ControlPath=/tmp/sea-ssh-%r-%h-%p",
    "-o ControlPersist=120",
    "-o KexAlgorithms=curve25519-sha256",
    `-p ${port}`,
  ].join(" ");
  const quoted = shellQuote(remote);
  return `for i in 1 2 3; do ssh ${sshOpts} ${host} ${quoted}; code=$?; [ "$code" -eq 0 ] && exit 0; [ "$code" -ne 255 ] && exit "$code"; sleep $((i*2)); done; exit 255`;
}

interface PiformeTemplateRow {
  id?: string;
  name?: string;
  command?: string;
  problem?: string | null;
  archived?: boolean;
}

async function fetchPiformeAuditorCommand(): Promise<string | null> {
  try {
    const res = await fetch(`${PIFORME_API()}/api/v1/sessions/templates`, {
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      data?: { templates?: PiformeTemplateRow[] };
    };
    if (!data?.ok || !Array.isArray(data.data?.templates)) return null;
    const target = AUDITOR_TEMPLATE();
    const row = data.data.templates.find(
      (item) => (item.id === target || item.name === target) && !item.archived,
    );
    if (!row?.command || row.problem) return null;
    const adapted = adaptTemplateCommand(row.command);
    return adapted.includes("{domain}") ? toRemoteAuditorCommand(adapted) : null;
  } catch {
    return null;
  }
}

async function writeLocalCommand(kind: Kind, command: string): Promise<void> {
  try {
    const raw = await readFile(configFile(kind), "utf-8");
    const data = JSON.parse(raw) as { command?: unknown };
    if (data.command === command) return;
  } catch {
    // 文件不存在或损坏，直接写
  }
  await writeFile(configFile(kind), JSON.stringify({ command }, null, 2) + "\n", "utf-8");
}

/** 读启动命令；auditor 以 piforme 的 sea-auditor 模板为准并回写本地 json，piforme 不可用时回退本地。 */
export async function loadCommand(kind: Kind): Promise<string> {
  if (kind === "auditor") {
    const synced = await fetchPiformeAuditorCommand();
    if (synced) {
      await writeLocalCommand("auditor", synced).catch(() => undefined);
      return synced;
    }
  }
  const raw = await readFile(configFile(kind), "utf-8");
  const data = JSON.parse(raw) as { command?: unknown };
  if (typeof data.command !== "string" || !data.command.trim()) {
    throw new Error(`${kind}.json 缺少 command`);
  }
  return data.command;
}

export async function saveCommand(kind: Kind, command: string): Promise<void> {
  await writeFile(configFile(kind), JSON.stringify({ command }, null, 2) + "\n", "utf-8");
}

/** 域名只允许安全字符，避免替换进命令时产生注入。 */
export function validDomain(s: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(s);
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
