import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { handleApiRequest, type ApiDeps } from '../src/api.js'
import { addStock, createStateStore, defaultState, StateError } from '../src/state.js'
import { defineTools } from '../src/tools.js'

const canTestPermissions = typeof process.getuid !== 'function' || process.getuid() !== 0

function mockReq(body: unknown): IncomingMessage {
  const payload = JSON.stringify(body)
  let sent = false
  return {
    method: 'POST',
    url: '/leek-fund/api/x',
    headers: { host: '127.0.0.1:3080' },
    [Symbol.asyncIterator]: async function* () {
      if (!sent) {
        sent = true
        yield Buffer.from(payload)
      }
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

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'leek-state-errors-'))
  try {
    await fn(dir)
  } finally {
    // Always restore write permissions before cleanup.
    await chmod(dir, 0o700).catch(() => undefined)
    await rm(dir, { recursive: true, force: true })
  }
}

describe('state read failures', () => {
  it('rejects invalid JSON with a classified error and preserves the file', () =>
    withDir(async (dir) => {
      const path = join(dir, 'state.json')
      await writeFile(path, '{broken', 'utf8')
      const store = createStateStore(path)
      await assert.rejects(store.load(), (error: unknown) => {
        assert.ok(error instanceof StateError)
        assert.equal(error.code, 'state_invalid')
        assert.match(error.message, /状态文件/)
        assert.match(error.message, /不是有效 JSON/)
        return true
      })
      await assert.rejects(store.mutate((state) => addStock(state, 'sh600000')))
      assert.equal(await readFile(path, 'utf8'), '{broken')
    }))

  it('rejects an unreadable file without treating it as default state', () =>
    withDir(async (dir) => {
      if (!canTestPermissions) return
      const path = join(dir, 'state.json')
      await writeFile(path, JSON.stringify({ stocks: ['sh600000'] }), 'utf8')
      await chmod(path, 0o000)
      try {
        const store = createStateStore(path)
        await assert.rejects(store.load(), (error: unknown) => {
          assert.ok(error instanceof StateError)
          assert.equal(error.code, 'state_unreadable')
          assert.match(error.message, /无法读取状态文件/)
          return true
        })
        await assert.rejects(store.mutate((state) => addStock(state, 'sh600001')))
      } finally {
        await chmod(path, 0o600)
      }
      assert.equal(await readFile(path, 'utf8'), JSON.stringify({ stocks: ['sh600000'] }))
    }))

  it('rejects other read failures (a directory at the state path)', () =>
    withDir(async (dir) => {
      const path = join(dir, 'state.json')
      await mkdir(path)
      const store = createStateStore(path)
      await assert.rejects(store.load(), (error: unknown) => {
        assert.ok(error instanceof StateError)
        assert.equal(error.code, 'state_unreadable')
        return true
      })
    }))
})

describe('state write failures', () => {
  it('reports a write failure and keeps the original content', () =>
    withDir(async (dir) => {
      if (!canTestPermissions) return
      const path = join(dir, 'state.json')
      const original = JSON.stringify({ stocks: ['sh600000'], groups: [] })
      await writeFile(path, original, 'utf8')
      await chmod(dir, 0o555)
      try {
        const store = createStateStore(path)
        await assert.rejects(store.mutate((state) => addStock(state, 'sh600001')), (error: unknown) => {
          assert.ok(error instanceof StateError)
          assert.equal(error.code, 'state_write_failed')
          assert.match(error.message, /原文件未被/)
          return true
        })
      } finally {
        await chmod(dir, 0o700)
      }
      assert.equal(await readFile(path, 'utf8'), original)
    }))
})

describe('first use', () => {
  it('returns defaults for a missing file and only creates it on mutation', () =>
    withDir(async (dir) => {
      const path = join(dir, 'nested', 'state.json')
      const store = createStateStore(path)
      const initial = await store.load()
      assert.deepEqual(initial.stocks, defaultState().stocks)
      await assert.rejects(stat(path), /ENOENT/)

      const created = await store.mutate((state) => addStock(state, 'sh600000'))
      assert.ok(created.stocks.includes('sh600000'))
      assert.ok((await stat(path)).isFile())
      assert.ok((await readFile(path, 'utf8')).includes('sh600000'))
    }))
})

describe('API and tool error reporting', () => {
  it('returns a non-2xx response with code and message for a corrupt state file', () =>
    withDir(async (dir) => {
      const path = join(dir, 'state.json')
      await writeFile(path, '{broken', 'utf8')
      const deps: ApiDeps = { store: createStateStore(path), timeoutMs: 1000 }

      for (const route of ['snapshot', 'mutate']) {
        const { res, status, json } = mockRes()
        await handleApiRequest(deps, mockReq({ op: 'add', args: { code: 'sh600000' } }), res, `/leek-fund/api/${route}`)
        assert.equal(status(), 500, route)
        assert.equal(json().ok, false)
        assert.equal(json().code, 'state_invalid')
        assert.match(String(json().error), /状态文件/)
      }
      assert.equal(await readFile(path, 'utf8'), '{broken')
    }))

  it('returns a non-2xx response for a write failure', () =>
    withDir(async (dir) => {
      if (!canTestPermissions) return
      const path = join(dir, 'state.json')
      await writeFile(path, JSON.stringify({ stocks: ['sh600000'] }), 'utf8')
      await chmod(dir, 0o555)
      try {
        const deps: ApiDeps = { store: createStateStore(path), timeoutMs: 1000 }
        const { res, status, json } = mockRes()
        await handleApiRequest(deps, mockReq({ op: 'add', args: { code: 'sh600001' } }), res, '/leek-fund/api/mutate')
        assert.equal(status(), 500)
        assert.equal(json().code, 'state_write_failed')
      } finally {
        await chmod(dir, 0o700)
      }
    }))

  it('never reports tool success when persistence failed', () =>
    withDir(async (dir) => {
      const path = join(dir, 'state.json')
      await writeFile(path, '{broken', 'utf8')
      const store = createStateStore(path)
      const tools = defineTools({ store, timeoutMs: 1000 })
      const tool = (name: string) => {
        const found = tools.find((entry) => entry.name === name)
        assert.ok(found, `missing tool ${name}`)
        return found as unknown as { execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>> }
      }
      const added = await tool('stock_add').execute({ code: 'sh600000' })
      assert.equal(added.ok, false)
      assert.match(String(added.error), /状态文件/)
      assert.equal(await readFile(path, 'utf8'), '{broken')

      const watchlist = await tool('stock_watchlist').execute({})
      assert.match(String(watchlist.error), /状态文件/)
      assert.deepEqual(watchlist.stocks, [])
    }))
})
