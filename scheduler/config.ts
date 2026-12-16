import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Kind = "blender" | "auditor";
export const KINDS: Kind[] = ["blender", "auditor"];

export const ROOT = join(import.meta.dir, "..");

export function isKind(v: unknown): v is Kind {
  return v === "blender" || v === "auditor";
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
    return adapted.includes("{domain}") ? adapted : null;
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
