import { decodeHtml, extractPinUrl, isPinterestResult, type SerpResult } from "./parse.ts";

export interface SearchOutcome {
  status: "ok" | "captcha" | "error";
  results: SerpResult[];
  pinUrls: string[];
  error?: string;
}

export interface DdgFetchResult {
  status: number;
  body: string;
}

export type DdgFetch = (
  url: string,
  opts: { proxy?: string; timeoutMs?: number },
) => Promise<DdgFetchResult>;

export interface DdgSearchOptions {
  proxy?: string;
  timeoutMs?: number;
  recent?: boolean;
  fetchText?: DdgFetch;
}

const UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CHALLENGE_RE = /squares containing a duck|Unfortunately, bots use DuckDuckGo|anomaly-modal|challenge-form|bot detection/i;
const NO_RESULTS_RE = /no results found|didn't match any documents|did not match any documents|no results\.|no results for/i;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function attrValue(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${escapeRe(name)}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(attrs);
  if (!m) return null;
  return decodeHtml(m[1] ?? m[2] ?? m[3] ?? "");
}

function hasClass(attrs: string, token: string): boolean {
  const re = new RegExp(`\\b${escapeRe(token)}\\b`, "i");
  const cls = attrValue(attrs, "class");
  return cls ? re.test(cls) : false;
}

