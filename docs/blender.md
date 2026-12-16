# blender

采集层 API：**输入域名或 URL → trafilatura 提取 + lxml 控件信号 → 写入 SQLite**。
状态：✅ 已可用（首个 API）。

## 定位

- 只做“抓 + 存”，不做任何判定，不调 AI。
- 输出的是原始证据，供下游 `auditor` 或人工使用。
- 位置：`/var/项目/sea/blender/`

## 结构

```
blender/
├── index.ts     对外入口：capture / captureMany
├── extract.ts   调 Python 子进程（stdin JSON → stdout JSONL）
├── store.ts     SQLite 建表 + 幂等 upsert / getPage / pageStats
├── models.ts    PageRecord / CaptureResult / DomSignals
├── config.ts    config.json + 环境变量（SEA_DB / SEA_PYTHON）
├── cli.ts       CLI：capture / show / stats
└── py/
    └── extract.py   trafilatura.fetch_response + trafilatura.extract + lxml 控件统计
```

依赖：`trafilatura`、`lxml` 在 `pyproject.toml`（uv 管理）；`@types/bun`、`typescript` 在 `package.json`。

## 安装

```bash
uv sync        # 建 .venv，装 trafilatura 2.4.0 + lxml
bun install
```

## 接口

```ts
import { capture, captureMany } from "./blender/index.ts";

const rec = await capture("akerun.com");
// rec: CaptureResult = PageRecord + { stored, changed, fetch_count }

const rs = await captureMany(["a.com", "b.com"], { concurrency: 4, store: true });
// 选项：store=false 不写库；dbPath 覆盖数据库路径；concurrency 分片开多个 python 进程
```

CLI：

```bash
bun run blender/cli.ts capture akerun.com whatstheid.com [--no-store] [--concurrency 4]
bun run blender/cli.ts show akerun.com
bun run blender/cli.ts stats
```

## 返回字段（`PageRecord`）

| 来源 | 字段 | 说明 |
|---|---|---|
| HTTP | `requested_url` / `url` / `domain` / `http_status` / `headers` | `headers` 只留白名单：server、content-type、content-language、location、cf-ray、x-powered-by、via |
| trafilatura | `title` / `excerpt` / `sitename` / `author` / `pagetype` / `language` / `date` | 元数据 |
| trafilatura | `text` / `text_len` / `fingerprint` | 正文（截断上限 `maxTextChars`）、正文指纹 |
| lxml | `dom.input/select/textarea/button/form`、`dom.placeholders[]`、`dom.button_texts[]`、`dom.tables`、`dom.links` | 交互控件信号 |
| lxml 汇总 | `tables_count` / `links_count` | 表格数、链接数 |
| 本地 | `html_hash`（SHA-1） | 原始 HTML 哈希 |
| 失败 | `error` | `fetch_failed` / `http_403` / `empty_html` / `no_extract` / `extract_failed` |

`requested_url` 归一化：没有 scheme 时默认补 `https://`；https 抓不到会回退 http。
抓取失败 / HTTP ≥400 也会落库（`http_status` + `error`），不伪造元数据。

## 数据库（`data/sea.db`，SQLite WAL）

`pages` 表，主键 `url`（= requested_url）：

| 列 | 说明 |
|---|---|
| `url` / `final_url` / `domain` | 请求 URL / 最终 URL / 域名 |
| `http_status` / `headers` | HTTP 状态 + JSON 头 |
| `title` / `excerpt` / `sitename` / `author` / `pagetype` / `language` / `date` | 元数据 |
| `text` / `text_len` | 正文全文 + 字符数 |
| `tables_count` / `links_count` | 计数 |
| `dom` | 控件信号 JSON |
| `fingerprint` / `html_hash` | 内容指纹 / HTML 哈希 |
| `error` | 失败原因（成功为 NULL） |
| `first_seen` / `last_checked` / `fetch_count` | 时间与抓取次数 |

**去重规则**：
- 优先比 `fingerprint`（trafilatura 正文指纹）；没有指纹时才比 `html_hash`。
- 签名不变 → 只更新 `last_checked`、`fetch_count`，不重写内容。
- 签名变了（或失败状态变化）→ 整行覆盖。
- 原因：很多站每次请求 HTML 都不同（nonce/动态脚本），`html_hash` 变化不代表内容变化（whatstheid.com 实测）。

## 配置（`config.json`）

```json
{
  "db": "data/sea.db",
  "python": ".venv/bin/python",
  "processTimeoutMs": 30000,
  "extract": { "timeoutSec": 15, "maxBytes": 10000000, "maxTextChars": 200000 }
}
```

环境变量覆盖：`SEA_DB`、`SEA_PYTHON`、`SEA_SSRF_PROTECTION`（测试时 `off`，线上默认 on）。

## 边界 / 已知限制

- **只抓传入的 URL**（一般传域名 → 抓首页）；还没实现“从首页导航抓 3–5 个工具页”。
- trafilatura 默认 SSRF 保护会拦 127.0.0.1，本地测试需 `SEA_SSRF_PROTECTION=off`。
- 没有重试退避、任务队列；这些属于上游调度层。
- `captureMany` 的 `concurrency` 是按 URL 分片开多个 python 进程（每片内串行），不是每 URL 一线程。
- Python 子进程每次约 0.3–0.7s 启动开销（含 import lxml/trafilatura）。

## 测试

```bash
bun test          # 7 pass：提取、控件、文章页、指纹去重、HTML 噪音、403、no-store、批量顺序
bunx tsc --noEmit
```

测试用本地 `Bun.serve` HTTP server + 内联 fixture，不依赖外网。

## 升级 trafilatura

修改 `pyproject.toml` 里的版本约束 → `uv sync` → `bun test` 验证 → 无问题即可。
