import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseEastmoneySectorsResult, parseSinaResponse, parseTencentSpeedRankingResult } from '../src/quote.js'
import {
  parseEastmoneyKlinePayload,
  parseTencentFqklinePayload,
  parseTencentKlinePayload,
} from '../src/detail.js'

interface Fixtures {
  sina: Record<string, unknown>
  tencentSpeedRanking: Record<string, unknown>
  eastmoneySectors: Record<string, unknown>
  tencentM5: Record<string, unknown>
  tencentDaily: Record<string, unknown>
  eastmoneyKline: Record<string, unknown>
}

const fixtures = JSON.parse(
  readFileSync(new URL('./fixtures/quote-sources.json', import.meta.url), 'utf8')
) as Fixtures

function assertFiniteQuoteFields(values: number[]): void {
  for (const value of values) assert.ok(Number.isFinite(value), `expected a finite number, got ${String(value)}`)
}

describe('Sina quote fixture', () => {
  it('parses a normal response without NaN', () => {
    const parsed = parseSinaResponse(fixtures.sina.normal)
    assert.equal(parsed.kind, 'ok')
    const quote = parsed.data.get('sh600000')
    assert.ok(quote)
    assert.equal(quote.name, '测试银行')
    assert.equal(quote.price, 11.6)
    assert.equal(quote.yestclose, 11.4)
    assert.equal(quote.time, '2026-12-09 10:00:00')
    assertFiniteQuoteFields([quote.price, quote.yestclose, quote.open, quote.high, quote.low, quote.updown, quote.percent])
  })

  it('distinguishes no data (all-zero fields) from a format change', () => {
    const noData = parseSinaResponse(fixtures.sina.missing_field)
    assert.equal(noData.kind, 'no-data')
    assert.equal(noData.data.size, 0)
    const formatChange = parseSinaResponse(fixtures.sina.format_change)
    assert.equal(formatChange.kind, 'parse-failure')
    const errorPayload = parseSinaResponse(fixtures.sina.error_payload)
    assert.equal(errorPayload.kind, 'parse-failure')
    assert.equal(parseSinaResponse(fixtures.sina.empty_body).kind, 'no-data')
  })
})

describe('Tencent speed-ranking fixture', () => {
  it('parses and sorts the normal ranking', () => {
    const parsed = parseTencentSpeedRankingResult(fixtures.tencentSpeedRanking.normal, 10)
    assert.equal(parsed.kind, 'ok')
    assert.deepEqual(parsed.data.map((item) => item.code), ['sz000001', 'bj830799', 'sh600000'])
    for (const item of parsed.data) {
      assertFiniteQuoteFields([item.price, item.percent, item.speed, item.yestclose])
    }
  })

  it('separates empty data, missing fields and format changes', () => {
    assert.equal(parseTencentSpeedRankingResult(fixtures.tencentSpeedRanking.empty).kind, 'no-data')
    assert.equal(parseTencentSpeedRankingResult(fixtures.tencentSpeedRanking.missing_field).kind, 'no-data')
    assert.equal(parseTencentSpeedRankingResult(fixtures.tencentSpeedRanking.format_change).kind, 'parse-failure')
    assert.equal(parseTencentSpeedRankingResult(fixtures.tencentSpeedRanking.error_payload).kind, 'parse-failure')
  })
})

describe('Eastmoney sector fixture', () => {
  it('parses the normal industry hierarchy', () => {
    const parsed = parseEastmoneySectorsResult(fixtures.eastmoneySectors.normal)
    assert.equal(parsed.kind, 'ok')
    assert.equal(parsed.data.get('600152.SH'), '电池')
  })

  it('separates empty data, missing fields and format changes', () => {
    assert.equal(parseEastmoneySectorsResult(fixtures.eastmoneySectors.empty).kind, 'no-data')
    assert.equal(parseEastmoneySectorsResult(fixtures.eastmoneySectors.missing_field).kind, 'no-data')
    assert.equal(parseEastmoneySectorsResult(fixtures.eastmoneySectors.format_change).kind, 'parse-failure')
    assert.equal(parseEastmoneySectorsResult(fixtures.eastmoneySectors.error_payload).kind, 'parse-failure')
  })
})

