/**
 * K-line period vocabulary shared by the host data layer and the client
 * selector. Pure constants/functions only (safe for the browser bundle).
 */
export type KlinePeriod = '5m' | '15m' | '30m' | '60m' | 'day' | 'week'

export const KLINE_PERIODS: KlinePeriod[] = ['5m', '15m', '30m', '60m', 'day', 'week']

export const DEFAULT_KLINE_PERIOD: KlinePeriod = '5m'

const PERIOD_ALIASES: Record<string, KlinePeriod> = {
  '5': '5m',
  '5m': '5m',
  '5min': '5m',
  m5: '5m',
  '15': '15m',
  '15m': '15m',
  '15min': '15m',
  m15: '15m',
  '30': '30m',
  '30m': '30m',
  '30min': '30m',
  m30: '30m',
  '60': '60m',
  '60m': '60m',
  '60min': '60m',
  m60: '60m',
  '1h': '60m',
  day: 'day',
  d: 'day',
  daily: 'day',
  '1d': 'day',
  week: 'week',
  w: 'week',
  weekly: 'week',
  '1w': 'week',
}

/** Normalize a user/API period value; undefined for an unknown period. */
export function normalizeKlinePeriod(value: unknown): KlinePeriod | undefined {
  if (typeof value !== 'string') return undefined
  return PERIOD_ALIASES[value.trim().toLowerCase()]
}

export function isIntradayPeriod(period: KlinePeriod): period is '5m' | '15m' | '30m' | '60m' {
  return period === '5m' || period === '15m' || period === '30m' || period === '60m'
}

/** Display label shared by the selector, chart and model output. */
export function klinePeriodLabel(period: KlinePeriod): string {
  const labels: Record<KlinePeriod, string> = {
    '5m': '5分钟',
    '15m': '15分钟',
    '30m': '30分钟',
    '60m': '60分钟',
    day: '日K',
    week: '周K',
  }
  return labels[period]
}
