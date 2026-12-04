/** Stock states. PURCHASE_CONFIRMED is only ever set by a human. */
export type StockState =
  | 'UNKNOWN'
  | 'UNAVAILABLE'
  | 'LISTED_ONLY'
  | 'AVAILABLE_SIGNAL'
  | 'SHOP_AVAILABLE'
  | 'ERROR'
  | 'PURCHASE_CONFIRMED';

export type Condition = 'new' | 'refurbished';

export type AdapterKind = 'jsonld';

export interface SourceConfig {
  /** Lowercase id, `[a-z0-9-]+`. */
  id: string;
  /** Shop name shown in the push. */
  merchant: string;
  adapter: AdapterKind;
  /** Page that is fetched. Its host is added to the fetch allowlist. */
  url: string;
  /** Page opened from the push (direct shop link, no redirector). */
  buyUrl: string;
  condition: Condition;
  /** Human-readable product name for the push. */
  model: string;
  /** Article/SKU to pick when the page lists several products. Defaults to the number in `url`. */
  article?: string;
  /** Regexes (case-insensitive) the product title must match. All must match. */
  include?: string[];
  /** Regexes (case-insensitive) that mark the wrong product. Any match rejects. */
  exclude?: string[];
  /** Regex for the expected (first-party) seller. Other sellers are flagged as third party. */
  sellerPattern?: string;
  /** Known shipping cost; undefined = unknown. */
  shippingEur?: number;
  intervalSec: number;
  enabled: boolean;
  note?: string;
}

export interface FetchResult {
  status: number;
  body: string;
  headers: Record<string, string>;
  finalUrl: string;
  requestStartMs: number;
  responseReceivedMs: number;
}

/** What an adapter read from one response. */
export interface ParsedObservation {
  state: StockState;
  /** Set when the source must stop (bot protection, 401/403/429, wrong URL). */
  blocked?: string;
  productTitle?: string;
  priceEur?: number;
  priceSource?: 'page' | 'unknown';
  seller?: string;
  thirdPartySeller?: boolean;
  productMismatch?: string;
  stale?: string;
  /** Shipping cost from the page; overrides the configured value. */
  shippingEur?: number;
  detail: string;
}

/** over = above budget but below the hard maximum: reported quietly. */
export type AlertLevel = 'deal' | 'normal' | 'over' | 'none';

export interface Timing {
  requestStart: string;
  responseReceived: string;
  parsed: string;
  fetchMs: number;
  parseMs: number;
}
