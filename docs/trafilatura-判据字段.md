# trafilatura 可用作判断的字段（只记 ✅）

> 来源：trafilatura 2.4.0 实测（akerun.com / whatstheid.com / ride-index.de 等）
> 只收录上一轮标记 ✅ 的字段；⚠️ 辅助、❌ 非判据的字段不收录。

| 字段 | 是什么 | 怎么用 |
|---|---|---|
| `title` | 页面标题 | 强判据：是否含 Calculator/Converter/Generator/Quiz/Chart 等工具词 |
| `excerpt` | meta description | 站点自述判据：一句话说明这个站是干什么的 |
| `sitename` / `source-hostname` | 站点显示名 | 辅助判据：和 title 互相印证 |
| `author` | 作者 | 负向判据：工具站通常为空；有作者=偏内容站 |
| `pagetype` | og:type（website / article） | 负向判据：`article` 偏内容站，`website` 偏产品/工具 |
| `text` | 正文 | 主判据：交给 AI 判断站点类型的主体材料（存库可全存，喂 AI 截断到 1500 字） |
| `tables` | 表格（`include_tables=True`，默认开） | 强信号：换算表/对照表类工具站常带大表格 |
| `links` | 链接列表（`include_links=True`） | 辅助：算内链/导航密度，看有多少工具入口 |
| `html2txt` | 纯文本（无元数据） | 同正文，快速拿纯文本时用 |
| `status` | HTTP 状态码（`fetch_response`） | 辅助/退避依据：403/429 → 7 天，5xx → 3 天 |
| `headers` | 响应头（server/cloudflare/content-type） | 辅助：判断反爬、SPA、重定向 |
| `html` | 原始 HTML（`fetch_response` 带回） | 间接判据：另用 lxml/bs4 抽 input/select/button/form 控件数与按钮文案 |

## 实测样例（akerun.com）

| 字段 | 值 |
|---|---|
| `title` | Akerun（アケルン）\| 入退室管理・スマートロック 導入社数No.1 |
| `excerpt` | Akerunは工事不要で後付けできる法人向けスマートロック… |
| `author` | null |
| `pagetype` | website |
| `tables` / `links` / `status` | 需开启对应参数或改用 `fetch_response` |
| `html` 抽出的控件 | input=0 select=0 textarea=0 button=16 form=0 |
