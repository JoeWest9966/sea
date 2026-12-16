export interface DomSignals {
  input: number;
  select: number;
  textarea: number;
  button: number;
  form: number;
  placeholders: string[];
  button_texts: string[];
  tables: number;
  links: number;
}

export interface PageRecord {
  requested_url: string;
  url: string | null;
  domain: string;
  http_status: number | null;
  headers: Record<string, string> | null;
  title: string | null;
  excerpt: string | null;
  sitename: string | null;
  author: string | null;
  pagetype: string | null;
  language: string | null;
  date: string | null;
  text: string;
  text_len: number;
  tables_count: number;
  links_count: number;
  dom: DomSignals;
  fingerprint: string | null;
  html_hash: string | null;
  error: string | null;
  elapsed_ms?: number;
}

export interface CaptureResult extends PageRecord {
  stored: boolean;
  changed: boolean;
  fetch_count: number;
}

export interface CaptureOptions {
  concurrency?: number;
  store?: boolean;
  dbPath?: string;
}
