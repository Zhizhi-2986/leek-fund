/**
 * Stock detail data for the LeekFund tab: daily metrics, K-line candles
 * (5m/15m/30m/60m/day/week), period-close SMAs (K-line view) and daily
 * MA5–MA60 over front-adjusted daily closes (daily panel).
 *
 * Data sources (priority order):
 *   1. Tencent K-line APIs — `mkline` for intraday periods (includes
 *      yestclose / limit-up / limit-down in one call; a 160-bar window also
 *      provides the MA warmup history) and `fqkline` (前复权) for day/week.
 *   2. Eastmoney (push2his.eastmoney.com, klt=5/15/30/60/101/102) — fallback
 *      when Tencent is unavailable or returns empty data.
 */
import { calcPeriodReturn } from './daily-math.js'
import {
  DEFAULT_KLINE_PERIOD,
  isIntradayPeriod,
  normalizeKlinePeriod,
  type KlinePeriod,
} from './kline-period.js'
import { calcIntradayAverage } from './kline-math.js'
import type { ParseResult, Quote } from './types.js'

const TENCENT_MKLINE_URL = 'https://ifzq.gtimg.cn/appstock/app/kline/mkline'
const TENCENT_DAILY_KLINE_URL = 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get'
const EASTMONEY_KLINE_URL = 'https://push2his.eastmoney.com/api/qt/stock/kline/get'

// K-line period vocabulary lives in a pure shared module so the client can
// render the selector without importing this host data layer.
export {
  DEFAULT_KLINE_PERIOD,
  KLINE_PERIODS,
  isIntradayPeriod,
  klinePeriodLabel,
  normalizeKlinePeriod,
  type KlinePeriod,
} from './kline-period.js'

/** Tencent mkline period segment (`m5`, `m15`, `m30`, `m60`). */
function tencentIntradaySegment(period: KlinePeriod): string {
  return period === '15m' ? 'm15' : period === '30m' ? 'm30' : period === '60m' ? 'm60' : 'm5'
}

/** Eastmoney klt value for each supported period. */
function eastmoneyKlt(period: KlinePeriod): string {
  const map: Record<KlinePeriod, string> = {
    '5m': '5',
    '15m': '15',
    '30m': '30',
    '60m': '60',
    day: '101',
    week: '102',
  }
  return map[period]
}

/**
 * How many 5-minute bars to request. A trading day has 48 bars, so 160 covers
 * the current day plus ≈2.3 preceding days — enough context (≥60 closes) for
 * the MA60 5-minute SMA without faking a shorter window.
 */
const M5_BAR_COUNT = 160

/**
 * How many daily bars to request for the 60-day range and 5/20-session returns.
 * `lmt=60` on the daily endpoints returns exactly the latest 60 trading days
 * (non-trading days are not part of the series).
 */
const DAILY_BAR_COUNT = 60

/** Day/week chart window (enough for MA60 over the requested period). */
const LONG_BAR_COUNT = 120

/** Bars requested for one chart period. */
function barCountFor(period: KlinePeriod): number {
  if (period === '5m') return M5_BAR_COUNT
  if (isIntradayPeriod(period)) return M5_BAR_COUNT // 15/30/60m: same history span
  return LONG_BAR_COUNT
}

/** One 5-minute candlestick bar. */
export interface KlineBar {
  /** YYYY-MM-DD */
  date: string
  /** HH:mm (bar end time, e.g. 09:35 for the 09:30–09:35 bar). */
  time: string
  open: number
  close: number
  high: number
  low: number
  /** Volume in 手 (lots). */
  volume: number
  /** Turnover in 元 when the source provides it (Eastmoney f57); absent otherwise. */
  amount?: number
  /** Whether the bucket has closed (the last bar of the day may still be forming). */
  completed: boolean
}

/** One daily K-line bar (front-adjusted close and high/low references). */
export interface DailyBar {
  /** YYYY-MM-DD */
  date: string
  /** 前复权收盘价 */
  close: number
  /** 当日最高 */
  high: number
  /** 当日最低 */
  low: number
}

