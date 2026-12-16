#!/usr/bin/env bun
import { captureMany, getPage, openDb, pageStats, type CaptureResult } from "./index.ts";
import { loadConfig } from "./config.ts";
import { dbPath } from "./config.ts";

function usage(): void {
  console.log(`blender CLI
  bun run blender/cli.ts capture [--no-store] [--concurrency N] <domain|url> ...
  bun run blender/cli.ts show <domain|url>
  bun run blender/cli.ts stats
`);
}

function summarize(r: CaptureResult): string {
  const d = r.dom;
  const ctrl = d ? `in=${d.input} sel=${d.select} ta=${d.textarea} btn=${d.button} form=${d.form}` : "-";
  const st = r.http_status ?? "-";
  const err = r.error ?? "";
  const flags = `${r.stored ? "stored" : "nostore"}/${r.changed ? "changed" : "same"}#${r.fetch_count}`;
  return [
    r.domain.padEnd(28),
    String(st).padEnd(4),
    (r.title ?? "").slice(0, 40).padEnd(42),
    `text=${r.text_len}`.padEnd(11),
    ctrl.padEnd(34),
    flags.padEnd(18),
    err,
  ].join(" ");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const [cmd, ...rest] = args;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    return;
  }

  if (cmd === "capture") {
    let store = true;
    let concurrency = 1;
    const inputs: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--no-store") store = false;
      else if (a === "--concurrency") {
        concurrency = Number(rest[++i] ?? 1);
      } else inputs.push(a);
    }
    if (inputs.length === 0) {
      usage();
      process.exit(1);
    }
    const results = await captureMany(inputs, { store, concurrency });
    for (const r of results) console.log(summarize(r));
    return;
  }

  if (cmd === "show") {
    const input = rest[0];
    if (!input) {
      usage();
      process.exit(1);
    }
    const cfg = loadConfig();
    const db = openDb();
    try {
      const key = /^[a-z][a-z0-9+.-]*:\/\//i.test(input) ? input : `https://${input}`;
      const row = getPage(db, key) ?? getPage(db, input);
      if (!row) {
        console.log(`not found: ${input} (db=${dbPath(cfg)})`);
        return;
      }
      console.log(JSON.stringify(row, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (cmd === "stats") {
    const db = openDb();
    try {
      console.log(JSON.stringify(pageStats(db)));
    } finally {
      db.close();
    }
    return;
  }

  usage();
  process.exit(1);
}

await main();
