import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createAlertStore, type AlertStore } from '../src/alerts.js'
import { handleApiRequest, type ApiDeps } from '../src/api.js'
import { createStateStore } from '../src/state.js'

function mockReq(body: unknown): IncomingMessage {
  const payload = JSON.stringify(body)
  let sent = false
  return {
    method: 'POST',
    headers: { host: '127.0.0.1' },
    [Symbol.asyncIterator]: async function* () {
      if (!sent) { sent = true; yield Buffer.from(payload) }
    },
  } as unknown as IncomingMessage
}

function mockRes(): { res: ServerResponse; status: () => number; json: () => Record<string, unknown> } {
  const captured = { status: 0, body: '' }
  return {
    res: {
      writeHead(status: number) { captured.status = status },
      end(body?: string | Uint8Array) { captured.body = String(body ?? '') },
    } as unknown as ServerResponse,
    status: () => captured.status,
    json: () => JSON.parse(captured.body) as Record<string, unknown>,
  }
}

async function withDeps(fn: (deps: ApiDeps) => Promise<void>, overrides: Partial<ApiDeps> = {}): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'leek-ops-'))
  try {
    const deps: ApiDeps = {
      store: createStateStore(join(dir, 'state.json')),
      alerts: createAlertStore(join(dir, 'alerts.json')),
      timeoutMs: 1000,
      ...overrides,
    }
    await fn(deps)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function call(deps: ApiDeps, route: string, body: unknown) {
  const { res, status, json } = mockRes()
  await handleApiRequest(deps, mockReq(body), res, `/leek-fund/api/${route}`)
  return { status: status(), body: json() }
}

describe('watchlist operation feedback', () => {
  it('rejects moving a stock into a nonexistent group and keeps the previous state', () =>
    withDeps(async (deps) => {
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })
      const before = await deps.store.load()
      const result = await call(deps, 'mutate', { op: 'groupMove', args: { code: 'sh600000', groupId: 'missing' } })
      assert.equal(result.status, 200)
      assert.equal(result.body.ok, false)
      assert.equal(result.body.code, 'mutation_rejected')
      const after = await deps.store.load()
      assert.deepEqual(after.groups, before.groups)
      assert.deepEqual(after.watchCodes, before.watchCodes)
    }))

  it('treats a duplicate add as idempotent success', () =>
    withDeps(async (deps) => {
      assert.equal((await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })).body.ok, true)
      assert.equal((await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })).body.ok, true)
      const state = await deps.store.load()
      assert.equal(state.stocks.filter((code) => code === 'sh600000').length, 1)
    }))

  it('deletes linked alert rules with the stock and reports the count', () =>
    withDeps(async (deps) => {
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })
      await deps.alerts!.createRule({ code: 'sh600000', kind: 'price', direction: 'above', threshold: 12 })
      await deps.alerts!.createRule({ code: 'sh600000', kind: 'percent', direction: 'below', threshold: -2 })
      const result = await call(deps, 'mutate', { op: 'remove', args: { code: 'sh600000' } })
      assert.equal(result.body.ok, true)
      assert.deepEqual((result.body.data as Record<string, unknown>).removedRules, 2)
      assert.equal((await deps.alerts!.listRules()).length, 0)
    }))

  it('keeps the stock removal successful but surfaces an alert-cleanup warning', () =>
    withDeps(async (deps) => {
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })
      const result = await call(deps, 'mutate', { op: 'remove', args: { code: 'sh600000' } })
      assert.equal(result.body.ok, true)
      const data = result.body.data as Record<string, unknown>
      assert.match(String(data.warning), /关联提醒规则清理失败/)
      assert.ok(!(await deps.store.load()).stocks.includes('sh600000'))
    }, {
      alerts: {
        path: '/tmp/unused-alerts.json',
        listRules: async () => [],
        createRule: async () => { throw new Error('unused') },
        deleteRule: async () => false,
        deleteRulesForCode: async () => { throw new Error('alerts file is locked') },
        listEvents: async () => [],
        claimEvents: async () => [],
        record: async () => [],
      } as unknown as AlertStore,
    }))

  it('keeps the previous order when a reorder is rejected', () =>
    withDeps(async (deps) => {
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600001' } })
      await call(deps, 'mutate', { op: 'groupCreate', args: { name: '测试组', category: 'A' } })
      const group = (await deps.store.load()).groups[0]
      for (const code of ['sh600000', 'sh600001']) {
        await call(deps, 'mutate', { op: 'groupMove', args: { code, groupId: group.id } })
      }
      const before = (await deps.store.load()).groups[0].stockCodes
      const result = await call(deps, 'reorder', { kind: 'stock', args: { code: 'sh600001', targetGroupId: group.id, beforeCode: 'missing' } })
      assert.equal(result.body.ok, false)
      assert.deepEqual((await deps.store.load()).groups[0].stockCodes, before)
    }))

  it('keeps alert rules when a group (not a stock) is deleted', () =>
    withDeps(async (deps) => {
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })
      await deps.alerts!.createRule({ code: 'sh600000', kind: 'price', direction: 'above', threshold: 12 })
      await call(deps, 'mutate', { op: 'groupCreate', args: { name: '测试组', category: 'A' } })
      const group = (await deps.store.load()).groups[0]
      await call(deps, 'mutate', { op: 'groupMove', args: { code: 'sh600000', groupId: group.id } })
      assert.equal((await call(deps, 'mutate', { op: 'groupDelete', args: { id: group.id } })).body.ok, true)
      assert.equal((await deps.alerts!.listRules()).length, 1)
      assert.ok((await deps.store.load()).stocks.includes('sh600000'))
    }))
})