export interface StockDetail {
  code: string
  name: string
  price: number
  open: number
  high: number
  low: number
  /** Snapshot-provided extremes (0 when unavailable), retained for honest K-line reconciliation. */
  snapshotHigh: number
  snapshotLow: number
  yestclose: number
  limitUp: number
  limitDown: number
  time: string
  /** 5-minute candlestick bars of the latest trading day (≤ 48). */
  kline5: KlineBar[]
  /** Requested K-line period (defaults to 5m for backward compatibility). */
  period: KlinePeriod
  /** Bars for the requested period: latest day for intraday, full window for day/week. */
  kline: KlineBar[]
  /**
   * 分时均价（元）= 当日累计成交额 / 累计成交量。仅在分时柱携带成交额且成交量
   * 有效时计算；缺失时为 null（客户端显示"不可用"，绝不用估算值伪装）。
   */
  intradayAverage: number | null
  /** 均价是否可用（显式区分 0 与"无数据"）。 */
  intradayAverageAvailable: boolean
  /** 均价的数据来源：分时柱累计 / 当日快照累计；null 表示不可用。 */
  intradayAverageSource: 'bars' | 'snapshot' | null
  /** 均价不可用的原因（仅在不可用时有值）。 */
  intradayAverageNote?: string
  /**
   * 5-minute close prices of the days BEFORE the latest trading day
   * (ascending). Used as MA warmup so MA5–MA60 are computed over real
   * 5-minute closes, never faked from daily bars.
   */
  klineWarmup: number[]
  ma: {
    ma5: number | null
    ma10: number | null
    ma20: number | null
    ma30: number | null
    ma60: number | null
  }
  /**
   * Daily-line MAs (5/10/20/30/60) over front-adjusted daily closes. Uses the
   * same window as return5/return20: during a live same-day quote session the
   * current price stands in for today's close; otherwise the series ends at
   * the latest settled daily close. Null when the series is too short.
   */
  dailyMA: {
    ma5: number | null
    ma10: number | null
    ma20: number | null
    ma30: number | null
    ma60: number | null
  }
  /** 流通市值（元） */
  circulatingMarketCap: number
  /** 量比 */
  volumeRatio: number
  /** 今日成交量（手，含当前未收盘桶） */
  volume: number
  /** 成交量是否回退为 K 线桶合计（与快照成交额不可保证同时点）。 */
  volumeFromBars: boolean
  /** 今日成交额（元） */
  amount: number
  /** 今日换手率（%） */
  turnoverRate: number
  /** 上一交易日最高价（0 = 无数据） */
  yestHigh: number
  /** 上一交易日最低价（0 = 无数据） */
  yestLow: number
  /** 近 60 个交易日最高价（含当前交易日，0 = 无数据） */
  high60: number
  /** 近 60 个交易日最低价（含当前交易日，0 = 无数据） */
  low60: number
  /** 近 5 个有效交易日收益率（百分比）；历史不足或不可比时为 null。 */
  return5: number | null
  /** 近 20 个有效交易日收益率（百分比）；历史不足或不可比时为 null。 */
  return20: number | null
}

// ── Low-level fetch helpers ────────────────────────────────────────────

async function fetchJsonOnce(url: string, timeoutMs: number, headers: Record<string, string>): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: {
        Accept: '*/*',
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
        ...headers,
      },
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const buffer = await response.arrayBuffer()
    const text = new TextDecoder('utf-8').decode(buffer)
    try {
      return JSON.parse(text)
    } catch {
      return JSON.parse(new TextDecoder('gb18030').decode(buffer))
    }
  } finally {
    clearTimeout(timer)
  }
}

