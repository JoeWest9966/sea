export interface PinScanRecord {
  requested_url: string;
  url: string | null;
  domain: string;
  http_status: number | null;
  has_pinterest: number | null;
  status: "ok" | "unknown";
  reason: string;
  error?: string | null;
  checked_at: string;
}

export interface PinScanResult extends PinScanRecord {
  stored: boolean;
}

export interface PinScanOptions {
  store?: boolean;
  dbPath?: string;
  timeoutSec?: number;
  proxy?: string;
  timeoutMs?: number;
}
