/**
 * Client fetch wrapper for the host `/leek-fund/api` routes.
 *
 * Every failure carries the host's stable `code` (when provided) plus a
 * readable message; callers surface the message and keep their previous UI
 * state instead of pretending the operation succeeded.
 */
import type {
  DisplayPreferences,
  Group,
  Position,
  Quote,
  QuoteFetchDiagnostics,
  SnapshotQuoteStatus,
  SpeedRankingItem,
  StockCandidate,
} from './types.js'

const API_BASE = '/leek-fund/api'

export interface SnapshotState {
  stocks: string[]
  groups: Group[]
  holdingCodes: string[]
  watchCodes: string[]
  focusCodes?: string[]
  statusBarStockCodes: string[]
  positions?: Record<string, Position>
  tickerCodes?: string[]
  preferences?: DisplayPreferences
}

export interface Snapshot {
  quotes: Quote[]
  indexQuotes: Quote[]
  speedRanking: SpeedRankingItem[]
  state: SnapshotState
  quoteStatus?: SnapshotQuoteStatus
  indexQuoteStatus?: SnapshotQuoteStatus
}

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public readonly code?: string,
    public readonly status?: number
  ) {
    super(message)
    this.name = 'ApiRequestError'
  }
}

interface ApiEnvelope {
  ok?: boolean
  error?: string
  code?: string
}

async function call<T>(method: string, payload: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_BASE}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  })
  let json: (T & ApiEnvelope) | undefined
  try {
    json = (await res.json()) as T & ApiEnvelope
  } catch {
    throw new ApiRequestError(
      `leek-fund API ${method} 返回了无法解析的响应（HTTP ${res.status}）`,
      'invalid_response',
      res.status
    )
  }
  if (!res.ok || json.ok === false) {
    const message = json.error ?? `leek-fund API ${method} failed (HTTP ${res.status})`
    throw new ApiRequestError(message, json.code, res.status)
  }
  return json as T
}

export function fetchSnapshot(signal?: AbortSignal): Promise<Snapshot> {
  return call<Snapshot>('snapshot', {}, signal)
}

export function searchStocks(keyword: string): Promise<{ results: StockCandidate[] }> {
  return call('search', { keyword })
}

export function mutate(
  op: string,
  args: Record<string, unknown>
): Promise<{ ok: true; data?: { id?: string; removedRules?: number; warning?: string } }> {
  return call('mutate', { op, args })
}

export function reorder(kind: string, args: Record<string, unknown>): Promise<{ ok: true }> {
  return call('reorder', { kind, args })
}

export interface AlertRule {
  id: string
  code: string
  kind: 'price' | 'percent'
  direction: 'above' | 'below'
  threshold: number
  enabled: boolean
}

export interface AlertEvent {
  id: string
  ruleId: string
  code: string
  price: number
  percent: number
  kind?: 'price' | 'percent'
  direction?: 'above' | 'below'
  threshold?: number
  quoteTime: string
  triggeredAt: string
}

export type NewAlertRule = Pick<AlertRule, 'code' | 'kind' | 'direction' | 'threshold'>

export type AlertMonitorReason =
  | 'stopped'
  | 'market-closed'
  | 'no-rules'
  | 'source-failure'
  | 'stale-quote'
  | 'not-triggered'
  | 'triggered'

export interface AlertMonitorStatus {
  running: boolean
  lastCheckAt?: string
  lastError?: string
  reason: AlertMonitorReason
  reasonLabel: string
  marketOpen: boolean
  ruleCount: number
  triggered: number
  missingCodes: string[]
  staleCodes: string[]
}

export function fetchAlertRules(): Promise<{ rules: AlertRule[] }> {
  return call('alertRules', {})
}

export function fetchAlertStatus(): Promise<{ status: AlertMonitorStatus }> {
  return call('alertStatus', {})
}

export function createAlertRule(rule: NewAlertRule): Promise<{ ok: true; rule: AlertRule }> {
  return call('alertCreate', rule)
}

export function deleteAlertRule(id: string): Promise<{ ok: true }> {
  return call('alertDelete', { id })
}

export function fetchAlertEvents(): Promise<{ events: AlertEvent[]; today: AlertEvent[] }> {
  return call('alertEvents', {})
}

export function claimAlertEvents(): Promise<{ events: AlertEvent[] }> {
  return call('alertClaim', {})
}

export function fetchQuoteDetail(
  code: string,
  period: string,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  return call('quoteDetail', { code, period }, signal)
}

/** Market category of a code (client-side mirror; keeps the tree A-only). */
export function categoryOf(code: string): 'A' | undefined {
  if (/^(sh|sz|bj)/.test(code)) return 'A'
  return undefined
}

export type { QuoteFetchDiagnostics }
