import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  QUOTE_CACHE_TTL_MS,
  fetchQuotesWithDiagnostics,
  quoteRequestKey,
  resetQuoteCacheForTests,
  summarizeQuoteStatus,
} from '../src/quote-service.js'
import type { QuoteFetchDiagnostics } from '../src/types.js'

function sinaFields(name: string, price: string, close: string): string {
  const fields = new Array(33).fill('0')
  fields[0] = name
  fields[1] = close
  fields[2] = close
  fields[3] = price
  fields[4] = price
  fields[5] = close
  fields[6] = price
  fields[7] = price
  fields[8] = '1000'
  fields[9] = '1000000'
  fields[30] = '2026-12-09'
  fields[31] = '10:00:00'
  fields[32] = '00'
  return fields.join(',')
}

function sinaBody(entries: Array<[string, string, string, string]>): string {
  return entries.map(([code, name, price, close]) => `var hq_str_${code}="${sinaFields(name, price, close)}";\n`).join('')
}

function response(body: string, status = 200): Response {
  const bytes = new TextEncoder().encode(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer as ArrayBuffer,
  } as unknown as Response
}

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  resetQuoteCacheForTests()
})

/** Install a fetch stub; returns a mutable call counter + current handler. */
function stubFetch(handler: (url: string) => Promise<Response> | Response): { calls: number; urls: string[] } {
  const state = { calls: 0, urls: [] as string[] }
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    state.calls += 1
    state.urls.push(url)
    return handler(url)
  }) as typeof fetch
  return state
}

function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}

describe('quote request coalescing', () => {
  it('shares one upstream call for concurrent identical code sets', async () => {
    const gate = deferred()
    const calls = stubFetch(async () => {
      await gate.promise
      return response(sinaBody([['sh600000', '测试银行', '11.60', '11.40'], ['sh600001', '测试工业', '8.20', '8.10']]))
    })
    const first = fetchQuotesWithDiagnostics(['sh600000', 'sh600001'])
    const second = fetchQuotesWithDiagnostics(['sh600001', 'sh600000'])
    assert.equal(calls.calls, 1)
    gate.release()
    const [left, right] = await Promise.all([first, second])
    assert.equal(calls.calls, 1)
    assert.equal(left.quotes.length, 2)
    assert.equal(right.quotes.length, 2)
    assert.deepEqual([left.diagnostics.deduped, right.diagnostics.deduped].sort(), [false, true])
    assert.equal(left.diagnostics.status, 'ok')
    assert.equal(left.diagnostics.fromCache, false)
  })

  it('keys requests by the normalized code set, not the input order', () => {
    assert.equal(quoteRequestKey(['sh600000', 'sz000001']), quoteRequestKey(['sz000001', 'SH600000'.toLowerCase()]))
  })
})

describe('short TTL cache', () => {
  it('serves a repeated request from cache without falsifying fetchedAt', async () => {
    let now = 1_000_000
    const calls = stubFetch(() => response(sinaBody([['sh600000', '测试银行', '11.60', '11.40']])))
    const options = { ttlMs: 100, now: () => now }
    const first = await fetchQuotesWithDiagnostics(['sh600000'], options)
    now += 50
    const second = await fetchQuotesWithDiagnostics(['sh600000'], options)
    assert.equal(calls.calls, 1)
    assert.equal(first.diagnostics.fromCache, false)
    assert.equal(second.diagnostics.fromCache, true)
    assert.equal(second.diagnostics.fetchedAt, first.diagnostics.fetchedAt, 'cached response keeps the original fetch time')
    assert.equal(second.quotes[0].price, 11.6)
  })

  it('refetches after the TTL expires', async () => {
    let now = 1_000_000
    const calls = stubFetch(() => response(sinaBody([['sh600000', '测试银行', '11.60', '11.40']])))
    const options = { ttlMs: 100, now: () => now }
    await fetchQuotesWithDiagnostics(['sh600000'], options)
    now += QUOTE_CACHE_TTL_MS + 1
    const result = await fetchQuotesWithDiagnostics(['sh600000'], options)
    assert.equal(calls.calls, 2)
    assert.equal(result.diagnostics.fromCache, false)
  })
})