function stripTags(html: string): string {
  return decodeHtml(html.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function classText(html: string, token: string): string {
  const safe = escapeRe(token);
  const re = new RegExp(
    `<([a-z0-9]+)\\b[^>]*\\bclass\\s*=\\s*(?:"[^"]*\\b${safe}\\b[^"]*"|'[^']*\\b${safe}\\b[^']*')[^>]*>([\\s\\S]*?)<\\/\\1>`,
    "i",
  );
  const m = re.exec(html);
  return m ? stripTags(m[2] ?? "") : "";
}

/** 解析 DuckDuckGo /l/?uddg=<url> 跳转链接，得到真实目标 URL。 */
export function decodeDdgHref(raw: string): string {
  let href = decodeHtml(raw).trim();
  if (!href) return "";
  if (href.startsWith("//")) href = `https:${href}`;
  try {
    const u = new URL(href, "https://duckduckgo.com");
    if (/(^|\.)duckduckgo\.com$/i.test(u.hostname) && (u.pathname === "/l/" || u.pathname === "/l")) {
      const target = u.searchParams.get("uddg");
      if (target) return target;
    }
    if (href.startsWith("/")) return u.href;
    return u.href;
  } catch {
    return href;
  }
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function parseDdgResults(
  html: string,
  cfg: { linkClass: string; snippetClass: string; urlClass: string },
): SerpResult[] {
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  const anchors: Array<{ end: number; href: string; title: string; index: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = anchorRe.exec(html))) {
    const attrs = m[1] ?? "";
    if (!hasClass(attrs, cfg.linkClass)) continue;
    const rawHref = attrValue(attrs, "href") ?? "";
    anchors.push({
      index: m.index,
      end: anchorRe.lastIndex,
      href: decodeDdgHref(rawHref),
      title: stripTags(m[2] ?? ""),
    });
  }
  const results: SerpResult[] = [];
  for (let i = 0; i < anchors.length; i += 1) {
    const a = anchors[i]!;
    const nextStart = anchors[i + 1]?.index ?? Math.min(html.length, a.end + 5000);
    const segment = html.slice(a.end, nextStart);
    const snippet = classText(segment, cfg.snippetClass);
    const citeText = classText(segment, cfg.urlClass);
    const cite = citeText || hostOfUrl(a.href);
    results.push({ title: a.title, cite, text: snippet, href: a.href });
  }
  return results;
}

/** 解析 DuckDuckGo HTML 版（html.duckduckgo.com/html/）结果页。 */
export function parseDuckDuckGoHtml(html: string): SerpResult[] {
  return parseDdgResults(html, {
    linkClass: "result__a",
    snippetClass: "result__snippet",
    urlClass: "result__url",
  });
}

/** 解析 DuckDuckGo Lite 版（lite.duckduckgo.com/lite/）结果页。 */
export function parseDuckDuckGoLite(html: string): SerpResult[] {
  return parseDdgResults(html, {
    linkClass: "result-link",
    snippetClass: "result-snippet",
    urlClass: "link-text",
  });
}

function dedupePinUrls(results: SerpResult[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const r of results) {
    if (!r.href) continue;
    const pin = extractPinUrl(r.href);
    if (pin && !seen.has(pin)) {
      seen.add(pin);
      out.push(pin);
    }
  }
  return out;
}

async function defaultFetchText(
  url: string,
  opts: { proxy?: string; timeoutMs?: number },
): Promise<DdgFetchResult> {
  const init: RequestInit & { proxy?: string } = {
    headers: {
      "user-agent": UA,
      "accept-language": "en-US,en;q=0.9",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      referer: "https://html.duckduckgo.com/",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(opts.timeoutMs ?? 15000),
  };
  if (opts.proxy) init.proxy = opts.proxy;
  const res = await fetch(url, init);
  return { status: res.status, body: await res.text() };
}

function challengeOutcome(): SearchOutcome {
  return {
    status: "captcha",
    results: [],
    pinUrls: [],
    error: "DuckDuckGo 反爬验证（鸭子挑战页）",
  };
}

/** 用 DuckDuckGo HTML/Lite 做 site 搜索；只返回结果页，不启动浏览器。 */
export async function searchDuckDuckGoPins(
  query: string,
  opts: DdgSearchOptions = {},
): Promise<SearchOutcome> {
  const timeoutMs = opts.timeoutMs ?? 15000;
  const fetchText = opts.fetchText ?? defaultFetchText;
  const params = new URLSearchParams({ q: query, kl: "us-en" });
  if (opts.recent) params.set("df", "m");
  const qs = params.toString();
  const endpoints: Array<{
    url: string;
    parse: (html: string) => SerpResult[];
  }> = [
    { url: `https://html.duckduckgo.com/html/?${qs}`, parse: parseDuckDuckGoHtml },
    { url: `https://lite.duckduckgo.com/lite/?${qs}`, parse: parseDuckDuckGoLite },
  ];

  let lastError: SearchOutcome | null = null;
  let sawChallenge = false;
  for (const endpoint of endpoints) {
    let got: DdgFetchResult;
    try {
      got = await fetchText(endpoint.url, { proxy: opts.proxy, timeoutMs });
    } catch (err) {
      lastError = {
        status: "error",
        results: [],
        pinUrls: [],
        error: err instanceof Error ? err.message : String(err),
      };
      continue;
    }
    if (got.status === 202 || got.status === 403 || got.status === 429 || CHALLENGE_RE.test(got.body)) {
      sawChallenge = true;
      lastError = challengeOutcome();
      continue;
    }
    if (got.status < 200 || got.status >= 300) {
      lastError = {
        status: "error",
        results: [],
        pinUrls: [],
        error: `DuckDuckGo HTTP ${got.status}`,
      };
      continue;
    }
    const results = endpoint.parse(got.body);
    if (results.length === 0) {
      if (NO_RESULTS_RE.test(got.body) || /class\s*=\s*["'][^"']*no-results/i.test(got.body)) {
        return { status: "ok", results: [], pinUrls: [] };
      }
      lastError = {
        status: "error",
        results: [],
        pinUrls: [],
        error: "DuckDuckGo 结果未解析到（页面异常）",
      };
      continue;
    }
    return { status: "ok", results, pinUrls: dedupePinUrls(results) };
  }
  return lastError ?? (sawChallenge ? challengeOutcome() : { status: "error", results: [], pinUrls: [], error: "DuckDuckGo 搜索失败" });
}

/** 仅保留 Pinterest 搜索结果（供调用方判断，方便测试）。 */
export function pinterestResultsOf(results: SerpResult[]): SerpResult[] {
  return results.filter(isPinterestResult);
}
