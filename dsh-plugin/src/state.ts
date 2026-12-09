/**
 * Durable state for dsh-leek-fund: watchlist stocks, two-level groups,
 * holding/watch marks, the status-bar stock subset, lightweight positions
 * (cost/share count), pinned ticker codes and display preferences.
 *
 * The schema and normalization rules are ported from the Hermes plugin backend
 * (dashboard/plugin_api.py, STATE_VERSION = 2) so the data stays semantically
 * compatible with the VSCode LeekFund extension.
 */
import { mkdir, readFile, realpath, rename, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { validatePosition } from './position.js'
import {
  DEFAULT_PREFERENCES,
  DEFAULT_TICKER_CODES,
  MAX_TICKER_CODES,
  normalizeColorScheme,
  normalizePreferences,
  normalizeRowDensity,
  normalizeTickerCode,
  normalizeTickerCodes,
} from './preferences.js'
import type { Category, DisplayPreferences, Group, Position, State } from './types.js'

export const STATE_VERSION = 2

/**
 * Classified state-file failure. `code` travels through the HTTP API and the
 * model tools so callers can tell "file missing" (defaults), "file broken"
 * (must not be overwritten) and "write failed" (previous file intact) apart.
 */
export type StateErrorCode = 'state_unreadable' | 'state_invalid' | 'state_write_failed'

export class StateError extends Error {
  constructor(
    public readonly code: StateErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options)
    this.name = 'StateError'
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export const DEFAULT_STOCKS = [
  'sh000001',
  'sh000300',
  'sh000016',
  'sh000688',
]

export const CATEGORY_ORDER: Category[] = ['A']

const CODE_PATTERN = /^(?:sh|sz|bj)\d{6}$/i

export function defaultState(): State {
  return {
    schemaVersion: STATE_VERSION,
    stocks: [...DEFAULT_STOCKS],
    groups: [],
    holdingCodes: [],
    watchCodes: [],
    focusCodes: [],
    statusBarStockCodes: [],
    positions: {},
    tickerCodes: [...DEFAULT_TICKER_CODES],
    preferences: { ...DEFAULT_PREFERENCES },
  }
}

/** Normalize one code to the canonical lowercase form; empty when invalid. */
export function normalizeCode(value: unknown): string {
  const code = String(value ?? '')
    .trim()
    .replace(/\$/g, '.')
    .toLowerCase()
  if (!code) return ''
  if (!CODE_PATTERN.test(code)) return ''
  return code
}

/** Market category of one normalized code; undefined for unrecognized codes. */
export function categoryOf(code: string): Category | undefined {
  if (/^(sh|sz|bj)/.test(code)) return 'A'
  return undefined
}

function dedupe(values: Iterable<string>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    if (!seen.has(value)) {
      seen.add(value)
      result.push(value)
    }
  }
  return result
}

function normalizeGroup(raw: unknown, stocks: Set<string>): Group | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Record<string, unknown>
  const id = String(source.id ?? '').trim()
  const name = String(source.name ?? '').trim()
  const category = String(source.category ?? '').toUpperCase()
  if (!id || !name || !CATEGORY_ORDER.includes(category as Category)) {
    return undefined
  }
  // Accept both the snake_case disk format and the camelCase in-memory shape.
  const rawCodes: unknown[] = Array.isArray(source.stock_codes)
    ? (source.stock_codes as unknown[])
    : Array.isArray(source.stockCodes)
      ? (source.stockCodes as unknown[])
      : []
  const codes = dedupe(
    rawCodes
      .map(normalizeCode)
      .filter((code) => code && stocks.has(code) && categoryOf(code) === category)
  )
  const parentId = String(source.parent_id ?? source.parentId ?? '').trim()
  const group: Group = { id, name, category: category as Category, stockCodes: codes }
  if (parentId && parentId !== id) group.parentId = parentId
  return group
}

/** Keep only valid groups: unique ids, same-category membership, and a parent
 * chain of at most two levels (a parent group must itself be a top-level group). */
