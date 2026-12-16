export interface FetchOptions {
  proxy?: string;
  timeoutMs?: number;
}

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** 抓 Pin 详情页 HTML（Pinterest SSR 里带 created_at / 图片 / 来源 / 账号）。 */
export async function fetchPinHtml(url: string, opts: FetchOptions = {}): Promise<string> {
  const init: RequestInit & { proxy?: string } = {
    headers: {
      "user-agent": UA,
      "accept-language": "en-US,en;q=0.9",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(opts.timeoutMs ?? 20000),
  };
  if (opts.proxy) init.proxy = opts.proxy;
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}
