/**
 * Stock detail pane: 「当日数据 | K线」 manual dual view.
 *
 * - `daily` view: quote metrics + position P&L + intraday price-position bar +
 *   trade data (no chart).
 * - `kline` view: candlestick SVG for 5m/15m/30m/60m/day/week. Candles, wicks,
 *   MA lines, both axis tick sets, yestclose/limit references and the
 *   intraday-average line all use the single `priceToY` mapping from
 *   `kline-math.ts`, so a bar's true high/low can never be clipped while a
 *   tick at the same price sits inside the plot.
 *
 * The last, still-forming bar is flagged 进行中 based on `bar.completed`
 * (derived server-side from the exchange clock). The 分时均价 line is only
 * drawn when the source provided turnover; otherwise it is labelled as
 * unavailable instead of being estimated.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_KLINE_PERIOD,
  KLINE_PERIODS,
  isIntradayPeriod,
  klinePeriodLabel,
  normalizeKlinePeriod,
  type KlinePeriod,
} from '../kline-period.js'
import { marketStatus } from '../market-status.js'
import { calcPositionMetrics, formatPosition } from '../position.js'
import { chartColors } from '../preferences.js'
import { displayPrice, formatPercent } from '../quote.js'
import {
  barExtremes,
  buildPriceScale,
  chartAxisRows,
  maSeries,
  priceToY,
  tickDigitsFor,
  tickFor,
  yToPrice,
} from '../kline-math.js'
import { DailyPanel } from './DailyPanel.js'
import { fetchQuoteDetail } from './api.js'
import { startVisiblePolling } from './visible-polling.js'
import type { ColorScheme, DisplayPreferences, Position } from './types.js'
import s from './styles.module.css'

export interface KlineBar {
  /** YYYY-MM-DD */
  date: string
  /** HH:mm (bar end time, e.g. 09:35 for the 09:30–09:35 bar). */
  time: string
  open: number
  close: number
  high: number
  low: number
  volume: number
  /** Turnover in 元 when the source provides it. */
  amount?: number
  /** Whether the bucket has closed (last bar of the day may still be forming). */
  completed: boolean
}

export interface StockDetailData {
  code: string
  name: string
  price: number
  open: number
  high: number
  low: number
  snapshotHigh?: number
  snapshotLow?: number
  yestclose: number
  limitUp: number
  limitDown: number
  circulatingMarketCap: number
  volumeRatio: number
  /** 今日成交量（手，含当前未收盘桶） */
  volume: number
  volumeFromBars?: boolean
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
  return5?: number | null
  return20?: number | null
  time: string
  /** Requested period (older hosts omit it → 5m). */
  period?: KlinePeriod
  /** Bars for the requested period. */
  kline?: KlineBar[]
  /** 5-minute bars (only populated for the 5m period). */
  kline5?: KlineBar[]
  /** Previous days' closes used as MA warmup for intraday periods. */
  klineWarmup?: number[]
  /** 分时均价（元）；null = 数据源缺少成交额，未计算。 */
  intradayAverage?: number | null
  intradayAverageAvailable?: boolean
  intradayAverageSource?: 'bars' | 'snapshot' | null
  intradayAverageNote?: string
  ma: {
    ma5: number | null
    ma10: number | null
    ma20: number | null
    ma30: number | null
    ma60: number | null
  }
  /** 日线均线（前复权日 K 收盘；盘中以现价作为今日值）。 */
  dailyMA: {
    ma5: number | null
    ma10: number | null
    ma20: number | null
    ma30: number | null
    ma60: number | null
  }
}

export type DetailViewMode = 'daily' | 'kline'

// ── Chart constants & colors ────────────────────────────────────────────

const GRAY = '#8a919c'
const GRID = '#eef1f4'
const REF = '#b7bdc7'
const AMBER = '#b56c17'

