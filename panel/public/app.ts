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
  const msg = $<HTMLParagraphElement>("msg");
  const activeChips = $<HTMLDivElement>("active-chips");
  const metricRunning = $<HTMLElement>("metric-running");
  const metricQueued = $<HTMLElement>("metric-queued");
  const metricDone = $<HTMLElement>("metric-done");
  const metricFailed = $<HTMLElement>("metric-failed");
  const blenderRunningList = $<HTMLDivElement>("blender-running-list");
  const blenderRunningSummary = $<HTMLSpanElement>("blender-running-summary");
  const auditorRunningList = $<HTMLDivElement>("auditor-running-list");
  const auditorRunningSummary = $<HTMLSpanElement>("auditor-running-summary");
  const failedList = $<HTMLDivElement>("failed-list");

  const blenderSource = $<HTMLSelectElement>("blender-source");
  const blenderTrancoFields = $<HTMLElement>("blender-tranco-fields");
  const blenderDomainsField = $<HTMLElement>("blender-domains-field");
  const excludeTop = $<HTMLInputElement>("exclude-top");
  const limit = $<HTMLInputElement>("limit");
  const domainsBlender = $<HTMLTextAreaElement>("domains-blender");

  const auditorSource = $<HTMLSelectElement>("auditor-source");
  const auditorPendingFields = $<HTMLElement>("auditor-pending-fields");
  const auditorDomainsField = $<HTMLElement>("auditor-domains-field");
  const auditLimit = $<HTMLInputElement>("audit-limit");
  const domainsAuditor = $<HTMLTextAreaElement>("domains-auditor");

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
  let blenderActive = false;
  let auditorActive = false;

  function syncForms(): void {
    const tranco = blenderSource.value === "tranco";
    blenderTrancoFields.hidden = !tranco;
    blenderDomainsField.hidden = tranco;
    const pending = auditorSource.value === "audit_pending";
    auditorPendingFields.hidden = !pending;
    auditorDomainsField.hidden = pending;
  }
  blenderSource.addEventListener("change", syncForms);
  auditorSource.addEventListener("change", syncForms);
  syncForms();

  function renderJobLine(job: Job, withError: boolean): HTMLDivElement {
    const row = document.createElement("div");
    row.className = "job-line";

    const kind = document.createElement("span");
    kind.className = `tag tag--${job.kind}`;
    kind.textContent = job.kind;
    row.append(kind);

    const domain = document.createElement("span");
    domain.className = "job-domain";
    domain.textContent = job.domain;
    row.append(domain);

    const dur = document.createElement("span");
    dur.className = "job-dur";
    dur.textContent = fmtDuration(job);
    row.append(dur);

    if (withError && job.error) {
      const err = document.createElement("span");
      err.className = "error";
      err.textContent = job.error;
      err.title = job.error;
      row.append(err);
    }
    return row;
  }

  function renderChips(s: SchedulerStatus): void {
    activeChips.replaceChildren();
    const add = (text: string, cls: string, title?: string): void => {
      const chip = document.createElement("span");
      chip.className = `chip ${cls}`;
      chip.textContent = text;
      if (title) chip.title = title;
      activeChips.append(chip);
    };
    if (s.tranco?.active) {
      add(`Tranco 无限 · 已入队 ${s.tranco.enqueued}`, "chip--ok");
      if (s.tranco.error) add("Tranco 网络波动 · 自动重试中", "chip--warn", s.tranco.error);
    } else if (s.tranco?.error) {
      add(`Tranco 错误：${s.tranco.error}`, "chip--err");
    }
    if (s.pending?.active) {
      add(`待判定无限 · 已入队 ${s.pending.enqueued}${s.pending.waiting ? " · 等待新页面" : ""}`, "chip--ok");
      if (s.pending.error) add("待判定网络波动 · 自动重试中", "chip--warn", s.pending.error);
    } else if (s.pending?.error) {
      add(`待判定错误：${s.pending.error}`, "chip--err");
    }
    if (activeChips.childElementCount === 0) add("暂无运行中的无限任务", "chip--idle");
  }

  function renderKindRunning(
    kind: "blender" | "auditor",
    listEl: HTMLDivElement,
    summaryEl: HTMLSpanElement,
    jobs: Job[],
  ): void {
    const running = jobs
      .filter((j) => j.kind === kind && j.status === "running")
      .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""));
    listEl.replaceChildren();
    if (running.length === 0) {
      listEl.textContent = "—";
      summaryEl.textContent = "";
      return;
    }
    const shown = running.slice(0, 3);
    for (const job of shown) listEl.append(renderJobLine(job, false));
    summaryEl.textContent = `最近 ${shown.length} 条 / 共 ${running.length} 条`;
  }

  function renderLists(jobs: Job[]): void {
    const failed = jobs.filter((j) => j.status === "failed").slice(0, 5);
    renderKindRunning("blender", blenderRunningList, blenderRunningSummary, jobs);
    renderKindRunning("auditor", auditorRunningList, auditorRunningSummary, jobs);

    failedList.replaceChildren();
    if (failed.length === 0) failedList.textContent = "—";
    else for (const job of failed) failedList.append(renderJobLine(job, true));
  }

  function syncStartButtons(): void {
    const startBlender = $<HTMLButtonElement>("start-blender");
    const startAuditor = $<HTMLButtonElement>("start-auditor");
    startBlender.textContent = blenderActive ? "停止 blender" : "启动 blender";
    startBlender.className = blenderActive ? "btn btn--block btn--stop" : "btn btn--primary btn--block";
    startAuditor.textContent = auditorActive ? "停止 auditor" : "启动 auditor";
    startAuditor.className = auditorActive ? "btn btn--block btn--stop" : "btn btn--primary btn--block";
  }

  async function refresh(): Promise<void> {
    try {
      const s = await api<SchedulerStatus>("/status");
      const running = s.jobs.filter((j) => j.status === "running").length;
      const queued = s.jobs.filter((j) => j.status === "queued").length;
      metricRunning.textContent = String(running);
      metricQueued.textContent = String(queued);
      metricDone.textContent = String(s.counts.done);
      metricFailed.textContent = String(s.counts.failed);
      blenderActive =
        Boolean(s.tranco?.active) ||
        s.jobs.some((j) => j.kind === "blender" && (j.status === "running" || j.status === "queued"));
      auditorActive =
        Boolean(s.pending?.active) ||
        s.jobs.some((j) => j.kind === "auditor" && (j.status === "running" || j.status === "queued"));
      syncStartButtons();
      renderChips(s);
      renderLists(s.jobs);

      if (!concurrencyTouched && document.activeElement !== concurrency) {
        concurrency.value = String(s.concurrency);
      }
      if (!auditorConcurrencyTouched && document.activeElement !== auditorConcurrency) {
        auditorConcurrency.value = String(s.auditor_concurrency);
      }
    } catch (err) {
      activeChips.replaceChildren();
      const chip = document.createElement("span");
      chip.className = "chip chip--err";
      chip.textContent = err instanceof Error ? err.message : "连接失败";
      activeChips.append(chip);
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

  $("start-blender").addEventListener("click", async () => {
    try {
      if (blenderActive) {
        await api("/stop", { method: "POST", body: JSON.stringify({ kind: "blender" }) });
        say("已停止 blender");
        await refresh();
        return;
      }
      if (blenderSource.value === "tranco") {
        const rawLimit = limit.value.trim();
        const res = await api<{ ids: number[] }>("/jobs", {
          method: "POST",
          body: JSON.stringify({
            kind: "blender",
            source: "tranco",
            exclude_top: Number(excludeTop.value),
            limit: rawLimit === "" ? null : Number(rawLimit),
          }),
        });
        say(
          rawLimit === "" || Number(rawLimit) === 0
            ? `blender 无限任务已启动（首批 ${res.ids.length} 个）`
            : `已加入 ${res.ids.length} 个 Tranco 随机任务`,
        );
      } else {
        const list = domainsBlender.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) {
          say("请先填域名");
          return;
        }
        const res = await api<{ ids: number[] }>("/jobs", {
          method: "POST",
          body: JSON.stringify({ kind: "blender", domains: list }),
        });
        domainsBlender.value = "";
        say(`已加入 ${res.ids.length} 个 blender 任务`);
      }
      await refresh();
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
    }
  });

  $("start-auditor").addEventListener("click", async () => {
    try {
      if (auditorActive) {
        await api("/stop", { method: "POST", body: JSON.stringify({ kind: "auditor" }) });
        say("已停止 auditor");
        await refresh();
        return;
      }
      if (auditorSource.value === "audit_pending") {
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
            ? `auditor 无限任务已启动（首批 ${res.ids.length} 个）`
            : `已加入 ${res.ids.length} 个待判定任务`,
        );
      } else {
        const list = domainsAuditor.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (list.length === 0) {
          say("请先填域名");
          return;
        }
        const res = await api<{ ids: number[] }>("/jobs", {
          method: "POST",
          body: JSON.stringify({ kind: "auditor", domains: list }),
        });
        domainsAuditor.value = "";
        say(`已加入 ${res.ids.length} 个 auditor 任务`);
      }
      await refresh();
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
    }
  });

  $("stop").addEventListener("click", async () => {
    if (!confirm("确定停止所有正在运行和排队的任务？")) return;
    try {
      await api("/stop", { method: "POST", body: "{}" });
      say("已停止全部任务");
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

interface PinScanRow {
  domain: string;
  url: string;
  has_pinterest: number | null;
  status: "ok" | "unknown";
  reason: string | null;
  checked_at: string;
}

interface PinScanOverview {
  total: number;
  ok: number;
  has_pinterest: number;
  no_pinterest: number;
  unknown: number;
  rows: PinScanRow[];
}

interface PinterestRow {
  domain: string;
  url: string;
  has_pin: number | null;
  recent_3m: number | null;
  latest_pin_at: string | null;
  found_pins: number;
  recent_pins: number;
  account_url: string | null;
  status: string;
  reason: string | null;
  checked_at: string;
}

interface PinterestOverview {
  total: number;
  ok: number;
  has_pin: number;
  recent_3m: number;
  unknown: number;
  rows: PinterestRow[];
}

function setupPinterest(): void {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const list = $<HTMLDivElement>("pin-list");
  const summary = $<HTMLSpanElement>("pin-summary");

  function renderRow(row: PinterestRow): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "job-line pin-row";

    const domain = document.createElement("span");
    domain.className = "job-domain";
    domain.textContent = row.domain;
    el.append(domain);

    const status = document.createElement("span");
    if (row.status === "unknown") {
      status.className = "tag pin-tag--unknown";
      status.textContent = "未知";
    } else if (row.recent_3m === 1) {
      status.className = "tag pin-tag--yes";
      status.textContent = "近3月有";
    } else if (row.has_pin === 1) {
      status.className = "tag pin-tag--old";
      status.textContent = "有 Pin";
    } else {
      status.className = "tag";
      status.textContent = "无 Pin";
    }
    el.append(status);

    const latest = document.createElement("span");
    latest.className = "job-dur";
    latest.textContent = row.latest_pin_at ? row.latest_pin_at.slice(0, 10) : "—";
    el.append(latest);

    if (row.account_url) {
      const a = document.createElement("a");
      a.className = "pin-account";
      a.href = row.account_url;
      a.target = "_blank";
      a.rel = "noreferrer";
      a.textContent = row.account_url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "");
      el.append(a);
    } else {
      const none = document.createElement("span");
      none.className = "job-dur";
      none.textContent = "—";
      el.append(none);
    }
    return el;
  }

  async function refresh(): Promise<void> {
    try {
      const res = await fetch("/api/pinterest");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as PinterestOverview;
      $<HTMLElement>("pin-total").textContent = String(data.total);
      $<HTMLElement>("pin-has").textContent = String(data.has_pin);
      $<HTMLElement>("pin-recent").textContent = String(data.recent_3m);
      $<HTMLElement>("pin-unknown").textContent = String(data.unknown);
      const rows = data.rows.slice(0, 20);
      list.replaceChildren();
      if (rows.length === 0) {
        list.textContent = "—";
        summary.textContent = "";
      } else {
        for (const row of rows) list.append(renderRow(row));
        summary.textContent = `显示最近 ${rows.length} 条 / 共 ${data.total} 条`;
      }
    } catch (err) {
      list.textContent = err instanceof Error ? err.message : "加载失败";
    }
  }

  void refresh();
  setInterval(() => void refresh(), 5000);
}

function setupPinscan(): void {
  const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;
  const list = $<HTMLDivElement>("scan-list");
  const summary = $<HTMLSpanElement>("scan-summary");

  function renderRow(row: PinScanRow): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "job-line pin-row";

    const domain = document.createElement("span");
    domain.className = "job-domain";
    domain.textContent = row.domain;
    el.append(domain);

    const status = document.createElement("span");
    if (row.status === "unknown") {
      status.className = "tag pin-tag--unknown";
      status.textContent = "未知";
    } else if (row.has_pinterest === 1) {
      status.className = "tag pin-tag--yes";
      status.textContent = "有 Pinterest";
    } else {
      status.className = "tag";
      status.textContent = "无 Pinterest";
    }
    el.append(status);

    const reason = document.createElement("span");
    reason.className = "pin-account";
    reason.textContent = row.reason ?? "—";
    el.append(reason);

    const at = document.createElement("span");
    at.className = "job-dur";
    at.textContent = row.checked_at ? row.checked_at.slice(0, 10) : "—";
    el.append(at);
    return el;
  }

  async function refresh(): Promise<void> {
    try {
      const res = await fetch("/api/pinscan");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as PinScanOverview;
      $<HTMLElement>("scan-total").textContent = String(data.total);
      $<HTMLElement>("scan-has").textContent = String(data.has_pinterest);
      $<HTMLElement>("scan-none").textContent = String(data.no_pinterest);
      $<HTMLElement>("scan-unknown").textContent = String(data.unknown);
      const rows = data.rows.slice(0, 20);
      list.replaceChildren();
      if (rows.length === 0) {
        list.textContent = "—";
        summary.textContent = "";
      } else {
        for (const row of rows) list.append(renderRow(row));
        summary.textContent = `显示最近 ${rows.length} 条 / 共 ${data.total} 条`;
      }
    } catch (err) {
      list.textContent = err instanceof Error ? err.message : "加载失败";
    }
  }

  void refresh();
  setInterval(() => void refresh(), 5000);
}

async function main(): Promise<void> {
  setupHome();
  const page = document.body.dataset.page;
  if (page === "scheduler") {
    setupScheduler();
    return;
  }
  if (page === "pinterest") {
    setupPinterest();
    return;
  }
  if (page === "pinscan") {
    setupPinscan();
    return;
  }
  await setupCounters();
}

void main();
