-- pinterest 验证层：DuckDuckGo site:pinterest.com 查询 + Pin 详情页核对结果
-- 每个工具站域名保留最新一条；status=unknown 表示抓取/验证码等失败，不能误判为 0。
CREATE TABLE IF NOT EXISTS pinterest_checks (
  domain        TEXT PRIMARY KEY,
  url           TEXT NOT NULL,
  has_pin       INTEGER CHECK (has_pin IN (0, 1)),
  recent_3m     INTEGER CHECK (recent_3m IN (0, 1)),
  latest_pin_at TEXT,
  found_pins    INTEGER NOT NULL DEFAULT 0,
  recent_pins   INTEGER NOT NULL DEFAULT 0,
  account_url   TEXT,
  status        TEXT NOT NULL CHECK (status IN ('ok', 'unknown')),
  reason        TEXT,
  checked_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pinterest_checks_checked ON pinterest_checks(checked_at);
CREATE INDEX IF NOT EXISTS idx_pinterest_checks_status ON pinterest_checks(status);
