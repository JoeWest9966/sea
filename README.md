# sea

工具站雷达。四个模块只通过配置/命令/数据库衔接，可合在一起跑，也可分机器部署：

| 模块 | 目录 | 职责 |
|---|---|---|
| blender（采集层） | `blender/` | 输入域名 → trafilatura + lxml 控件信号 → 写 `pages` 表 |
| dbapi（数据库服务） | `dbapi/` | 部署在存 DB 的机器上，供本机 auditor 扩展 / panel 远程读写 SQLite |
| auditor（判定层） | `auditor/schema.sql` + piforme 扩展/技能/模板 | 读 `pages` → LLM 判定 → 写 `audits` 表 |
| scheduler（调度） | `scheduler/` | 任务队列 + 并发 worker；按 `scheduler/*.json` 的命令模板启动 blender / auditor |
| pinscan（站内预筛） | `pinscan/` | `audits` 里 `verdict='1'` 的工具站 → Scrapling 扫首页 → 判断站内有没有 Pinterest 痕迹 → 写 `pin_scans` |
| pinterest（验证层） | `pinterest/` | `pin_scans` / `audits` 的工具站 → DuckDuckGo `site:pinterest.com <域名>` + 抓 Pin 页 → 写 `pinterest_checks` |
| sites（站点视图） | `sites/` + `panel/public/sites.html` | 按数据库规则展示站点链接（当前：工具站、有 Pinterest、AI 相关、6 类非工具站）；新规则只在 `sites/rules.ts` 加一条；由 panel 出页面、dbapi 出接口 |
| panel（前端面板） | `panel/` | 首页方块导航 + `/blender` `/auditor` `/sites` `/scheduler` `/pinterest` `/pinscan` |

## 分离部署（每个模块一条命令，直接复制）

```bash
# blender + dbapi（采集层 + 数据库 HTTP 服务，部署在存 DB 的爬虫机）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && uv sync && bun run dbapi

# auditor（判定层：建表；运行依赖 piforme 的 sea-auditor 扩展/技能/模板）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && mkdir -p data && sqlite3 data/sea.db < auditor/schema.sql

# scheduler（调度模块）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && bun run scheduler

# pinscan（站内预筛；Scrapling 是 Python 依赖，读 audits verdict=1，写 pin_scans）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && uv sync && mkdir -p data && sqlite3 data/sea.db < pinscan/schema.sql && bun run pinscan scan --domain marymaxim.com

# pinterest（验证层；读 audits verdict=1，写 pinterest_checks；不需要 Chromium）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && mkdir -p data && sqlite3 data/sea.db < pinterest/schema.sql && bun run pinterest check --domain marymaxim.com

# panel（前端面板；同时提供 /sites 站点视图，sites 本身不需要单独进程）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && bun run panel
```

分开部署时用环境变量衔接：

- `SEA_DB`：数据库路径（默认 `data/sea.db`）
- `SEA_PANEL_PORT`：面板端口（默认 `8100`）
- `SEA_SCHEDULER_PORT`：调度服务端口（默认 `8101`）
- `SEA_SCHEDULER_URL`：面板代理到的调度地址（默认 `http://127.0.0.1:8101`）
- `SEA_SCHEDULER_DB`：调度状态库路径（默认 `data/scheduler.db`）
- `SEA_DB_URL` / `SEA_DB_TOKEN`：本机访问远程 dbapi（也可写在 `data/remote.json`，格式 `{"url":"http://...","token":"..."}`）
- `SEA_DBAPI_PORT`：dbapi 端口（默认 `8110`）；token 取 `SEA_DBAPI_TOKEN` 或 `data/dbapi.token`
- `SEA_PINSCAN_PROXY`：pinscan 用 Scrapling 抓取时的代理（也可写在 `pinscan/config.json`）
- `SEA_PINTEREST_PROXY` / `SEA_PINTEREST_PROXY_POOL`：pinterest 请求 DuckDuckGo / Pin 页用的单个代理 / 逗号分隔代理池（鸭子挑战时自动轮换）

## 远程 DB（当前部署：DB + blender 在 999，auditor 在 Debian13，scheduler/panel 在本机）