/** One retry for transient network / anti-bot failures. */
async function fetchJson(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<unknown> {
  try {
    return await fetchJsonOnce(url, timeoutMs, headers)
  } catch {
    return await fetchJsonOnce(url, timeoutMs, headers)
  }
}

// ── Primary: Tencent 5-min K-line API ───────────────────────────────────

/**
 * Fetch the 5-minute K-line from Tencent.
 * `bars` holds the K-line; the `qt` metadata inside the same response also
 * carries the daily trading data (volume / amount / turnover / market cap /
 * volume ratio / limits / preclose), so all of them come from one request.
 * When data is unavailable (e.g. non-trading day with no K-line data)
 * `bars` is an empty array.
 */
export interface TencentM5Result {
  bars: KlineBar[]
  yestclose: number
  open: number
  limitUp: number
  limitDown: number
  name: string
  /** 今日成交量（手） */
  volume: number
  /** 今日成交额（元） */
  amount: number
  /** 今日换手率（%） */
  turnoverRate: number
  /** 流通市值（元） */
  circulatingMarketCap: number
  /** 量比 */
  volumeRatio: number
}

/** The same shape serves every intraday period (5/15/30/60m). */
export type TencentKlineResult = TencentM5Result

function emptyKlineResult(): TencentKlineResult {
  return {
    bars: [],
    yestclose: 0,
    open: 0,
    limitUp: 0,
    limitDown: 0,
    name: '',
    volume: 0,
    amount: 0,
    turnoverRate: 0,
    circulatingMarketCap: 0,
    volumeRatio: 0,
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/**
 * Parse one Tencent mkline payload for `segment` (`m5` / `m15` / `m30` /
 * `m60`). Returns `parse-failure` for an error envelope or a payload whose
 * containers changed shape, and `no-data` for a valid envelope with no rows.
 */
export function parseTencentKlinePayload(
  code: string,
  payload: unknown,
  segment: 'm5' | 'm15' | 'm30' | 'm60'
): ParseResult<TencentKlineResult> {
  const empty = emptyKlineResult()
  if (!/^(sh|sz)\d{6}$/.test(code)) return { kind: 'no-data', data: empty }
  const root = asRecord(payload)
  if (!root) return { kind: 'parse-failure', data: empty, error: '响应不是 JSON 对象' }
  if (root.code !== 0) {
    return {
      kind: 'parse-failure',
      data: empty,
      error: `上游返回错误码 ${String(root.code)}${root.msg ? `（${String(root.msg)}）` : ''}`,
    }
  }
  const data = asRecord(root.data)
  const stockData = data ? asRecord(data[code]) : undefined
  if (!stockData) return { kind: 'no-data', data: empty }

  // --- Extract metadata from the qt array ---
  // qt[code] is an array like ["1","贵州茅台","600519","1291.50","1307.88",...]
  // Zero-based indices (verified against live 2026-11-02 payloads):
  //   1  name               36  volume (手)
  //   4  yestclose          37  amount (万元)
  //   5  open               38  turnover rate (%)
  //   33 high               44  circulating market cap (亿元)
  //   34 low                47  limit-up price
  //  30  time               48  limit-down price
  //                          49  volume ratio
  const qt = asRecord(stockData.qt) ?? {}
  const qtArr = qt[code] as unknown
  const meta = emptyKlineResult()
  if (Array.isArray(qtArr) && qtArr.length >= 50) {
    const fields = qtArr as string[]
    meta.name = String(fields[1] ?? '')
    meta.yestclose = Number(fields[4]) || 0
    meta.open = Number(fields[5]) || 0
    meta.limitUp = Number(fields[47]) || 0
    meta.limitDown = Number(fields[48]) || 0
    meta.volume = Number(fields[36]) || 0
    meta.amount = (Number(fields[37]) || 0) * 1e4 // 万元 → 元
    meta.turnoverRate = Number(fields[38]) || 0
    meta.circulatingMarketCap = (Number(fields[44]) || 0) * 1e8 // 亿元 → 元
    meta.volumeRatio = Number(fields[49]) || 0
  }

  // --- Parse intraday bars ---
  // Each row: [time, open, close, high, low, volume(手), ...]
  //   time is "YYYYMMDDHHMM" (Tencent) or "YYYY-MM-DD HH:MM" (Eastmoney).
  // The optional 7th field is not documented across endpoints, so it is NOT
  // treated as turnover here (分时均价 shows unavailable instead of guessing).
  const rawBars = stockData[segment]
  if (rawBars === undefined) {
    return { kind: 'no-data', data: meta, error: `响应缺少 ${segment} 数组` }
  }
  if (!Array.isArray(rawBars)) {
    return { kind: 'parse-failure', data: meta, error: `${segment} 字段不是数组（格式可能已变更）` }
  }
  const bars: KlineBar[] = []
  for (const raw of rawBars) {
    if (!Array.isArray(raw) || raw.length < 6) continue
    const parsed = normalizeKlineTime(String(raw[0] ?? ''))
    const openValue = Number(raw[1]) || 0
    const closeValue = Number(raw[2]) || 0
    const highValue = Number(raw[3]) || 0
    const lowValue = Number(raw[4]) || 0
    if (!parsed || openValue <= 0 || closeValue <= 0 || highValue <= 0 || lowValue <= 0) continue
    bars.push({
      date: parsed.date,
      time: parsed.time,
      open: openValue,
      close: closeValue,
      high: highValue,
      low: lowValue,
      volume: Number(raw[5]) || 0,
      // Placeholder: `withCompletion` re-derives this against the exchange clock.
      completed: true,
    })
  }
  if (bars.length === 0) {
    return {
      kind: rawBars.length === 0 ? 'no-data' : 'parse-failure',
      data: meta,
      error: rawBars.length === 0 ? undefined : `${segment} 行均不符合时间/价格格式`,
    }
  }
  return { kind: 'ok', data: { ...meta, bars } }
}

export async function fetchTencentM5(code: string, count = M5_BAR_COUNT, timeoutMs = 8000): Promise<TencentM5Result> {
  if (!/^(sh|sz)\d{6}$/.test(code)) return emptyKlineResult()
  try {
    const payload: unknown = await fetchJson(
      `${TENCENT_MKLINE_URL}?param=${code},m5,,${count}`,
      timeoutMs,
      { Referer: 'https://gu.qq.com/' }
    )
    return parseTencentKlinePayload(code, payload, 'm5').data
  } catch {
    return emptyKlineResult()
  }
}

// ── Daily K-line (reference prices: yesterday + 60-trading-day range) ────

/**
 * Fetch the daily K-line for the last `count` trading days (ascending).
 *
 * Primary: Tencent `fqkline` with `qfq` (前复权) — adjusted, so the 60-day
 * high/low stays comparable across dividends. Fallback: Eastmoney `klt=101`
 * with `fqt=1` (also 前复权) when Tencent is unavailable or empty.
 *
 * The newest row may be today's still-forming session during trading hours;
 * `referencePrices` treats that row as "today" and steps back one for 昨日.
 */
export async function fetchDailyKline(code: string, count = DAILY_BAR_COUNT, timeoutMs = 8000): Promise<DailyBar[]> {
  if (!/^(sh|sz)\d{6}$/.test(code)) return []
  try {
    const payload: unknown = await fetchJson(
      `${TENCENT_DAILY_KLINE_URL}?param=${code},day,,,${count},qfq`,
      timeoutMs,
      { Referer: 'https://gu.qq.com/' }
    )
    const bars = parseTencentFqklinePayload(code, payload, 'day').data
    if (bars.length > 0) return bars.map(({ date, close, high, low }) => ({ date, close, high, low }))
  } catch {
    // Fall through to the Eastmoney fallback.
  }
  return fetchEastmoneyDaily(code, count, timeoutMs)
}

// ── Multi-period K-line (5m / 15m / 30m / 60m / day / week) ──────────────

/**
 * Parse Tencent's 前复权 daily/weekly series (`fqkline`).
 * Rows: [date, open, close, high, low, volume(手), …] ascending.
 * Intraday rows do not carry turnover, so `amount` is left undefined.
 */
export function parseTencentFqklinePayload(
  code: string,
  payload: unknown,
  period: 'day' | 'week'
): ParseResult<KlineBar[]> {
  if (!/^(sh|sz)\d{6}$/.test(code)) return { kind: 'no-data', data: [] }
  const root = asRecord(payload)
  if (!root) return { kind: 'parse-failure', data: [], error: '响应不是 JSON 对象' }
  if (root.code !== 0) {
    return {
      kind: 'parse-failure',
      data: [],
      error: `上游返回错误码 ${String(root.code)}${root.msg ? `（${String(root.msg)}）` : ''}`,
    }
  }
  const data = asRecord(root.data)
  const stockData = data ? asRecord(data[code]) : undefined
  if (!stockData) return { kind: 'no-data', data: [] }
  const adjustedKey = `qfq${period}` // qfqday / qfqweek
  const rawRows = Array.isArray(stockData[adjustedKey])
    ? stockData[adjustedKey]
    : Array.isArray(stockData[period])
      ? stockData[period]
      : undefined
  if (!Array.isArray(rawRows)) {
    return {
      kind: 'parse-failure',
      data: [],
      error: `响应缺少 ${adjustedKey}/${period} 数组（字段可能已变更）`,
    }
  }
  const bars: KlineBar[] = []
  for (const raw of rawRows) {
    if (!Array.isArray(raw) || raw.length < 6) continue
    const date = String(raw[0] ?? '')
    const open = Number(raw[1]) || 0
    const close = Number(raw[2]) || 0
    const high = Number(raw[3]) || 0
    const low = Number(raw[4]) || 0
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || open <= 0 || close <= 0 || high <= 0 || low <= 0) continue
    bars.push({
      date,
      time: '15:00',
      open,
      close,
      high,
      low,
      volume: Number(raw[5]) || 0,
      completed: true,
    })
  }
  if (bars.length === 0) {
    return {
      kind: rawRows.length === 0 ? 'no-data' : 'parse-failure',
      data: [],
      error: rawRows.length === 0 ? undefined : `${period} K 线行均不符合日期/价格格式`,
    }
  }
  return { kind: 'ok', data: bars }
}

/**
 * Parse one Eastmoney kline payload (all `klt` values share the line format).
 * Lines: date[,time],open,close,high,low,volume(手),amount(元),…
 */
export function parseEastmoneyKlinePayload(
  payload: unknown,
  period: KlinePeriod
): ParseResult<KlineBar[]> {
  const data = asRecord(asRecord(payload)?.data)
  if (!data || !Array.isArray(data.klines)) {
    return {
      kind: 'parse-failure',
      data: [],
      error: '响应缺少 data.klines 数组（字段可能已变更或为错误响应）',
    }
  }
  const lines = data.klines as unknown[]
  if (lines.length === 0) return { kind: 'no-data', data: [] }
  const intraday = isIntradayPeriod(period)
  const bars: KlineBar[] = []
  for (const raw of lines) {
    if (typeof raw !== 'string') continue
    const parts = raw.split(',')
    if (parts.length < 7) continue
    let date: string
    let time: string
    if (intraday) {
      const parsed = normalizeKlineTime(parts[0])
      if (!parsed) continue
      date = parsed.date
      time = parsed.time
    } else {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(parts[0])) continue
      date = parts[0]
      time = '15:00'
    }
    const open = Number(parts[1]) || 0
    const close = Number(parts[2]) || 0
    const high = Number(parts[3]) || 0
    const low = Number(parts[4]) || 0
    if (open <= 0 || close <= 0 || high <= 0 || low <= 0) continue
    const amount = Number(parts[6])
    bars.push({
      date,
      time,
      open,
      close,
      high,
      low,
      volume: Number(parts[5]) || 0,
      // fields2 f57 is turnover in 元; absent/invalid values stay undefined.
      ...(Number.isFinite(amount) && amount > 0 ? { amount } : {}),
      completed: true,
    })
  }
  if (bars.length === 0) {
    return { kind: 'parse-failure', data: [], error: 'K 线行均不符合日期/价格格式' }
  }
  return { kind: 'ok', data: bars }
}

export interface TencentKlineSeries {
  bars: KlineBar[]
  /** Daily trading metadata (only intraday mkline payloads carry `qt`). */
  meta: TencentKlineResult
}

/** Fetch one Tencent series; failures degrade to an empty series. */
export async function fetchTencentKlineSeries(
  code: string,
  period: KlinePeriod,
  count = barCountFor(period),
  timeoutMs = 8000
): Promise<TencentKlineSeries> {
  if (!/^(sh|sz)\d{6}$/.test(code)) return { bars: [], meta: emptyKlineResult() }
  if (isIntradayPeriod(period)) {
    const segment = tencentIntradaySegment(period) as 'm5' | 'm15' | 'm30' | 'm60'
    try {
      const payload: unknown = await fetchJson(
        `${TENCENT_MKLINE_URL}?param=${code},${segment},,${count}`,
        timeoutMs,
        { Referer: 'https://gu.qq.com/' }
      )
      const parsed = parseTencentKlinePayload(code, payload, segment)
      return { bars: parsed.data.bars, meta: parsed.data }
    } catch {
      return { bars: [], meta: emptyKlineResult() }
    }
  }
  try {
    const payload: unknown = await fetchJson(
      `${TENCENT_DAILY_KLINE_URL}?param=${code},${period},,,${count},qfq`,
      timeoutMs,
      { Referer: 'https://gu.qq.com/' }
    )
    return { bars: parseTencentFqklinePayload(code, payload, period).data, meta: emptyKlineResult() }
  } catch {
    return { bars: [], meta: emptyKlineResult() }
  }
}

/** Fetch one Eastmoney series (klt=5/15/30/60/101/102, 前复权). */
export async function fetchEastmoneyKline(
  code: string,
  period: KlinePeriod,
  count = barCountFor(period),
  timeoutMs = 8000
): Promise<KlineBar[]> {
  if (!/^(sh|sz)\d{6}$/.test(code)) return []
  try {
    const url = new URL(EASTMONEY_KLINE_URL)
    url.searchParams.set('secid', eastmoneySecid(code))
    url.searchParams.set('fields1', 'f1,f2,f3,f4,f5,f6')
    url.searchParams.set('fields2', 'f51,f52,f53,f54,f55,f56,f57,f58')
    url.searchParams.set('klt', eastmoneyKlt(period))
    url.searchParams.set('fqt', '1')
    url.searchParams.set('beg', '0')
    url.searchParams.set('end', '20500101')
    url.searchParams.set('lmt', String(count))
    const payload: unknown = await fetchJson(url.toString(), timeoutMs, {
      Referer: 'http://quote.eastmoney.com/',
    })
    return parseEastmoneyKlinePayload(payload, period).data
  } catch {
    return []
  }
}

/** Tencent series first, Eastmoney as fallback; empty when both fail. */
export async function fetchKlineSeries(
  code: string,
  period: KlinePeriod,
  count = barCountFor(period),
  timeoutMs = 8000
): Promise<{ bars: KlineBar[]; meta: TencentKlineResult }> {
  const tencent = await fetchTencentKlineSeries(code, period, count, timeoutMs)
  if (tencent.bars.length > 0) return tencent
  return {
    bars: await fetchEastmoneyKline(code, period, count, timeoutMs),
    meta: tencent.meta,
  }
}

// ── Fallback: Eastmoney K-line API ──────────────────────────────────────

function eastmoneySecid(code: string): string {
  const digits = code.slice(2)
  return code.startsWith('sh') ? `1.${digits}` : `0.${digits}`
}

/**
 * Fetch the 5-minute K-line through Eastmoney (klt=5).
 * Used as fallback when the Tencent API is unavailable.
 */
export async function fetchEastmoneyM5(code: string, count = M5_BAR_COUNT, timeoutMs = 8000): Promise<KlineBar[]> {
  return fetchEastmoneyKline(code, '5m', count, timeoutMs)
}

/**
 * Fetch the daily K-line through Eastmoney (klt=101, 前复权 fqt=1).
 * Fallback used when the Tencent fqkline endpoint is unavailable.
 */
async function fetchEastmoneyDaily(code: string, count: number, timeoutMs: number): Promise<DailyBar[]> {
  const bars = await fetchEastmoneyKline(code, 'day', count, timeoutMs)
  return bars.map(({ date, close, high, low }) => ({ date, close, high, low }))
}

// ── Utility helpers ────────────────────────────────────────────────────

/**
 * Normalize a K-line timestamp to `{ date, time }`.
 * Accepts both the compact Tencent form ("202610231335") and the dashed
 * Eastmoney form ("2026-10-23 13:35"). Returns null for anything else.
 */
export function normalizeKlineTime(raw: string): { date: string; time: string } | null {
  const digits = raw.replace(/\D/g, '')
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(digits)
  if (!match) return null
  return { date: `${match[1]}-${match[2]}-${match[3]}`, time: `${match[4]}:${match[5]}` }
}

/**
 * Filter an ascending bar series down to the latest trading day's bars.
 * The 5-minute chart is an intraday view, so only the most recent date's
 * bars (up to 48) are charted.
 */
export function barsForLatestDate(bars: KlineBar[]): KlineBar[] {
  const lastDate = bars.at(-1)?.date
  if (!lastDate) return []
  return bars.filter((bar) => bar.date === lastDate)
}

/**
 * Parse Tencent fqkline rows into daily bars.
 * Each row: [date, open, close, high, low, volume(手), ...] (ascending).
 */
export function parseTencentDailyRows(rows: unknown[]): DailyBar[] {
  const bars: DailyBar[] = []
  for (const raw of rows) {
    if (!Array.isArray(raw) || raw.length < 5) continue
    const date = String(raw[0] ?? '')
    const close = Number(raw[2]) || 0
    const high = Number(raw[3]) || 0
    const low = Number(raw[4]) || 0
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || !Number.isFinite(high) ||
      !Number.isFinite(low) || close <= 0 || high <= 0 || low <= 0) continue
    bars.push({ date, close, high, low })
  }
  return bars
}