function normalizeGroups(raw: unknown, stocks: Set<string>): Group[] {
  if (!Array.isArray(raw)) return []
  const candidates: Group[] = []
  const seenIds = new Set<string>()
  for (const item of raw) {
    const group = normalizeGroup(item, stocks)
    if (!group || seenIds.has(group.id)) continue
    seenIds.add(group.id)
    candidates.push(group)
  }
  const byId = new Map(candidates.map((group) => [group.id, group]))
  const result: Group[] = []
  for (const group of candidates) {
    const parentId = group.parentId
    if (!parentId) {
      result.push(group)
      continue
    }
    const parent = byId.get(parentId)
    if (!parent || parent.parentId || parent.category !== group.category) continue
    result.push(group)
  }
  return result
}

/** Keep only positions whose code is in the watchlist and whose numbers are
 * positive and finite; invalid entries are dropped instead of breaking loads. */
function normalizePositions(raw: unknown, stocks: Set<string>): Record<string, Position> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const result: Record<string, Position> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const code = normalizeCode(key)
    if (!code || !stocks.has(code)) continue
    const source = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
    if (!source) continue
    const validated = validatePosition(source.costPrice ?? source.cost_price, source.shares)
    if (validated.ok) result[code] = validated.position
  }
  return result
}

/** Clean an arbitrary parsed value into a valid State. Accepts both the
 * snake_case disk format and the camelCase in-memory shape. */
export function normalizeState(raw: unknown): State {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const pick = (snake: string, camel: string): unknown =>
    source[snake] !== undefined ? source[snake] : source[camel]

  const rawStocks = pick('stocks', 'stocks')
  const stocks = dedupe(
    (Array.isArray(rawStocks) ? rawStocks : DEFAULT_STOCKS)
      .map(normalizeCode)
      .filter(Boolean)
  )
  const stockSet = new Set(stocks)

  const normalizeSubset = (snake: string, camel: string): string[] => {
    const raw = pick(snake, camel)
    return dedupe(
      (Array.isArray(raw) ? raw : [])
        .map(normalizeCode)
        .filter((code: string) => code && stockSet.has(code))
    )
  }

  const groups = normalizeGroups(pick('groups', 'groups'), stockSet)
  const normalized: State = {
    schemaVersion: STATE_VERSION,
    stocks,
    groups,
    holdingCodes: normalizeSubset('holding_codes', 'holdingCodes'),
    watchCodes: normalizeSubset('watch_codes', 'watchCodes'),
    focusCodes: normalizeSubset('focus_codes', 'focusCodes'),
    statusBarStockCodes: normalizeSubset('status_bar_stock_codes', 'statusBarStockCodes'),
    positions: normalizePositions(source.positions, stockSet),
    // An absent list keeps the built-in indices; an explicitly empty list is
    // preserved (the user unpinned every index).
    tickerCodes: Array.isArray(source.tickerCodes)
      ? normalizeTickerCodes(source.tickerCodes).slice(0, MAX_TICKER_CODES)
      : Array.isArray(source.ticker_codes)
        ? normalizeTickerCodes(source.ticker_codes).slice(0, MAX_TICKER_CODES)
        : [...DEFAULT_TICKER_CODES],
    preferences: normalizePreferences(source.preferences),
  }

  // A-share stocks that belong to no group and carry no mark are surfaced in
  // the watch list by default (parity with the Hermes backend).
  const covered = new Set<string>()
  for (const group of groups) for (const code of group.stockCodes) covered.add(code)
  for (const code of normalized.holdingCodes) covered.add(code)
  for (const code of normalized.watchCodes) covered.add(code)
  const orphans = stocks.filter((code) => !covered.has(code) && categoryOf(code) === 'A')
  if (orphans.length > 0) {
    normalized.watchCodes = dedupe([...normalized.watchCodes, ...orphans])
  }
  return normalized
}

