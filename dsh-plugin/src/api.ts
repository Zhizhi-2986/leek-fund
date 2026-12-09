/**
 * Host HTTP API for the LeekFund sidebar tab: snapshot (quotes + state),
 * search, state mutations and drag-reorder. Registered by the host half on
 * the `/leek-fund/api` prefix; the client half fetches it from the browser.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  alertPath,
  createAlertStore,
  type AlertMonitorStatus,
  type AlertStore,
} from './alerts.js'
import { fetchStockDetail } from './detail.js'
import { DEFAULT_KLINE_PERIOD, normalizeKlinePeriod, type KlinePeriod } from './kline-period.js'
import { DEFAULT_TICKER_CODES } from './preferences.js'
import { fetchQuotesWithDiagnostics, summarizeQuoteStatus } from './quote-service.js'
import { fetchSpeedRanking } from './quote.js'
import { searchAStocks } from './search.js'
import {
  addStock,
  categoryOf,
  clearPosition,
  createGroup,
  deleteGroup,
  moveStockToGroup,
  normalizeCode,
  removeStock,
  renameGroup,
  reorderGroup,
  reorderMark,
  reorderStock,
  setMark,
  setPosition,
  setPreferences,
  setTickerCodes,
  StateError,
  type MutationResult,
  type StateStore,
} from './state.js'
import type { Quote, State } from './types.js'

/** Fixed indices pinned to the top ticker before the user customizes them. */
export const DEFAULT_INDEX_CODES = [...DEFAULT_TICKER_CODES]

export interface AlertMonitorSource {
  getStatus(): AlertMonitorStatus
}

export interface ApiDeps {
  store: StateStore
  timeoutMs: number
  alerts?: AlertStore
  /** Live host monitor; absent when the route is used in isolation/tests. */
  monitor?: AlertMonitorSource
}

/** Short-lived detail cache, keyed by code + K-line period. */
const DETAIL_CACHE_TTL_MS = 30_000
const detailCache = new Map<string, { at: number; detail: unknown }>()

async function fetchDetailCached(code: string, period: KlinePeriod, deps: ApiDeps): Promise<unknown> {
  const key = `${code}:${period}`
  const cached = detailCache.get(key)
  if (cached && Date.now() - cached.at < DETAIL_CACHE_TTL_MS) return cached.detail
  // Fetch the Sina live quote as a lightweight fallback for name / high/low
  // in case the primary K-line API fails. This is *not* required for the
  // Tencent path — fetchStockDetail uses it only as a last resort.
  let quote: Quote | undefined
  try {
    quote = (await fetchQuotesWithDiagnostics([code], { timeoutMs: deps.timeoutMs })).quoteMap.get(code)
  } catch {
    quote = undefined
  }
  const detail = await fetchStockDetail(code, quote, deps.timeoutMs, { period })
  detailCache.set(key, { at: Date.now(), detail })
  return detail
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

function defaultCodeFor(status: number): string {
  if (status === 400) return 'bad_request'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 405) return 'method_not_allowed'
  if (status === 413) return 'payload_too_large'
  return 'request_failed'
}

export async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).byteLength
    if (size > 16_384) throw new ApiError(413, 'request body too large')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text) return {}
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value !== 'object' || value === null) throw new Error('payload must be an object')
    return value as Record<string, unknown>
  } catch (error) {
    throw new ApiError(400, `invalid JSON body: ${String(error)}`)
  }
}

export function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

export function writeOk(res: ServerResponse, value: unknown): void {
  writeJson(res, 200, value)
}

export function writeError(res: ServerResponse, error: unknown): void {
  if (error instanceof ApiError) {
    writeJson(res, error.status, {
      ok: false,
      code: error.code ?? defaultCodeFor(error.status),
      error: error.message,
    })
    return
  }
  // State read/write failures carry a stable code and a readable message; the
  // original file is intact (read errors abort before any write).
  if (error instanceof StateError) {
    writeJson(res, 500, { ok: false, code: error.code, error: error.message })
    return
  }
  writeJson(res, 500, {
    ok: false,
    code: 'internal_error',
    error: error instanceof Error ? error.message : 'internal server error',
  })
}

/** Loopback-only trust fence (browser fetches arrive from the same host). */
export function isTrustedApiRequest(req: IncomingMessage): boolean {
  const host = req.headers.host ?? ''
  let hostname: string
  try { hostname = new URL(`http://${host}`).hostname.toLowerCase().replace(/^\[|\]$/g, '') }
  catch { return false }
  if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '::1') return false
  const address = req.socket?.remoteAddress
  if (address && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(address)) return false
  const origin = req.headers.origin
  if (origin) {
    try { if (new URL(origin).host.toLowerCase() !== host.toLowerCase()) return false }
    catch { return false }
  }
  return true
}

function requireString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ApiError(400, `${name} is required`)
  }
  return value
}