/**
 * Parse Eastmoney daily K-line lines into daily bars.
 * Each line: date,open,close,high,low,volume(手),amount(元),... (ascending).
 */
export function parseEastmoneyDailyLines(lines: string[]): DailyBar[] {
  const bars: DailyBar[] = []
  for (const line of lines) {
    const parts = line.split(',')
    if (parts.length < 5) continue
    const date = parts[0]
    const close = Number(parts[2]) || 0
    const high = Number(parts[3]) || 0
    const low = Number(parts[4]) || 0
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(close) || !Number.isFinite(high) ||
      !Number.isFinite(low) || close <= 0 || high <= 0 || low <= 0) continue
    bars.push({ date, close, high, low })
  }
  return bars
}

/** Today's calendar date in Asia/Shanghai as YYYY-MM-DD. */
export function chinaDateString(now = Date.now()): string {
  return new Date(now + 8 * 3600_000).toISOString().slice(0, 10)
}

/**
 * Derive yesterday's high/low and the 60-trading-day high/low from an
 * ascending daily K-line series.
 *
 * 昨日 rule: when the newest daily bar belongs to *today's* calendar date
 * (a live session — the bar may still be forming), the previous trading day
 * is the second-to-last bar; otherwise (weekend / holiday / pre-open, where
 * no bar exists for today) the latest bar IS the previous trading day.
 *
 * The 60-trading-day window includes the latest bar (today when trading),
 * so "创 60 日新高/新低" checks behave live. All values are 0 when missing
 * (e.g. a single-bar new listing has no 昨日).
 */
