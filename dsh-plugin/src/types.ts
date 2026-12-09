/** Shared types for the dsh-leek-fund plugin. */

/** Stock market category used for grouping constraints (A-share only). */
export type Category = 'A'

/** Optional holding position metadata for one watchlist stock. */
export interface Position {
  costPrice: number
  shares: number
}

/** Up/down color scheme preference (Chinese A-share default: red-up). */
export type ColorScheme = 'red-up' | 'green-up'

/** Watchlist row density preference. */
export type RowDensity = 'comfortable' | 'compact'

/** User display preferences persisted in state.json. */
export interface DisplayPreferences {
  colorScheme?: ColorScheme
  rowDensity?: RowDensity
  privacyMode?: boolean
}

/** A user-defined watchlist group. At most two levels: a group with
 * `parentId` is a second-level group and must not have children. */
export interface Group {
  id: string
  name: string
  category: Category
  stockCodes: string[]
  parentId?: string
}

/** Durable plugin state, persisted as JSON under the plugin data directory. */
export interface State {
  schemaVersion: number
  /** All watchlist stock codes (source of truth). */
  stocks: string[]
  /** User-defined groups; groups reference codes that exist in `stocks`. */
  groups: Group[]
  /** Subset of `stocks` marked as holdings. */
  holdingCodes: string[]
  /** Subset of `stocks` marked as watch. */
  watchCodes: string[]
  /** Subset of `stocks` pinned as key focus (may overlap groups). */
  focusCodes: string[]
  /** Subset of `stocks` pinned to the status bar (kept for VSCode parity). */
  statusBarStockCodes: string[]
  /** Optional holding cost & share count per stock code. */
  positions?: Record<string, Position>
  /** Configurable pinned top-ticker index codes. */
  tickerCodes?: string[]
  /** Display preferences (color scheme, row density, privacy mode). */
  preferences?: DisplayPreferences
}

/** One normalized market quote. */
export interface Quote {
  code: string
  name: string
  /** Latest price (raw numeric value). */
  price: number
  /** Previous close. */
  yestclose: number
  open: number
  high: number
  low: number
  /** price - yestclose. */
  updown: number
  /** updown / yestclose * 100. */
  percent: number
  time: string
  available: boolean
}

/** Failure category for quote fetches. */
export type QuoteFailureKind = 'upstream' | 'network' | 'empty'

/** Diagnostic metadata returned alongside quote fetches. */
export interface QuoteFetchDiagnostics {
  status: 'ok' | 'partial' | 'failed'
  source: 'sina'
  fetchedAt: string
  fromCache: boolean
  deduped: boolean
  failureKind?: QuoteFailureKind
  error?: string
  missingCodes: string[]
}

/** How an upstream payload was classified by a forgiving parser. */
export type ParseKind = 'ok' | 'no-data' | 'parse-failure'

/** Result of parsing one upstream payload. `kind` separates "the source has
 * no rows" from "the response did not match the known contract at all". */
export interface ParseResult<T> {
  kind: ParseKind
  data: T
  /** Readable reason when `kind` is `parse-failure`. */
  error?: string
}

/** Quotes plus their fetch diagnostics (cache / dedupe / failure state). */
export interface QuoteFetchResult {
  quotes: Quote[]
  /** Map form used by the host assembly paths. */
  quoteMap: Map<string, Quote>
  diagnostics: QuoteFetchDiagnostics
}

/**
 * Overall freshness classification exposed to the UI/API.
 * `no-data` covers an intentionally empty request (e.g. no pinned indices),
 * which is neither a failure nor stale data.
 */
export type QuoteFreshness = 'live' | 'market-closed' | 'stale' | 'upstream-failed' | 'no-data'

/** Snapshot-level quote freshness & diagnostic summary. */
export interface SnapshotQuoteStatus {
  freshness: QuoteFreshness
  label: string
  /** Fetch status of the request that produced these quotes. */
  status: QuoteFetchDiagnostics['status']
  source: 'sina'
  fetchedAt: string
  quoteTime: string
  fromCache: boolean
  deduped: boolean
  failureKind?: QuoteFailureKind
  error?: string
  missingCodes: string[]
}

/** One real-time A-share speed-ranking item from the market feed. */
export interface SpeedRankingItem extends Quote {
  /** Five-minute price speed, in percent, from the upstream f22 field. */
  speed: number
  /** Industry sector from Eastmoney's stock metadata. */
  sector: string
}

/** One A-share search candidate. */
export interface StockCandidate {
  code: string
  name: string
}
