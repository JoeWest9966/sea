import { join } from "node:path";
import { isKind, loadCommand, saveCommand, type Kind } from "./config.ts";
import {
  Scheduler,
  type PinPendingSampleOptions,
  type PendingSampleOptions,
  type SchedulerOptions,
  type TrancoSampleOptions,
} from "./runner.ts";

export interface SchedulerServerOptions {
  dbPath?: string;
  port?: number;
  hostname?: string;
  commandFor?: (kind: Kind) => Promise<string>;
  cwd?: string;
  sampleTranco?: (opts: TrancoSampleOptions) => Promise<string[]>;
  samplePending?: (opts: PendingSampleOptions) => Promise<string[]>;
  releasePending?: (domain: string) => Promise<void>;
  samplePinPending?: (opts: PinPendingSampleOptions) => Promise<string[]>;
  releasePinPending?: (domain: string) => Promise<void>;
  pendingPollMs?: number;
}

function json(data: unknown, status = 200): Response {
  return Response.json(data, { status });
}

export function startSchedulerServer(opts: SchedulerServerOptions = {}) {
  const dbPath = opts.dbPath ?? process.env.SEA_SCHEDULER_DB ?? join(import.meta.dir, "../data/scheduler.db");
  const hostname = opts.hostname ?? "0.0.0.0";
  const port = opts.port ?? Number(process.env.SEA_SCHEDULER_PORT ?? 8101);
  const schedulerOpts: SchedulerOptions = {
    dbPath,
    commandFor: opts.commandFor,
    cwd: opts.cwd,
    sampleTranco: opts.sampleTranco,
    samplePending: opts.samplePending,
    releasePending: opts.releasePending,
    samplePinPending: opts.samplePinPending,
    releasePinPending: opts.releasePinPending,
    pendingPollMs: opts.pendingPollMs,
  };
  const scheduler = new Scheduler(schedulerOpts);

  const server = Bun.serve({
    hostname,
    port,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      try {
        if (req.method === "GET" && pathname === "/api/status") {
          return json(scheduler.getStatus());
        }
        if (req.method === "POST" && pathname === "/api/jobs") {
          const body = (await req.json()) as {
            kind?: unknown;
            domains?: unknown;
            domain?: unknown;
            source?: unknown;
            exclude_top?: unknown;
            limit?: unknown;
          };
          const kind = body.kind;
          if (!isKind(kind)) return json({ error: "kind 必须是 blender、auditor 或 pinscan" }, 422);
          if (body.source === "tranco") {
            if (kind !== "blender") return json({ error: "Tranco 随机采样只支持 blender" }, 422);
            const excludeTop = Number(body.exclude_top ?? 100000);
            const rawLimit = body.limit;
            const limit =
              rawLimit === null || rawLimit === undefined || rawLimit === "" || Number(rawLimit) === 0
                ? null
                : Number(rawLimit);
            const ids = await scheduler.startTranco({ excludeTop, limit });
            return json({ ok: true, ids, status: scheduler.getStatus() });
          }
          if (body.source === "audit_pending") {
            if (kind !== "auditor") return json({ error: "待判定队列只支持 auditor" }, 422);
            const rawLimit = body.limit;
            const limit =
              rawLimit === null || rawLimit === undefined || rawLimit === "" || Number(rawLimit) === 0
                ? null
                : Number(rawLimit);
            const ids = await scheduler.startPending({ limit });
            return json({ ok: true, ids, status: scheduler.getStatus() });
          }
          if (body.source === "pin_pending") {
            if (kind !== "pinscan") return json({ error: "待预筛队列只支持 pinscan" }, 422);
            const rawLimit = body.limit;
            const limit =
              rawLimit === null || rawLimit === undefined || rawLimit === "" || Number(rawLimit) === 0
                ? null
                : Number(rawLimit);
            const ids = await scheduler.startPinPending({ limit });
            return json({ ok: true, ids, status: scheduler.getStatus() });
          }
          let domains: string[];
          if (Array.isArray(body.domains)) domains = body.domains.map(String);
          else if (typeof body.domain === "string") domains = [body.domain];
          else if (typeof body.domains === "string") domains = body.domains.split(/\r?\n/);
          else return json({ error: "缺少 domains" }, 422);
          const ids = scheduler.enqueue(kind, domains);
          return json({ ok: true, ids, status: scheduler.getStatus() });
        }
        if (req.method === "POST" && pathname === "/api/concurrency") {
          const body = (await req.json()) as {
            concurrency?: unknown;
            auditor_concurrency?: unknown;
            pinscan_concurrency?: unknown;
          };
          if (
            body.concurrency === undefined &&
            body.auditor_concurrency === undefined &&
            body.pinscan_concurrency === undefined
          ) {
            return json({ error: "需要 concurrency / auditor_concurrency / pinscan_concurrency" }, 422);
          }
          if (body.concurrency !== undefined) scheduler.setConcurrency(Number(body.concurrency));
          if (body.auditor_concurrency !== undefined) scheduler.setAuditorConcurrency(Number(body.auditor_concurrency));
          if (body.pinscan_concurrency !== undefined) scheduler.setPinscanConcurrency(Number(body.pinscan_concurrency));
          const st = scheduler.getStatus();
          return json({
            ok: true,
            concurrency: st.concurrency,
            auditor_concurrency: st.auditor_concurrency,
            pinscan_concurrency: st.pinscan_concurrency,
          });
        }
        if (req.method === "POST" && pathname === "/api/stop") {
          const body = (await req.json().catch(() => ({}))) as { kind?: unknown };
          if (body.kind !== undefined && !isKind(body.kind)) {
            return json({ error: "kind 必须是 blender、auditor 或 pinscan" }, 422);
          }
          scheduler.stop(body.kind);
          return json({ ok: true, status: scheduler.getStatus() });
        }
        if (req.method === "GET" && pathname === "/api/commands") {
          return json({
            blender: await loadCommand("blender"),
            auditor: await loadCommand("auditor"),
            pinscan: await loadCommand("pinscan"),
          });
        }
        if (req.method === "PUT" && pathname.startsWith("/api/commands/")) {
          const kind = pathname.slice("/api/commands/".length);
          if (!isKind(kind)) return json({ error: "未知任务类型" }, 422);
          const body = (await req.json()) as { command?: unknown };
          if (typeof body.command !== "string" || !body.command.trim()) {
            return json({ error: "command 不能为空" }, 422);
          }
          if (!body.command.includes("{domain}")) {
            return json({ error: "command 必须包含 {domain} 占位符" }, 422);
          }
          await saveCommand(kind, body.command.trim());
          return json({ ok: true, kind, command: body.command.trim() });
        }
        return json({ error: "not found" }, 404);
      } catch (err) {
        return json({ error: err instanceof Error ? err.message : String(err) }, 422);
      }
    },
  });

  return { server, scheduler };
}

if (import.meta.main) {
  const { server } = startSchedulerServer();
  console.log(`sea scheduler: http://${server.hostname}:${server.port}/`);
}
