#!/usr/bin/env python3
"""pinscan 抓取入口（被 TS 侧 pinscan 通过 subprocess 调用）。

用 Scrapling Fetcher 抓工具站首页，只判断页面里有没有 Pinterest 相关痕迹，
返回最小结果（0/1/unknown），不保存 HTML 或证据明细。

用法:
  echo '["https://a.com"]' | python scan.py [--timeout S] [--proxy URL]
输出: 每行一个 JSON（JSONL），对应一个 URL。
"""
from __future__ import annotations

import json
import logging
import os
import re
import sys
from urllib.parse import urlparse

from scrapling.fetchers import Fetcher

# 避免 Scrapling 的 INFO 日志污染调用方；错误走我们自己的 JSON
logging.disable(logging.CRITICAL)

# 说明：只匹配「页面上的 Pinterest 痕迹」（域名/验证 meta/嵌入属性/追踪脚本），
# 不把正文里单纯出现 Pinterest 这个词当成线索。
PINTEREST_HOST_RE = re.compile(
    r"(?i)(?:[a-z0-9-]+\.)*pinterest\.(?:com|co\.uk|ca|de|fr|es|it|ru|jp|com\.au|com\.mx|ch|at|be|dk|fi|ie|nl|no|pl|pt|se|nz|ph|com\.br|cl|co\.in|co\.kr|com\.tr|gr|hu|ro|sk|cz|ar|mx)(?![a-z0-9-])"
)
PINIMG_RE = re.compile(r"(?i)\b(?:[a-z0-9-]+\.)*pinimg\.com\b")
DOMAIN_VERIFY_RE = re.compile(r"(?i)\bp\s*:\s*domain_verify\b")
PIN_COMPONENT_RE = re.compile(
    r"(?i)\bdata-pin-(?:do|url|id|description|build|log|media|color|hover)\b|\bpinit\.js\b|\bpin\.js\b"
)
PINTEREST_SCRIPT_RE = re.compile(r"(?i)\bpintrk\b|\bct\.pinterest\.com\b|\bs\.pinimg\.com/ct\b")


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


def _detect(html: str) -> bool:
    if not html:
        return False
    if DOMAIN_VERIFY_RE.search(html):
        return True
    if PINTEREST_HOST_RE.search(html):
        return True
    if PINIMG_RE.search(html):
        return True
    if PIN_COMPONENT_RE.search(html):
        return True
    if PINTEREST_SCRIPT_RE.search(html):
        return True
    return False


def _fetch_once(url: str, *, timeout: int, proxy: str | None):
    kwargs = {
        "timeout": timeout,
        "retries": 0,
        "follow_redirects": True,
        "stealthy_headers": True,
    }
    if proxy:
        kwargs["proxy"] = proxy
    return Fetcher.get(url, **kwargs)


def scan_one(url: str, *, timeout: int, proxy: str | None) -> dict:
    requested = _norm_url(url)
    out = {
        "requested_url": requested,
        "url": None,
        "domain": _domain_of(requested),
        "http_status": None,
        "has_pinterest": None,
        "status": "unknown",
        "reason": "抓取失败",
        "error": None,
    }

    candidates = [requested]
    if requested.startswith("https://"):
        candidates.append("http://" + requested[len("https://") :])

    response = None
    last_err = None
    for cand in candidates:
        try:
            response = _fetch_once(cand, timeout=timeout, proxy=proxy)
        except Exception as e:  # noqa: BLE001
            last_err = str(e)[:160]
            response = None
        if response is not None:
            break

    if response is None:
        out["error"] = f"fetch_failed: {last_err}" if last_err else "fetch_failed"
        out["reason"] = "抓取失败"
        return out

    status = int(getattr(response, "status", 0) or 0)
    final_url = str(getattr(response, "url", None) or requested)
    html = getattr(response, "html_content", None)
    if html is None:
        html = str(getattr(response, "body", "") or "")
    html = str(html)

    out["url"] = final_url
    out["http_status"] = status
    out["domain"] = _domain_of(final_url or requested)

    if status >= 400:
        out["error"] = f"http_{status}"
        out["reason"] = f"抓取失败：HTTP {status}"
        return out
    if not html.strip():
        out["error"] = "empty_html"
        out["reason"] = "抓取失败：空页面"
        return out

    found = _detect(html)
    out["status"] = "ok"
    out["has_pinterest"] = 1 if found else 0
    out["reason"] = "发现 Pinterest 相关线索" if found else "未发现 Pinterest 相关线索"
    return out


def main() -> int:
    args = sys.argv[1:]
    timeout = 15
    proxy = os.environ.get("SEA_PINSCAN_PROXY", "").strip() or None
    rest: list[str] = []
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--timeout":
            i += 1
            timeout = max(1, int(args[i])) if i < len(args) else timeout
        elif a == "--proxy":
            i += 1
            proxy = args[i] if i < len(args) and args[i] else proxy
        else:
            rest.append(a)
        i += 1

    if rest:
        urls = rest
    else:
        raw = sys.stdin.read().strip()
        urls = json.loads(raw) if raw else []
        if not isinstance(urls, list):
            urls = [str(urls)]

    for raw_url in urls:
        try:
            rec = scan_one(str(raw_url), timeout=timeout, proxy=proxy)
        except Exception as e:  # noqa: BLE001
            requested = _norm_url(str(raw_url))
            rec = {
                "requested_url": requested,
                "url": None,
                "domain": _domain_of(requested),
                "http_status": None,
                "has_pinterest": None,
                "status": "unknown",
                "reason": "抓取失败",
                "error": str(e)[:160],
            }
        sys.stdout.write(json.dumps(rec, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