function mutateOp(state: State, op: string, args: Record<string, unknown>): MutationResult {
  switch (op) {
    case 'add':
      return addStock(state, requireString(args.code, 'code'), asOptionalString(args.groupId))
    case 'remove':
      return removeStock(state, requireString(args.code, 'code'))
    case 'groupCreate': {
      const category = asOptionalString(args.category) ?? 'A'
      if (category !== 'A') {
        return { ok: false, error: `无效市场: ${category}`, state }
      }
      return createGroup(state, requireString(args.name, 'name'), category, asOptionalString(args.parentId))
    }
    case 'groupRename':
      return renameGroup(state, requireString(args.id, 'id'), requireString(args.name, 'name'))
    case 'groupDelete':
      return deleteGroup(state, requireString(args.id, 'id'))
    case 'groupMove':
      return moveStockToGroup(state, requireString(args.code, 'code'), asOptionalString(args.groupId))
    case 'mark': {
      const mark = asOptionalString(args.mark)
      if (mark !== 'holding' && mark !== 'watch' && mark !== 'focus') {
        return { ok: false, error: `无效标记: ${String(args.mark)}`, state }
      }
      return setMark(state, requireString(args.code, 'code'), mark, Boolean(args.value))
    }
    case 'statusBar': {
      const code = requireString(args.code, 'code')
      const normalized = code.toLowerCase().replace(/\$/g, '.')
      if (!state.stocks.includes(normalized)) {
        return { ok: false, error: `股票不在自选列表中: ${normalized}`, state }
      }
      if (args.value) {
        if (!state.statusBarStockCodes.includes(normalized)) state.statusBarStockCodes.push(normalized)
      } else {
        state.statusBarStockCodes = state.statusBarStockCodes.filter((item) => item !== normalized)
      }
      return { ok: true, state }
    }
    case 'position':
      return setPosition(state, requireString(args.code, 'code'), args.costPrice, args.shares)
    case 'positionClear':
      return clearPosition(state, requireString(args.code, 'code'))
    case 'preferences':
      return setPreferences(
        state,
        typeof args.preferences === 'object' && args.preferences !== null ? args.preferences : args
      )
    case 'tickerCodes':
      return setTickerCodes(state, args.codes ?? args.tickerCodes)
    default:
      return { ok: false, error: `未知操作: ${op}`, state }
  }
}

function asOptionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined
}

/** Snapshot for the sidebar: A-share quotes, speed ranking, top-ticker quotes and full state. */
export async function buildSnapshot(deps: ApiDeps): Promise<unknown> {
  const state = await deps.store.load()
  const aStocks = state.stocks.filter((code) => categoryOf(code) === 'A')
  // Pinned ticker codes (validated in state) + stocks the user added to the bar.
  const tickerCodes = [
    ...new Set([...(state.tickerCodes ?? DEFAULT_TICKER_CODES), ...state.statusBarStockCodes]),
  ]
  const [quotesResult, indexResult, speedRanking] = await Promise.all([
    fetchQuotesWithDiagnostics(aStocks, { timeoutMs: deps.timeoutMs }),
    fetchQuotesWithDiagnostics(tickerCodes, { timeoutMs: deps.timeoutMs }),
    fetchSpeedRanking(20, deps.timeoutMs),
  ])
  const now = new Date()
  const quoteStatus = summarizeQuoteStatus(quotesResult, now)
  const indexQuoteStatus = summarizeQuoteStatus(indexResult, now)
  return {
    quotes: quotesResult.quotes,
    indexQuotes: indexResult.quotes,
    speedRanking,
    quoteStatus,
    indexQuoteStatus,
    state: {
      stocks: state.stocks,
      groups: state.groups,
      holdingCodes: state.holdingCodes,
      watchCodes: state.watchCodes,
      focusCodes: state.focusCodes,
      statusBarStockCodes: state.statusBarStockCodes,
      positions: state.positions ?? {},
      tickerCodes: state.tickerCodes ?? [...DEFAULT_TICKER_CODES],
      preferences: state.preferences,
    },
  }
}