- 999 上：`/opt/sea` 跑 blender + dbapi（systemd `sea-dbapi`，端口 `8110`，Bearer token 鉴权），SQLite 在 `/opt/sea/data/sea.db`。
- Debian13（`100.114.84.54:22`，WSL Debian 13 / `172.22.14.214`）：跑 auditor 的 pi + sea-auditor 扩展/技能；`/opt/sea/data/remote.json` 指向 999 的 dbapi，判定结果仍写 999 的库。
- 本机：`data/remote.json` 存 `{ "url": "http://152.53.165.119:8110", "token": "..." }`；panel / pinscan 自动走远程，没有该文件则回退本机 SQLite。
- scheduler 的 `scheduler/blender.json` 通过 ssh 在 999 上执行 blender；`scheduler/auditor.json` 通过 ssh 在 Debian13 上执行 pi（cwd `/opt/sea`、`SEA_REMOTE_CONFIG=/opt/sea/data/remote.json`），扩展走 dbapi 读写 999 的库。

## 本机一起跑

```bash
bun install
uv sync                      # 仅 blender 需要

bun run scheduler            # 调度服务 http://0.0.0.0:8101
bun run panel                # 面板 http://0.0.0.0:8100

bun run blender/cli.ts capture akerun.com whatstheid.com
bun run blender/cli.ts show whatstheid.com
bun run blender/cli.ts stats
```

## scheduler

- 页面：`http://<host>:8100/scheduler`
- 能力：blender / auditor / pinscan 各自独立并发数（页面「blender 并发」「auditor 并发」「pinscan 并发」）、按类型（`blender` / `auditor` / `pinscan`）提交域名列表、启动/停止、查看任务状态（queued/running/done/failed）、在线编辑启动命令。
- Tranco 随机来源：blender 可选「Tranco 随机（排除前 N + 库里已有）」，运行前指定数量，或留空/0 表示无限持续到停止；Tranco CSV 放在 999 的 `/opt/sea/data/tranco_Q2ZV4.csv`，由 dbapi `/api/tranco/sample` 采样。
- auditor 待判定来源：auditor 可选「待判定队列（库内未判/内容变更）」，数量留空/0 表示无限（待判为空时轮询等待新页面，直到手动停止）；dbapi 用 `audit_leases` 表原子占位/租约（完成、失败、停止或超时释放），避免并发/重启重复判定。
- 命令模板在 `scheduler/blender.json`、`scheduler/auditor.json` 和 `scheduler/pinscan.json`，命令里的 `{domain}` 会替换为域名后用 `bash -lc` 执行。
- 状态存在 `data/scheduler.db`，与 `sea.db` 分开；每次运行只在 `runs` 表留一条汇总，任务明细只保留最近 20 条并自动清理。
- 页面只显示当前运行的汇总（并发、运行/排队/完成/失败计数）、当前运行中的任务和最近 5 条失败，不铺开历史列表。

## 测试

```bash
bun test
bunx tsc --noEmit
```

注意：blender 测试会设 `SEA_SSRF_PROTECTION=off`；线上默认开启。

## pinscan（站内预筛）

- 依赖：`Scrapling` 作为 Python 依赖写在 `pyproject.toml` / `uv.lock`（和 trafilatura 一样，`uv sync` 安装）；TS 侧只负责编排与落库。
- 数据表：`pin_scans`（`domain` 主键、`url`、`has_pinterest` 0/1、`status` ok/unknown、`reason`、`checked_at`）；**只存判断结果，不存 HTML / 证据明细 / 链接列表**。
- 入口：
  ```bash
  bun run pinscan scan --domain marymaxim.com
  bun run pinscan scan --limit 20 --force
  bun run pinscan scan --domain example.com --dry-run --json
  ```
  不给 `--domain` 时从 `audits` 的 `verdict='1'` 工具站取未扫过的（`pin_scans` 已有记录即跳过，`--force` 全量重扫）；本机有 `data/remote.json` 时自动走 dbapi。
