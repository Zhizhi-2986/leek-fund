import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createAlertStore,
  startAlertMonitor,
  type AlertMonitorHandle,
  type AlertStore,
} from '../src/alerts.js'
import { handleApiRequest, type ApiDeps } from '../src/api.js'
import { createStateStore } from '../src/state.js'
import type { Quote } from '../src/types.js'

const NOW = new Date('2026-10-26T02:35:00Z') // Monday 10:35 Asia/Shanghai
const quote = (time: string, price = 12): Quote => ({
  code: 'sh600000', name: '测试银行', price, percent: 2, time, available: true,
  yestclose: 11, open: 11, high: 12, low: 11, updown: 1,
})

async function withStore(fn: (store: AlertStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'leek-alert-status-'))
  try {
    await fn(createAlertStore(join(dir, 'alerts.json')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function waitFor(
  handle: AlertMonitorHandle,
  predicate: (status: ReturnType<AlertMonitorHandle['getStatus']>) => boolean
): Promise<ReturnType<AlertMonitorHandle['getStatus']>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const status = handle.getStatus()
    if (predicate(status)) return status
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`monitor status did not settle: ${JSON.stringify(handle.getStatus())}`)
}

function start(
  store: AlertStore,
  fetcher: (codes: string[], timeoutMs?: number, signal?: AbortSignal) => Promise<Map<string, Quote>>,
  errors: unknown[] = [],
  clock: () => Date = () => NOW
): AlertMonitorHandle {
  return startAlertMonitor(store, 1000, (error) => errors.push(error), 60_000, fetcher, clock)
}

describe('alert monitor status', () => {
  it('reports market-closed without claiming a rule check', () =>
    withStore(async (store) => {
      const closed = new Date('2026-10-24T02:00:00Z') // Saturday
      const handle = start(store, async () => new Map(), [], () => closed)
      try {
        const status = handle.getStatus()
        assert.equal(status.running, true)
        assert.equal(status.reason, 'market-closed')
        assert.equal(status.marketOpen, false)
        assert.equal(status.reasonLabel, '非交易时段，未检查行情')
        assert.ok(status.lastCheckAt)
      } finally {
        handle()
        assert.equal(handle.getStatus().running, false)
      }
    }))

  it('reports no-rules when the monitor is running but nothing is enabled', () =>
    withStore(async (store) => {
      const handle = start(store, async () => new Map())
      try {
        const status = await waitFor(handle, (s) => s.reason === 'no-rules')
        assert.equal(status.marketOpen, true)
        assert.equal(status.ruleCount, 0)
        assert.equal(status.reasonLabel, '暂无启用的提醒规则')
      } finally {
        handle()
      }
    }))

  it('distinguishes a stale quote from an eligible not-triggered check', () =>
    withStore(async (store) => {
      await store.createRule({ code: 'sh600000', kind: 'price', direction: 'above', threshold: 11 })
      const stale = start(store, async () => new Map([['sh600000', quote('2026-10-26 10:29:59')]]))
      try {
        const status = await waitFor(stale, (s) => s.reason === 'stale-quote')
        assert.deepEqual(status.staleCodes, ['sh600000'])
        assert.equal(status.triggered, 0)
        assert.equal(status.reasonLabel, '行情缺失或过期，未触发提醒')
      } finally {
        stale()
      }

      const fresh = start(store, async () => new Map([['sh600000', quote('2026-10-26 10:35:00', 10)]]))
      try {
        const status = await waitFor(fresh, (s) => s.reason === 'not-triggered')
        assert.equal(status.triggered, 0)
        assert.equal(status.marketOpen, true)
        assert.equal(status.reasonLabel, '已检查，未达到触发条件')
      } finally {
        fresh()
      }
    }))

  it('reports a source failure with the error and no fake trigger', () =>
    withStore(async (store) => {
      await store.createRule({ code: 'sh600000', kind: 'price', direction: 'above', threshold: 11 })
      const errors: unknown[] = []
      const handle = start(store, async () => { throw new Error('upstream offline') }, errors)
      try {
        const status = await waitFor(handle, (s) => s.reason === 'source-failure')
        assert.match(status.lastError ?? '', /upstream offline/)
        assert.deepEqual(status.missingCodes, ['sh600000'])
        assert.equal(status.triggered, 0)
        assert.equal(errors.length, 1)
      } finally {
        handle()
      }
    }))

  it('treats an empty quote map as a source failure', () =>
    withStore(async (store) => {
      await store.createRule({ code: 'sh600000', kind: 'price', direction: 'above', threshold: 11 })
      const handle = start(store, async () => new Map())
      try {
        const status = await waitFor(handle, (s) => s.reason === 'source-failure')
        assert.match(status.lastError ?? '', /未返回/)
      } finally {
        handle()
      }
    }))

  it('records and reports a triggered rule', () =>
    withStore(async (store) => {
      await store.createRule({ code: 'sh600000', kind: 'price', direction: 'above', threshold: 11 })
      const handle = start(store, async () => new Map([['sh600000', quote('2026-10-26 10:35:00')]]))
      try {
        const status = await waitFor(handle, (s) => s.reason === 'triggered')
        assert.equal(status.triggered, 1)
        assert.equal(status.reasonLabel, '已检查，有规则触发')
        assert.equal((await store.listEvents()).length, 1)
      } finally {
        handle()
      }
    }))
})

describe('alertStatus API', () => {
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

  it('exposes the live monitor status through the host API', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-alert-api-'))
    try {
      const deps: ApiDeps = {
        store: createStateStore(join(dir, 'state.json')),
        alerts: createAlertStore(join(dir, 'alerts.json')),
        timeoutMs: 1000,
        monitor: {
          getStatus: () => ({
            running: true,
            lastCheckAt: NOW.toISOString(),
            reason: 'not-triggered',
            reasonLabel: '已检查，未达到触发条件',
            marketOpen: true,
            ruleCount: 1,
            triggered: 0,
            missingCodes: [],
            staleCodes: [],
          }),
        },
      }
      const { res, status, json } = mockRes()
      await handleApiRequest(deps, mockReq({}), res, '/leek-fund/api/alertStatus')
      assert.equal(status(), 200)
      const monitor = json().status as Record<string, unknown>
      assert.equal(monitor.running, true)
      assert.equal(monitor.reason, 'not-triggered')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to a stopped status when no monitor is wired', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-alert-api-'))
    try {
      const deps: ApiDeps = { store: createStateStore(join(dir, 'state.json')), timeoutMs: 1000 }
      const { res, status, json } = mockRes()
      await handleApiRequest(deps, mockReq({}), res, '/leek-fund/api/alertStatus')
      assert.equal(status(), 200)
      const monitor = json().status as Record<string, unknown>
      assert.equal(monitor.running, false)
      assert.equal(monitor.reason, 'stopped')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
