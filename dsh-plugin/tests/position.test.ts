import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PRIVACY_MASK,
  calcPositionMetrics,
  formatMoney,
  formatPosition,
  formatSignedMoney,
  formatSignedPercent,
  validatePosition,
} from '../src/position.js'
import { addStock, createStateStore, normalizeState, removeStock, setPosition } from '../src/state.js'

describe('position validation', () => {
  it('accepts positive finite numbers', () => {
    assert.deepEqual(validatePosition(10.25, 200), { ok: true, position: { costPrice: 10.25, shares: 200 } })
    assert.deepEqual(validatePosition('12.5', '100'), { ok: true, position: { costPrice: 12.5, shares: 100 } })
  })

  it('rejects zero, negative, non-finite and non-numeric values', () => {
    for (const [cost, shares] of [[0, 100], [-1, 100], [10, 0], [10, -5], [NaN, 10], [10, Infinity], ['abc', 10], [10, 'abc'], [undefined, 10], [10, undefined]]) {
      const result = validatePosition(cost, shares)
      assert.equal(result.ok, false, `${String(cost)}/${String(shares)}`)
      if (!result.ok) assert.match(result.error, /大于 0/)
    }
  })
})

describe('P&L math', () => {
  it('computes market value and a positive floating P&L', () => {
    const metrics = calcPositionMetrics({ costPrice: 10, shares: 200 }, 12)
    assert.ok(metrics)
    assert.equal(metrics.cost, 2000)
    assert.equal(metrics.marketValue, 2400)
    assert.equal(metrics.floatingPnl, 400)
    assert.equal(metrics.floatingPnlPercent, 20)
  })

  it('computes a negative floating P&L', () => {
    const metrics = calcPositionMetrics({ costPrice: 10, shares: 200 }, 9.5)
    assert.ok(metrics)
    assert.equal(metrics.floatingPnl, -100)
    assert.equal(metrics.floatingPnlPercent, -5)
    assert.equal(formatSignedMoney(metrics.floatingPnl), '-100.00 元')
    assert.equal(formatSignedPercent(metrics.floatingPnlPercent), '-5.00%')
  })

  it('rounds formatted money/percent to two decimals without exposing float noise', () => {
    const metrics = calcPositionMetrics({ costPrice: 3.333, shares: 3 }, 3.1)
    assert.ok(metrics)
    assert.equal(formatMoney(metrics.marketValue), '9.30 元')
    assert.equal(formatSignedMoney(metrics.floatingPnl), '-0.70 元')
    // The raw ratio is -6.990…%, honestly rounded to two decimals.
    assert.equal(formatSignedPercent(metrics.floatingPnlPercent), '-6.99%')
  })

  it('returns null for a missing position or an invalid price', () => {
    assert.equal(calcPositionMetrics(undefined, 10), null)
    assert.equal(calcPositionMetrics({ costPrice: 0, shares: 10 }, 10), null)
    assert.equal(calcPositionMetrics({ costPrice: 10, shares: 10 }, 0), null)
    assert.equal(calcPositionMetrics({ costPrice: 10, shares: 10 }, NaN), null)
  })
})

describe('privacy formatting', () => {
  const metrics = calcPositionMetrics({ costPrice: 1.1269, shares: 1000 }, 1.3)

  it('uses the ETF three-decimal rule for the cost price', () => {
    assert.ok(metrics)
    const formatted = formatPosition(metrics, 'sh512100', '券商ETF', false)
    assert.ok(formatted)
    assert.equal(formatted.costPrice, '1.126')
    assert.equal(formatted.marketValue, '1,300.00 元')
    assert.equal(formatted.shares, '1,000')
  })

  it('masks every account-specific amount and percentage in privacy mode', () => {
    const formatted = formatPosition(metrics, 'sh512100', '券商ETF', true)
    assert.ok(formatted)
    for (const value of [formatted.cost, formatted.marketValue, formatted.floatingPnl, formatted.floatingPnlPercent, formatted.shares]) {
      assert.equal(value, PRIVACY_MASK)
    }
    // Public price precision is unrelated to privacy mode.
    assert.equal(formatted.costPrice, '1.126')
  })

  it('never prints NaN for missing values', () => {
    assert.equal(formatSignedPercent(null), '--')
    assert.equal(formatMoney(NaN), '--')
  })
})

describe('position persistence', () => {
  let dir: string | undefined
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('normalizes persisted positions on load and drops invalid entries', () => {
    const state = normalizeState({
      stocks: ['sh600000', 'sz000001'],
      positions: {
        sh600000: { costPrice: 10, shares: 100 },
        sz000001: { costPrice: 0, shares: 100 },
        sh600001: { costPrice: 10, shares: 100 },
      },
    })
    assert.deepEqual(state.positions, { sh600000: { costPrice: 10, shares: 100 } })
  })

  it('round-trips through the state store and is cleaned up on stock removal', async () => {
    dir = await mkdtemp(join(tmpdir(), 'leek-position-'))
    const store = createStateStore(join(dir, 'state.json'))
    await store.mutate((state) => addStock(state, 'sh600000'))
    await store.mutate((state) => setPosition(state, 'sh600000', 10.5, 300))
    const loaded = await createStateStore(join(dir, 'state.json')).load()
    assert.deepEqual(loaded.positions, { sh600000: { costPrice: 10.5, shares: 300 } })

    await store.mutate((state) => removeStock(state, 'sh600000'))
    assert.deepEqual((await store.load()).positions, {})
  })

  it('rejects setting a position for a stock outside the watchlist', () => {
    const state = normalizeState({ stocks: ['sh600000'] })
    const result = setPosition(state, 'sz000001', 10, 100)
    assert.equal(result.ok, false)
  })
})