const MA_COLORS: Record<number, string> = {
  5: '#d1a03c',
  10: '#7092d8',
  20: '#b27acc',
  30: '#84939f',
  60: '#399d9e',
}
const MA_PERIODS = [5, 10, 20, 30, 60] as const

const MIN_CHART_W = 620
const PAD = { top: 18, right: 54, bottom: 26, left: 56 }
const REFRESH_MS = 30_000

// ── View-mode persistence (lightweight; no plugin settings plumbing) ────

const VIEW_KEY_PREFIX = 'leek-fund:detailView:'

function viewStorageKey(tabKey: string): string {
  return `${VIEW_KEY_PREFIX}${tabKey}`
}

function readDetailView(tabKey: string): DetailViewMode {
  try {
    return localStorage.getItem(viewStorageKey(tabKey)) === 'kline' ? 'kline' : 'daily'
  } catch {
    return 'daily'
  }
}

function writeDetailView(tabKey: string, mode: DetailViewMode): void {
  try {
    localStorage.setItem(viewStorageKey(tabKey), mode)
  } catch {
    // Storage may be unavailable (private mode); the switch still works per session.
  }
}

// ── Client-side per-period detail cache ────────────────────────────────
// Switching periods shows the last known chart for that period immediately,
// then refreshes in the background (the host also caches for 30 s).
const DETAIL_CACHE_TTL_MS = 15_000
const detailCache = new Map<string, { at: number; detail: StockDetailData }>()

function cacheKey(code: string, period: KlinePeriod): string {
  return `${code}:${period}`
}

// ── Small helpers ───────────────────────────────────────────────────────

const clamp = (value: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, value))

function timeToMinutes(time: string): number {
  const [h, m] = time.split(':').map(Number)
  return h * 60 + m
}

/**
 * Map an intraday bar's end time to the fixed x axis. Morning owns the left
 * half (9:30–11:30), afternoon the right half (13:00–15:00); the lunch recess
 * is never treated as continuous trading. For valid intraday times this equals
 * the slot position, while missing bars simply leave honest gaps.
 */
function xOfTime(time: string, left: number, right: number): number {
  const minutes = timeToMinutes(time)
  const half = (right - left) / 2
  if (minutes <= 690) {
    const t = clamp((minutes - 570) / 120, 0, 1)
    return left + t * half
  }
  const t = clamp((minutes - 780) / 120, 0, 1)
  return left + half + t * half
}

function xOfIndex(index: number, count: number, left: number, right: number): number {
  if (count <= 1) return (left + right) / 2
  return left + (index / (count - 1)) * (right - left)
}

function fmtPrice(detail: StockDetailData, value: number): string {
  return displayPrice(detail.code, detail.name, value)
}

function fmtVolume(volume: number): string {
  if (!Number.isFinite(volume) || volume <= 0) return '--'
  return `${Math.round(volume).toLocaleString('zh-CN')} 手`
}

function validPrice(value: number): boolean {
  return Number.isFinite(value) && value > 0
}

function toneClass(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return ''
  if (value > 0) return s.up
  if (value < 0) return s.down
  return ''
}

// ── K-line SVG chart ────────────────────────────────────────────────────

interface PlotArea {
  left: number
  right: number
  top: number
  bottom: number
}

/** Numeric label with a thin line, drawn just inside the plot's right edge so
 *  it never collides with the percentage axis labels outside it. */
function axisReference(y: number, text: string, color: string, plot: PlotArea): string {
  return (
    `<line x1="${plot.left}" x2="${plot.right}" y1="${y.toFixed(2)}" y2="${y.toFixed(2)}" ` +
    `stroke="${color}" stroke-width="1" stroke-dasharray="4 4" opacity="0.85"/>` +
    `<text x="${(plot.right - 4).toFixed(2)}" y="${(y + 3.5).toFixed(2)}" text-anchor="end" font-size="10" ` +
    `fill="${color}" paint-order="stroke" stroke="#fff" stroke-width="3">${text}</text>`
  )
}

