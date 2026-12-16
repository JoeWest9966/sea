# sea

工具站雷达。四个模块只通过配置/命令/数据库衔接，可合在一起跑，也可分机器部署：

| 模块 | 目录 | 职责 |
|---|---|---|
| blender（采集层） | `blender/` | 输入域名 → trafilatura + lxml 控件信号 → 写 `pages` 表 |
| auditor（判定层） | `auditor/schema.sql` + piforme 扩展/技能/模板 | 读 `pages` → LLM 判定 → 写 `audits` 表 |
| scheduler（调度） | `scheduler/` | 任务队列 + 并发 worker；按 `scheduler/*.json` 的命令模板启动 blender / auditor |
| panel（前端面板） | `panel/` | 首页方块导航 + blender / auditor 计数 + `/scheduler` 配置与运行状态页 |

## 分离部署（每个模块一条命令，直接复制）

```bash
# blender（采集层）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && uv sync

# auditor（判定层：建表；运行依赖 piforme 的 sea-auditor 扩展/技能/模板）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && mkdir -p data && sqlite3 data/sea.db < auditor/schema.sql

# scheduler（调度模块）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && bun run scheduler

# panel（前端面板）
git clone https://github.com/JoeWest9966/sea.git && cd sea && bun install && bun run panel
```

分开部署时用环境变量衔接：

- `SEA_DB`：数据库路径（默认 `data/sea.db`）
- `SEA_PANEL_PORT`：面板端口（默认 `8100`）
- `SEA_SCHEDULER_PORT`：调度服务端口（默认 `8101`）
- `SEA_SCHEDULER_URL`：面板代理到的调度地址（默认 `http://127.0.0.1:8101`）
- `SEA_SCHEDULER_DB`：调度状态库路径（默认 `data/scheduler.db`）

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
- 能力：设置全局并发数、按类型（`blender` / `auditor`）提交域名列表、启动/停止、查看任务状态（queued/running/done/failed）、在线编辑启动命令。
- 命令模板在 `scheduler/blender.json` 和 `scheduler/auditor.json`，命令里的 `{domain}` 会替换为域名后用 `bash -lc` 执行。
- 状态存在 `data/scheduler.db`，与 `sea.db` 分开。

## 测试

```bash
bun test
bunx tsc --noEmit
```

注意：blender 测试会设 `SEA_SSRF_PROTECTION=off`；线上默认开启。