function validateStateDocument(value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('invalid state file')
  const source = value as Record<string, unknown>
  const validateArray = (object: Record<string, unknown>, key: string, required = false): void => {
    const field = object[key]
    if (field === undefined && !required) return
    if (!Array.isArray(field) || field.some((item) => typeof item !== 'string')) throw new Error(`invalid state field: ${key}`)
  }
  validateArray(source, 'stocks', true)
  for (const key of ['holdingCodes', 'holding_codes', 'watchCodes', 'watch_codes', 'focusCodes', 'focus_codes', 'statusBarStockCodes', 'status_bar_stock_codes', 'tickerCodes', 'ticker_codes']) {
    validateArray(source, key)
  }
  for (const key of ['positions', 'preferences']) {
    const field = source[key]
    if (field === undefined) continue
    if (typeof field !== 'object' || field === null || Array.isArray(field)) {
      throw new Error(`invalid state field: ${key}`)
    }
  }
  if (source.groups === undefined) return
  if (!Array.isArray(source.groups)) throw new Error('invalid state field: groups')
  for (const group of source.groups) {
    if (typeof group !== 'object' || group === null || Array.isArray(group)) throw new Error('invalid state group')
    const record = group as Record<string, unknown>
    if (['id', 'name', 'category'].some((key) => typeof record[key] !== 'string')) throw new Error('invalid state group')
    validateArray(record, 'stockCodes')
    validateArray(record, 'stock_codes')
    for (const key of ['parentId', 'parent_id']) {
      if (record[key] !== undefined && record[key] !== null && typeof record[key] !== 'string') throw new Error('invalid state group parent')
    }
  }
}