- 范围：先只抓每个工具站首页一次（Scrapling `Fetcher`，默认超时 15s，可在 `pinscan/config.json` 调）；工具站多为单页，Pinterest 验证 meta、外链、嵌入组件和 pixel 通常在首页 head/footer。
- 判据：页面里出现 Pinterest 域名链接/资源（`pinterest.*`、`pinimg.com`）、`p:domain_verify` meta、`data-pin-*` / `pinit.js` / `pin.js`、`pintrk`/`ct.pinterest.com` 等任一痕迹 → `has_pinterest=1`；没有 → `0`；仅正文提到“Pinterest”不算。抓取失败/HTTP 错误/空页面 → `status='unknown'`、`has_pinterest=null`，不记 0。
- 页面：`/pinscan` 显示已扫描 / 有 Pinterest / 无 Pinterest / 未知 统计和最近结果。
- scheduler：新增 pinscan 卡，支持独立并发（`pinscan_concurrency`）、待预筛队列（`audits verdict=1` 且 `pin_scans` 里没有的，带 `pin_scan_leases` 租约）、数量留空/0 无限轮询、按类型启动/停止；命令模板在 `scheduler/pinscan.json`。

## pinterest（验证层）

- 数据表：`pinterest_checks`（`domain` 主键、`url`、`has_pin` 0/1、`recent_3m` 0/1、`latest_pin_at`、`found_pins`、`recent_pins`、`account_url`、`status` ok/unknown、`reason`、`checked_at`），DDL 在 `pinterest/schema.sql`。
- 入口：
  ```bash
  bun run pinterest check --domain marymaxim.com
  bun run pinterest check --limit 20 --force
  ```
  不给 `--domain` 时自动从 `audits` 的 `verdict='1'` 工具站里取未查过的；本机有 `data/remote.json` 时自动走 dbapi 读写 999 的库。
- 流程：直接请求 DuckDuckGo HTML（`html.duckduckgo.com/html/`，失败回退 `lite.duckduckgo.com/lite/`）查 `site:pinterest.com <域名>`（普通 + `df=m` 近月辅助），解析 `result__a`/`result__snippet` 并解码 `/l/?uddg=` 得到 Pin URL，再抓 Pin 详情页读出 `created_at`、`pinterestapp:source`、`pinterestapp:pinner` 等，过滤掉只在文本/来源里真正匹配该域名的 Pin；不启动 Chromium。
- 取值：`has_pin=1` 有 Pin；`recent_3m=1` 近 3 个月有 Pin；DuckDuckGo 鸭子挑战（HTTP 202/挑战页）、代理/加载/解析失败写 `status='unknown'`，不记为 0。
- 页面：`/pinterest` 显示已检查 / 有 Pin / 近 3 个月有 Pin / 未知 统计和最近结果。
- 本机测试常用：`--proxy-pool "http://127.0.0.1:31006,http://127.0.0.1:31009"`；`--max-candidates 3 --timeout-ms 25000` 可在 `pinterest/config.json` 或命令行覆盖。


## sites（站点视图）

- 页面：`/sites`。顶部一排规则标签，左侧按日期筛选，右侧只显示可点击的域名卡片；支持分页/加载更多。
- 数据来源：`sites/rules.ts` 的 `SITE_RULES`；每条规则的 `sql` 返回 `url, title, tool_kind, confidence, reason, judged_at, model` 这些列（日期筛选取 `judged_at` 的日期部分），新增规则后页面和 `/api/sites` 自动出现，不用改前端。
- 当前规则：「工具站」取 `audits` 里 `verdict='1'` 的站点（同 URL 取最新一次，按判定时间倒序）；「有 Pinterest」取 `pin_scans` 里 `status='ok' AND has_pinterest=1` 的站点（按扫描时间倒序）；「AI 相关」取 `audits.ai_related=1` 的站点（同 URL 取最新一次判定）；另按 `audits.reject_kind` 分成 6 条非工具站规则：`content` 内容站、`ecommerce_saas` 电商/SaaS 官网、`directory` 目录/聚合页、`company` 公司主页、`login_saas` 登录墙 SaaS、`other` 其他非工具站（同 URL 取最新一次判定）。
- 接口：dbapi / panel 暴露 `GET /api/sites`（规则+条数）和 `GET /api/sites/<ruleId>?date=YYYY-MM-DD&limit=&offset=`（按日期筛选+分页）；本机无 `data/remote.json` 时读本地 SQLite。
