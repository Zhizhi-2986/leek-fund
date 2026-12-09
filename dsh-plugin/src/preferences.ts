/**
 * Display preferences and top-ticker code rules.
 *
 * Pure functions shared by the host (state normalization / API validation)
 * and the client (CSS classes / chart colors). Every value read from disk or
 * from a request is normalized here; unknown or invalid values fall back to
 * the defaults instead of leaking into the UI.
 */
import type { ColorScheme, DisplayPreferences, RowDensity } from './types.js'

/** Default display preferences: A-share red-up, comfortable rows, privacy off. */
export const DEFAULT_PREFERENCES: Required<DisplayPreferences> = {
  colorScheme: 'red-up',
  rowDensity: 'comfortable',
  privacyMode: false,
}

/**
 * Indices pinned to the top ticker before the user customizes the list.
 * `b_NKY` / `b_KOSPI` are Sina's case-sensitive global-index codes.
 */
export const DEFAULT_TICKER_CODES = ['sh000001', 'sz399006', 'sh000688', 'b_NKY', 'b_KOSPI']

/** Upper bound for the pinned ticker list (keeps the bar readable). */
export const MAX_TICKER_CODES = 20

const A_SHARE_CODE = /^(?:sh|sz|bj)\d{6}$/
const GLOBAL_INDEX_CODE = /^(?:b_|int_)[A-Za-z0-9_]+$/

/** Normalize one ticker code: A-share lowercased, global index case kept. */
export function normalizeTickerCode(value: unknown): string {
  const raw = String(value ?? '').trim().replace(/\$/g, '_')
  if (!raw) return ''
  if (GLOBAL_INDEX_CODE.test(raw)) return raw
  const lower = raw.toLowerCase()
  if (A_SHARE_CODE.test(lower)) return lower
  return ''
}

/** Validate and deduplicate a pinned ticker list, preserving input order. */
export function normalizeTickerCodes(values: unknown): string[] {
  if (!Array.isArray(values)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const code = normalizeTickerCode(value)
    if (!code || seen.has(code)) continue
    seen.add(code)
    result.push(code)
  }
  return result
}

export function normalizeColorScheme(value: unknown): ColorScheme {
  return value === 'green-up' ? 'green-up' : 'red-up'
}

export function normalizeRowDensity(value: unknown): RowDensity {
  return value === 'compact' ? 'compact' : 'comfortable'
}

/** Clean persisted / requested preferences, always returning every field. */
export function normalizePreferences(raw: unknown): Required<DisplayPreferences> {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  return {
    colorScheme: normalizeColorScheme(source.colorScheme),
    rowDensity: normalizeRowDensity(source.rowDensity),
    privacyMode: source.privacyMode === true,
  }
}

/**
 * CSS Module class that flips the up/down CSS variables on the tree root.
 * The host never renders these names; the client maps them through the CSS
 * module at call time so the testable mapping stays pure.
 */
export function colorSchemeClass(scheme: ColorScheme): 'redUp' | 'greenUp' {
  return scheme === 'green-up' ? 'greenUp' : 'redUp'
}

export function rowDensityClass(density: RowDensity): 'densityComfortable' | 'densityCompact' {
  return density === 'compact' ? 'densityCompact' : 'densityComfortable'
}

/** Chart stroke colors for the two schemes (red-up is the A-share default). */
export function chartColors(scheme: ColorScheme): { up: string; down: string } {
  return scheme === 'green-up'
    ? { up: '#4e9a72', down: '#d05d58' }
    : { up: '#d05d58', down: '#4e9a72' }
}