export function referencePrices(
  daily: DailyBar[],
  today: string
): { yestHigh: number; yestLow: number; high60: number; low60: number } {
  const empty = { yestHigh: 0, yestLow: 0, high60: 0, low60: 0 }
  if (daily.length === 0) return empty

  const prevIndex = daily[daily.length - 1].date === today ? daily.length - 2 : daily.length - 1
  let yestHigh = 0
  let yestLow = 0
  if (prevIndex >= 0) {
    yestHigh = daily[prevIndex].high
    yestLow = daily[prevIndex].low
  }

  let high60 = -Infinity
  let low60 = Infinity
  for (const bar of daily) {
    high60 = Math.max(high60, bar.high)
    low60 = Math.min(low60, bar.low)
  }
  return { yestHigh, yestLow, high60, low60 }
}

/** Parse a "YYYY-MM-DD HH:mm[:ss]" exchange time as Asia/Shanghai epoch ms. */
export function parseChinaDateTime(text: string): number | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text.trim())
  if (!match) return undefined
  const [, year, month, day, hour, minute, second] = match
  const utc = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    second === undefined ? 0 : Number(second)
  )
  const check = new Date(utc)
  if (
    check.getUTCFullYear() !== Number(year) ||
    check.getUTCMonth() + 1 !== Number(month) ||
    check.getUTCDate() !== Number(day) ||
    check.getUTCHours() !== Number(hour) ||
    check.getUTCMinutes() !== Number(minute)
  ) {
    return undefined
  }
  return utc - 8 * 60 * 60_000
}

