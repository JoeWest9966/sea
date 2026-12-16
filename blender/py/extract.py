#!/usr/bin/env python3
"""trafilatura 提取入口（被 TS 侧 blender 通过 subprocess 调用）。

用法:
  python extract.py [--timeout S] [--max-bytes N] [--max-text N] <url> [<url> ...]
  echo '["https://a.com"]' | python extract.py

输出: 每行一个 JSON（JSONL），对应一个 URL。
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sys
import time
from urllib.parse import urlparse

import trafilatura
from lxml import html as LH
from trafilatura.settings import use_config

HEADER_WHITELIST = {
    "server",
    "content-type",
    "content-language",
    "location",
    "cf-ray",
    "x-powered-by",
    "via",
}


def _domain_of(url: str) -> str:
    try:
        host = urlparse(url).hostname or ""
    except Exception:
        host = ""
    return host[4:] if host.startswith("www.") else host


def _norm_url(url: str) -> str:
    url = url.strip()
    if not re.match(r"^[a-z][a-z0-9+.-]*://", url, re.I):
        url = "https://" + url
    return url


def _dom_signals(doc: LH.HtmlElement) -> dict:
    def count(tag: str) -> int:
        return len(doc.xpath(f"//{tag}"))

    placeholders = []
    for el in doc.xpath("//input[@placeholder] | //textarea[@placeholder]"):
        ph = re.sub(r"\s+", " ", el.get("placeholder") or "").strip()
        if ph and ph not in placeholders:
            placeholders.append(ph)

    button_texts = []
    for el in doc.xpath("//button"):
        t = re.sub(r"\s+", " ", el.text_content() or "").strip()
        if t and t not in button_texts:
            button_texts.append(t[:60])
    for el in doc.xpath("//input[@type='submit' or @type='button']"):
        t = re.sub(r"\s+", " ", el.get("value") or "").strip()
        if t and t not in button_texts:
            button_texts.append(t[:60])

    return {
        "input": count("input"),
        "select": count("select"),
        "textarea": count("textarea"),
        "button": count("button"),
        "form": count("form"),
        "placeholders": placeholders[:20],
        "button_texts": button_texts[:20],
        "tables": len(doc.xpath("//table")),
        "links": len(doc.xpath("//a[@href]")),
    }


def _empty_dom() -> dict:
    return {
        "input": 0,
        "select": 0,
        "textarea": 0,
        "button": 0,
        "form": 0,
        "placeholders": [],
        "button_texts": [],
        "tables": 0,
        "links": 0,
    }


def extract_one(url: str, *, timeout: int, max_bytes: int, max_text: int) -> dict:
    requested = _norm_url(url)
    out: dict = {
        "requested_url": requested,
        "url": None,
        "domain": _domain_of(requested),
        "http_status": None,
        "headers": None,
        "title": None,
        "excerpt": None,
        "sitename": None,
        "author": None,
        "pagetype": None,
        "language": None,
        "date": None,
        "text": "",
        "text_len": 0,
        "tables_count": 0,
        "links_count": 0,
        "dom": _empty_dom(),
        "fingerprint": None,
        "html_hash": None,
        "error": None,
    }

    cfg = use_config()
    cfg.set("DEFAULT", "DOWNLOAD_TIMEOUT", str(timeout))
    cfg.set("DEFAULT", "MAX_FILE_SIZE", str(max_bytes))
    cfg.set("DEFAULT", "MIN_FILE_SIZE", "10")
    # 本地测试可关闭 SSRF 保护（默认 on）
    ssrf = os.environ.get("SEA_SSRF_PROTECTION")
    if ssrf is not None:
        cfg.set("DEFAULT", "SSRF_PROTECTION", ssrf)

    resp = None
    # 无 scheme 或 https 失败时回退 http
    candidates = [requested]
    if requested.startswith("https://"):
        candidates.append("http://" + requested[len("https://") :])
    last_err = None
    for cand in candidates:
        try:
            resp = trafilatura.fetch_response(cand, decode=True, config=cfg)
        except Exception as e:  # noqa: BLE001
            last_err = str(e)[:160]
            resp = None
        if resp is not None:
            break

    if resp is None:
        out["domain"] = _domain_of(requested)
        out["error"] = f"fetch_failed: {last_err}" if last_err else "fetch_failed"
        return out

    html = resp.html or ""
    out["url"] = resp.url
    # domain 始终是请求域名；跳转后的最终地址只记在 url(final_url) 里
    out["domain"] = _domain_of(requested)
    out["http_status"] = int(resp.status)
    out["html_hash"] = hashlib.sha1(html.encode("utf-8", "ignore")).hexdigest() if html else None
    if resp.headers:
        out["headers"] = {
            k.lower(): str(v)[:200]
            for k, v in resp.headers.items()
            if k.lower() in HEADER_WHITELIST
        }

    if resp.status >= 400:
        out["error"] = f"http_{resp.status}"
        return out

    if not html:
        out["error"] = "empty_html"
        return out

    # lxml DOM 控件信号
    try:
        doc = LH.fromstring(html)
        dom = _dom_signals(doc)
        out["dom"] = dom
        out["tables_count"] = dom["tables"]
        out["links_count"] = dom["links"]
    except Exception:  # noqa: BLE001
        pass

    # trafilatura 元数据 + 正文
    try:
        res = trafilatura.extract(
            html,
            url=resp.url or requested,
            output_format="json",
            with_metadata=True,
            include_comments=False,
            include_tables=True,
            include_links=False,
            deduplicate=True,
            config=cfg,
        )
    except Exception as e:  # noqa: BLE001
        out["error"] = f"extract_failed: {str(e)[:160]}"
        return out

    if res:
        j = json.loads(res)
        out["title"] = j.get("title")
        out["excerpt"] = j.get("excerpt")
        out["sitename"] = j.get("sitename") or j.get("source-hostname")
        out["author"] = j.get("author")
        out["pagetype"] = j.get("pagetype")
        out["language"] = j.get("language")
        out["date"] = j.get("date")
        out["fingerprint"] = j.get("fingerprint")
        text = j.get("text") or ""
        if len(text) > max_text:
            text = text[:max_text]
        out["text"] = text
        out["text_len"] = len(j.get("text") or "")
    else:
        out["error"] = "no_extract"

    return out


def _parse_args(argv: list[str]) -> tuple[dict, list[str]]:
    opts = {
        "timeout": int(os.environ.get("SEA_TIMEOUT_SEC", "15")),
        "max_bytes": int(os.environ.get("SEA_MAX_BYTES", "10000000")),
        "max_text": int(os.environ.get("SEA_MAX_TEXT_CHARS", "200000")),
    }
    urls: list[str] = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--timeout" and i + 1 < len(argv):
            opts["timeout"] = int(argv[i + 1])
            i += 2
        elif a == "--max-bytes" and i + 1 < len(argv):
            opts["max_bytes"] = int(argv[i + 1])
            i += 2
        elif a == "--max-text" and i + 1 < len(argv):
            opts["max_text"] = int(argv[i + 1])
            i += 2
        elif a in ("-h", "--help"):
            print(__doc__)
            raise SystemExit(0)
        else:
            urls.append(a)
            i += 1
    return opts, urls


def main() -> int:
    opts, urls = _parse_args(sys.argv[1:])
    if not urls:
        raw = sys.stdin.read().strip()
        if raw:
            try:
                data = json.loads(raw)
                urls = [str(x) for x in data] if isinstance(data, list) else [str(data)]
            except Exception:  # noqa: BLE001
                urls = [ln.strip() for ln in raw.splitlines() if ln.strip()]

    for u in urls:
        t0 = time.time()
        rec = extract_one(u, **opts)
        rec["elapsed_ms"] = int((time.time() - t0) * 1000)
        sys.stdout.write(json.dumps(rec, ensure_ascii=False) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
