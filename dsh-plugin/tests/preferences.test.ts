import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PREFERENCES,
  DEFAULT_TICKER_CODES,
  chartColors,
  colorSchemeClass,
  normalizePreferences,
  normalizeTickerCode,
  normalizeTickerCodes,
  rowDensityClass,
} from '../src/preferences.js'
import { normalizeState, setPreferences, setTickerCodes } from '../src/state.js'

describe('preference normalization', () => {
  it('defaults to red-up / comfortable / privacy off', () => {
    assert.deepEqual(normalizePreferences(undefined), DEFAULT_PREFERENCES)
    assert.deepEqual(normalizePreferences({ colorScheme: 'purple', rowDensity: 'huge', privacyMode: 'yes' }), DEFAULT_PREFERENCES)
  })

  it('keeps valid explicit values', () => {
    assert.deepEqual(normalizePreferences({ colorScheme: 'green-up', rowDensity: 'compact', privacyMode: true }), {
      colorScheme: 'green-up',
      rowDensity: 'compact',
      privacyMode: true,
    })
  })

  it('maps schemes to CSS classes and chart colors', () => {
    assert.equal(colorSchemeClass('red-up'), 'redUp')
    assert.equal(colorSchemeClass('green-up'), 'greenUp')
    assert.equal(rowDensityClass('comfortable'), 'densityComfortable')
    assert.equal(rowDensityClass('compact'), 'densityCompact')
    assert.deepEqual(chartColors('red-up'), { up: '#d05d58', down: '#4e9a72' })
    assert.deepEqual(chartColors('green-up'), { up: '#4e9a72', down: '#d05d58' })
  })
})

describe('ticker code validation and dedup', () => {
  it('normalizes A-share codes, preserves global indices and drops invalid input', () => {
    assert.equal(normalizeTickerCode('SH600000'), 'sh600000')
    assert.equal(normalizeTickerCode('b_NKY'), 'b_NKY')
    assert.equal(normalizeTickerCode('b$NKY'), 'b_NKY')
    assert.equal(normalizeTickerCode('int_dji'), 'int_dji')
    assert.equal(normalizeTickerCode('hk00700'), '')
    assert.equal(normalizeTickerCode('600000'), '')
    assert.equal(normalizeTickerCode(''), '')
  })

  it('deduplicates while preserving order', () => {
    assert.deepEqual(normalizeTickerCodes(['sh000001', 'SH000001', 'b_NKY', 'b_NKY', 'bad']), ['sh000001', 'b_NKY'])
    assert.deepEqual(normalizeTickerCodes('not-an-array'), [])
  })

  it('uses the default index list when the state file has none', () => {
    const state = normalizeState({ stocks: ['sh600000'] })
    assert.deepEqual(state.tickerCodes, DEFAULT_TICKER_CODES)
    assert.deepEqual(state.preferences, DEFAULT_PREFERENCES)
  })

  it('preserves an explicitly empty pinned list', () => {
    const state = normalizeState({ stocks: ['sh600000'], tickerCodes: [] })
    assert.deepEqual(state.tickerCodes, [])
  })
})

describe('preference and ticker mutations', () => {
  it('merges a valid preference patch and rejects invalid values', () => {
    const state = normalizeState({ stocks: ['sh600000'] })
    assert.equal(setPreferences(state, { colorScheme: 'green-up' }).ok, true)
    assert.equal(state.preferences?.colorScheme, 'green-up')
    assert.equal(state.preferences?.rowDensity, 'comfortable')
    assert.equal(setPreferences(state, { rowDensity: 'compact', privacyMode: true }).ok, true)
    assert.equal(state.preferences?.rowDensity, 'compact')
    assert.equal(state.preferences?.privacyMode, true)
    assert.equal(setPreferences(state, { colorScheme: 'blue' }).ok, false)
    assert.equal(setPreferences(state, { rowDensity: 'tiny' }).ok, false)
    assert.equal(setPreferences(state, { privacyMode: 'yes' }).ok, false)
  })

  it('validates, dedupes and bounds the pinned ticker list', () => {
    const state = normalizeState({ stocks: ['sh600000'] })
    assert.equal(setTickerCodes(state, ['sh000001', 'SH000001', 'b_NKY']).ok, true)
    assert.deepEqual(state.tickerCodes, ['sh000001', 'b_NKY'])
    const rejected = setTickerCodes(state, ['sh000001', 'nope'])
    assert.equal(rejected.ok, false)
    assert.match(String(rejected.error), /nope/)
    assert.deepEqual(state.tickerCodes, ['sh000001', 'b_NKY'])
    assert.equal(setTickerCodes(state, []).ok, true)
    assert.deepEqual(state.tickerCodes, [])
  })
})
