-- auditor 判定层的唯一写入点：audits
-- 只存判定结果 + 可追溯信息，不存 prompt 全文/证据（证据在 pages，可用 url 回查）。
-- 唯一键 = 输入签名 + prompt_version + model：三者都没变就不重判；
-- 签名变了（新指纹）→ 插新行，旧行保留，形成判定历史。

CREATE TABLE IF NOT EXISTS audits (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  url            TEXT NOT NULL,             -- 对应 pages.url
  fingerprint    TEXT,                      -- pages.fingerprint（优先签名）
  html_hash      TEXT,                      -- pages.html_hash（无指纹时的签名）
  prompt_version TEXT NOT NULL,
  model          TEXT NOT NULL,             -- 判定用的模型标识，例如 cn:deepseek-v4.1-flash
  verdict        TEXT NOT NULL CHECK (verdict IN ('0', '1', 'unknown')),
  confidence     REAL CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
  reason         TEXT,                      -- 一句话理由（人工抽检 + 调 prompt）
  tool_kind      TEXT,                      -- calculator / converter / generator / quiz / chart / ...
  reject_kind    TEXT CHECK (reject_kind IS NULL OR reject_kind IN ('content', 'ecommerce_saas', 'directory', 'company', 'login_saas', 'other')),
                                             -- verdict=0 的细分类型；verdict=1/unknown 留空
  ai_related     INTEGER CHECK (ai_related IS NULL OR ai_related IN (0, 1)),
                                             -- 页面明确出现 AI 相关（1）否则 0；历史数据可空
  judged_at      TEXT NOT NULL              -- ISO8601 UTC
);
-- 旧库升级：
-- ALTER TABLE audits ADD COLUMN reject_kind TEXT;
-- ALTER TABLE audits ADD COLUMN ai_related INTEGER;

-- SQLite 里 NULL 彼此不相等，签名用 COALESCE 兜底，保证唯一约束真的生效。
CREATE UNIQUE INDEX IF NOT EXISTS ux_audits_sig
  ON audits (url, COALESCE(fingerprint, html_hash, ''), prompt_version, model);

CREATE INDEX IF NOT EXISTS idx_audits_verdict ON audits (verdict);
CREATE INDEX IF NOT EXISTS idx_audits_url ON audits (url);

-- dbapi 侧租约表：scheduler 领取待判域名时原子占位，完成/失败/超时释放
CREATE TABLE IF NOT EXISTS audit_leases (
  url            TEXT NOT NULL,
  domain         TEXT NOT NULL,
  model          TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  signature      TEXT NOT NULL,
  token          TEXT NOT NULL,
  expires_at     INTEGER NOT NULL,
  created_at     TEXT NOT NULL,
  PRIMARY KEY (url, model, prompt_version)
);