/**
 * Mark each bar with its completed state: a 5-minute bucket is closed once
 * the exchange clock (from the quote snapshot time) reaches the bucket's end
 * time. Historical days are therefore always completed; during a live session
 * only the bars up to the current bucket are. Without a parseable quote time
 * no bar is claimed to be "in progress" (`completed: true` for all).
 */
export function withCompletion(bars: KlineBar[], quoteTime: string): KlineBar[] {
  const quoteAt = parseChinaDateTime(quoteTime)
  if (quoteAt === undefined) return bars.map((bar) => ({ ...bar, completed: true }))
  return bars.map((bar) => {
    const barEnd = parseChinaDateTime(`${bar.date} ${bar.time}`)
    return { ...bar, completed: barEnd === undefined || quoteAt >= barEnd }
  })
}

/** Simple moving average over the last `period` closes. */
export function calcMA(closes: number[], period: number): number | null {
  if (closes.length < period) return null
  const window = closes.slice(-period)
  const sum = window.reduce((acc, value) => acc + value, 0)
  return sum / period
}

// ── Main: assemble the full stock detail ───────────────────────────────

/**
 * Assemble the full detail for one stock code.
 *
 * Priority:
 *   1. Tencent K-line API for the requested period (default 5m) — intraday
 *      payloads also carry the daily trading data (volume / amount / turnover /
 *      market cap / volume ratio / limits / preclose) in one HTTP call.
 *      Falls back to Eastmoney bars + the old qt.gtimg.cn realtime quote.
 *   2. The external `quote` (from the Sina live quote) is used *only* as a
 *      fallback for name / yestclose / high / low when the K-line source
 *      provides neither.
 *
 * `options.period` selects 5m/15m/30m/60m/day/week; an unknown value falls
 * back to the documented 5-minute default. Daily reference prices, returns and
 * dailyMAs always use the (independent) daily K-line window.
 */