describe('partial and failed responses', () => {
  it('reports partial results with the missing codes', async () => {
    stubFetch(() => response(sinaBody([['sh600000', '测试银行', '11.60', '11.40']])))
    const result = await fetchQuotesWithDiagnostics(['sh600000', 'sh600002'])
    assert.equal(result.diagnostics.status, 'partial')
    assert.deepEqual(result.diagnostics.missingCodes, ['sh600002'])
    assert.equal(result.diagnostics.failureKind, 'empty')
    assert.equal(result.quotes.length, 1)
  })

  it('distinguishes a network failure from an empty upstream response', async () => {
    stubFetch(() => { throw new Error('offline') })
    const network = await fetchQuotesWithDiagnostics(['sh600000'])
    assert.equal(network.diagnostics.status, 'failed')
    assert.equal(network.diagnostics.failureKind, 'network')
    assert.match(network.diagnostics.error ?? '', /网络/)

    resetQuoteCacheForTests()
    stubFetch(() => response(''))
    const empty = await fetchQuotesWithDiagnostics(['sh600000'])
    assert.equal(empty.diagnostics.status, 'failed')
    assert.equal(empty.diagnostics.failureKind, 'empty')
    assert.deepEqual(empty.diagnostics.missingCodes, ['sh600000'])
  })

  it('treats an HTTP error as an upstream failure', async () => {
    stubFetch(() => response('server error', 500))
    const result = await fetchQuotesWithDiagnostics(['sh600000'])
    assert.equal(result.diagnostics.status, 'failed')
    assert.equal(result.diagnostics.failureKind, 'upstream')
  })

  it('recovers on the next request after a failed fetch (failures are not cached)', async () => {
    let mode: 'fail' | 'ok' = 'fail'
    const calls = stubFetch(() => mode === 'fail'
      ? response('', 503)
      : response(sinaBody([['sh600000', '测试银行', '11.60', '11.40']])))
    const failed = await fetchQuotesWithDiagnostics(['sh600000'])
    assert.equal(failed.diagnostics.status, 'failed')
    mode = 'ok'
    const recovered = await fetchQuotesWithDiagnostics(['sh600000'])
    assert.equal(calls.calls, 2)
    assert.equal(recovered.diagnostics.status, 'ok')
    assert.equal(recovered.diagnostics.failureKind, undefined)
    assert.equal(recovered.quotes[0].price, 11.6)
  })
})

describe('snapshot freshness summary', () => {
  const quote = {
    code: 'sh600000', name: '测试银行', price: 11.6, yestclose: 11.4, open: 11.5,
    high: 11.7, low: 11.3, updown: 0.2, percent: 1.75, time: '2026-10-26 09:58:00', available: true,
  }
  const diagnostics: QuoteFetchDiagnostics = {
    status: 'ok', source: 'sina', fetchedAt: '2026-10-26T01:58:30.000Z',
    fromCache: false, deduped: false, missingCodes: [],
  }

  it('labels a fresh trading-session quote as live', () => {
    const status = summarizeQuoteStatus({ quotes: [quote], diagnostics }, new Date('2026-10-26T02:00:00Z'))
    assert.equal(status.freshness, 'live')
    assert.equal(status.label, '实时')
  })

  it('does not label a closed session or stale quote as live', () => {
    const closed = summarizeQuoteStatus(
      { quotes: [{ ...quote, time: '2026-10-26 15:00:00' }], diagnostics },
      new Date('2026-10-26T07:01:00Z')
    )
    assert.equal(closed.freshness, 'market-closed')
    assert.equal(closed.label, '休市')
    const stale = summarizeQuoteStatus(
      { quotes: [{ ...quote, time: '2026-10-26 09:40:00' }], diagnostics },
      new Date('2026-10-26T02:00:00Z')
    )
    assert.equal(stale.freshness, 'stale')
    assert.notEqual(stale.label, '实时')
  })

  it('reports an empty successful request as no-data instead of a failure', () => {
    const status = summarizeQuoteStatus(
      { quotes: [], diagnostics: { ...diagnostics, status: 'ok', fetchedAt: '2026-10-26T02:00:00.000Z' } },
      new Date('2026-10-26T02:00:00Z')
    )
    assert.equal(status.freshness, 'no-data')
    assert.equal(status.label, '暂无行情')
  })

  it('reports upstream failure even when stale prices remain displayable', () => {
    const status = summarizeQuoteStatus(
      { quotes: [quote], diagnostics: { ...diagnostics, status: 'failed', failureKind: 'network', error: '网络不可用' } },
      new Date('2026-10-26T02:00:00Z')
    )
    assert.equal(status.freshness, 'upstream-failed')
    assert.equal(status.label, '行情获取失败')
    assert.equal(status.failureKind, 'network')
  })
})
