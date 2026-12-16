import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractPinUrl, isPinterestResult, type SerpResult } from "./parse.ts";

export interface SearchOutcome {
  status: "ok" | "captcha" | "error";
  results: SerpResult[];
  pinUrls: string[];
  error?: string;
}

export interface GoogleSearchOptions {
  tbs?: string;
  proxy?: string;
  timeoutMs?: number;
  maxCandidates?: number;
  chromium?: string;
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

class CdpError extends Error {}

async function waitForDebug(port: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (res.ok) return;
    } catch {
      /* retry */
    }
    await sleep(150);
  }
  throw new CdpError("Chromium 调试端口未就绪");
}

type CdpEventHandler = (params: Record<string, unknown>) => void;

class Cdp {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private handlers = new Map<string, Set<CdpEventHandler>>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.onmessage = (event) => {
      const raw = typeof event.data === "string" ? event.data : "";
      if (!raw) return;
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(raw) as typeof msg;
      } catch {
        return;
      }
      if (typeof msg.method === "string") {
        const hs = this.handlers.get(msg.method);
        if (hs) for (const h of [...hs]) h(msg.params ?? {});
      }
      if (typeof msg.id !== "number") return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new CdpError(msg.error.message ?? "CDP error"));
      else p.resolve(msg.result);
    };
    this.ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new CdpError("CDP closed"));
      this.pending.clear();
    };
  }

  static async connect(url: string): Promise<Cdp> {
    const ws = new WebSocket(url);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new CdpError("WebSocket 超时")), 5000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new CdpError("WebSocket 连接失败"));
      };
    });
    return new Cdp(ws);
  }

  send<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`CDP 超时: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v as T);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T>(expression: string, timeoutMs = 8000): Promise<T> {
    const res = await this.send<{ result?: { value?: T } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true },
      timeoutMs,
    );
    return res.result?.value as T;
  }

  on(method: string, handler: CdpEventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => {
      set?.delete(handler);
    };
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

function chromiumCommand(opts: GoogleSearchOptions): { cmd: string; args: string[] } {
  const chromium = Bun.which(opts.chromium ?? process.env.SEA_PINTEREST_CHROMIUM ?? "chromium");
  if (!chromium) throw new Error("找不到 chromium，可设置 SEA_PINTEREST_CHROMIUM");
  const xvfb = Bun.which("xvfb-run");
  const extra = opts as GoogleSearchOptions & { __dir?: string; __port?: number };
  const args: string[] = [];
  if (xvfb) args.push("-a");
  args.push(chromium, "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage");
  if (!xvfb) args.push("--headless=new");
  if (opts.proxy) args.push(`--proxy-server=${opts.proxy}`);
  args.push(
    `--remote-debugging-port=${extra.__port}`,
    `--user-data-dir=${extra.__dir}`,
    "--lang=en-US",
    "--window-size=1280,1600",
    "--disable-blink-features=AutomationControlled",
    `--user-agent=${UA}`,
    "about:blank",
  );
  return { cmd: xvfb ?? chromium, args: xvfb ? args : args.slice(1) };
}

/** 用真实 Chromium（优先 Xvfb 非 headless）执行 Google site 搜索并尽量解析出 Pin URL。 */
export async function searchGooglePins(query: string, opts: GoogleSearchOptions = {}): Promise<SearchOutcome> {
  const timeoutMs = opts.timeoutMs ?? 25000;
  const maxCandidates = opts.maxCandidates ?? 3;
  const dir = mkdtempSync(join(tmpdir(), "sea-pinterest-"));
  const port = 9300 + Math.floor(Math.random() * 600);
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let cdp: Cdp | null = null;
  try {
    const command = chromiumCommand({ ...opts, __dir: dir, __port: port } as GoogleSearchOptions);
    if (process.env.SEA_PINTEREST_DEBUG) console.error("DEBUG spawn", command.cmd, command.args.join(" "));
    proc = Bun.spawn([command.cmd, ...command.args], {
      stdout: "ignore",
      stderr: process.env.SEA_PINTEREST_DEBUG ? "inherit" : "ignore",
      detached: true,
    });
    await waitForDebug(port, 12000);
    const target = (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: "PUT" }).then((r) =>
      r.json(),
    )) as { webSocketDebuggerUrl?: string };
    if (!target.webSocketDebuggerUrl) throw new CdpError("无法创建页面目标");
    cdp = await Cdp.connect(target.webSocketDebuggerUrl);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Network.enable");

    let url = `https://www.google.com/search?q=${encodeURIComponent(query)}&hl=en&gl=us&num=20`;
    if (opts.tbs) url += `&tbs=${encodeURIComponent(opts.tbs)}`;
    cdp.send("Page.navigate", { url }, 20000).catch(() => {});
    await sleep(2400);

    const deadline = Date.now() + timeoutMs;
    let captcha = false;
    let resultCount = 0;
    const start = Date.now();
    let pollIndex = 0;
    while (Date.now() < deadline) {
      pollIndex += 1;
      await sleep(650);
      const state = await cdp
        .eval<string>(
          `(()=>{const t=document.body?.innerText||'';return JSON.stringify({cap:/unusual traffic|detected unusual/i.test(t)||location.href.includes('/sorry'),len:t.length,h3:document.querySelectorAll('#rso h3').length})})()`,
          5000,
        )
        .catch(() => "");
      if (!state) continue;
      const s = JSON.parse(state) as { cap: boolean; len: number; h3: number };
      if (process.env.SEA_PINTEREST_DEBUG) console.error("DEBUG poll", pollIndex, JSON.stringify(s));
      if (s.cap) {
        captcha = true;
        break;
      }
      resultCount = s.h3;
      if (s.h3 > 0) break;
      if (s.len > 800 && Date.now() - start > 9000) break;
    }
    // 读取最终页面状态：区分「Google 正常无结果」与「SSL/空白/错误页/验证码」，
    // 后者必须报 error，不能被 checker 当成 0。
    let finalUrl = "";
    let finalText = "";
    try {
      const infoRaw = await cdp.eval<string>(
        `JSON.stringify({url:location.href,title:document.title,text:(document.body?.innerText||'').slice(0,4000)})`,
        5000,
      );
      if (infoRaw) {
        const info = JSON.parse(infoRaw) as { url?: string; title?: string; text?: string };
        finalUrl = info.url ?? "";
        finalText = info.text ?? "";
      }
    } catch {
      /* 下面统一报加载失败 */
    }
    if (process.env.SEA_PINTEREST_DEBUG) {
      console.error("DEBUG finalUrl", finalUrl || "eval-fail");
      console.error("DEBUG state", JSON.stringify({ resultCount, startElapsed: Date.now() - start }));
      console.error("DEBUG text", finalText.slice(0, 300));
    }
    if (captcha || finalUrl.includes("/sorry") || /unusual traffic|detected unusual/i.test(finalText)) {
      return { status: "captcha", results: [], pinUrls: [], error: "Google 验证码" };
    }
    let isGoogleSearch = false;
    try {
      const u = new URL(finalUrl);
      isGoogleSearch = /(^|\.)google\.[a-z]{2,}(\.[a-z]{2,})?$/i.test(u.hostname) && u.pathname.startsWith("/search");
    } catch {
      isGoogleSearch = false;
    }
    if (!isGoogleSearch || finalText.trim().length < 10) {
      return { status: "error", results: [], pinUrls: [], error: "Google 页面加载失败（代理/SSL/空白页）" };
    }

    let rawResults = "";
    try {
      rawResults = await cdp.eval<string>(
        `(()=>{
          const out=[];
          for(const h3 of document.querySelectorAll('#rso h3')){
            let a=h3.closest('a');
            let container=h3;
            for(let i=0;i<5;i++){ if(container.parentElement) container=container.parentElement; if(container.innerText.length>30) break; }
            out.push({
              title:h3.innerText,
              cite:[...container.querySelectorAll('cite')].map(c=>c.innerText).join(' | '),
              text:container.innerText.replace(/\\s+/g,' ').slice(0,700),
              href:a?.href||''
            });
          }
          return JSON.stringify(out);
        })()`,
        6000,
      );
    } catch {
      return { status: "error", results: [], pinUrls: [], error: "Google 页面读取失败" };
    }
    if (process.env.SEA_PINTEREST_DEBUG) console.error("DEBUG rawResults", rawResults?.slice(0, 300));
    const results = rawResults ? (JSON.parse(rawResults) as SerpResult[]) : [];
    if (
      results.length === 0 &&
      !/did not match|no results|there are no results|didn't match|aucun résultat|keine treffer|no se encontraron/i.test(finalText)
    ) {
      return { status: "error", results: [], pinUrls: [], error: "Google 结果未解析到（页面异常）" };
    }
    const pinUrls: string[] = [];
    const seen = new Set<string>();
    const candidates = results.filter(isPinterestResult);
    const attempts = Math.max(maxCandidates * 3, 8);
    for (const candidate of candidates.slice(0, attempts)) {
      if (!candidate.href) continue;
      if (pinUrls.length >= maxCandidates) break;
      let pin: string | null = null;
      if (candidate.href.includes("pinterest.") && !candidate.href.includes("google.com")) {
        pin = extractPinUrl(candidate.href);
      } else {
        // 不等待 Pinterest 重型页面渲染：监听 Network 请求，拿到 Google goto 重定向后的第一个 Pinterest URL 即可。
        let resolvePin: (v: string | null) => void = () => {};
        const pinPromise = new Promise<string | null>((resolve) => {
          resolvePin = resolve;
        });
        let settled = false;
        const finish = (v: string | null): void => {
          if (settled) return;
          settled = true;
          resolvePin(v);
        };
        const off = cdp.on("Network.requestWillBeSent", (params) => {
          const req = params.request as { url?: string } | undefined;
          const u = req?.url ?? "";
          if (!u) return;
          if (u.includes("google.com/sorry")) {
            off();
            finish(null);
            return;
          }
          if (u.includes("pinterest.")) {
            const extracted = extractPinUrl(u);
            off();
            finish(extracted);
          }
        });
        const timer = setTimeout(() => {
          off();
          finish(null);
        }, 6000);
        cdp.send("Page.navigate", { url: candidate.href }, 10000).catch(() => {});
        pin = await pinPromise;
        clearTimeout(timer);
        off();
        cdp.send("Page.stopLoading").catch(() => {});
        await sleep(120);
      }
      if (pin && !seen.has(pin)) {
        seen.add(pin);
        pinUrls.push(pin);
      }
    }
    return { status: "ok", results, pinUrls };
  } catch (err) {
    return { status: "error", results: [], pinUrls: [], error: err instanceof Error ? err.message : String(err) };
  } finally {
    cdp?.close();
    if (proc) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }
    }
    await sleep(150);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