describe('Tencent intraday K-line (detail) fixture', () => {
  it('parses metadata and bars with finite values', () => {
    const parsed = parseTencentKlinePayload('sh600000', fixtures.tencentM5.normal, 'm5')
    assert.equal(parsed.kind, 'ok')
    assert.equal(parsed.data.name, '测试银行')
    assert.equal(parsed.data.yestclose, 11.4)
    assert.equal(parsed.data.volume, 5000)
    assert.equal(parsed.data.amount, 1e7) // 1000 万元
    assert.equal(parsed.data.bars.length, 2)
    assert.deepEqual(parsed.data.bars.map((bar) => bar.time), ['10:00', '10:05'])
    for (const bar of parsed.data.bars) {
      assertFiniteQuoteFields([bar.open, bar.close, bar.high, bar.low, bar.volume])
    }
  })

  it('separates empty data, missing fields, malformed rows and format changes', () => {
    assert.equal(parseTencentKlinePayload('sh600000', fixtures.tencentM5.empty, 'm5').kind, 'no-data')
    assert.equal(parseTencentKlinePayload('sh600000', fixtures.tencentM5.missing_field, 'm5').kind, 'no-data')
    assert.equal(parseTencentKlinePayload('sh600000', fixtures.tencentM5.malformed_rows, 'm5').kind, 'parse-failure')
    assert.equal(parseTencentKlinePayload('sh600000', fixtures.tencentM5.format_change, 'm5').kind, 'parse-failure')
    assert.equal(parseTencentKlinePayload('sh600000', fixtures.tencentM5.error_payload, 'm5').kind, 'parse-failure')
  })
})

describe('Tencent daily/weekly K-line fixture', () => {
  it('parses front-adjusted daily rows without NaN', () => {
    const parsed = parseTencentFqklinePayload('sh600000', fixtures.tencentDaily.normal, 'day')
    assert.equal(parsed.kind, 'ok')
    assert.equal(parsed.data.length, 2)
    assert.equal(parsed.data[1].date, '2026-12-09')
    assert.equal(parsed.data[1].time, '15:00')
    for (const bar of parsed.data) assertFiniteQuoteFields([bar.open, bar.close, bar.high, bar.low, bar.volume])
  })

  it('separates empty data, missing fields and format changes', () => {
    assert.equal(parseTencentFqklinePayload('sh600000', fixtures.tencentDaily.empty, 'day').kind, 'no-data')
    assert.equal(parseTencentFqklinePayload('sh600000', fixtures.tencentDaily.missing_field, 'day').kind, 'parse-failure')
    assert.equal(parseTencentFqklinePayload('sh600000', fixtures.tencentDaily.format_change, 'day').kind, 'parse-failure')
    assert.equal(parseTencentFqklinePayload('sh600000', fixtures.tencentDaily.error_payload, 'day').kind, 'parse-failure')
  })
})

describe('Eastmoney K-line fixture', () => {
  it('parses intraday lines and their turnover', () => {
    const parsed = parseEastmoneyKlinePayload(fixtures.eastmoneyKline.normal, '5m')
    assert.equal(parsed.kind, 'ok')
    assert.equal(parsed.data.length, 2)
    assert.equal(parsed.data[0].amount, 1_380_000)
    for (const bar of parsed.data) assertFiniteQuoteFields([bar.open, bar.close, bar.high, bar.low, bar.volume, bar.amount ?? 0])
  })

  it('parses daily lines with date-only timestamps', () => {
    const parsed = parseEastmoneyKlinePayload(fixtures.eastmoneyKline.daily, 'day')
    assert.equal(parsed.kind, 'ok')
    assert.equal(parsed.data[0].date, '2026-12-08')
    assert.equal(parsed.data[0].time, '15:00')
  })

  it('separates empty data, malformed lines and format changes', () => {
    assert.equal(parseEastmoneyKlinePayload(fixtures.eastmoneyKline.empty, '5m').kind, 'no-data')
    assert.equal(parseEastmoneyKlinePayload(fixtures.eastmoneyKline.missing_field, '5m').kind, 'parse-failure')
    assert.equal(parseEastmoneyKlinePayload(fixtures.eastmoneyKline.format_change, '5m').kind, 'parse-failure')
    assert.equal(parseEastmoneyKlinePayload(fixtures.eastmoneyKline.error_payload, '5m').kind, 'parse-failure')
  })
})
