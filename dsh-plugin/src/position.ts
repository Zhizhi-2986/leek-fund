/**
 * Lightweight holding-position math and privacy-aware formatting.
 *
 * Positions store a cost price (元/股) and a share count per stock code.
 * Everything here is pure so the host (state validation / API) and the client
 * (StockDetail) share exactly one P&L definition.
 */
import { displayPrice } from './quote.js'
import type { Position } from './types.js'

/** Placeholder shown instead of account-specific numbers in privacy mode. */
export const PRIVACY_MASK = '***'

export type PositionValidation =
  | { ok: true; position: Position }
  | { ok: false; error: string }

/** Validate user-provided cost price / share count (positive finite numbers). */
export function validatePosition(costPrice: unknown, shares: unknown): PositionValidation {
  const cost = typeof costPrice === 'number' ? costPrice : Number(costPrice)
  const count = typeof shares === 'number' ? shares : Number(shares)
  if (!Number.isFinite(cost) || cost <= 0) return { ok: false, error: '持仓成本价必须是大于 0 的有限数字' }
  if (!Number.isFinite(count) || count <= 0) return { ok: false, error: '持仓数量必须是大于 0 的有限数字' }
  return { ok: true, position: { costPrice: cost, shares: count } }
}

/** One position's derived values; null when no position or no valid price. */
export interface PositionMetrics {
  costPrice: number
  shares: number
  price: number
  /** 持仓成本（元） = costPrice * shares. */
  cost: number
  /** 市值（元） = price * shares. */
  marketValue: number
  /** 浮动盈亏（元） = marketValue - cost. */
  floatingPnl: number
  /** 浮动盈亏率（%）；成本为 0 时不可计算（不会发生，成本价已校验为正）。 */
  floatingPnlPercent: number
}

export function calcPositionMetrics(position: Position | undefined, price: number): PositionMetrics | null {
  if (!position) return null
  const { costPrice, shares } = position
  if (!Number.isFinite(costPrice) || costPrice <= 0 || !Number.isFinite(shares) || shares <= 0) return null
  if (!Number.isFinite(price) || price <= 0) return null
  const cost = costPrice * shares
  const marketValue = price * shares
  const floatingPnl = marketValue - cost
  return {
    costPrice,
    shares,
    price,
    cost,
    marketValue,
    floatingPnl,
    floatingPnlPercent: (floatingPnl / cost) * 100,
  }
}

/** `1,234.56 元`; `***` in privacy mode; `--` for non-finite input. */
export function formatMoney(value: number, privacy = false): string {
  if (privacy) return PRIVACY_MASK
  if (!Number.isFinite(value)) return '--'
  return `${value.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 元`
}

/** Signed money for P&L: `+1,234.56 元`, `-12.40 元`. */
export function formatSignedMoney(value: number, privacy = false): string {
  if (privacy) return PRIVACY_MASK
  if (!Number.isFinite(value)) return '--'
  const sign = value > 0 ? '+' : ''
  return `${sign}${formatMoney(value, false)}`
}

/** Signed percent: `+1.23%`, `-0.50%`; masked in privacy mode. */
export function formatSignedPercent(value: number | null, privacy = false): string {
  if (privacy) return PRIVACY_MASK
  if (value === null || !Number.isFinite(value)) return '--'
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`
}

/** Display strings for the position card. `price` is the current quote price. */
export interface FormattedPosition {
  costPrice: string
  shares: string
  cost: string
  marketValue: string
  floatingPnl: string
  floatingPnlPercent: string
}

export function formatPosition(
  metrics: PositionMetrics | null,
  code: string,
  name: string,
  privacy = false
): FormattedPosition | null {
  if (!metrics) return null
  return {
    // ETF / sub-1-yuan instruments keep their three-decimal price rule.
    costPrice: displayPrice(code, name, metrics.costPrice),
    shares: privacy ? PRIVACY_MASK : metrics.shares.toLocaleString('zh-CN'),
    cost: formatMoney(metrics.cost, privacy),
    marketValue: formatMoney(metrics.marketValue, privacy),
    floatingPnl: formatSignedMoney(metrics.floatingPnl, privacy),
    floatingPnlPercent: formatSignedPercent(metrics.floatingPnlPercent, privacy),
  }
}
