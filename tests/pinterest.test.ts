import { test, expect } from "bun:test";
import { checkDomain } from "../pinterest/checker.ts";
import { decodeDdgHref, parseDuckDuckGoHtml, parseDuckDuckGoLite, searchDuckDuckGoPins } from "../pinterest/ddg.ts";
import {
  extractLatestDate,
  extractPinUrl,
  formatUsDate,
  isPinterestHost,
  isPinterestResult,
  isWithinMonths,
  parsePinPage,
  pinMatchesDomain,
} from "../pinterest/parse.ts";

function pinHtml(opts: {
  title?: string;
  desc?: string;
  created?: string;
  source?: string;
  account?: string;
  image?: string;
  url?: string;
}): string {
  return `<!doctype html><html><head>
<meta property="og:title" content="${opts.title ?? "Mary Maxim Crochet Pattern"}"/>
<meta property="og:description" content="${opts.desc ?? "Create your own crochet project"}"/>
<meta property="og:image" content="${opts.image ?? "https://i.pinimg.com/736x/ab/cd/ef.jpg"}"/>
<meta property="og:url" content="${opts.url ?? "https://www.pinterest.com/pin/mary-maxim--603341681320392268/"}"/>
<meta property="pinterestapp:source" content="${opts.source ?? "https://www.marymaxim.com/products/crochet-pattern"}"/>
<meta property="pinterestapp:pinner" content="${opts.account ?? "https://www.pinterest.com/craftlover/" }"/>
</head><body><script>
const data = {"created_at":"${opts.created ?? "Sun, 19 Apr 2020 16:29:59 +0000"}","description":"${opts.desc ?? "Create your own crochet project"}","category":"art","is_video":false,"board":{"name":"CROCHET","pin_count":10}};
</script></body></html>`;
}

test("pinterest：解析 Pin 详情页字段", () => {
  const pin = parsePinPage(pinHtml({}), "https://www.pinterest.com/pin/mary-maxim--603341681320392268/");
  expect(pin.pinId).toBe("603341681320392268");
  expect(pin.title).toContain("Mary Maxim");
  expect(pin.description).toContain("crochet");
  expect(pin.createdAt).toBe("Sun, 19 Apr 2020 16:29:59 +0000");
  expect(pin.createdAtMs).toBe(Date.UTC(2020, 3, 19, 16, 29, 59));
  expect(pin.imageUrl).toBe("https://i.pinimg.com/736x/ab/cd/ef.jpg");
  expect(pin.sourceUrl).toBe("https://www.marymaxim.com/products/crochet-pattern");
  expect(pin.sourceDomain).toBe("marymaxim.com");
  expect(pin.accountUrl).toBe("https://www.pinterest.com/craftlover/");
  expect(pin.boardName).toBe("CROCHET");
  expect(pin.category).toBe("art");
  expect(pin.isVideo).toBe(false);
});

test("pinterest：日期解析 + 近 3 个月判断", () => {
  const now = new Date(2026, 11, 16, 12, 0, 0);
  expect(extractLatestDate("Dec 7, 2026 — Create your own", now)?.getTime()).toBe(Date.UTC(2026, 11, 7, 12));
  expect(extractLatestDate("Jun 5, 2026 — Dec 25, 2025 — Create", now)?.getMonth()).toBe(5);
  const twoWeeks = extractLatestDate("2 weeks ago", now);
  expect(twoWeeks).not.toBeNull();
  expect(isWithinMonths(twoWeeks!, now, 3)).toBe(true);
  expect(isWithinMonths(new Date(2026, 8, 20), now, 3)).toBe(true);
  expect(isWithinMonths(new Date(2026, 7, 1), now, 3)).toBe(false);
  expect(isWithinMonths(new Date(2026, 5, 1), now, 3)).toBe(false);
  expect(formatUsDate(new Date(2026, 8, 16))).toBe("9/16/2026");
});

