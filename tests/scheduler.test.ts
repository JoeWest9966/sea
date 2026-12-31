import { test, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Scheduler } from "../scheduler/runner.ts";
import { startSchedulerServer } from "../scheduler/server.ts";
import { loadCommand, saveCommand } from "../scheduler/config.ts";

function tmp(): { dir: string; db: string } {
  const dir = mkdtempSync(join(tmpdir(), "sea-sched-"));
  return { dir, db: join(dir, "scheduler.db") };
}

async function waitFor(fn: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await Bun.sleep(20);
  }
  throw new Error("waitFor timeout");
}

test("scheduler：按并发跑任务并落状态", async () => {
  const { dir, db } = tmp();
  const s = new Scheduler({
    dbPath: db,
    commandFor: async () => "echo {domain}",
    cwd: dir,
  });
  try {
    s.setConcurrency(2);
    const ids = s.enqueue("blender", ["a.com", "b.com", "c.com"]);
    expect(ids).toHaveLength(3);
    await waitFor(() => s.getStatus().counts.done === 3);
    const status = s.getStatus();
    expect(status.counts).toEqual({ queued: 0, running: 0, done: 3, failed: 0 });
    expect(status.jobs[0]?.output).toContain("c.com");
    expect(status.active).toBe(false);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：失败命令记录 exit_code 和错误", async () => {
  const { dir, db } = tmp();
  const s = new Scheduler({
    dbPath: db,
    commandFor: async () => "echo boom >&2; exit 3",
    cwd: dir,
    releasePending: async () => {},
  });
  try {
    s.enqueue("auditor", ["x.com"]);
    await waitFor(() => s.getStatus().counts.failed === 1);
    const job = s.getStatus().jobs[0]!;
    expect(job.status).toBe("failed");
    expect(job.exit_code).toBe(3);
    expect(job.error).toContain("boom");
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：并发数持久化 + 校验非法域名", async () => {
  const { dir, db } = tmp();
  const s = new Scheduler({ dbPath: db, commandFor: async () => "true", cwd: dir });
  try {
    s.setConcurrency(5);
    s.setAuditorConcurrency(40);
    s.setPinscanConcurrency(4);
    expect(s.getStatus().concurrency).toBe(5);
    expect(s.getStatus().auditor_concurrency).toBe(40);
    expect(s.getStatus().pinscan_concurrency).toBe(4);
    expect(() => s.enqueue("blender", ["bad domain; rm -rf /"])).toThrow(/非法域名/);
    expect(() => s.enqueue("blender", [])).toThrow(/没有域名/);
  } finally {
    s.close();
  }
  const s2 = new Scheduler({ dbPath: db, commandFor: async () => "true", cwd: dir });
  try {
    expect(s2.getStatus().concurrency).toBe(5);
    expect(s2.getStatus().auditor_concurrency).toBe(40);
    expect(s2.getStatus().pinscan_concurrency).toBe(4);
  } finally {
    s2.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：停止清空排队并杀掉运行中任务", async () => {
  const { dir, db } = tmp();
  const s = new Scheduler({ dbPath: db, commandFor: async () => "sleep 5", cwd: dir });
  try {
    s.setConcurrency(1);
    s.enqueue("blender", ["a.com", "b.com"]);
    await waitFor(() => s.getStatus().counts.running === 1);
    s.stop();
    const status = s.getStatus();
    expect(status.counts.running).toBe(0);
    expect(status.counts.queued).toBe(0);
    expect(status.counts.failed).toBe(1);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：HTTP API 状态 / 入队 / 并发 / 停止 / 命令读写", async () => {
  const originalBlender = await loadCommand("blender");
  const { dir, db } = tmp();
  const { server, scheduler } = startSchedulerServer({
    dbPath: db,
    port: 0,
    hostname: "127.0.0.1",
    commandFor: async () => "echo {domain}",
    cwd: dir,
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    expect((await post("/api/concurrency", { concurrency: 3, auditor_concurrency: 2 })).status).toBe(200);
    const enq = await post("/api/jobs", { kind: "blender", domains: ["a.com"] });
    expect(enq.status).toBe(200);
    await waitFor(() => scheduler.getStatus().counts.done === 1);
    const status = (await (await fetch(`${base}/api/status`)).json()) as { concurrency: number; counts: { done: number } };
    expect(status.concurrency).toBe(3);
    expect(status.counts.done).toBe(1);

    const bad = await post("/api/jobs", { kind: "blender", domains: ["bad domain"] });
    expect(bad.status).toBe(422);

    const cmds = (await (await fetch(`${base}/api/commands`)).json()) as {
      blender: string;
      auditor: string;
      pinscan: string;
    };
    expect(cmds.blender).toContain("{domain}");
    expect(cmds.auditor).toContain("sea-auditor");
    expect(cmds.pinscan).toContain("{domain}");

    const put = await fetch(`${base}/api/commands/blender`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo {domain}" }),
    });
    expect(put.status).toBe(200);
    const badStop = await post("/api/stop", { kind: "bad" });
    expect(badStop.status).toBe(422);
    const stopBlender = await post("/api/stop", { kind: "blender" });
    expect(stopBlender.status).toBe(200);

    const noPlaceholder = await fetch(`${base}/api/commands/blender`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ command: "echo hi" }),
    });
    expect(noPlaceholder.status).toBe(422);
  } finally {
    await saveCommand("blender", originalBlender);
    server.stop(true);
    scheduler.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：无限来源遇临时错误保持运行并自动重试", async () => {
  const { dir, db } = tmp();
  let trancoAttempts = 0;
  let pendingAttempts = 0;
  const s = new Scheduler({
    dbPath: db,
    commandFor: async () => "printf ok",
    cwd: dir,
    retryBaseMs: 15,
    retryMaxMs: 40,
    pendingPollMs: 15,
    sampleTranco: async () => {
      trancoAttempts += 1;
      if (trancoAttempts <= 2) throw new Error("socket closed");
      if (trancoAttempts === 3) return ["oktranco.com"];
      return [];
    },
    samplePending: async () => {
      pendingAttempts += 1;
      if (pendingAttempts <= 2) throw new Error("socket closed");
      if (pendingAttempts === 3) return ["okpending.com"];
      return [];
    },
    releasePending: async () => {},
  });
  try {
    await s.startTranco({ excludeTop: 100000, limit: null });
    await s.startPending({ limit: null });
    let st = s.getStatus();
    expect(st.tranco?.active).toBe(true);
    expect(st.pending?.active).toBe(true);
    expect(st.tranco?.error).toContain("socket closed");
    expect(st.pending?.error).toContain("socket closed");

    await waitFor(() => {
      const x = s.getStatus();
      return (
        x.jobs.some((j) => j.kind === "blender" && j.domain === "oktranco.com") &&
        x.jobs.some((j) => j.kind === "auditor" && j.domain === "okpending.com")
      );
    });
    st = s.getStatus();
    expect(st.tranco?.active).toBe(true);
    expect(st.pending?.active).toBe(true);
    expect(st.tranco?.error).toBeNull();
    expect(st.pending?.error).toBeNull();
    expect(trancoAttempts).toBeGreaterThanOrEqual(3);
    expect(pendingAttempts).toBeGreaterThanOrEqual(3);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：按任务类型单独停止", async () => {
  const { dir, db } = tmp();
  let trancoCalls = 0;
  let pendingCalls = 0;
  const s = new Scheduler({
    dbPath: db,
    commandFor: async () => "sleep 5",
    cwd: dir,
    sampleTranco: async ({ count }) => Array.from({ length: count }, () => `t${++trancoCalls}.com`),
    samplePending: async ({ count }) => Array.from({ length: count }, () => `p${++pendingCalls}.com`),
    releasePending: async () => {},
  });
  try {
    s.setConcurrency(1);
    s.setAuditorConcurrency(1);
    await s.startTranco({ excludeTop: 100000, limit: null });
    await s.startPending({ limit: null });
    await waitFor(() => {
      const st = s.getStatus();
      return (
        st.jobs.some((j) => j.kind === "blender" && j.status === "running") &&
        st.jobs.some((j) => j.kind === "auditor" && j.status === "running")
      );
    });

    s.stop("blender");
    let st = s.getStatus();
    expect(st.tranco?.active).toBe(false);
    expect(st.pending?.active).toBe(true);
    expect(st.jobs.filter((j) => j.kind === "blender" && (j.status === "running" || j.status === "queued"))).toHaveLength(0);
    await waitFor(() => s.getStatus().jobs.some((j) => j.kind === "auditor" && j.status === "running"));

    s.stop("auditor");
    st = s.getStatus();
    expect(st.pending?.active).toBe(false);
    expect(st.running).toBe(0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：Tranco 指定数量 + 无限运行直到停止", async () => {
  const { dir, db } = tmp();
  let calls = 0;
  const s = new Scheduler({
    dbPath: db,
    commandFor: async () => "echo {domain}",
    cwd: dir,
    sampleTranco: async ({ count, exclude }) => {
      calls += 1;
      return Array.from({ length: count }, (_, i) => `t${calls}-${exclude.length}-${i}.com`);
    },
  });
  try {
    s.setConcurrency(1);
    const ids = await s.startTranco({ excludeTop: 100000, limit: 3 });
    expect(ids).toHaveLength(3);
    await waitFor(() => s.getStatus().counts.done === 3);
    expect(s.getStatus().tranco).toBeNull();

    // 无限模式：持续补队列，stop 后停止
    const first = await s.startTranco({ excludeTop: 100000, limit: null });
    expect(first.length).toBeGreaterThan(0);
    await waitFor(() => s.getStatus().counts.done >= 5);
    const running = s.getStatus();
    expect(running.tranco?.active).toBe(true);
    s.stop();
    const stopped = s.getStatus();
    expect(stopped.tranco?.active).toBe(false);
    expect(stopped.counts.running).toBe(0);
    expect(stopped.counts.queued).toBe(0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：auditor 待判定队列指定数量 + 无限等待新页面", async () => {
  const { dir, db } = tmp();
  const released: string[] = [];
  const seenModels: string[] = [];
  let available: string[] = ["p1.com", "p2.com"];
  const s = new Scheduler({
    dbPath: db,
    commandFor: async (kind) =>
      kind === "auditor"
        ? "echo --provider wb2api --model cn:hy4flash-free {domain}"
        : "echo {domain}",
    cwd: dir,
    samplePending: async ({ count, model }) => {
      seenModels.push(model);
      return available.splice(0, count);
    },
    releasePending: async (domain) => {
      released.push(domain);
    },
    pendingPollMs: 20,
  });
  try {
    s.setConcurrency(2);
    const ids = await s.startPending({ limit: 2 });
    expect(ids).toHaveLength(2);
    expect(seenModels[0]).toBe("wb2api/cn:hy4flash-free");
    await waitFor(() => s.getStatus().counts.done === 2);
    expect(s.getStatus().run?.source).toBe("audit_pending");
    expect(s.getStatus().run?.status).toBe("done");
    expect(s.getStatus().pending).toBeNull();
    await waitFor(() => released.length === 2);
    expect(released.sort()).toEqual(["p1.com", "p2.com"]);

    // 无限模式：先空 → waiting；新页面出现后自动领取并跑
    available = [];
    const first = await s.startPending({ limit: null });
    expect(first).toEqual([]);
    await waitFor(() => s.getStatus().pending?.waiting === true);
    available = ["p3.com"];
    await waitFor(() => s.getStatus().counts.done === 1);
    expect(s.getStatus().pending?.active).toBe(true);
    await waitFor(() => released.includes("p3.com"));

    s.stop();
    const stopped = s.getStatus();
    expect(stopped.pending?.active).toBe(false);
    expect(stopped.counts.running).toBe(0);
    expect(stopped.counts.queued).toBe(0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：HTTP API 待判定队列来源", async () => {
  const { dir, db } = tmp();
  const { server, scheduler } = startSchedulerServer({
    dbPath: db,
    port: 0,
    hostname: "127.0.0.1",
    commandFor: async () => "echo {domain}",
    samplePending: async () => ["a.com"],
    releasePending: async () => {},
    cwd: dir,
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const ok = await post("/api/jobs", { kind: "auditor", source: "audit_pending", limit: 1 });
    expect(ok.status).toBe(200);
    await waitFor(() => scheduler.getStatus().counts.done === 1);
    const badKind = await post("/api/jobs", { kind: "blender", source: "audit_pending", limit: 1 });
    expect(badKind.status).toBe(422);
  } finally {
    server.stop(true);
    scheduler.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：任务明细只保留最近 20 条，run 汇总保留计数", async () => {
  const { dir, db } = tmp();
  const s = new Scheduler({ dbPath: db, commandFor: async () => "echo {domain}", cwd: dir });
  try {
    s.setConcurrency(5);
    const domains = Array.from({ length: 30 }, (_, i) => `d${i}.com`);
    s.enqueue("blender", domains);
    await waitFor(() => s.getStatus().counts.done === 30);
    const status = s.getStatus();
    expect(status.run?.done).toBe(30);
    expect(status.run?.status).toBe("done");
    expect(status.jobs.length).toBe(20);
    expect((s.db.query("SELECT COUNT(*) AS n FROM jobs").get() as { n: number }).n).toBe(20);
    expect((s.db.query("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(1);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：命令配置文件可读写", async () => {
  const original = await loadCommand("blender");
  try {
    await saveCommand("blender", "echo {domain}");
    expect(await loadCommand("blender")).toBe("echo {domain}");
  } finally {
    await saveCommand("blender", original);
  }
});

test("config：auditor 命令从 piforme 模板同步，断开时回退本地", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sea-cmd-"));
  const prevDir = process.env.SEA_COMMANDS_DIR;
  const prevApi = process.env.PIFORME_API;
  const mock = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      return Response.json({
        ok: true,
        data: {
          templates: [
            {
              id: "sea-auditor",
              name: "sea-auditor",
              command:
                "cd '/var/项目/sea' && pi -p --provider subq --model subq-savant-latest --thinking high --no-session -n sea-auditor '用 sea-auditor 技能判定这个域名：$1'",
              problem: null,
              archived: false,
            },
          ],
        },
      });
    },
  });
  process.env.SEA_COMMANDS_DIR = dir;
  process.env.PIFORME_API = `http://127.0.0.1:${mock.port}`;
  try {
    const cmd = await loadCommand("auditor");
    expect(cmd).toContain("--provider subq --model subq-savant-latest");
    expect(cmd).toContain("env -u PI_SESSION_FILE");
    expect(cmd).toContain("/opt/sea");
    expect(cmd).toContain("SEA_REMOTE_CONFIG=/opt/sea/data/remote.json");
    expect(cmd).not.toContain("SEA_DB=");
    expect(cmd).toContain("ssh ");
    expect(cmd).toContain("root@100.114.84.54");
    expect(cmd).toContain("/root/.ssh/sea_debian13");
    expect(cmd).toContain("KexAlgorithms=curve25519-sha256");
    expect(cmd).toContain("用 sea-auditor 技能判定这个域名：{domain}");
    expect(cmd).not.toContain("$1");
    expect(cmd).not.toContain("/var/项目/sea");
    const saved = JSON.parse(readFileSync(join(dir, "auditor.json"), "utf-8")) as { command: string };
    expect(saved.command).toBe(cmd);

    process.env.PIFORME_API = "http://127.0.0.1:1";
    const fallback = await loadCommand("auditor");
    expect(fallback).toBe(cmd);
  } finally {
    mock.stop(true);
    if (prevDir === undefined) delete process.env.SEA_COMMANDS_DIR;
    else process.env.SEA_COMMANDS_DIR = prevDir;
    if (prevApi === undefined) delete process.env.PIFORME_API;
    else process.env.PIFORME_API = prevApi;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：pinscan 待预筛队列并发 + 无限等待新工具站", async () => {
  const { dir, db } = tmp();
  const released: string[] = [];
  let available: string[] = ["s1.com", "s2.com", "s3.com"];
  let maxRunning = 0;
  const s = new Scheduler({
    dbPath: db,
    commandFor: async () => "echo {domain}",
    cwd: dir,
    samplePinPending: async ({ count }) => available.splice(0, count),
    releasePinPending: async (domain) => {
      released.push(domain);
    },
    pendingPollMs: 20,
  });
  try {
    s.setConcurrency(1);
    s.setPinscanConcurrency(2);
    const ids = await s.startPinPending({ limit: 2 });
    expect(ids).toHaveLength(2);
    await waitFor(() => s.getStatus().counts.done === 2);
    expect(s.getStatus().run?.source).toBe("pin_pending");
    expect(s.getStatus().run?.status).toBe("done");
    expect(s.getStatus().pin_pending).toBeNull();
    await waitFor(() => released.length === 2);
    expect(released.sort()).toEqual(["s1.com", "s2.com"]);

    // 无限模式：先空 → waiting；新工具站出现后自动领取并跑
    available = [];
    const first = await s.startPinPending({ limit: null });
    expect(first).toEqual([]);
    await waitFor(() => s.getStatus().pin_pending?.waiting === true);
    available = ["s4.com"];
    await waitFor(() => s.getStatus().counts.done === 1);
    expect(s.getStatus().pin_pending?.active).toBe(true);
    await waitFor(() => released.includes("s4.com"));

    // 继续补一个确认并发上限不越界
    available = ["s5.com", "s6.com", "s7.com"];
    await waitFor(() => s.getStatus().jobs.filter((j) => j.kind === "pinscan" && j.status === "running").length <= 2);
    maxRunning = Math.max(maxRunning, s.getStatus().jobs.filter((j) => j.kind === "pinscan" && j.status === "running").length);
    expect(maxRunning).toBeLessThanOrEqual(2);

    s.stop();
    const stopped = s.getStatus();
    expect(stopped.pin_pending?.active).toBe(false);
    expect(stopped.counts.running).toBe(0);
    expect(stopped.counts.queued).toBe(0);
  } finally {
    s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scheduler：HTTP API pinscan 待预筛来源 + 并发", async () => {
  const { dir, db } = tmp();
  const { server, scheduler } = startSchedulerServer({
    dbPath: db,
    port: 0,
    hostname: "127.0.0.1",
    commandFor: async () => "echo {domain}",
    samplePinPending: async () => ["a.com"],
    releasePinPending: async () => {},
    cwd: dir,
  });
  try {
    const base = `http://127.0.0.1:${server.port}`;
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const conc = await post("/api/concurrency", { pinscan_concurrency: 3 });
    expect(conc.status).toBe(200);
    expect(((await conc.json()) as { pinscan_concurrency: number }).pinscan_concurrency).toBe(3);
    const ok = await post("/api/jobs", { kind: "pinscan", source: "pin_pending", limit: 1 });
    expect(ok.status).toBe(200);
    await waitFor(() => scheduler.getStatus().counts.done === 1);
    const badKind = await post("/api/jobs", { kind: "blender", source: "pin_pending", limit: 1 });
    expect(badKind.status).toBe(422);
    const stop = await post("/api/stop", { kind: "pinscan" });
    expect(stop.status).toBe(200);
  } finally {
    server.stop(true);
    scheduler.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
