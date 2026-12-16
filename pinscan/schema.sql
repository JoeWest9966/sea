-- pinscan 站点侧 Pinterest 预筛：只存「有没有做 Pinterest」的判断结果。
-- 不存 HTML、不存证据明细、不存页面上抓到的链接/账号；status=unknown 表示抓取失败，不能误记 0。
CREATE TABLE IF NOT EXISTS pin_scans (
  domain        TEXT PRIMARY KEY,
  url           TEXT NOT NULL,
  has_pinterest INTEGER CHECK (has_pinterest IN (0, 1)),
  status        TEXT NOT NULL CHECK (status IN ('ok', 'unknown')),
  reason        TEXT,
  checked_at    TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pin_scans_checked ON pin_scans(checked_at);
CREATE INDEX IF NOT EXISTS idx_pin_scans_status ON pin_scans(status);

-- scheduler 领取待预筛域名时的短期租约，防止并发/重启重复扫描
CREATE TABLE IF NOT EXISTS pin_scan_leases (
  domain     TEXT PRIMARY KEY,
  token      TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
