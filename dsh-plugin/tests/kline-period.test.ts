import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_KLINE_PERIOD,
  KLINE_PERIODS,
  isIntradayPeriod,
  klinePeriodLabel,
  normalizeKlinePeriod,
} from '../src/kline-period.js'
import { calcIntradayAverage } from '../src/kline-math.js'
import { fetchStockDetail } from '../src/detail.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

function jsonResponse(data: unknown, status = 200): Response {
  const bytes = new TextEncoder().encode(JSON.stringify(data))
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer as ArrayBuffer,
  } as unknown as Response
}

function qtMetadata(volume = '5000', amountWan = '1000'): string[] {
  const qt = new Array(50).fill('0')
  qt[1] = '测试银行'
  qt[4] = '11.40'
  qt[5] = '11.50'
  qt[36] = volume
  qt[37] = amountWan
  qt[38] = '1.23'
  qt[44] = '100'
  qt[47] = '12.54'
  qt[48] = '10.26'
  qt[49] = '1.50'
  return qt
}

function dailyPayload(): unknown {
  return {
    code: 0,
    data: {
      sh600000: {
        qfqday: [
          ['2026-12-08', '11.20', '11.40', '11.45', '11.10', '123456'],
          ['2026-12-09', '11.50', '11.60', '11.70', '11.30', '234567'],
        ],
      },
    },
  }
}

function stub(handler: (url: string) => unknown): { calls: string[] } {
  const state = { calls: [] as string[] }
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    state.calls.push(url)
    const data = handler(url)
    if (data === undefined) throw new Error(`unexpected fetch: ${url}`)
    if (data instanceof Error) throw data
    return jsonResponse(data)
  }) as typeof fetch
  return state
}

describe('period normalization', () => {
  it('accepts documented periods and common aliases', () => {
    assert.equal(normalizeKlinePeriod('5m'), '5m')
    assert.equal(normalizeKlinePeriod('15'), '15m')
    assert.equal(normalizeKlinePeriod('30MIN'), '30m')
    assert.equal(normalizeKlinePeriod('60m'), '60m')
    assert.equal(normalizeKlinePeriod('1h'), '60m')
    assert.equal(normalizeKlinePeriod('day'), 'day')
    assert.equal(normalizeKlinePeriod('weekly'), 'week')
    assert.equal(normalizeKlinePeriod('1M'), undefined)
    assert.equal(normalizeKlinePeriod(15), undefined)
    assert.equal(normalizeKlinePeriod(undefined), undefined)
  })

  it('exposes labels and keeps 5m as the default', () => {
    assert.equal(DEFAULT_KLINE_PERIOD, '5m')
    assert.deepEqual(KLINE_PERIODS, ['5m', '15m', '30m', '60m', 'day', 'week'])
    assert.equal(klinePeriodLabel('5m'), '5分钟')
    assert.equal(klinePeriodLabel('week'), '周K')
    assert.equal(isIntradayPeriod('60m'), true)
    assert.equal(isIntradayPeriod('day'), false)
  })
})

describe('intraday average price', () => {
  it('computes cumulative turnover / cumulative volume', () => {
    const value = calcIntradayAverage([
      { amount: 1_380_000, volume: 1200 },
      { amount: 926_400, volume: 800 },
    ])
    assert.ok(value !== null)
    assert.ok(Math.abs(value - 11.532) < 1e-9)
  })

  it('returns null when turnover is missing (never fakes a value)', () => {
    assert.equal(calcIntradayAverage([{ volume: 1200 }]), null)
    assert.equal(calcIntradayAverage([{ amount: 1_380_000, volume: 1200 }, { volume: 800 }]), null)
  })

  it('returns null for empty or degenerate volume/amount', () => {
    assert.equal(calcIntradayAverage([]), null)
    assert.equal(calcIntradayAverage([{ amount: 100, volume: 0 }]), null)
    assert.equal(calcIntradayAverage([{ amount: 0, volume: 100 }]), null)
    assert.equal(calcIntradayAverage([{ amount: NaN, volume: 100 }]), null)
  })
})