function KlineChart({
  detail,
  colorScheme,
}: {
  detail: StockDetailData
  colorScheme: ColorScheme
}): JSX.Element {
  const period = normalizeKlinePeriod(detail.period) ?? DEFAULT_KLINE_PERIOD
  const intraday = isIntradayPeriod(period)
  const bars = useMemo(
    () => (Array.isArray(detail.kline) ? detail.kline : Array.isArray(detail.kline5) ? detail.kline5 : []),
    [detail.kline, detail.kline5]
  )
  const warmup = useMemo(
    () => (intraday && Array.isArray(detail.klineWarmup) ? detail.klineWarmup : []),
    [detail.klineWarmup, intraday]
  )
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [frameWidth, setFrameWidth] = useState(0)
  const [hoverIndex, setHoverIndex] = useState<number | null>(null)
  const [hoverY, setHoverY] = useState<number | null>(null)
  const colors = chartColors(colorScheme)
  const periodLabel = klinePeriodLabel(period)

  // The frame is the single source of truth for the chart's width; the SVG
  // viewBox equals its CSS size (1:1, crisp on Retina), so bars can never
  // be pushed below a folded container edge.
  useEffect(() => {
    const el = frameRef.current
    if (!el) return
    const measure = (): void => setFrameWidth(el.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const extremes = useMemo(() => barExtremes(bars), [bars])

  if (bars.length === 0 || extremes === null) {
    return (
      <div className={s.klineEmpty}>
        暂无 {periodLabel} K 线数据
        {detail.time ? <span> · 行情时间 {detail.time}</span> : null}
      </div>
    )
  }

  const last = bars[bars.length - 1]
  const tick = tickFor(detail.code, detail.name, last.close)
  const lastClose = last.close

  const W = Math.max(MIN_CHART_W, frameWidth || MIN_CHART_W)
  const H = Math.round(clamp(W * 0.46, 250, 440))
  // Only the 5-minute 分时 chart shows a percentage axis vs 昨收; other
  // periods keep that margin for candles instead of leaving it empty.
  const showPercentAxis = period === '5m' && validPrice(detail.yestclose)
  const rightPad = showPercentAxis ? PAD.right : 12
  const plot: PlotArea = {
    left: PAD.left,
    right: W - rightPad,
    top: PAD.top,
    bottom: H - PAD.bottom,
  }
  const slotW = (plot.right - plot.left) / Math.max(1, bars.length)
  const xOfBar = (index: number): number =>
    intraday ? xOfTime(bars[index].time, plot.left, plot.right) : xOfIndex(index, bars.length, plot.left, plot.right)

  // MA series over the requested period's closes with real warmup; nulls
  // (window not yet filled) simply skip their segment.
  const allCloses = [...warmup, ...bars.map((bar) => bar.close)]
  const maValues = new Map<number, (number | null)[]>()
  let rawMin = extremes.low
  let rawMax = extremes.high
  for (const n of MA_PERIODS) {
    const values = maSeries(allCloses, n).slice(warmup.length)
    maValues.set(n, values)
    for (const value of values) {
      if (value !== null && Number.isFinite(value)) {
        rawMin = Math.min(rawMin, value)
        rawMax = Math.max(rawMax, value)
      }
    }
  }

  const averageValue = detail.intradayAverage
  const average = intraday && detail.intradayAverageAvailable === true &&
    typeof averageValue === 'number' && Number.isFinite(averageValue) && averageValue > 0
    ? averageValue
    : null
  if (average !== null) {
    rawMin = Math.min(rawMin, average)
    rawMax = Math.max(rawMax, average)
  }

  const scale = buildPriceScale(rawMin, rawMax, plot.top, plot.bottom, 0.06, tick)
  const yestcloseY = priceToY(detail.yestclose, scale)
  const lastInProgress = intraday && !last.completed
  const hovered = hoverIndex !== null && bars[hoverIndex] ? bars[hoverIndex] : null

  // ── SVG assembly (string templates keep hot-path rendering cheap) ──────
  let svg = ''

  // Price is always the left axis. A percentage axis vs 昨收 is only
  // meaningful for the 5-minute 分时 chart; 15/30/60m and day/week windows
  // span other reference closes, so they show price only.
  for (const row of chartAxisRows(scale, 5, detail.yestclose, showPercentAxis)) {
    const tone = row.percent === null ? '#6b7380' : row.percent > 0.005 ? colors.up : row.percent < -0.005 ? colors.down : GRAY
    svg +=
      `<line x1="${plot.left}" x2="${plot.right}" y1="${row.y.toFixed(2)}" y2="${row.y.toFixed(2)}" ` +
      `stroke="${GRID}" stroke-width="1" stroke-dasharray="3 5"/>` +
      `<text x="${plot.left - 8}" y="${(row.y + 3.5).toFixed(2)}" text-anchor="end" font-size="11" fill="#6b7380">` +
      `${displayPrice(detail.code, detail.name, row.price)}</text>` +
      (row.percent === null ? '' :
        `<text x="${plot.right + 8}" y="${(row.y + 3.5).toFixed(2)}" text-anchor="start" font-size="11" fill="${tone}">` +
        `${formatPercent(row.percent)}</text>`)
  }

  // Same-day references (昨收 / 涨跌停 / 分时均价) only apply to intraday
  // windows that hold a single trading day; a day/week series spans many
  // sessions, where today's reference lines would be misleading.
  if (intraday) {
    svg += axisReference(yestcloseY, `昨收 ${fmtPrice(detail, detail.yestclose)}`, REF, plot)
    if (detail.limitUp > 0 && detail.limitUp < scale.max) {
      svg += axisReference(priceToY(detail.limitUp, scale), `涨停 ${fmtPrice(detail, detail.limitUp)}`, '#c79a3c', plot)
    }
    if (detail.limitDown > 0 && detail.limitDown > scale.min) {
      svg += axisReference(priceToY(detail.limitDown, scale), `跌停 ${fmtPrice(detail, detail.limitDown)}`, '#3f8f76', plot)
    }
    // 分时均价 line: computed from cumulative turnover/volume, never estimated.
    if (average !== null) {
      svg += axisReference(priceToY(average, scale), `均价 ${fmtPrice(detail, average)}`, AMBER, plot)
    }
  }

  // Time/date axis labels. Intraday keeps the session mapping; day/week use
  // evenly spaced calendar dates.
  const xLabels: Array<{ text: string; x: number; anchor: string }> = intraday
    ? [
        { text: '09:30', x: plot.left, anchor: 'start' },
        { text: '10:30', x: xOfTime('10:30', plot.left, plot.right), anchor: 'middle' },
        { text: '11:30/13:00', x: (plot.left + plot.right) / 2, anchor: 'middle' },
        { text: '14:00', x: xOfTime('14:00', plot.left, plot.right), anchor: 'middle' },
        { text: '15:00', x: plot.right, anchor: 'end' },
      ]
    : bars.length === 1
      ? [{ text: bars[0].date, x: (plot.left + plot.right) / 2, anchor: 'middle' }]
      : [
          { text: bars[0].date, x: plot.left, anchor: 'start' },
          { text: bars[Math.floor((bars.length - 1) / 2)].date, x: (plot.left + plot.right) / 2, anchor: 'middle' },
          { text: last.date, x: plot.right, anchor: 'end' },
        ]
  for (const label of xLabels) {
    svg +=
      `<text x="${label.x.toFixed(2)}" y="${(H - 8).toFixed(2)}" text-anchor="${label.anchor}" ` +
      `font-size="10" fill="#9aa1ab">${label.text}</text>`
  }
  if (intraday) {
    svg +=
      `<line x1="${((plot.left + plot.right) / 2).toFixed(2)}" x2="${((plot.left + plot.right) / 2).toFixed(2)}" ` +
      `y1="${plot.top}" y2="${plot.bottom}" stroke="${GRID}" stroke-dasharray="2 5"/>`
  }

  // Candles: wick line + body rect, scheme-colored.
  let wickLines = ''
  let bodyRects = ''
  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i]
    const x = xOfBar(i)
    const up = bar.close >= bar.open
    const color = up ? colors.up : colors.down
    const highY = priceToY(bar.high, scale)
    const lowY = priceToY(bar.low, scale)
    const openY = priceToY(bar.open, scale)
    const closeY = priceToY(bar.close, scale)
    wickLines +=
      `<line x1="${x.toFixed(2)}" y1="${highY.toFixed(2)}" x2="${x.toFixed(2)}" y2="${lowY.toFixed(2)}" ` +
      `stroke="${color}" stroke-width="1.3"/>`
    const bodyY = Math.min(openY, closeY)
    const bodyH = Math.max(1, Math.abs(closeY - openY))
    const bodyW = Math.max(2, Math.min(intraday ? 5.5 : 9, slotW * 0.68))
    bodyRects +=
      `<rect x="${(x - bodyW / 2).toFixed(2)}" y="${bodyY.toFixed(2)}" width="${bodyW.toFixed(2)}" ` +
      `height="${bodyH.toFixed(2)}" fill="${color}"/>`
  }
  svg += wickLines + bodyRects

  // MA polylines (SMA with warmup; values are on the same scale).
  for (const n of MA_PERIODS) {
    const values = maValues.get(n)!
    const points: string[] = []
    for (let i = 0; i < bars.length; i += 1) {
      const value = values[i]
      if (value === null || !Number.isFinite(value)) continue
      points.push(`${xOfBar(i).toFixed(2)},${priceToY(value, scale).toFixed(2)}`)
    }
    if (points.length > 1) {
      svg += `<polyline fill="none" stroke="${MA_COLORS[n]}" stroke-width="1.4" opacity="0.92" ` +
        `stroke-linecap="round" stroke-linejoin="round" points="${points.join(' ')}"/>`
    }
  }

  // In-progress marker for the still-forming last intraday bar.
  if (lastInProgress) {
    const x = xOfBar(bars.length - 1)
    const y = clamp(priceToY(last.high, scale) - 14, plot.top + 16, plot.bottom - 10)
    svg +=
      `<text x="${x.toFixed(2)}" y="${y.toFixed(2)}" text-anchor="middle" font-size="10" fill="${AMBER}">` +
      `进行中</text>`
  }

  // Hover crosshair: vertical line on the nearest bar, horizontal line at
  // the cursor (its reference price comes from the inverse mapping).
  if (hovered && hoverY !== null) {
    const barX = xOfBar(bars.indexOf(hovered))
    const crossColor = 'rgba(90, 110, 140, 0.55)'
    svg +=
      `<line x1="${barX.toFixed(2)}" x2="${barX.toFixed(2)}" y1="${plot.top}" y2="${plot.bottom}" ` +
      `stroke="${crossColor}" stroke-width="1" stroke-dasharray="3 4"/>` +
      `<line x1="${plot.left}" x2="${plot.right}" y1="${hoverY.toFixed(2)}" y2="${hoverY.toFixed(2)}" ` +
      `stroke="${crossColor}" stroke-width="1" stroke-dasharray="3 4"/>`
    const refPrice = yToPrice(hoverY, scale)
    if (Number.isFinite(refPrice)) {
      svg +=
        `<text x="${(plot.left - 8).toFixed(2)}" y="${(hoverY - 3).toFixed(2)}" ` +
        `text-anchor="end" font-size="10" fill="#4d5662" paint-order="stroke" stroke="#fff" stroke-width="3">` +
        `${displayPrice(detail.code, detail.name, refPrice)}</text>`
    }
  }

  return (
    <div className={s.klineBlock}>
      <div className={s.chartFrame} ref={frameRef}>
        <svg
          className={s.chartSvg}
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          role="img"
          aria-label={`${detail.name} ${periodLabel} K 线`}
          onMouseMove={(event) => {
            const rect = event.currentTarget.getBoundingClientRect()
            const x = event.clientX - rect.left
            const y = event.clientY - rect.top
            if (y < plot.top || y > plot.bottom) {
              setHoverIndex(null)
              setHoverY(null)
              return
            }
            setHoverY(y)
            let nearest = -1
            let nearestDx = slotW * (intraday ? 0.62 : 0.55)
            for (let i = 0; i < bars.length; i += 1) {
              const dx = Math.abs(xOfBar(i) - x)
              if (dx < nearestDx) {
                nearestDx = dx
                nearest = i
              }
            }
            setHoverIndex(nearest >= 0 ? nearest : null)
          }}
          onMouseLeave={() => {
            setHoverIndex(null)
            setHoverY(null)
          }}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
      {hovered ? (
        <div className={s.ohlcChip}>
          <span className={s.ohlcTime}>
            {intraday ? hovered.time : hovered.date}
            {hovered.completed ? '' : <span className={s.ohlcLive}> · 进行中</span>}
          </span>
          <span>开 {displayPrice(detail.code, detail.name, hovered.open)}</span>
          <span>高 {displayPrice(detail.code, detail.name, hovered.high)}</span>
          <span>低 {displayPrice(detail.code, detail.name, hovered.low)}</span>
          <span>收 {displayPrice(detail.code, detail.name, hovered.close)}</span>
          <span className={s.ohlcMuted}>量 {fmtVolume(hovered.volume)}</span>
          <span className={s.ohlcMuted}>最新 {displayPrice(detail.code, detail.name, lastClose)}</span>
        </div>
      ) : (
        <div className={s.ohlcHint}>悬停蜡烛查看 OHLC</div>
      )}
    </div>
  )
}

// ── Position card (lightweight P&L, privacy-aware) ─────────────────────

function PositionCard({
  detail,
  position,
  privacy,
}: {
  detail: StockDetailData
  position?: Position
  privacy: boolean
}): JSX.Element {
  const metrics = calcPositionMetrics(position, detail.price)
  const formatted = formatPosition(metrics, detail.code, detail.name, privacy)
  const tone = metrics ? toneClass(metrics.floatingPnl) : ''
  return (
    <section className={s.dailyCard}>
      <h2 className={s.dailyTitle}>
        持仓盈亏
        {privacy ? <span className={s.privacyBadge}>隐私模式</span> : null}
      </h2>
      {!position ? (
        <div className={s.positionHint}>未设置持仓。通过股票行「⋯ → 设置持仓…」录入成本价与数量。</div>
      ) : !formatted ? (
        <div className={s.positionHint}>当前价格不可用，暂无法计算市值与浮动盈亏。</div>
      ) : (
        <>
          <div className={s.positionGrid}>
            <div className={s.positionCell}>
              <span className={s.metricLabel}>成本价</span>
              <b>{formatted.costPrice}</b>
            </div>
            <div className={s.positionCell}>
              <span className={s.metricLabel}>持仓数量</span>
              <b>{formatted.shares}</b>
            </div>
            <div className={s.positionCell}>
              <span className={s.metricLabel}>持仓成本</span>
              <b>{formatted.cost}</b>
            </div>
            <div className={s.positionCell}>
              <span className={s.metricLabel}>市值</span>
              <b>{formatted.marketValue}</b>
            </div>
            <div className={s.positionCell}>
              <span className={s.metricLabel}>浮动盈亏</span>
              <b className={tone}>{formatted.floatingPnl}</b>
            </div>
            <div className={s.positionCell}>
              <span className={s.metricLabel}>盈亏率</span>
              <b className={tone}>{formatted.floatingPnlPercent}</b>
            </div>
          </div>
          <p className={s.dailyNote}>市值与盈亏按当前价估算，不含手续费与税费，不构成投资建议。</p>
        </>
      )}
    </section>
  )
}

// ── Pane: header + view switch + body ───────────────────────────────────

export function StockDetailPane({
  code,
  name,
  tabKey,
  visible,
  position,
  preferences,
  onClose,
}: {
  code: string
  name: string
  tabKey: string
  visible: boolean
  position?: Position
  preferences?: Required<DisplayPreferences>
  onClose?: () => void
}): JSX.Element {
  const [period, setPeriod] = useState<KlinePeriod>(DEFAULT_KLINE_PERIOD)
  const [detail, setDetail] = useState<StockDetailData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<DetailViewMode>(() => readDetailView(tabKey))
  const privacy = preferences?.privacyMode === true
  const colorScheme: ColorScheme = preferences?.colorScheme ?? 'red-up'

  useEffect(() => {
    // Show the cached chart for this period immediately (when still fresh);
    // otherwise clear the old period so a mismatch is never rendered.
    const cached = detailCache.get(cacheKey(code, period))
    if (cached && Date.now() - cached.at <= DETAIL_CACHE_TTL_MS) {
      setDetail(cached.detail)
    } else {
      setDetail(null)
    }
    if (!visible) return
    let active = true
    let controller: AbortController | undefined

    const load = async (): Promise<void> => {
      controller?.abort()
      const request = new AbortController()
      controller = request
      try {
        const json = await fetchQuoteDetail(code, period, request.signal)
        if (!active || request.signal.aborted) return
        const next = json as unknown as StockDetailData
        detailCache.set(cacheKey(code, period), { at: Date.now(), detail: next })
        setDetail(next)
        setError(null)
      } catch (err) {
        if (!active || request.signal.aborted) return
        setError(err instanceof Error ? err.message : '加载失败')
      }
    }

    const stop = startVisiblePolling(() => void load(), () => controller?.abort(), REFRESH_MS)
    return () => {
      active = false
      stop()
    }
  }, [code, period, visible])

  // Drop a cached entry after its TTL so the next switch refetches.
  useEffect(() => {
    const key = cacheKey(code, period)
    const cached = detailCache.get(key)
    if (cached && Date.now() - cached.at > DETAIL_CACHE_TTL_MS) detailCache.delete(key)
  }, [code, period])
  const switchView = (mode: DetailViewMode): void => {
    setView(mode)
    writeDetailView(tabKey, mode)
  }

  const price = detail?.price ?? 0
  const hasValidPrice = validPrice(price)
  const updownRaw = detail && hasValidPrice && validPrice(detail.yestclose) ? price - detail.yestclose : null
  const updown = updownRaw != null && Number.isFinite(updownRaw) ? updownRaw : null
  const percentRaw = updown !== null && detail && validPrice(detail.yestclose)
    ? (updown / detail.yestclose) * 100
    : null
  const percent = percentRaw != null && Number.isFinite(percentRaw) ? percentRaw : null
  const priceTone = percent == null ? '' : percent > 0.005 ? ` ${s.toneUp}` : percent < -0.005 ? ` ${s.toneDown}` : ''
  const status = marketStatus(detail?.time ?? '')
  const activePeriod = detail ? normalizeKlinePeriod(detail.period) ?? period : period

  return (
    <div className={s.detailPane}>
      <div className={s.paneHeader}>
        <div className={s.paneTitleWrap}>
          <div className={s.paneTitle}>
            {name}
            <span className={s.paneCode}>{code.toUpperCase()}</span>
          </div>
          {detail ? (
            <div className={s.panePrice + priceTone}>
              {hasValidPrice ? displayPrice(code, name, price) : '--'}
              {updown !== null && percent !== null ? (
                <span className={s.paneChange}>
                  {updown >= 0 ? '+' : ''}
                  {displayPrice(code, name, updown)} / {formatPercent(percent)}
                </span>
              ) : null}
            </div>
          ) : (
            <div className={s.panePrice}>--</div>
          )}
        </div>
        <div className={s.viewSwitch} role="tablist" aria-label="详情视图">
          <button
            type="button"
            className={s.viewSwitchBtn + (view === 'daily' ? ` ${s.active}` : '')}
            aria-selected={view === 'daily'}
            onClick={() => switchView('daily')}
          >
            当日数据
          </button>
          <button
            type="button"
            className={s.viewSwitchBtn + (view === 'kline' ? ` ${s.active}` : '')}
            aria-selected={view === 'kline'}
            onClick={() => switchView('kline')}
          >
            K线
          </button>
        </div>
        {onClose && (
          <button
            type="button"
            className={s.paneClose}
            aria-label="关闭详情"
            onClick={onClose}
          >
            ×
          </button>
        )}
      </div>

      {detail ? (
        <>
          <div className={s.paneStatus}>
            <span>{status.label}</span>
            {detail.time ? <span className={s.paneStatusTime}>行情时间 {detail.time}</span> : null}
          </div>
          {error ? (
            <div className={s.detailStale}>刷新失败，以下为上次数据：{error}</div>
          ) : null}
          {view === 'daily' ? (
            <>
              <PositionCard detail={detail} position={position} privacy={privacy} />
              <DailyPanel detail={detail} />
            </>
          ) : (
            <>
              <div className={s.periodRow} role="tablist" aria-label="K线周期">
                {KLINE_PERIODS.map((item) => (
                  <button
                    key={item}
                    type="button"
                    className={s.periodBtn + (activePeriod === item ? ` ${s.active}` : '')}
                    aria-selected={activePeriod === item}
                    onClick={() => setPeriod(item)}
                  >
                    {klinePeriodLabel(item)}
                  </button>
                ))}
              </div>
              <div className={s.maRow}>
                <span className={s.maContext}>MA（{klinePeriodLabel(activePeriod)}）</span>
                {MA_PERIODS.map((n) => (
                  <span key={n}>
                    <i style={{ background: MA_COLORS[n] }} />
                    MA{n}{' '}
                    <b>{detail.ma?.[`ma${n}` as keyof typeof detail.ma] != null
                      ? displayPrice(code, name, detail.ma[`ma${n}` as keyof typeof detail.ma] as number)
                      : '--'}</b>
                  </span>
                ))}
                <span
                  className={s.averageChip}
                  title={detail.intradayAverageSource === 'snapshot'
                    ? '按当日累计成交额 / 累计成交量计算（快照）'
                    : detail.intradayAverageSource === 'bars'
                      ? '按当日分时柱累计成交额 / 累计成交量计算'
                      : detail.intradayAverageNote}
                >
                  分时均价{' '}
                  <b>
                    {isIntradayPeriod(activePeriod)
                      ? detail.intradayAverageAvailable && detail.intradayAverage != null &&
                        Number.isFinite(detail.intradayAverage) && detail.intradayAverage > 0
                        ? `${displayPrice(code, name, detail.intradayAverage)}`
                        : '不可用'
                      : '不适用'}
                  </b>
                  {isIntradayPeriod(activePeriod) && !detail.intradayAverageAvailable && detail.intradayAverageNote
                    ? <em className={s.averageNote}>{detail.intradayAverageNote}</em>
                    : null}
                </span>
              </div>
              <KlineChart detail={detail} colorScheme={colorScheme} />
            </>
          )}
        </>
      ) : error ? (
        <div className={s.detailError}>详情加载失败：{error}</div>
      ) : (
        <div className={s.detailLoading}>加载中…</div>
      )}
    </div>
  )
}