test("pinterest：Pin URL 提取 + Pinterest 域名识别", () => {
  expect(
    extractPinUrl("https://www.pinterest.com/login/?next=%2Fpin%2Fsound-testjbl--603341681320392268%2F&auth_gate=1"),
  ).toBe("https://www.pinterest.com/pin/sound-testjbl--603341681320392268/");
  expect(extractPinUrl("https://es.pinterest.com/pin/603341681320392268/?foo=1")).toBe(
    "https://www.pinterest.com/pin/603341681320392268/",
  );
  expect(isPinterestHost("es.pinterest.com")).toBe(true);
  expect(isPinterestHost("www.pinterest.co.uk")).toBe(true);
  expect(isPinterestHost("notpinterest.com")).toBe(false);
  expect(
    isPinterestResult({
      title: "x",
      cite: "https://es.pinterest.com › pin",
      text: "x",
      href: "",
    }),
  ).toBe(true);
  expect(
    isPinterestResult({ title: "x", cite: "https://www.pindiy.com › forum", text: "x", href: "" }),
  ).toBe(false);
});

test("pinterest：Pin 来源/文本匹配域名，过滤模糊结果", () => {
  const pin = parsePinPage(pinHtml({}), "https://www.pinterest.com/pin/x--1/");
  expect(pinMatchesDomain(pin, "marymaxim.com")).toBe(true);
  expect(pinMatchesDomain(pin, "other.com")).toBe(false);
  const brandOnly = parsePinPage(
    pinHtml({ title: "Crochet Pattern for Mary Maxim", desc: "Create yarn project", source: "" }),
    "https://www.pinterest.com/pin/x--2/",
  );
  brandOnly.sourceDomain = null;
  brandOnly.sourceUrl = null;
  expect(pinMatchesDomain(brandOnly, "marymaxim.com")).toBe(true);
  expect(pinMatchesDomain(brandOnly, "other.com")).toBe(false);
  const textOnly = {
    ...pin,
    sourceUrl: null,
    sourceDomain: null,
    title: "Pattern for whatstheid.com",
    description: "",
  };
  expect(pinMatchesDomain(textOnly, "whatstheid.com")).toBe(true);
});

test("pinterest：checkDomain 命中近 3 个月 Pin", async () => {
  const now = new Date(2026, 11, 16);
  let calls = 0;
  const res = await checkDomain("marymaxim.com", {
    now: () => now,
    search: async () => {
      calls += 1;
      return {
        status: "ok",
        results: [{ title: "Mary Maxim", cite: "https://es.pinterest.com › pin", text: "Dec 7, 2026", href: "" }],
        pinUrls: ["https://www.pinterest.com/pin/mary-maxim--603341681320392268/"],
      };
    },
    fetchPin: async () =>
      pinHtml({ created: "Mon, 7 Dec 2026 10:00:00 +0000", account: "https://www.pinterest.com/craftlover/" }),
  });
  expect(calls).toBe(2);
  expect(res.status).toBe("ok");
  expect(res.has_pin).toBe(1);
  expect(res.recent_3m).toBe(1);
  expect(res.found_pins).toBe(1);
  expect(res.recent_pins).toBe(1);
  expect(res.latest_pin_at).toBe("2026-12-07T10:00:00.000Z");
  expect(res.account_url).toBe("https://www.pinterest.com/craftlover/");
});

test("pinterest：有旧 Pin 但近 3 个月无 Pin → 1/0", async () => {
  const now = new Date(2026, 11, 16);
  const res = await checkDomain("marymaxim.com", {
    now: () => now,
    search: async () => ({ status: "ok", results: [], pinUrls: ["https://www.pinterest.com/pin/x--1/"] }),
    fetchPin: async () => pinHtml({ created: "Sun, 19 Apr 2020 16:29:59 +0000" }),
  });
  expect(res.status).toBe("ok");
  expect(res.has_pin).toBe(1);
  expect(res.recent_3m).toBe(0);
});

test("pinterest：无结果 → 0/0；验证码 → unknown", async () => {
  const now = new Date(2026, 11, 16);
  const none = await checkDomain("marymaxim.com", {
    now: () => now,
    search: async () => ({ status: "ok", results: [], pinUrls: [] }),
    fetchPin: async () => "",
  });
  expect(none.status).toBe("ok");
  expect(none.has_pin).toBe(0);
  expect(none.recent_3m).toBe(0);

  const cap = await checkDomain("marymaxim.com", {
    now: () => now,
    search: async () => ({ status: "captcha", results: [], pinUrls: [], error: "DuckDuckGo 反爬验证" }),
    fetchPin: async () => "",
  });
  expect(cap.status).toBe("unknown");
  expect(cap.has_pin).toBe(0);
  expect(cap.recent_3m).toBe(0);
});

