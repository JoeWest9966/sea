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
  const serpDates: Date[] = [];
  const serpAccounts = new Set<string>();
  let serpPinterestHits = 0;
  let serpRecentHits = 0;
  let candidateUrls = 0;
  let fetched = 0;
  let fetchedUsable = 0;

  for (const item of queries) {
    const attempt = await searchWithRetry(q, item.tbs);
    if (attempt.outcome.status !== "ok") {
      failures.push(`${item.label}: ${describeSearchFailure(attempt.outcome)}`);
      continue;
    }
    const pinterestResults = attempt.outcome.results.filter(isPinterestResult);
    if (pinterestResults.length > 0) {
      if (item.tbs) serpRecentHits += pinterestResults.length;
      else serpPinterestHits += pinterestResults.length;
    }
    for (const r of pinterestResults) {
      const d = extractLatestDate(decodeHtml(`${r.title} ${r.text}`), now);
      if (d) serpDates.push(d);
      const acct = r.text.match(/pinterest\.[a-z.]+\s*[·›]\s*([A-Za-z0-9_.-]+)/i) ?? r.href.match(/pinterest\.[a-z.]+\/([A-Za-z0-9_.-]+)/i);
      if (acct?.[1] && !["pin", "ideas", "search", "login"].includes(acct[1].toLowerCase())) {
        serpAccounts.add(`https://www.pinterest.com/${acct[1]}/`);
      }
    }
    const urls = attempt.outcome.pinUrls.slice(0, maxCandidates);
    for (const url of urls) {
      if (seenUrls.has(url)) continue;
      seenUrls.add(url);
      candidateUrls += 1;
      for (let tryNo = 0; tryNo < 2; tryNo += 1) {
        try {
          const html = await fetchPin(url, { proxy: attempt.proxy });
          fetched += 1;
          const pin = parsePinPage(html, url);
          if (pin.createdAtMs === null && !pin.title && !pin.accountUrl) break; // 登录墙/壳页，不再重试
          fetchedUsable += 1;
          if (pinMatchesDomain(pin, domain)) verified.push(pin);
          break;
        } catch {
          if (tryNo === 1) break;
          await new Promise((r) => setTimeout(r, 1200));
        }
      }
    }
  }

  // 去重（同一 Pin 可能在 all/recent 两次搜索出现）
  const uniquePins = [...new Map(verified.map((p) => [p.url, p])).values()].sort((a, b) => {
    const am = a.createdAtMs ?? 0;
    const bm = b.createdAtMs ?? 0;
    return bm - am;
  });

  const recentPins = uniquePins.filter((p) => p.createdAtMs !== null && isWithinMonths(new Date(p.createdAtMs), now, 3));
  const pinDates = uniquePins
    .map((p) => (p.createdAtMs !== null ? new Date(p.createdAtMs) : null))
    .filter((d): d is Date => d !== null);
  // 优先用 Pin 页的真实创建时间；Pin 页抓不到时退回 Google 摘要日期（近似，但能区分近 3 个月）
  const sortDesc = (a: Date, b: Date): number => b.getTime() - a.getTime();
  const latestDate = [...pinDates].sort(sortDesc)[0] ?? [...serpDates].sort(sortDesc)[0] ?? null;
  const account = uniquePins.find((p) => p.accountUrl)?.accountUrl ?? [...serpAccounts][0] ?? null;

  const hasPin = uniquePins.length > 0 || serpPinterestHits > 0 ? 1 : 0;
  const recentFromSerp = serpRecentHits > 0 || (latestDate !== null && isWithinMonths(latestDate, now, 3));
  const recent3m = recentPins.length > 0 || recentFromSerp ? 1 : 0;
  let status: "ok" | "unknown" = "ok";
  let reason = "";

  const pinPageUnusable = candidateUrls > 0 && fetchedUsable === 0;
  if (failures.length > 0) {
    if (hasPin === 1 && recent3m === 1) {
      status = "ok";
      reason = `Google 有结果，近 3 个月有 Pin${pinDates.length > 0 ? `（Pin 页最新 ${new Date(Math.max(...pinDates.map((d) => d.getTime()))).toISOString().slice(0, 10)}）` : ""}`;
    } else {
      status = "unknown";
      reason = `搜索失败：${failures[0]}`;
    }
  } else if (hasPin === 0 && pinPageUnusable) {
    status = "unknown";
    reason = "Pin 详情页抓取失败";
  } else {
    const parts: string[] = [];
    parts.push(hasPin === 1 ? `有 Pin（Google 结果 ${serpPinterestHits} 条` : "Google 未发现 Pin");
    if (hasPin === 1) {
      parts[parts.length - 1] += `，Pin 页核实 ${uniquePins.length} 个）`;
    }
    if (hasPin === 1) {
      parts.push(recent3m === 1 ? "近 3 个月有" : "近 3 个月无");
      if (latestDate) parts.push(`最新 ${latestDate.toISOString().slice(0, 10)}`);
      if (pinPageUnusable) parts.push("Pin 页不可用，日期取自 Google 摘要");
    }
    reason = parts.join("，");
  }

  return {
    domain,
    has_pin: hasPin,
    recent_3m: recent3m,
    latest_pin_at: latestDate ? latestDate.toISOString() : null,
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
