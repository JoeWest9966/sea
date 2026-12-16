import { searchGooglePins, type SearchOutcome } from "./google.ts";
import { fetchPinHtml } from "./http.ts";
import {
  decodeHtml,
  extractLatestDate,
  formatUsDate,
  isPinterestResult,
  isWithinMonths,
  normalizeDomain,
  parsePinPage,
  pinMatchesDomain,
  type PinMeta,
} from "./parse.ts";
import type { PinterestCheckInput } from "./store.ts";

export interface CheckDeps {
  search?: (query: string, opts: { tbs?: string; proxy?: string }) => Promise<SearchOutcome>;
  fetchPin?: (url: string, opts: { proxy?: string }) => Promise<string>;
  now?: () => Date;
  proxies?: string[];
  maxCandidates?: number;
  timeoutMs?: number;
}

export type PinterestCheckResult = Omit<PinterestCheckInput, "url">;

interface SearchAttempt {
  outcome: SearchOutcome;
  proxy?: string;
}

function describeSearchFailure(o: SearchOutcome): string {
  return o.error ?? (o.status === "captcha" ? "Google 验证码" : "搜索失败");
}

/** 查一个域名：Google site:pinterest.com 找 Pin → 抓 Pin 页核对日期/来源/账号。 */
export async function checkDomain(domainInput: string, deps: CheckDeps = {}): Promise<PinterestCheckResult> {
  const domain = normalizeDomain(domainInput);
  const now = deps.now?.() ?? new Date();
  const search = deps.search ?? ((query, opts) => searchGooglePins(query, { ...opts, timeoutMs: deps.timeoutMs }));
  const fetchPin = deps.fetchPin ?? ((url, opts) => fetchPinHtml(url, { proxy: opts.proxy, timeoutMs: deps.timeoutMs }));
  const maxCandidates = deps.maxCandidates ?? 3;
  const proxies = deps.proxies && deps.proxies.length > 0 ? deps.proxies : [""];
  let proxyCursor = 0;

  async function searchWithRetry(query: string, tbs?: string): Promise<SearchAttempt> {
    let last: SearchAttempt = {
      outcome: { status: "error", results: [], pinUrls: [], error: "未执行搜索" },
      proxy: proxies[0],
    };
    const attempts = proxies.length > 1 ? proxies.length : 1;
    for (let i = 0; i < attempts; i += 1) {
      const proxy = proxies[proxyCursor % proxies.length] ?? "";
      const outcome = await search(query, { tbs, proxy: proxy || undefined });
      last = { outcome, proxy: proxy || undefined };
      if (outcome.status === "ok") return last;
      if (proxies.length > 1) proxyCursor = (proxyCursor + 1) % proxies.length;
      if (!["captcha", "error"].includes(outcome.status)) break;
    }
    return last;
  }

  const q = `site:pinterest.com ${domain}`;
  const cutoff = new Date(now.getTime());
  cutoff.setMonth(cutoff.getMonth() - 3);
  const tbs = `cdr:1,cd_min:${formatUsDate(cutoff)},cd_max:${formatUsDate(now)}`;
  const queries: { label: string; tbs?: string }[] = [
    { label: "all" },
    { label: "recent", tbs },
  ];

  const verified: PinMeta[] = [];
  const seenUrls = new Set<string>();
  const failures: string[] = [];
  let candidateUrls = 0;
  let fetched = 0;

  for (const item of queries) {
    const attempt = await searchWithRetry(q, item.tbs);
    if (attempt.outcome.status !== "ok") {
      failures.push(`${item.label}: ${describeSearchFailure(attempt.outcome)}`);
      continue;
    }
    // 保留搜索结果里可用来日期兜底的 Pinterest 结果（Pin 页抓取失败时用不到，但计入计数）
    const pinterestResults = attempt.outcome.results.filter(isPinterestResult);
    const urls = attempt.outcome.pinUrls.slice(0, maxCandidates);
    for (const url of urls) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      candidateUrls += 1;
      try {
        const html = await fetchPin(url, { proxy: attempt.proxy });
        fetched += 1;
        const pin = parsePinPage(html, url);
        if (pinMatchesDomain(pin, domain)) verified.push(pin);
      } catch {
        /* 单个 Pin 抓取失败不直接判 0 */
      }
    }
    // 没有解析出 Pin URL 但 Google 已经给了领域内结果时，作为线索保留（不直接算命中）
    if (urls.length === 0 && pinterestResults.length === 0) {
      /* 可能是真无结果，也可能是 Google fallback；由最终结果决定 */
    }
  }

  // 去重（同一 Pin 可能在 all/recent 两次搜索出现）
  const uniquePins = [...new Map(verified.map((p) => [p.url, p])).values()].sort((a, b) => {
    const am = a.createdAtMs ?? 0;
    const bm = b.createdAtMs ?? 0;
    return bm - am;
  });

  const recentPins = uniquePins.filter((p) => p.createdAtMs !== null && isWithinMonths(new Date(p.createdAtMs), now, 3));
  const latestPin = uniquePins.find((p) => p.createdAtMs !== null);
  const account = uniquePins.find((p) => p.accountUrl)?.accountUrl ?? null;

  const hasPin = uniquePins.length > 0 ? 1 : 0;
  const recent3m = recentPins.length > 0 ? 1 : 0;
  let status: "ok" | "unknown" = "ok";
  let reason = "";

  if (failures.length > 0) {
    if (hasPin === 1 && recent3m === 1) {
      status = "ok";
      reason = `找到 ${uniquePins.length} 个 Pin，近 3 个月 ${recentPins.length} 个`;
    } else {
      status = "unknown";
      reason = `搜索失败：${failures[0]}`;
    }
  } else if (candidateUrls > 0 && fetched === 0) {
    status = "unknown";
    reason = "Pin 详情页抓取失败";
  } else {
    reason =
      hasPin === 1
        ? `找到 ${uniquePins.length} 个 Pin，近 3 个月 ${recentPins.length} 个`
        : "GitHub site 搜索未发现匹配 Pin".replace("GitHub", "Google");
  }

  return {
    domain,
    has_pin: hasPin,
    recent_3m: recent3m,
    latest_pin_at: latestPin?.createdAtMs ? new Date(latestPin.createdAtMs).toISOString() : null,
    found_pins: uniquePins.length,
    recent_pins: recentPins.length,
    account_url: account,
    status,
    reason,
    checked_at: now.toISOString(),
  };
}

/** 保留给报告的日期兜底解析：从 Google snippet 文本解析最新日期。 */
export function dateFromSnippet(text: string, now: Date): Date | null {
  return extractLatestDate(decodeHtml(text), now);
}
