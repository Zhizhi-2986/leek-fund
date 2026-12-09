import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildSnapshot, type ApiDeps } from '../src/api.js'
import { resetQuoteCacheForTests } from '../src/quote-service.js'
import { createStateStore } from '../src/state.js'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
  resetQuoteCacheForTests()
})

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

function sinaResponse(codes: string[]): Response {
  const body = codes
    .map((code) => code.startsWith('b_')
      ? `var hq_str_${code}="全球指数,39000.00,200.00,2026-12-09,10:00:00,0,0,0,38900.00,0,39050.00,38850.00";\n`
      : `var hq_str_${code}="${sinaFields('测试指数', '3400.00', '3380.00')}";\n`)
    .join('')
  const bytes = new TextEncoder().encode(body)
  return { ok: true, status: 200, arrayBuffer: async () => bytes.buffer as ArrayBuffer } as unknown as Response
}

describe('snapshot quote diagnostics', () => {
  it('exposes quote diagnostics, positions, preferences and pinned ticker codes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-snapshot-'))
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.includes('hq.sinajs.cn')) {
          const codes = decodeURIComponent(url.split('list=')[1] ?? '').split(',').filter(Boolean)
          return sinaResponse(codes)
        }
        // Speed ranking upstream is unavailable in this hermetic test.
        throw new Error('offline')
      }) as typeof fetch
      const deps: ApiDeps = { store: createStateStore(join(dir, 'state.json')), timeoutMs: 500 }
      const snapshot = await buildSnapshot(deps) as {
        quotes: unknown[]
        indexQuotes: unknown[]
        speedRanking: unknown[]
        quoteStatus: { status?: string; freshness: string; missingCodes: string[]; fetchedAt: string }
        indexQuoteStatus: { freshness: string; missingCodes: string[] }
        state: {
          positions: Record<string, unknown>
          tickerCodes: string[]
          preferences: { colorScheme: string; rowDensity: string; privacyMode: boolean }
        }
      }
      assert.equal(snapshot.quoteStatus.missingCodes.length, 0)
      assert.equal(snapshot.indexQuoteStatus.missingCodes.length, 0)
      assert.equal(snapshot.quotes.length, 4)
      assert.equal(snapshot.indexQuotes.length, 5)
      assert.ok(snapshot.quoteStatus.fetchedAt)
      assert.deepEqual(snapshot.state.positions, {})
      assert.deepEqual(snapshot.state.tickerCodes, ['sh000001', 'sz399006', 'sh000688', 'b_NKY', 'b_KOSPI'])
      assert.deepEqual(snapshot.state.preferences, { colorScheme: 'red-up', rowDensity: 'comfortable', privacyMode: false })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