describe('position / preference mutations through the API', () => {
  it('sets and clears a position', () =>
    withDeps(async (deps) => {
      await call(deps, 'mutate', { op: 'add', args: { code: 'sh600000' } })
      const set = await call(deps, 'mutate', { op: 'position', args: { code: 'sh600000', costPrice: 10.5, shares: 300 } })
      assert.equal(set.body.ok, true)
      assert.deepEqual((await deps.store.load()).positions, { sh600000: { costPrice: 10.5, shares: 300 } })

      const invalid = await call(deps, 'mutate', { op: 'position', args: { code: 'sh600000', costPrice: -1, shares: 300 } })
      assert.equal(invalid.body.ok, false)
      assert.match(String(invalid.body.error), /大于 0/)

      assert.equal((await call(deps, 'mutate', { op: 'positionClear', args: { code: 'sh600000' } })).body.ok, true)
      assert.deepEqual((await deps.store.load()).positions, {})
    }))

  it('merges preferences and replaces validated ticker codes', () =>
    withDeps(async (deps) => {
      assert.equal((await call(deps, 'mutate', { op: 'preferences', args: { colorScheme: 'green-up' } })).body.ok, true)
      assert.equal((await call(deps, 'mutate', { op: 'preferences', args: { rowDensity: 'compact', privacyMode: true } })).body.ok, true)
      const state = await deps.store.load()
      assert.equal(state.preferences?.colorScheme, 'green-up')
      assert.equal(state.preferences?.rowDensity, 'compact')
      assert.equal(state.preferences?.privacyMode, true)

      assert.equal((await call(deps, 'mutate', { op: 'tickerCodes', args: { codes: ['sh000001', 'SH000001', 'b_NKY'] } })).body.ok, true)
      assert.deepEqual((await deps.store.load()).tickerCodes, ['sh000001', 'b_NKY'])
      const rejected = await call(deps, 'mutate', { op: 'tickerCodes', args: { codes: ['not-a-code'] } })
      assert.equal(rejected.body.ok, false)
    }))

  it('rejects an invalid K-line period with a 400 and a stable code', () =>
    withDeps(async (deps) => {
      const result = await call(deps, 'quoteDetail', { code: 'sh600000', period: '2m' })
      assert.equal(result.status, 400)
      assert.equal(result.body.code, 'invalid_period')
    }))
})