export async function fetchStockDetail(
  code: string,
  quote: Quote | undefined,
  timeoutMs = 8000,
  options: { period?: KlinePeriod | string; now?: number } = {}
): Promise<StockDetail> {
  const period = normalizeKlinePeriod(options.period) ?? DEFAULT_KLINE_PERIOD
  const count = barCountFor(period)
  // Daily K-line is an independent supplement (reference prices); never block
  // the requested-period path on it — a failure degrades to zero values.
  const [tencent, daily] = await Promise.all([
    fetchTencentKlineSeries(code, period, count, timeoutMs),
    fetchDailyKline(code, DAILY_BAR_COUNT, timeoutMs).catch(() => [] as DailyBar[]),
  ])
  let bars = tencent.bars
  let meta = tencent.meta
  if (bars.length === 0) {
    // Tencent failed or returned empty — fall back to Eastmoney bars.
    bars = await fetchEastmoneyKline(code, period, count, timeoutMs).catch(() => [] as KlineBar[])
  }

  // Realtime trading extras (limits / turnover / market cap / volume ratio)
  // are missing on daily/weekly fqkline payloads and on empty intraday ones.
  let qtQuote: Awaited<ReturnType<typeof fetchQtRealtime>> | undefined
  if (meta.volume <= 0 && meta.amount <= 0) {
    qtQuote = await fetchQtRealtime(code, timeoutMs)
  }
  const extras: TradingExtras = {
    volume: meta.volume || qtQuote?.extras.volume || 0,
    amount: meta.amount || qtQuote?.extras.amount || 0,
    turnoverRate: meta.turnoverRate || qtQuote?.extras.turnoverRate || 0,
    circulatingMarketCap: meta.circulatingMarketCap || qtQuote?.extras.circulatingMarketCap || 0,
    volumeRatio: meta.volumeRatio || qtQuote?.extras.volumeRatio || 0,
  }

  // Intraday charts show the latest trading day only; earlier bars are MA
  // warmup. Day/week series are used whole (index-based x axis on the client).
  const periodBars = isIntradayPeriod(period)
    ? withCompletion(barsForLatestDate(bars), quote?.time ?? '')
    : bars
  const warmupCloses = isIntradayPeriod(period)
    ? bars.filter((bar) => bar.date !== periodBars.at(-1)?.date).map((bar) => bar.close)
    : []
  const latest = periodBars.at(-1)?.close ?? quote?.price ?? 0
  const currentQuotePrice = quote && quote.available && Number.isFinite(quote.price) && quote.price > 0
    ? quote.price
    : latest
  const closes = [...warmupCloses, ...periodBars.map((bar) => bar.close)]

  // For a quote timestamped today, compare its live price with closes before
  // today's daily bar. Outside today's quote session, use the latest daily
  // close as P_t and exclude that bar from the prior-close window.
  const currentDate = chinaDateString(options.now)
  const quoteDate = quote?.time.slice(0, 10) ?? ''
  const hasCurrentQuote = currentQuotePrice > 0 && quoteDate === currentDate
  const latestDaily = daily.at(-1)
  const periodPrice = hasCurrentQuote ? currentQuotePrice : latestDaily?.close ?? currentQuotePrice
  const previousDailyBars = hasCurrentQuote
    ? latestDaily?.date === currentDate ? daily.slice(0, -1) : daily
    : latestDaily ? daily.slice(0, -1) : []
  const previousCloses = previousDailyBars.map((bar) => bar.close)
  const return5 = calcPeriodReturn(periodPrice, previousCloses, 5)
  const return20 = calcPeriodReturn(periodPrice, previousCloses, 20)

  // Daily-line MAs share the return/20 window: the closing series ends at the
  // current price during a live session (industry convention for intraday MA),
  // or at the latest settled daily close otherwise — reusing `periodPrice`.
  const dailyCloses = [...previousDailyBars.map((bar) => bar.close), periodPrice]
  const dailyMA = {
    ma5: calcMA(dailyCloses, 5),
    ma10: calcMA(dailyCloses, 10),
    ma20: calcMA(dailyCloses, 20),
    ma30: calcMA(dailyCloses, 30),
    ma60: calcMA(dailyCloses, 60),
  }

  // High/low: prefer the Sina quote (reflects the day's true range), fall back
  // to today's intraday bars. Day/week bars are NOT today's range.
  const todayBars = isIntradayPeriod(period) ? periodBars : []
  const highs = todayBars.map((bar) => bar.high)
  const lows = todayBars.map((bar) => bar.low)
  const snapshotHigh = quote?.available && Number.isFinite(quote.high) && quote.high > 0 ? quote.high : 0
  const snapshotLow = quote?.available && Number.isFinite(quote.low) && quote.low > 0 ? quote.low : 0
  const high = snapshotHigh || (highs.length > 0 ? Math.max(...highs) : 0)
  const low = snapshotLow || (lows.length > 0 ? Math.min(...lows) : 0)

  // 成交量: prefer the realtime snapshot figure (includes auction prints);
  // fall back to the sum of today's intraday bars when the snapshot lacks it.
  // For day/week series only a bar dated today can stand in for today's volume.
  const hasSnapshotVolume = Number.isFinite(extras.volume) && extras.volume > 0
  const volumeFromBars = !hasSnapshotVolume
  const lastBar = periodBars.at(-1)
  const volume = hasSnapshotVolume
    ? extras.volume
    : isIntradayPeriod(period)
      ? todayBars.reduce((sum, bar) => sum + bar.volume, 0)
      : lastBar && lastBar.date === currentDate
        ? lastBar.volume
        : 0

  // 分时均价: cumulative turnover / cumulative volume. Preferred source is
  // today's intraday bars; when those lack turnover, the same-day snapshot
  // totals (Tencent qt / fallback quote) are used and reported as such. Never
  // estimated — null with a note when neither source carries turnover.
  let intradayAverage: number | null = null
  let intradayAverageSource: 'bars' | 'snapshot' | null = null
  let intradayAverageNote: string | undefined
  if (isIntradayPeriod(period)) {
    const fromBars = calcIntradayAverage(todayBars)
    if (fromBars !== null) {
      intradayAverage = fromBars
      intradayAverageSource = 'bars'
    } else if (extras.amount > 0 && extras.volume > 0) {
      const fromSnapshot = extras.amount / (extras.volume * 100)
      if (Number.isFinite(fromSnapshot) && fromSnapshot > 0) {
        intradayAverage = fromSnapshot
        intradayAverageSource = 'snapshot'
      }
    }
    if (intradayAverage === null) {
      intradayAverageNote = todayBars.length === 0
        ? '无分时数据，无法计算均价'
        : '数据源未提供分时成交额，无法计算均价'
    }
  } else {
    intradayAverageNote = '日/周 K 线不提供分时均价'
  }

  const refs = referencePrices(daily, currentDate)

  return {
    code,
    name: meta.name || quote?.name || code,
    price: currentQuotePrice,
    open: meta.open || quote?.open || 0,
    high,
    low,
    snapshotHigh,
    snapshotLow,
    yestclose: meta.yestclose || quote?.yestclose || 0,
    limitUp: meta.limitUp || qtQuote?.limitUp || 0,
    limitDown: meta.limitDown || qtQuote?.limitDown || 0,
    time: quote?.time ?? '',
    kline5: period === '5m' ? periodBars : [],
    period,
    kline: periodBars,
    intradayAverage,
    intradayAverageAvailable: intradayAverage !== null,
    intradayAverageSource,
    intradayAverageNote,
    klineWarmup: warmupCloses,
    ma: {
      ma5: calcMA(closes, 5),
      ma10: calcMA(closes, 10),
      ma20: calcMA(closes, 20),
      ma30: calcMA(closes, 30),
      ma60: calcMA(closes, 60),
    },
    dailyMA,
    circulatingMarketCap: extras.circulatingMarketCap,
    volumeRatio: extras.volumeRatio,
    volume,
    volumeFromBars,
    amount: extras.amount,
    turnoverRate: extras.turnoverRate,
    yestHigh: refs.yestHigh,
    yestLow: refs.yestLow,
    high60: refs.high60,
    low60: refs.low60,
    return5,
    return20,
  }
}

