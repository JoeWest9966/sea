import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type Kind = "blender" | "auditor";
export const KINDS: Kind[] = ["blender", "auditor"];

export const ROOT = join(import.meta.dir, "..");

export function isKind(v: unknown): v is Kind {
  return v === "blender" || v === "auditor";
}

function configFile(kind: Kind): string {
  return join(import.meta.dir, `${kind}.json`);
}

export async function loadCommand(kind: Kind): Promise<string> {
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
