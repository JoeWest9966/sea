export interface SerpResult {
  title: string;
  cite: string;
  text: string;
  href: string;
}

export interface PinMeta {
  url: string;
  pinId: string;
  title: string;
  description: string;
  createdAt: string | null;
  createdAtMs: number | null;
  imageUrl: string | null;
  sourceUrl: string | null;
  sourceDomain: string | null;
  accountUrl: string | null;
  boardName: string | null;
  category: string | null;
  isVideo: boolean;
}

const MONTHS: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

export function decodeHtml(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => {
      try {
        return String.fromCodePoint(parseInt(h, 16));
      } catch {
        return "";
      }
    })
    .replace(/&#(\d+);/g, (_, d: string) => {
      try {
        return String.fromCodePoint(Number(d));
      } catch {
        return "";
      }
    });
}

export function normalizeDomain(input: string): string {
  const raw = input.trim().toLowerCase();
  if (!raw) return "";
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`);
    return u.hostname.replace(/^www\./, "").replace(/\.$/, "");
  } catch {
    return raw.replace(/^www\./, "").replace(/\/.*$/, "");
  }
}

export function isPinterestHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^www\./, "");
  return /(^|\.)pinterest\.[a-z]{2,}(\.[a-z]{2,})?$/.test(h);
}

export function hostFromCite(cite: string): string | null {
  const m = cite.match(/https?:\/\/([^/\s›]+)/i);
  if (m?.[1]) return m[1].toLowerCase();
  const plain = cite.match(/(?:^|\s)([a-z0-9.-]*pinterest\.[a-z.]{2,})(?:\s|$)/i);
  return plain?.[1]?.toLowerCase() ?? null;
}

/** Google 结果是不是 pinterest.* 域名。 */
export function isPinterestResult(r: SerpResult): boolean {
  const host = hostFromCite(r.cite) ?? hostFromCite(r.text);
  return host ? isPinterestHost(host) : false;
}

function parseMetaTags(html: string): Map<string, string> {
  const meta = new Map<string, string>();
  const tags = html.match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    const attrs = new Map<string, string>();
    const attrRe = /([a-zA-Z:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(tag))) {
      const key = m[1]?.toLowerCase();
      if (key) attrs.set(key, decodeHtml(m[2] ?? m[3] ?? ""));
    }
    const key = attrs.get("property") ?? attrs.get("name");
    if (!key) continue;
    const value = attrs.get("content");
    if (value !== undefined && !meta.has(key)) meta.set(key, value);
  }
  return meta;
}

function firstJsonString(html: string, key: string): string | null {
  const needle = `"${key}"`;
  let from = 0;
  while (from < html.length) {
    const pos = html.indexOf(needle, from);
    if (pos < 0) return null;
    let i = pos + needle.length;
    from = i;
    while (i < html.length && /\s/.test(html[i] ?? "")) i += 1;
    if (html[i] !== ":") continue;
    i += 1;
    while (i < html.length && /\s/.test(html[i] ?? "")) i += 1;
    if (html[i] !== '"') continue;
    const start = i;
    i += 1;
    let escaped = false;
    while (i < html.length) {
      const ch = html[i] ?? "";
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') {
        const raw = html.slice(start, i + 1);
        let value = "";
        try {
          value = JSON.parse(raw) as string;
        } catch {
          value = raw.slice(1, -1);
        }
        if (value) return value;
        from = i + 1;
        break;
      }
      i += 1;
    }
    if (i >= html.length) return null;
  }
  return null;
}

function canonicalPinUrl(input: string): string | null {
  const raw = input.trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if (!isPinterestHost(u.hostname)) return null;
    const next = u.searchParams.get("next");
    if (next) {
      const inner = canonicalPinUrl(next.startsWith("http") ? next : `https://www.pinterest.com${next.startsWith("/") ? "" : "/"}${next}`);
      if (inner) return inner;
    }
    const m = u.pathname.match(/\/pin\/([^/?#]+)/);
    if (!m?.[1]) return null;
    const slug = m[1];
    return `https://www.pinterest.com/pin/${slug}/`;
  } catch {
    return null;
  }
}

/** 从 Google 跳转最终 URL / 登录 redirect(next=...) / Pin URL 中提取 Pin 地址。 */
export function extractPinUrl(input: string): string | null {
  if (!input) return null;
  const direct = canonicalPinUrl(input);
  if (direct) return direct;
  try {
    const u = new URL(input);
    for (const key of ["next", "url", "q"]) {
      const v = u.searchParams.get(key);
      if (v) {
        const inner = canonicalPinUrl(v.startsWith("http") ? v : `https://www.pinterest.com${v.startsWith("/") ? "" : "/"}${v}`);
        if (inner) return inner;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function parseDateLike(raw: string): number | null {
  const t = Date.parse(raw);
  return Number.isFinite(t) ? t : null;
}

export function parsePinPage(html: string, pageUrl: string): PinMeta {
  const meta = parseMetaTags(html);
  const descMeta = meta.get("og:description") ?? meta.get("twitter:description") ?? "";
  const titleMeta = meta.get("og:title") ?? meta.get("twitter:title") ?? "";
  const title = decodeHtml(titleMeta) || firstJsonString(html, "title") || "";
  const description = decodeHtml(descMeta) || firstJsonString(html, "description") || "";
  const createdAt = firstJsonString(html, "created_at");
  const createdAtMs = createdAt ? parseDateLike(createdAt) : null;
  const sourceUrl = meta.get("pinterestapp:source") ?? firstJsonString(html, "link") ?? null;
  let sourceDomain: string | null = null;
  if (sourceUrl) {
    try {
      sourceDomain = normalizeDomain(new URL(sourceUrl).hostname);
    } catch {
      sourceDomain = null;
    }
  }
  const accountUrl = meta.get("pinterestapp:pinner") ?? firstJsonString(html, "profile_url") ?? null;
  const url = extractPinUrl(meta.get("og:url") ?? "") ?? extractPinUrl(pageUrl) ?? pageUrl;
  const pinIdMatch = url.match(/\/pin\/(?:[^/]*--)?(\d+)/) ?? pageUrl.match(/\/pin\/(?:[^/]*--)?(\d+)/);
  const category = firstJsonString(html, "category");
  let boardName: string | null = null;
  const boardStart = html.indexOf('"board":{');
  if (boardStart >= 0) {
    const chunk = html.slice(boardStart, boardStart + 5000);
    const bm = chunk.match(/"name"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (bm?.[1]) {
      try {
        boardName = JSON.parse(`"${bm[1]}"`) as string;
      } catch {
        boardName = bm[1];
      }
    }
  }
  return {
    url,
    pinId: pinIdMatch?.[1] ?? "",
    title,
    description,
    createdAt,
    createdAtMs,
    imageUrl: meta.get("og:image") ?? null,
    sourceUrl,
    sourceDomain,
    accountUrl,
    boardName,
    category,
    isVideo: /"is_video"\s*:\s*true/i.test(html),
  };
}

/** 从 Google 结果文本里提取日期（绝对日期 / 相对日期），返回最新的一个。 */
export function extractLatestDate(text: string, now: Date): Date | null {
  const found: number[] = [];
  const monthRe = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(\d{1,2}),?\s+(\d{4})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = monthRe.exec(text))) {
    const monthName = (m[1] ?? "").toLowerCase().replace(/\.$/, "");
    const month = MONTHS[monthName];
    const day = Number(m[2]);
    const year = Number(m[3]);
    if (month === undefined || !Number.isFinite(day) || !Number.isFinite(year)) continue;
    const t = Date.UTC(year, month, day, 12, 0, 0);
    if (Number.isFinite(t)) found.push(t);
  }
  const dayMonthRe = /\b(\d{1,2})\s+(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t|tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?\s+(\d{4})\b/gi;
  while ((m = dayMonthRe.exec(text))) {
    const monthName = (m[2] ?? "").toLowerCase().replace(/\.$/, "");
    const month = MONTHS[monthName];
    const day = Number(m[1]);
    const year = Number(m[3]);
    if (month === undefined || !Number.isFinite(day) || !Number.isFinite(year)) continue;
    const t = Date.UTC(year, month, day, 12, 0, 0);
    if (Number.isFinite(t)) found.push(t);
  }
  const relRe = /\b(\d+)\s+(minute|hour|day|week|month|year)s?\s+ago\b/gi;
  while ((m = relRe.exec(text))) {
    const n = Number(m[1]);
    const unit = (m[2] ?? "").toLowerCase();
    if (!Number.isFinite(n)) continue;
    const d = new Date(now.getTime());
    if (unit === "minute" || unit === "hour") {
      d.setTime(now.getTime());
    } else if (unit === "day") {
      d.setDate(d.getDate() - n);
    } else if (unit === "week") {
      d.setDate(d.getDate() - n * 7);
    } else if (unit === "month") {
      d.setMonth(d.getMonth() - n);
    } else if (unit === "year") {
      d.setFullYear(d.getFullYear() - n);
    }
    const t = d.getTime();
    if (Number.isFinite(t)) found.push(t);
  }
  if (/\byesterday\b/i.test(text)) {
    const d = new Date(now.getTime());
    d.setDate(d.getDate() - 1);
    found.push(d.getTime());
  }
  if (/\btoday\b|\bjust now\b/i.test(text)) found.push(now.getTime());
  if (found.length === 0) return null;
  return new Date(Math.max(...found));
}

export function isWithinMonths(date: Date, now: Date, months = 3): boolean {
  if (!Number.isFinite(date.getTime())) return false;
  const cutoff = new Date(now.getTime());
  cutoff.setMonth(cutoff.getMonth() - months);
  return date.getTime() >= cutoff.getTime();
}

function compactText(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function pinMatchesDomain(pin: PinMeta, domainInput: string): boolean {
  const domain = normalizeDomain(domainInput);
  if (!domain) return false;
  const src = pin.sourceDomain?.toLowerCase();
  if (src && (src === domain || src.endsWith(`.${domain}`))) return true;
  const text = `${pin.title} ${pin.description} ${pin.accountUrl ?? ""}`.toLowerCase();
  if (text.includes(domain)) return true;
  // Google site: 对品牌名常返回 "Mary Maxim" 这种拆词结果（文本里没有 .com）；
  // 用去分隔符后的品牌串兜底，但短品牌不走这条避免误伤。
  const brand = compactText(domain.split(".")[0] ?? "");
  if (brand.length < 4) return false;
  return compactText(text).includes(brand);
}

export function formatUsDate(d: Date): string {
  return `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;
}
