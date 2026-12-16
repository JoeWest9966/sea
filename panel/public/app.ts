import { chooseGrid } from "./grid.ts";

interface Stats {
  pages: number;
  audits: number;
  tools: number;
}

interface Job {
  id: number;
  kind: string;
  domain: string;
  status: string;
  exit_code: number | null;
  error: string | null;
  output: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface TrancoStatus {
  active: boolean;
  exclude_top: number;
  limit: number | null;
  enqueued: number;
  error: string | null;
}

interface PendingStatus {
  active: boolean;
  limit: number | null;
  enqueued: number;
  waiting: boolean;
  error: string | null;
}

interface SchedulerStatus {
  concurrency: number;
  auditor_concurrency: number;
  counts: { queued: number; running: number; done: number; failed: number };
  running: number;
  active: boolean;
  tranco: TrancoStatus | null;
  pending: PendingStatus | null;
  jobs: Job[];
}

interface Commands {
  blender: string;
  auditor: string;
}

/** 首页：等分格子，按视口宽高比算「几列几行」，每块尽量接近正方形。 */
function setupHome(): void {
  const screens = document.querySelector<HTMLElement>(".screens");
  if (!screens) return;
  const GAP = 1;

  const layout = (): void => {
    const n = screens.children.length;
    if (!n) return;
    const w = screens.clientWidth;
    const h = screens.clientHeight;
    if (!w || !h) return;
    const best = chooseGrid(n, w, h, GAP);
    if (!best) return;

    screens.style.setProperty("--cols", String(best.cols));
    screens.style.setProperty("--rows", String(best.rows));
    screens.style.setProperty("--cell", `${Math.round(Math.min(best.cw, best.ch))}px`);

    const cell = Math.min(best.cw, best.ch);
    screens.classList.toggle("is-tight", cell < 200);
    screens.classList.toggle("is-tiny", cell < 120);
  };

  let frame = 0;
  const schedule = (): void => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(layout);
  };

  layout();
  window.addEventListener("resize", schedule);
  window.addEventListener("orientationchange", schedule);
  if ("ResizeObserver" in window) new ResizeObserver(schedule).observe(screens);
}

async function loadStats(): Promise<Stats | null> {
  try {
    const res = await fetch("/api/stats");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as Stats;
  } catch {
    return null;
  }
}

async function setupCounters(): Promise<void> {
  const page = document.body.dataset.page;
  const counter = document.getElementById("count");
  const toolCounter = document.getElementById("tool-count");
  const tiles = [...document.querySelectorAll<HTMLElement>(".tile [data-stat]")];
  if (!counter && !toolCounter && tiles.length === 0) return;

  const stats = await loadStats();
  if (counter) {
    const key = page === "blender" ? "pages" : "audits";
    counter.textContent = stats ? String(stats[key]) : "加载失败";
  }
  if (toolCounter) {
    toolCounter.textContent = stats ? String(stats.tools) : "加载失败";
  }
  for (const el of tiles) {
    const key = el.dataset.stat as keyof Stats;
    el.textContent = stats ? `${stats[key]} 条` : "— 条";
  }
}

function fmtDuration(job: Job): string {
  if (!job.started_at) return "—";
  const start = new Date(job.started_at).getTime();
  const end = job.finished_at ? new Date(job.finished_at).getTime() : Date.now();
  const sec = Math.max(0, (end - start) / 1000);
  return sec < 60 ? `${sec.toFixed(1)}s` : `${Math.floor(sec / 60)}m${Math.round(sec % 60)}s`;
}