describe('fetchStockDetail periods (network mocked)', () => {
  it('requests m15 bars for the 15-minute period and keeps 5m empty', async () => {
    const calls = stub((url) => {
      if (url.includes('mkline')) {
        assert.match(url, /,m15,/)
        return {
          code: 0,
          data: {
            sh600000: {
              qt: { sh600000: qtMetadata() },
              m15: [
                ['202612091015', '11.50', '11.60', '11.70', '11.45', '1200'],
                ['202612091030', '11.60', '11.58', '11.65', '11.52', '800'],
              ],
            },
          },
        }
      }
      if (url.includes('fqkline')) return dailyPayload()
      return undefined
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500, { period: '15m' })
    assert.equal(detail.period, '15m')
    assert.equal(detail.kline.length, 2)
    assert.deepEqual(detail.kline.map((bar) => bar.time), ['10:15', '10:30'])
    assert.deepEqual(detail.kline5, [])
    assert.equal(detail.ma.ma5, null) // only two bars, honestly null
    assert.ok(calls.calls.some((url) => url.includes('m15')))
  })

  it('uses the daily fqkline series for the day period', async () => {
    const calls = stub((url) => {
      if (url.includes('fqkline')) {
        assert.match(url, /,day,/)
        return {
          code: 0,
          data: {
            sh600000: {
              qfqday: [
                ['2026-12-01', '10.00', '10.20', '10.30', '9.90', '1000'],
                ['2026-12-08', '11.20', '11.40', '11.45', '11.10', '1200'],
                ['2026-12-09', '11.50', '11.60', '11.70', '11.30', '1300'],
              ],
            },
          },
        }
      }
      if (url.includes('qt.gtimg.cn')) return undefined
      return undefined
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500, { period: 'day' })
    assert.equal(detail.period, 'day')
    assert.equal(detail.kline.length, 3)
    assert.equal(detail.kline[0].date, '2026-12-01')
    assert.equal(detail.kline[0].time, '15:00')
    // Today's intraday high/low and average do not come from daily bars.
    assert.equal(detail.intradayAverageAvailable, false)
    assert.match(detail.intradayAverageNote ?? '', /日\/周/)
    assert.ok(calls.calls.some((url) => url.includes(',day,')))
  })

  it('uses the weekly fqkline series for the week period', async () => {
    stub((url) => {
      if (url.includes('fqkline')) {
        if (url.includes(',week,')) {
          return {
            code: 0,
            data: {
              sh600000: {
                qfqweek: [
                  ['2026-12-04', '10.00', '10.20', '10.30', '9.90', '5000'],
                  ['2026-12-11', '10.20', '10.40', '10.50', '10.10', '6000'],
                ],
              },
            },
          }
        }
        return dailyPayload()
      }
      return undefined
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500, { period: 'week' })
    assert.equal(detail.period, 'week')
    assert.equal(detail.kline.length, 2)
    assert.equal(detail.kline[0].date, '2026-12-04')
  })

  it('falls back to Eastmoney bars and computes the average from their turnover', async () => {
    stub((url) => {
      if (url.includes('mkline')) return { code: 0, data: {} }
      if (url.includes('fqkline')) return dailyPayload()
      if (url.includes('eastmoney')) {
        assert.match(url, /klt=5/)
        return {
          data: {
            klines: [
              '2026-12-09 10:00,11.50,11.60,11.70,11.45,1200,1380000.00',
              '2026-12-09 10:05,11.60,11.58,11.65,11.52,800,926400.00',
            ],
          },
        }
      }
      return undefined // qt.gtimg.cn metadata is optional; the tool catches it
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500)
    assert.equal(detail.period, '5m')
    assert.equal(detail.kline.length, 2)
    assert.equal(detail.intradayAverageAvailable, true)
    assert.equal(detail.intradayAverageSource, 'bars')
    assert.ok(detail.intradayAverage !== null && Math.abs(detail.intradayAverage - 11.532) < 1e-9)
  })

  it('falls back to the same-day snapshot totals when bars lack turnover', async () => {
    stub((url) => {
      if (url.includes('mkline')) {
        return {
          code: 0,
          data: {
            sh600000: {
              // qt: 5000 手 / 1000 万元 → 10,000,000 元 / 500,000 股 = 20 元.
              qt: { sh600000: qtMetadata('5000', '1000') },
              m5: [['202612091000', '11.50', '11.60', '11.70', '11.45', '1200']],
            },
          },
        }
      }
      if (url.includes('fqkline')) return dailyPayload()
      return undefined
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500)
    assert.equal(detail.intradayAverageAvailable, true)
    assert.equal(detail.intradayAverageSource, 'snapshot')
    assert.equal(detail.intradayAverage, 20)
  })

  it('reports the average as unavailable when neither bars nor snapshot carry turnover', async () => {
    stub((url) => {
      if (url.includes('mkline')) {
        return {
          code: 0,
          data: {
            sh600000: {
              qt: { sh600000: qtMetadata('0', '0') },
              m5: [['202612091000', '11.50', '11.60', '11.70', '11.45', '1200']],
            },
          },
        }
      }
      if (url.includes('fqkline')) return dailyPayload()
      return undefined
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500)
    assert.equal(detail.intradayAverage, null)
    assert.equal(detail.intradayAverageAvailable, false)
    assert.equal(detail.intradayAverageSource, null)
    assert.match(detail.intradayAverageNote ?? '', /成交额/)
  })

  it('falls back to 5m for an unknown period instead of failing', async () => {
    stub((url) => {
      if (url.includes('mkline')) {
        assert.match(url, /,m5,/)
        return {
          code: 0,
          data: { sh600000: { qt: { sh600000: qtMetadata() }, m5: [['202612091000', '11.50', '11.60', '11.70', '11.45', '1200']] } },
        }
      }
      if (url.includes('fqkline')) return dailyPayload()
      return undefined
    })
    const detail = await fetchStockDetail('sh600000', undefined, 500, { period: '2m' })
    assert.equal(detail.period, '5m')
    assert.equal(detail.kline.length, 1)
  })
})