/** Route one request under `/leek-fund/api`. */
export async function handleApiRequest(
  deps: ApiDeps,
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string
): Promise<void> {
  const method = pathname.startsWith('/leek-fund/api/') ? pathname.slice('/leek-fund/api/'.length) : undefined
  if (method === undefined || method.includes('/')) {
    writeError(res, new ApiError(404, `unknown API method "${pathname}"`))
    return
  }
  if (req.method !== 'POST') {
    writeError(res, new ApiError(405, 'method not allowed'))
    return
  }
  try {
    const payload = await readJsonBody(req)
    switch (method) {
      case 'alertRules':
        writeOk(res, { rules: await (deps.alerts ?? createAlertStore(alertPath(deps.store))).listRules() })
        return
      case 'alertCreate': {
        const alerts = deps.alerts ?? createAlertStore(alertPath(deps.store))
        const code = normalizeCode((payload as { code?: unknown }).code)
        if (!code) throw new ApiError(400, 'invalid stock code')
        const state = await deps.store.load()
        if (!state.stocks.includes(code)) throw new ApiError(400, `股票不在自选列表中: ${code}`)
        const rule = await alerts.createRule(payload as unknown as Parameters<AlertStore['createRule']>[0])
        writeOk(res, { ok: true, rule })
        return
      }
      case 'alertDelete': {
        const deleted = await (deps.alerts ?? createAlertStore(alertPath(deps.store))).deleteRule(requireString(payload.id, 'id'))
        if (!deleted) throw new ApiError(404, 'alert rule not found')
        writeOk(res, { ok: true })
        return
      }
      case 'alertEvents': {
        const events = await (deps.alerts ?? createAlertStore(alertPath(deps.store))).listEvents()
        const chinaDate = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10)
        writeOk(res, { events, today: events.filter((event) => event.quoteTime.startsWith(chinaDate)).slice(0, 3) })
        return
      }
      case 'alertStatus': {
        writeOk(res, {
          status: deps.monitor?.getStatus() ?? {
            running: false,
            reason: 'stopped',
            reasonLabel: '提醒监控未运行',
            marketOpen: false,
            ruleCount: 0,
            triggered: 0,
            missingCodes: [],
            staleCodes: [],
          },
        })
        return
      }
      case 'alertClaim': {
        const limit = payload.limit === undefined ? 10 : payload.limit
        if (typeof limit !== 'number') throw new ApiError(400, 'invalid claim limit')
        writeOk(res, { events: await (deps.alerts ?? createAlertStore(alertPath(deps.store))).claimEvents(limit) })
        return
      }
      case 'snapshot':
        writeOk(res, await buildSnapshot(deps))
        return
      case 'search':
        writeOk(res, {
          results: await searchAStocks(requireString(payload.keyword, 'keyword'), deps.timeoutMs),
        })
        return
      case 'quoteDetail': {
        const periodValue = payload.period === undefined ? DEFAULT_KLINE_PERIOD : payload.period
        const period = normalizeKlinePeriod(periodValue)
        if (!period) {
          throw new ApiError(
            400,
            `invalid K-line period: ${String(periodValue)}（支持 5m/15m/30m/60m/day/week）`,
            'invalid_period'
          )
        }
        writeOk(res, await fetchDetailCached(requireString(payload.code, 'code').toLowerCase(), period, deps))
        return
      }
      case 'mutate': {
        const op = requireString(payload.op, 'op')
        const args = (typeof payload.args === 'object' && payload.args !== null
          ? payload.args
          : {}) as Record<string, unknown>
        let outcome: MutationResult
        await deps.store.mutate((state) => {
          outcome = mutateOp(state, op, args)
          return outcome
        })
        if (!outcome!.ok) writeOk(res, { ok: false, code: 'mutation_rejected', error: outcome!.error })
        else {
          let removedRules = 0
          let warning: string | undefined
          if (op === 'remove') {
            try {
              removedRules = await (deps.alerts ?? createAlertStore(alertPath(deps.store)))
                .deleteRulesForCode(requireString(args.code, 'code'))
            } catch (error) {
              // The stock is already removed; surface the alert cleanup failure
              // instead of pretending it succeeded.
              warning = `自选已删除，但关联提醒规则清理失败：${error instanceof Error ? error.message : String(error)}`
            }
          }
          const data =
            op === 'groupCreate'
              ? { id: outcome!.state.groups.at(-1)?.id }
              : op === 'remove'
                ? { removedRules, warning }
                : undefined
          writeOk(res, data ? { ok: true, data } : { ok: true })
        }
        return
      }
      case 'reorder': {
        const kind = requireString(payload.kind, 'kind')
        const args = (typeof payload.args === 'object' && payload.args !== null
          ? payload.args
          : {}) as Record<string, unknown>
        let outcome: MutationResult
        await deps.store.mutate((state) => {
          switch (kind) {
            case 'stock':
              outcome = reorderStock(
                state,
                requireString(args.code, 'code'),
                asOptionalString(args.targetGroupId),
                asOptionalString(args.beforeCode)
              )
              return outcome
            case 'group':
              outcome = reorderGroup(state, requireString(args.id, 'id'), asOptionalString(args.beforeId))
              return outcome
            case 'mark': {
              const mark = asOptionalString(args.mark)
              if (mark !== 'holding' && mark !== 'watch' && mark !== 'focus') {
                outcome = { ok: false, error: `无效标记: ${String(args.mark)}`, state }
                return outcome
              }
              outcome = reorderMark(
                state,
                mark,
                requireString(args.code, 'code'),
                asOptionalString(args.beforeCode)
              )
              return outcome
            }
            default:
              outcome = { ok: false, error: `未知重排类型: ${kind}`, state }
              return outcome
          }
        })
        if (!outcome!.ok) writeOk(res, { ok: false, code: 'mutation_rejected', error: outcome!.error })
        else writeOk(res, { ok: true })
        return
      }
      default:
        writeError(res, new ApiError(404, `unknown API method "${method}"`))
    }
  } catch (error) {
    writeError(res, error instanceof RangeError ? new ApiError(400, error.message) : error)
  }
}