async function readJson(path: string, fallback: () => State): Promise<State> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    // A missing file is the documented first-use case: defaults are returned
    // and only a successful mutation creates the file.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback()
    throw new StateError(
      'state_unreadable',
      `无法读取状态文件 ${path}：${describeError(error)}。为避免覆盖数据，本次操作已取消，原文件保持不变。`,
      { cause: error }
    )
  }
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch (error) {
    throw new StateError(
      'state_invalid',
      `状态文件 ${path} 不是有效 JSON：${describeError(error)}。为避免覆盖数据，本次操作已取消，请修复或备份后删除该文件。`,
      { cause: error }
    )
  }
  try {
    validateStateDocument(value)
  } catch (error) {
    throw new StateError(
      'state_invalid',
      `状态文件 ${path} 结构无效：${describeError(error)}。为避免覆盖数据，本次操作已取消。`,
      { cause: error }
    )
  }
  return normalizeState(value)
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  try {
    await mkdir(dirname(path), { recursive: true })
    const temporary = `${path}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      await rename(temporary, path)
    } catch (error) {
      await rmQuiet(temporary)
      throw error
    }
  } catch (error) {
    throw new StateError(
      'state_write_failed',
      `无法写入状态文件 ${path}：${describeError(error)}。原文件未被替换。`,
      { cause: error }
    )
  }
}

async function rmQuiet(path: string): Promise<void> {
  try {
    await import('node:fs/promises').then(({ rm }) => rm(path, { force: true }))
  } catch {
    // Best-effort cleanup only.
  }
}

/** Resolve the state file path. The plugin runtime calls this without a
 * parameter so state lands under the configured DSH home; the parameter
 * exists for tests and direct store construction. */
export function resolveStatePath(dataPath?: string): string {
  if (dataPath) return dataPath
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'leek-fund', 'state.json')
}

export interface StateStore {
  load(): Promise<State>
  /** Run `mutator` on the loaded state and persist the result. When the
   * mutator returns a failed `MutationResult`, the state is left untouched
   * and nothing is written. */
  mutate(mutator: (state: State) => void | MutationResult): Promise<State>
  /** Absolute path of the state file. */
  readonly path: string
}

const stateQueues = new Map<string, Promise<void>>()
const STATE_LOCK_TIMEOUT_MS = 5000
const STATE_LOCK_RETRY_MS = 25

async function acquireStateLock(lock: DatabaseSync): Promise<void> {
  const deadline = Date.now() + STATE_LOCK_TIMEOUT_MS
  for (;;) {
    try {
      lock.exec('BEGIN IMMEDIATE')
      return
    } catch (error) {
      if (typeof error !== 'object' || error === null || !('errcode' in error) || error.errcode !== 5 || Date.now() >= deadline) throw error
      await delay(STATE_LOCK_RETRY_MS)
    }
  }
}

async function serializeState<T>(path: string, operation: () => Promise<T>): Promise<T> {
  let canonicalPath: string
  try {
    await mkdir(dirname(path), { recursive: true })
    canonicalPath = join(await realpath(dirname(path)), basename(path))
  } catch (error) {
    throw new StateError(
      'state_write_failed',
      `无法准备状态目录 ${dirname(path)}：${describeError(error)}。原文件未被修改。`,
      { cause: error }
    )
  }
  const previous = stateQueues.get(canonicalPath) ?? Promise.resolve()
  let release!: () => void
  const current = new Promise<void>((resolve) => { release = resolve })
  stateQueues.set(canonicalPath, current)
  await previous
  try {
    // SQLite owns an OS-backed lock which is released if a host process exits.
    // Lock contention is retried asynchronously so other requests can run.
    let lock: DatabaseSync
    try {
      lock = new DatabaseSync(`${canonicalPath}.lock`)
      await acquireStateLock(lock)
    } catch (error) {
      throw new StateError(
        'state_write_failed',
        `无法锁定状态文件 ${path}（可能正被其他进程占用）：${describeError(error)}。原文件未被修改。`,
        { cause: error }
      )
    }
    try {
      return await operation()
    } finally {
      try {
        lock.exec('ROLLBACK')
      } finally {
        lock.close()
      }
    }
  } finally {
    release()
    if (stateQueues.get(canonicalPath) === current) stateQueues.delete(canonicalPath)
  }
}

export function createStateStore(dataPath?: string): StateStore {
  const path = resolveStatePath(dataPath)
  const queueKey = resolve(path)
  return {
    path,
    async load() {
      return readJson(path, defaultState)
    },
    async mutate(mutator: (state: State) => void | MutationResult) {
      return serializeState(queueKey, async () => {
        const state = await readJson(path, defaultState)
        const outcome = mutator(state)
        if (outcome && !outcome.ok) return state
        const normalized = normalizeState(state)
        await writeJsonAtomic(path, normalized)
        return normalized
      })
    },
  }
}

/** Find the group that currently owns `code` (first match wins). */
export function groupOf(state: State, code: string): Group | undefined {
  return state.groups.find((group) => group.stockCodes.includes(code))
}

export interface MutationResult {
  ok: boolean
  error?: string
  state: State
}

export function createGroup(state: State, name: string, category: Category, parentId?: string): MutationResult {
  const trimmed = name.trim()
  if (!trimmed) return { ok: false, error: '分组名称不能为空', state }
  const parent = parentId ? state.groups.find((group) => group.id === parentId) : undefined
  if (parentId && !parent) return { ok: false, error: `父分组不存在: ${parentId}`, state }
  if (parentId && parent!.parentId) return { ok: false, error: '二级分组不能包含子分组', state }
  if (parentId && parent!.category !== category) {
    return { ok: false, error: '子分组必须与父分组同市场', state }
  }
  const siblingNames = state.groups
    .filter((group) => (group.parentId ?? '') === (parentId ?? ''))
    .map((group) => group.name)
  if (siblingNames.includes(trimmed)) {
    return { ok: false, error: `同级已存在同名分组: ${trimmed}`, state }
  }
  const id = `g${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`
  const group: Group = { id, name: trimmed, category, stockCodes: [] }
  if (parentId) group.parentId = parentId
  state.groups.push(group)
  return { ok: true, state }
}

export function renameGroup(state: State, id: string, name: string): MutationResult {
  const trimmed = name.trim()
  if (!trimmed) return { ok: false, error: '分组名称不能为空', state }
  const group = state.groups.find((item) => item.id === id)
  if (!group) return { ok: false, error: `分组不存在: ${id}`, state }
  const siblingNames = state.groups
    .filter((item) => item.id !== id && (item.parentId ?? '') === (group.parentId ?? ''))
    .map((item) => item.name)
  if (siblingNames.includes(trimmed)) {
    return { ok: false, error: `同级已存在同名分组: ${trimmed}`, state }
  }
  group.name = trimmed
  return { ok: true, state }
}

/** Delete a group and all of its second-level children; stocks are kept in the
 * watchlist and return to the ungroupped bucket. */
export function deleteGroup(state: State, id: string): MutationResult {
  const target = state.groups.find((group) => group.id === id)
  if (!target) return { ok: false, error: `分组不存在: ${id}`, state }
  state.groups = state.groups.filter((group) => {
    if (group.id === id) return false
    if (group.parentId === id) return false
    return true
  })
  return { ok: true, state }
}

/** Move `code` into `groupId`, or back to ungroupped when `groupId` is omitted.
 * The target group must exist and belong to the same market as the stock. */
export function moveStockToGroup(state: State, code: string, groupId?: string): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  if (!state.stocks.includes(normalized)) {
    return { ok: false, error: `股票不在自选列表中: ${normalized}`, state }
  }
  // Validate the target before touching any group so a rejected move leaves
  // the in-memory state unchanged as well.
  const target = groupId ? state.groups.find((group) => group.id === groupId) : undefined
  if (groupId && !target) return { ok: false, error: `分组不存在: ${groupId}`, state }
  if (target && categoryOf(normalized) !== target.category) {
    return { ok: false, error: `股票与目标分组市场不一致`, state }
  }
  for (const group of state.groups) {
    group.stockCodes = group.stockCodes.filter((item) => item !== normalized)
  }
  if (target) target.stockCodes.push(normalized)
  return { ok: true, state }
}

/** Set or clear one holding/watch/focus mark for a watchlist stock. */
export function setMark(
  state: State,
  code: string,
  mark: 'holding' | 'watch' | 'focus',
  value: boolean
): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  if (!state.stocks.includes(normalized)) {
    return { ok: false, error: `股票不在自选列表中: ${normalized}`, state }
  }
  const list = mark === 'holding' ? state.holdingCodes : mark === 'watch' ? state.watchCodes : state.focusCodes
  const index = list.indexOf(normalized)
  if (value && index < 0) list.push(normalized)
  if (!value && index >= 0) list.splice(index, 1)
  return { ok: true, state }
}

/** Add a stock to the watchlist (deduplicated); optional immediate group move. */
export function addStock(state: State, code: string, groupId?: string): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  if (!state.stocks.includes(normalized)) state.stocks.push(normalized)
  if (groupId) return moveStockToGroup(state, normalized, groupId)
  return { ok: true, state }
}

/** Remove a stock from the watchlist, its groups and all marks. */
export function removeStock(state: State, code: string): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  state.stocks = state.stocks.filter((item) => item !== normalized)
  state.holdingCodes = state.holdingCodes.filter((item) => item !== normalized)
  state.watchCodes = state.watchCodes.filter((item) => item !== normalized)
  state.focusCodes = state.focusCodes.filter((item) => item !== normalized)
  state.statusBarStockCodes = state.statusBarStockCodes.filter((item) => item !== normalized)
  if (state.positions) delete state.positions[normalized]
  for (const group of state.groups) {
    group.stockCodes = group.stockCodes.filter((item) => item !== normalized)
  }
  return { ok: true, state }
}

/** Set (or replace) one stock's holding cost & share count. */
export function setPosition(
  state: State,
  code: string,
  costPrice: unknown,
  shares: unknown
): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  if (!state.stocks.includes(normalized)) {
    return { ok: false, error: `股票不在自选列表中: ${normalized}`, state }
  }
  const validated = validatePosition(costPrice, shares)
  if (!validated.ok) return { ok: false, error: validated.error, state }
  state.positions = { ...(state.positions ?? {}), [normalized]: validated.position }
  return { ok: true, state }
}

/** Remove one stock's persisted position; a stock without one is a no-op. */
export function clearPosition(state: State, code: string): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  if (!state.stocks.includes(normalized)) {
    return { ok: false, error: `股票不在自选列表中: ${normalized}`, state }
  }
  if (state.positions && normalized in state.positions) {
    const { [normalized]: _removed, ...rest } = state.positions
    state.positions = rest
  }
  return { ok: true, state }
}

/** Merge a validated preference patch (color scheme / row density / privacy). */
export function setPreferences(state: State, patch: unknown): MutationResult {
  const source = (typeof patch === 'object' && patch !== null ? patch : {}) as Record<string, unknown>
  const next: DisplayPreferences = { ...DEFAULT_PREFERENCES, ...(state.preferences ?? {}) }
  if ('colorScheme' in source && source.colorScheme !== undefined) {
    if (source.colorScheme !== 'red-up' && source.colorScheme !== 'green-up') {
      return { ok: false, error: `无效配色方案: ${String(source.colorScheme)}`, state }
    }
    next.colorScheme = normalizeColorScheme(source.colorScheme)
  }
  if ('rowDensity' in source && source.rowDensity !== undefined) {
    if (source.rowDensity !== 'comfortable' && source.rowDensity !== 'compact') {
      return { ok: false, error: `无效行密度: ${String(source.rowDensity)}`, state }
    }
    next.rowDensity = normalizeRowDensity(source.rowDensity)
  }
  if ('privacyMode' in source && source.privacyMode !== undefined) {
    if (typeof source.privacyMode !== 'boolean') {
      return { ok: false, error: `无效隐私模式: ${String(source.privacyMode)}`, state }
    }
    next.privacyMode = source.privacyMode
  }
  state.preferences = next
  return { ok: true, state }
}

/**
 * Replace the pinned top-ticker code list. Codes are validated and
 * deduplicated; an invalid code fails the whole request so a typo cannot
 * silently drop a pinned index.
 */
export function setTickerCodes(state: State, codes: unknown): MutationResult {
  if (!Array.isArray(codes)) return { ok: false, error: 'tickerCodes 必须为代码数组', state }
  const invalid = codes.filter((code) => normalizeTickerCode(code) === '')
  if (invalid.length > 0) {
    return {
      ok: false,
      error: `包含无效的行情代码（支持 A 股 sh/sz/bj 与 b_/int_ 指数）: ${invalid.map(String).join(', ')}`,
      state,
    }
  }
  const normalized = normalizeTickerCodes(codes)
  if (normalized.length > MAX_TICKER_CODES) {
    return { ok: false, error: `最多固定 ${MAX_TICKER_CODES} 个代码`, state }
  }
  state.tickerCodes = normalized
  return { ok: true, state }
}

function moveWithin<T>(list: T[], item: T, before?: T): T[] {
  const rest = list.filter((entry) => entry !== item)
  if (before === undefined) return [...rest, item]
  const index = rest.indexOf(before)
  if (index < 0) return [...rest, item]
  rest.splice(index, 0, item)
  return rest
}

/** Ungroupped stock codes of a state, in watchlist order. */
function ungrouppedStocks(state: State): string[] {
  const grouped = new Set<string>()
  for (const group of state.groups) for (const code of group.stockCodes) grouped.add(code)
  return state.stocks.filter((code) => !grouped.has(code))
}

/**
 * Reorder a stock: within its current group, across groups (when
 * `targetGroupId` differs), or within the ungroupped bucket (no group).
 * `beforeCode` is the anchor the stock is inserted in front of (within the
 * same target scope); omit to append at the end. The stock must already be
 * in the watchlist and the target group must belong to the same market.
 */
export function reorderStock(
  state: State,
  code: string,
  targetGroupId?: string,
  beforeCode?: string
): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  if (!state.stocks.includes(normalized)) {
    return { ok: false, error: `股票不在自选列表中: ${normalized}`, state }
  }
  const before = beforeCode ? normalizeCode(beforeCode) : undefined
  // An anchor that was provided but is not a valid code must fail loudly:
  // silently appending would misreport a rejected reorder as success.
  if (beforeCode && !before) {
    return { ok: false, error: `无效的目标位置代码: ${beforeCode}`, state }
  }
  if (targetGroupId) {
    const target = state.groups.find((group) => group.id === targetGroupId)
    if (!target) return { ok: false, error: `分组不存在: ${targetGroupId}`, state }
    if (categoryOf(normalized) !== target.category) {
      return { ok: false, error: '股票与目标分组市场不一致', state }
    }
    // Validate the anchor before removing the stock from its current groups,
    // so a rejected reorder cannot leave a partially mutated state.
    if (before && !target.stockCodes.includes(before) && before !== normalized) {
      return { ok: false, error: `目标位置不在目标分组: ${before}`, state }
    }
    for (const group of state.groups) {
      group.stockCodes = group.stockCodes.filter((item) => item !== normalized)
    }
    target.stockCodes = moveWithin(target.stockCodes, normalized, before)
    return { ok: true, state }
  }
  const current = groupOf(state, normalized)
  if (current) {
    if (before && !current.stockCodes.includes(before)) {
      return { ok: false, error: `目标位置不在同一分组: ${before}`, state }
    }
    current.stockCodes = moveWithin(current.stockCodes, normalized, before)
    return { ok: true, state }
  }
  // Reorder within the ungroupped bucket: rewrite the watchlist array so
  // ungroupped stocks keep their relative order (grouped stocks' absolute
  // positions do not affect group display order).
  const ungroupped = ungrouppedStocks(state)
  if (before && !ungroupped.includes(before)) {
    return { ok: false, error: `目标位置不在未分组列表: ${before}`, state }
  }
  const reordered = moveWithin(ungroupped, normalized, before)
  const grouped = new Set<string>()
  for (const group of state.groups) for (const item of group.stockCodes) grouped.add(item)
  const head = state.stocks.filter((item) => grouped.has(item))
  state.stocks = [...head, ...reordered]
  return { ok: true, state }
}

/** Reorder a group among its siblings (same parent level). */
export function reorderGroup(state: State, id: string, beforeId?: string): MutationResult {
  const target = state.groups.find((group) => group.id === id)
  if (!target) return { ok: false, error: `分组不存在: ${id}`, state }
  const parentKey = target.parentId ?? ''
  const siblings = state.groups.filter((group) => (group.parentId ?? '') === parentKey)
  const before = beforeId ? state.groups.find((group) => group.id === beforeId) : undefined
  if (beforeId && !before) {
    return { ok: false, error: `目标分组不存在: ${beforeId}`, state }
  }
  if (before && (before.parentId ?? '') !== parentKey) {
    return { ok: false, error: '只能与同级分组排序', state }
  }
  const reordered = moveWithin(siblings, target, before)
  const reorderedIds = new Set(reordered.map((group) => group.id))
  const others = state.groups.filter((group) => !reorderedIds.has(group.id))
  state.groups = [...others, ...reordered]
  return { ok: true, state }
}

/** Reorder a holding/watch/focus mark within its own list. */
export function reorderMark(
  state: State,
  mark: 'holding' | 'watch' | 'focus',
  code: string,
  beforeCode?: string
): MutationResult {
  const normalized = normalizeCode(code)
  if (!normalized) return { ok: false, error: `无效股票代码: ${code}`, state }
  const list = mark === 'holding' ? state.holdingCodes : mark === 'watch' ? state.watchCodes : state.focusCodes
  if (!list.includes(normalized)) {
    return { ok: false, error: `股票不在${mark === 'holding' ? '持仓' : mark === 'watch' ? '关注' : '重点关注'}列表中: ${normalized}`, state }
  }
  const before = beforeCode ? normalizeCode(beforeCode) : undefined
  if (beforeCode && !before) {
    return { ok: false, error: `无效的目标位置代码: ${beforeCode}`, state }
  }
  if (before && before !== normalized && !list.includes(before)) {
    return { ok: false, error: '目标位置不在同一列表中', state }
  }
  const reordered = moveWithin(list, normalized, before)
  if (mark === 'holding') state.holdingCodes = reordered
  else if (mark === 'watch') state.watchCodes = reordered
  else state.focusCodes = reordered
  return { ok: true, state }
}