function setupScheduler(): void {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const concurrency = $<HTMLInputElement>("concurrency");
  const auditorConcurrency = $<HTMLInputElement>("auditor-concurrency");
  const kind = $<HTMLSelectElement>("kind");
  const source = $<HTMLSelectElement>("source");
  const domainsField = $<HTMLElement>("domains-field");
  const trancoFields = $<HTMLElement>("tranco-fields");
  const pendingFields = $<HTMLElement>("pending-fields");
  const excludeTop = $<HTMLInputElement>("exclude-top");
  const limit = $<HTMLInputElement>("limit");
  const auditLimit = $<HTMLInputElement>("audit-limit");
  const domains = $<HTMLTextAreaElement>("domains");
  const msg = $<HTMLParagraphElement>("msg");
  const statusLine = $<HTMLSpanElement>("status-line");
  const runningList = $<HTMLDivElement>("running-list");
  const failedList = $<HTMLDivElement>("failed-list");
  const cmdBlender = $<HTMLTextAreaElement>("cmd-blender");
  const cmdAuditor = $<HTMLTextAreaElement>("cmd-auditor");

  const say = (text: string): void => {
    msg.textContent = text;
  };

  async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`/api/scheduler${path}`, {
      headers: { "content-type": "application/json" },
      ...init,
    });
    const data = (await res.json()) as T & { error?: string };
    if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
    return data;
  }

  let concurrencyTouched = false;
  let auditorConcurrencyTouched = false;

  const trancoOption = source.querySelector<HTMLOptionElement>('option[value="tranco"]')!;
  const pendingOption = source.querySelector<HTMLOptionElement>('option[value="audit_pending"]')!;

  function syncSource(): void {
    const isAuditor = kind.value === "auditor";
    trancoOption.hidden = isAuditor;
    trancoOption.disabled = isAuditor;
    pendingOption.hidden = !isAuditor;
    pendingOption.disabled = !isAuditor;
    if (isAuditor && source.value === "tranco") source.value = "audit_pending";
    if (!isAuditor && source.value === "audit_pending") source.value = "list";
    const tranco = source.value === "tranco" && !isAuditor;
    const pending = source.value === "audit_pending" && isAuditor;
    domainsField.hidden = tranco || pending;
    trancoFields.hidden = !tranco;
    pendingFields.hidden = !pending;
  }
  kind.addEventListener("change", () => {
    if (kind.value === "auditor") source.value = "audit_pending";
    else if (source.value === "audit_pending") source.value = "list";
    syncSource();
  });
  source.addEventListener("change", syncSource);
  syncSource();

  function renderJobLine(job: Job, withError: boolean): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "job-line";
    const parts: [string, string][] = [
      [job.kind, "mono muted"],
      [job.domain, ""],
      [fmtDuration(job), "mono muted"],
    ];
    if (withError && job.error) parts.push([job.error, "error"]);
    for (const [text, cls] of parts) {
      const span = document.createElement("span");
      if (cls) span.className = cls;
      span.textContent = text;
      if (cls === "error") span.title = text;
      row.append(span);
    }
    return row;
  }

  function renderLists(jobs: Job[]): void {
    const running = jobs.filter((j) => j.status === "running");
    const failed = jobs.filter((j) => j.status === "failed").slice(0, 5);

    runningList.replaceChildren();
    if (running.length === 0) runningList.textContent = "—";
    else for (const job of running) runningList.append(renderJobLine(job, false));

    failedList.replaceChildren();
    if (failed.length === 0) failedList.textContent = "—";
    else for (const job of failed) failedList.append(renderJobLine(job, true));
  }

  async function refresh(): Promise<void> {
    try {
      const s = await api<SchedulerStatus>("/status");
      const tranco = s.tranco?.active
        ? ` · Tranco 无限运行中（已入队 ${s.tranco.enqueued}）`
        : s.tranco?.error
          ? ` · Tranco 错误：${s.tranco.error}`
          : "";
      const pending = s.pending?.active
        ? ` · 待判定运行中（已入队 ${s.pending.enqueued}${s.pending.waiting ? "，等待新页面" : ""}）`
        : s.pending?.error
          ? ` · 待判定错误：${s.pending.error}`
          : "";
      statusLine.textContent =
        `并发 blender ${s.concurrency} / auditor ${s.auditor_concurrency} · 运行 ${s.counts.running} · 排队 ${s.counts.queued} · 完成 ${s.counts.done} · 失败 ${s.counts.failed}${tranco}${pending}`;
      if (!concurrencyTouched && document.activeElement !== concurrency) {
        concurrency.value = String(s.concurrency);
      }
      if (!auditorConcurrencyTouched && document.activeElement !== auditorConcurrency) {
        auditorConcurrency.value = String(s.auditor_concurrency);
      }
      renderLists(s.jobs);
    } catch (err) {
      statusLine.textContent = err instanceof Error ? err.message : "连接失败";
    }
  }

  async function loadCommands(): Promise<void> {
    try {
      const cmds = await api<Commands>("/commands");
      cmdBlender.value = cmds.blender;
      cmdAuditor.value = cmds.auditor;
    } catch (err) {
      say(`读取命令失败：${err instanceof Error ? err.message : err}`);
    }
  }

  $("save-concurrency").addEventListener("click", async () => {
    try {
      const res = await api<{ concurrency: number; auditor_concurrency: number }>("/concurrency", {
        method: "POST",
        body: JSON.stringify({
          concurrency: Number(concurrency.value),
          auditor_concurrency: Number(auditorConcurrency.value),
        }),
      });
      concurrencyTouched = false;
      auditorConcurrencyTouched = false;
      say(`并发已设为 blender ${res.concurrency} / auditor ${res.auditor_concurrency}`);
      await refresh();
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
    }
  });

  $("start").addEventListener("click", async () => {
    try {
      if (source.value === "audit_pending" && kind.value === "auditor") {
        const rawLimit = auditLimit.value.trim();
        const res = await api<{ ids: number[] }>("/jobs", {
          method: "POST",
          body: JSON.stringify({
            kind: "auditor",
            source: "audit_pending",
            limit: rawLimit === "" ? null : Number(rawLimit),
          }),
        });
        say(
          rawLimit === "" || Number(rawLimit) === 0
            ? `待判定无限任务已启动（首批 ${res.ids.length} 个）`
            : `已加入 ${res.ids.length} 个待判定任务`,
        );
        await refresh();
        return;
      }
      if (source.value === "tranco" && kind.value === "blender") {
        const exclude = Number(excludeTop.value);
        const rawLimit = limit.value.trim();
        const res = await api<{ ids: number[] }>("/jobs", {
          method: "POST",
          body: JSON.stringify({
            kind: "blender",
            source: "tranco",
            exclude_top: exclude,
            limit: rawLimit === "" ? null : Number(rawLimit),
          }),
        });
        say(
          rawLimit === "" || Number(rawLimit) === 0
            ? `Tranco 无限任务已启动（首批 ${res.ids.length} 个）`
            : `已加入 ${res.ids.length} 个 Tranco 随机任务`,
        );
        await refresh();
        return;
      }
      const list = domains.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (list.length === 0) {
        say("请先填域名");
        return;
      }
      const res = await api<{ ids: number[] }>("/jobs", {
        method: "POST",
        body: JSON.stringify({ kind: kind.value, domains: list }),
      });
      domains.value = "";
      say(`已加入 ${res.ids.length} 个任务`);
      await refresh();
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
    }
  });

  $("stop").addEventListener("click", async () => {
    try {
      await api("/stop", { method: "POST", body: "{}" });
      say("已停止");
      await refresh();
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
    }
  });

  for (const btn of document.querySelectorAll<HTMLButtonElement>("[data-save-cmd]")) {
    btn.addEventListener("click", async () => {
      const which = btn.dataset.saveCmd as keyof Commands;
      const textarea = which === "blender" ? cmdBlender : cmdAuditor;
      try {
        await api(`/commands/${which}`, {
          method: "PUT",
          body: JSON.stringify({ command: textarea.value }),
        });
        say(`${which} 命令已保存`);
      } catch (err) {
        say(err instanceof Error ? err.message : String(err));
      }
    });
  }

  void loadCommands();
  void refresh();
  setInterval(() => void refresh(), 1500);
}

async function main(): Promise<void> {
  setupHome();
  const page = document.body.dataset.page;
  if (page === "scheduler") {
    setupScheduler();
    return;
  }
  await setupCounters();
}

void main();