test("pinterest：模糊 Pinterest 结果不误判；部分失败记 unknown", async () => {
  const now = new Date(2026, 11, 16);
  const fuzzy = await checkDomain("marymaxim.com", {
    now: () => now,
    search: async () => ({ status: "ok", results: [], pinUrls: ["https://www.pinterest.com/pin/x--1/"] }),
    fetchPin: async () => pinHtml({ title: "Random Pins", desc: "Unrelated", source: "https://unrelated.example.com/a" }),
  });
  expect(fuzzy.status).toBe("ok");
  expect(fuzzy.has_pin).toBe(0);
  expect(fuzzy.recent_3m).toBe(0);

  let searchCalls = 0;
  const partial = await checkDomain("marymaxim.com", {
    now: () => now,
    search: async () => {
      searchCalls += 1;
      if (searchCalls === 1) {
        return { status: "ok", results: [], pinUrls: ["https://www.pinterest.com/pin/x--1/"] };
      }
      return { status: "captcha", results: [], pinUrls: [], error: "验证码" };
    },
    fetchPin: async () => pinHtml({ created: "Sun, 19 Apr 2020 16:29:59 +0000" }),
  });
  expect(partial.status).toBe("unknown");
  expect(partial.has_pin).toBe(1);
  expect(partial.recent_3m).toBe(0);
});


test("pinterest：解析 DuckDuckGo HTML/Lite 结果页", () => {
  const html = `<div class="result results_links">
<h2 class="result__title"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.pinterest.com%2Fpin%2Fmary-maxim--603341681320392268%2F&amp;rut=abc">Crochet Pattern for Mary Maxim</a></h2>
<a class="result__url" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.pinterest.com%2Fpin%2Fmary-maxim--603341681320392268%2F">www.pinterest.com › pin</a>
<a class="result__snippet" href="#">Dec 7, 2026 - Create your own crochet project</a>
</div>`;
  const results = parseDuckDuckGoHtml(html);
  expect(results.length).toBe(1);
  expect(results[0]!.title).toBe("Crochet Pattern for Mary Maxim");
  expect(results[0]!.href).toBe("https://www.pinterest.com/pin/mary-maxim--603341681320392268/");
  expect(results[0]!.cite).toBe("www.pinterest.com › pin");
  expect(results[0]!.text).toContain("Create your own");
  expect(decodeDdgHref("//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.pinterest.com%2Fpin%2Fx--1%2F&rut=z")).toBe(
    "https://www.pinterest.com/pin/x--1/",
  );

  const lite = `<table><tr><td>1.</td><td><a rel="nofollow" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.pinterest.com%2Fpin%2Flite--2%2F" class="result-link">Mary Maxim Lite</a></td></tr>
<tr><td></td><td class="result-snippet">Crochet pattern</td></tr>
<tr><td></td><td><span class="link-text">www.pinterest.com</span></td></tr></table>`;
  const liteResults = parseDuckDuckGoLite(lite);
  expect(liteResults.length).toBe(1);
  expect(liteResults[0]!.href).toBe("https://www.pinterest.com/pin/lite--2/");
  expect(liteResults[0]!.text).toBe("Crochet pattern");
  expect(liteResults[0]!.cite).toBe("www.pinterest.com");
});

test("pinterest：DuckDuckGo 挑战页记 captcha，不误判为 0", async () => {
  const challenge = await searchDuckDuckGoPins("site:pinterest.com marymaxim.com", {
    fetchText: async () => ({ status: 202, body: "Unfortunately, bots use DuckDuckGo too. Select all squares containing a duck" }),
  });
  expect(challenge.status).toBe("captcha");
  expect(challenge.results.length).toBe(0);
  expect(challenge.error).toContain("DuckDuckGo");

  const res = await checkDomain("marymaxim.com", {
    search: async () => challenge,
    fetchPin: async () => "",
  });
  expect(res.status).toBe("unknown");
  expect(res.reason).toContain("DuckDuckGo 反爬验证");

  const ok = await searchDuckDuckGoPins("site:pinterest.com marymaxim.com", {
    fetchText: async () => ({
      status: 200,
      body: `<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.pinterest.com%2Fpin%2Fx--1%2F">Mary Maxim</a>
<span class="result__url">www.pinterest.com</span><div class="result__snippet">Crochet</div>`,
    }),
  });
  expect(ok.status).toBe("ok");
  expect(ok.results.length).toBe(1);
  expect(ok.pinUrls).toEqual(["https://www.pinterest.com/pin/x--1/"]);
});