// ── Legacy limit-price fetcher (fallback only) ─────────────────────────

/**
 * Daily trading-data extras shared by every source path.
 * All values are 0 when the source does not provide them.
 */
export interface TradingExtras {
  /** 成交量（手） */
  volume: number
  /** 成交额（元） */
  amount: number
  /** 换手率（%） */
  turnoverRate: number
  /** 流通市值（元） */
  circulatingMarketCap: number
  /** 量比 */
  volumeRatio: number
}

const emptyTradingExtras: TradingExtras = {
  volume: 0,
  amount: 0,
  turnoverRate: 0,
  circulatingMarketCap: 0,
  volumeRatio: 0,
}

/**
 * Fetch the Tencent realtime quote via the old qt.gtimg.cn endpoint
 * (limits + daily trading data). Used only when the primary Tencent
 * 5-min K-line API failed, as a companion to the Eastmoney fallback.
 * Field indices match the quote line format shared with the mkline `qt`
 * array (verified against live payloads).
 */
async function fetchQtRealtime(code: string, timeoutMs = 8000): Promise<{
  limitUp: number
  limitDown: number
  extras: TradingExtras
}> {
  const result = { limitUp: 0, limitDown: 0, extras: { ...emptyTradingExtras } }
  if (!/^(sh|sz)\d{6}$/.test(code)) return result
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetch(`https://qt.gtimg.cn/q=${code}`, {
        signal: controller.signal,
        headers: {
          Accept: '*/*',
          Referer: 'https://gu.qq.com/',
          'User-Agent':
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0 Safari/537.36',
        },
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const buffer = await response.arrayBuffer()
      const text = new TextDecoder('gbk').decode(buffer)
      const prefix = `v_${code}=`
      const idx = text.indexOf(prefix)
      if (idx < 0) return result
      const start = idx + prefix.length
      const openQuote = text.indexOf('"', start)
      if (openQuote < 0) return result
      const closeQuote = text.indexOf('"', openQuote + 1)
      if (closeQuote < 0) return result
      const fields = text.slice(openQuote + 1, closeQuote).split('~')
      result.limitUp = Number(fields[47]) || 0
      result.limitDown = Number(fields[48]) || 0
      result.extras = {
        volume: Number(fields[36]) || 0,
        amount: (Number(fields[37]) || 0) * 1e4, // 万元 → 元
        turnoverRate: Number(fields[38]) || 0,
        circulatingMarketCap: (Number(fields[44]) || 0) * 1e8, // 亿元 → 元
        volumeRatio: Number(fields[49]) || 0,
      }
    } finally {
      clearTimeout(timer)
    }
  } catch {
    // Silently return zeros
  }
  return result
}
