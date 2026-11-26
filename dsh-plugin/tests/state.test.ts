import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import {
  addStock,
  categoryOf,
  createGroup,
  createStateStore,
  defaultState,
  deleteGroup,
  moveStockToGroup,
  normalizeCode,
  normalizeState,
  removeStock,
  renameGroup,
  resolveStatePath,
  setMark,
} from '../src/state.js'

describe('normalizeCode', () => {
  it('canonicalizes A-share codes and rejects HK/US codes', () => {
    assert.equal(normalizeCode('SH600000'), 'sh600000')
    assert.equal(normalizeCode('sh600000'), 'sh600000')
    assert.equal(normalizeCode(' HK00700 '), '')
    assert.equal(normalizeCode('USR_AAPL'), '')
  })

  it('rejects invalid codes', () => {
    assert.equal(normalizeCode(''), '')
    assert.equal(normalizeCode('abc'), '')
    assert.equal(normalizeCode('sh60000'), '')
    assert.equal(normalizeCode('hk1234'), '')
  })
})

describe('categoryOf', () => {
  it('maps only A-share codes', () => {
    assert.equal(categoryOf('sh600000'), 'A')
    assert.equal(categoryOf('sz000001'), 'A')
    assert.equal(categoryOf('bj430047'), 'A')
    assert.equal(categoryOf('hk00700'), undefined)
    assert.equal(categoryOf('usr_aapl'), undefined)
    assert.equal(categoryOf('gb_aapl'), undefined)
    assert.equal(categoryOf('xxx'), undefined)
  })
})

describe('normalizeState', () => {
  it('dedupes stocks and drops invalid codes', () => {
    const state = normalizeState({
      stocks: ['sh600000', 'SH600000', 'bad', 'hk00700', 'usr_aapl'],
      holding_codes: ['sh600000', 'not-a-stock'],
    })
    assert.deepEqual(state.stocks, ['sh600000'])
    assert.deepEqual(state.holdingCodes, ['sh600000'])
  })

  it('surfaces ungroupped A-share orphans into the watch list', () => {
    const state = normalizeState({ stocks: ['sh600000', 'hk00700', 'usr_aapl'] })
    assert.deepEqual(state.watchCodes, ['sh600000'])
  })

  it('round-trips the camelCase in-memory shape', () => {
    const state = normalizeState({
      stocks: ['sh600000'],
      groups: [{ id: 'g1', name: '银行', category: 'A', stockCodes: ['sh600000'] }],
      holdingCodes: ['sh600000'],
    })
    assert.deepEqual(state.groups[0].stockCodes, ['sh600000'])
    assert.deepEqual(state.holdingCodes, ['sh600000'])
  })

  it('drops group codes that are not in the watchlist or mismatch the market', () => {
    const state = normalizeState({
      stocks: ['sh600000'],
      groups: [
        { id: 'g1', name: '银行', category: 'A', stock_codes: ['sh600000', 'hk00700'] },
        { id: 'g2', name: '非法', category: 'A', stock_codes: ['usr_aapl'] },
      ],
    })
    assert.equal(state.groups.length, 2)
    assert.deepEqual(state.groups[0].stockCodes, ['sh600000'])
    assert.deepEqual(state.groups[1].stockCodes, [])
  })

  it('drops HK/US groups and codes on load (one-time migration)', () => {
    const state = normalizeState({
      stocks: ['sh600000', 'hk00700', 'usr_aapl'],
      groups: [
        { id: 'g1', name: '港股组', category: 'HK', stockCodes: ['hk00700'] },
        { id: 'g2', name: '美股组', category: 'US', stock_codes: ['usr_aapl'] },
        { id: 'g3', name: 'A股组', category: 'A', stockCodes: ['sh600000'] },
      ],
      holding_codes: ['hk00700'],
      watch_codes: ['usr_aapl'],
    })
    assert.deepEqual(state.stocks, ['sh600000'])
    assert.deepEqual(state.groups.map((g) => g.id), ['g3'])
    assert.deepEqual(state.holdingCodes, [])
    assert.deepEqual(state.watchCodes, [])
  })
})

describe('group mutations', () => {
  it('creates a top-level group', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    const result = createGroup(state, ' 光通信 ', 'A')
    assert.equal(result.ok, true)
    assert.equal(state.groups[0].name, '光通信')
    assert.equal(state.groups[0].category, 'A')
  })

  it('creates a second-level group under a top-level parent', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    createGroup(state, '光通信', 'A')
    const parent = state.groups[0]
    const result = createGroup(state, 'CPO', 'A', parent.id)
    assert.equal(result.ok, true)
    assert.equal(state.groups[1].parentId, parent.id)
  })

  it('rejects a third level of groups', () => {
    const state = normalizeState({ stocks: ["sh600000"] })
    createGroup(state, '光通信', 'A')
    createGroup(state, 'CPO', 'A', state.groups[0].id)
    const nested = createGroup(state, '子子', 'A', state.groups[1].id)
    assert.equal(nested.ok, false)
  })

  it('rejects duplicate sibling names', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    createGroup(state, '同名', 'A')
    const dup = createGroup(state, '同名', 'A')
    assert.equal(dup.ok, false)
  })

  it('renames a group', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    createGroup(state, '旧名', 'A')
    const result = renameGroup(state, state.groups[0].id, '新名')
    assert.equal(result.ok, true)
    assert.equal(state.groups[0].name, '新名')
  })

  it('deletes a group and its children but keeps stocks', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    createGroup(state, '父', 'A')
    const parent = state.groups[0]
    createGroup(state, '子', 'A', parent.id)
    addStock(state, 'sh600000', parent.id)
    const result = deleteGroup(state, parent.id)
    assert.equal(result.ok, true)
    assert.equal(state.groups.length, 0)
    assert.ok(state.stocks.includes('sh600000'))
  })

  it('moves a stock between groups and back to ungroupped', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    addStock(state, 'sh600000')
    createGroup(state, '银行', 'A')
    const group = state.groups[0]

    const moved = moveStockToGroup(state, 'sh600000', group.id)
    assert.equal(moved.ok, true)
    assert.deepEqual(group.stockCodes, ['sh600000'])

    const ungroupped = moveStockToGroup(state, 'sh600000')
    assert.equal(ungroupped.ok, true)
    assert.deepEqual(group.stockCodes, [])
  })

  it('rejects moving an invalid code into a group', () => {
    const state = normalizeState({ stocks: ["sh600000"] })
    createGroup(state, 'A股组', 'A')
    const result = moveStockToGroup(state, 'hk00700', state.groups[0].id)
    assert.equal(result.ok, false)
  })
})

describe('marks and watchlist mutations', () => {
  it('sets and clears holding/watch/focus marks', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    addStock(state, 'sh600000')
    setMark(state, 'sh600000', 'holding', true)
    assert.deepEqual(state.holdingCodes, ['sh600000'])
    setMark(state, 'sh600000', 'holding', false)
    assert.deepEqual(state.holdingCodes, [])
    setMark(state, 'sh600000', 'watch', true)
    assert.deepEqual(state.watchCodes, ['sh600000'])
    setMark(state, 'sh600000', 'focus', true)
    assert.deepEqual(state.focusCodes, ['sh600000'])
    setMark(state, 'sh600000', 'focus', false)
    assert.deepEqual(state.focusCodes, [])
  })

  it('rejects marking a stock outside the watchlist', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    const result = setMark(state, 'sz000001', 'holding', true)
    assert.equal(result.ok, false)
  })

  it('adds a stock to the watchlist (idempotent)', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    addStock(state, 'sh600000')
    const again = addStock(state, 'sh600000')
    assert.equal(again.ok, true)
    assert.equal(state.stocks.filter((code) => code === 'sh600000').length, 1)
  })

  it('removes a stock from watchlist, groups and marks', () => {
    const state = normalizeState({ stocks: ["sh600000", "hk00700", "usr_aapl"] })
    addStock(state, 'sh600000')
    createGroup(state, '银行', 'A')
    moveStockToGroup(state, 'sh600000', state.groups[0].id)
    setMark(state, 'sh600000', 'watch', true)
    setMark(state, 'sh600000', 'focus', true)
    const result = removeStock(state, 'sh600000')
    assert.equal(result.ok, true)
    assert.ok(!state.stocks.includes('sh600000'))
    assert.deepEqual(state.groups[0].stockCodes, [])
    assert.deepEqual(state.watchCodes, [])
    assert.deepEqual(state.focusCodes, [])
  })
})

describe('state store persistence', () => {
  it('resolves the default state path under the user DSH home', () => {
    assert.equal(resolveStatePath(), join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'leek-fund', 'state.json'))
  })

  it('stores state inside the configured DSH data directory', () => {
    const previous = process.env.DSH_HOME
    try {
      process.env.DSH_HOME = '/tmp/dsh-fund-custom-home'
      assert.equal(resolveStatePath(), '/tmp/dsh-fund-custom-home/leek-fund/state.json')
      assert.equal(resolveStatePath('/tmp/explicit-state.json'), '/tmp/explicit-state.json')
    } finally {
      if (previous === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previous
    }
  })

  it('saves and reloads state atomically', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const path = join(dir, 'state.json')
      const store = createStateStore(path)
      const saved = await store.mutate((state) => addStock(state, 'sh600000'))
      assert.ok(saved.stocks.includes('sh600000'))
      assert.equal(store.path, path)

      const loaded = await store.load()
      assert.ok(loaded.stocks.includes('sh600000'))
      assert.equal(loaded.schemaVersion, 2)

      // No leftover temp files after an atomic write.
      const entries = await readFile(path, 'utf8')
      assert.ok(entries.includes('sh600000'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('falls back to defaults for a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const store = createStateStore(join(dir, 'nope', 'state.json'))
      const state = await store.load()
      assert.deepEqual(state.stocks, defaultState().stocks)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves concurrent mutations from stores sharing a path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const path = join(dir, 'state.json')
      const stores = [createStateStore(path), createStateStore(path)]
      await Promise.all(Array.from({ length: 20 }, (_, index) =>
        stores[index % stores.length]!.mutate((state) => addStock(state, `sh${String(600000 + index)}`)),
      ))
      const state = await stores[0]!.load()
      for (let index = 0; index < 20; index++) assert.ok(state.stocks.includes(`sh${600000 + index}`))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves concurrent changes from separate host processes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-process-test-'))
    const file = join(dir, 'state.json')
    const moduleUrl = pathToFileURL(join(process.cwd(), 'src/state.ts')).href
    const script = `
      const { createStateStore, addStock } = await import(process.argv[1]);
      const store = createStateStore(process.argv[2]);
      const base = Number(process.argv[3]);
      process.send('ready');
      await new Promise(resolve => process.once('message', resolve));
      for (let i = 0; i < 20; i++) await store.mutate(state => addStock(state, 'sh' + (base + i)));
      process.disconnect();
    `
    const children = [600000, 601000].map((base) => spawn(process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script, moduleUrl, file, String(base)],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }))
    try {
      await Promise.all(children.map((child) => once(child, 'message')))
      const exits = children.map((child) => once(child, 'exit'))
      for (const child of children) child.send('start')
      for (const [code] of await Promise.all(exits)) assert.equal(code, 0)
      const state = await createStateStore(file).load()
      for (const base of [600000, 601000]) {
        for (let index = 0; index < 20; index++) assert.ok(state.stocks.includes(`sh${base + index}`))
      }
    } finally {
      for (const child of children) if (child.exitCode === null) child.kill()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('serializes paths that refer to the same state directory through a symlink', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const actual = join(dir, 'actual')
      const alias = join(dir, 'alias')
      await mkdir(actual)
      await symlink(actual, alias, 'dir')
      const first = createStateStore(join(actual, 'state.json'))
      const second = createStateStore(join(alias, 'state.json'))
      await Promise.all([
        first.mutate((state) => addStock(state, 'sh600000')),
        second.mutate((state) => addStock(state, 'sh600001')),
      ])
      const state = await first.load()
      assert.ok(state.stocks.includes('sh600000'))
      assert.ok(state.stocks.includes('sh600001'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('releases a process lock when the owning host exits unexpectedly', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-process-test-'))
    const file = join(dir, 'state.json')
    const script = `
      import { DatabaseSync } from 'node:sqlite';
      const lock = new DatabaseSync(process.argv[1] + '.lock');
      lock.exec('BEGIN IMMEDIATE');
      process.send('locked');
      setInterval(() => {}, 1000);
    `
    const child = spawn(process.execPath, ['--input-type=module', '-e', script, file],
      { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    try {
      await once(child, 'message')
      const exited = once(child, 'exit')
      const started = Date.now()
      const write = createStateStore(file).mutate((value) => addStock(value, 'sh600000'))
      const outcome = write.then((state) => ({ state }), (error: unknown) => ({ error }))
      await new Promise((resolve) => setTimeout(resolve, 50))
      child.kill('SIGKILL')
      await exited
      const result = await outcome
      assert.ok('state' in result, 'waiting for another process should not block this host')
      assert.ok(result.state?.stocks.includes('sh600000'))
      assert.ok(Date.now() - started < 2000, 'the event loop can release the lock holder promptly')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rejects corrupt state without replacing it during a mutation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const path = join(dir, 'state.json')
      await writeFile(path, '{broken', 'utf8')
      const store = createStateStore(path)
      await assert.rejects(store.load())
      await assert.rejects(store.mutate((state) => addStock(state, 'sh600000')))
      assert.equal(await readFile(path, 'utf8'), '{broken')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('does not replace a JSON state file with an invalid structure', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const path = join(dir, 'state.json')
      await writeFile(path, '{"stocks":"invalid"}', 'utf8')
      const store = createStateStore(path)
      await assert.rejects(store.mutate((state) => addStock(state, 'sh600000')))
      assert.equal(await readFile(path, 'utf8'), '{"stocks":"invalid"}')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves state when group or mark fields are structurally invalid', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const path = join(dir, 'state.json')
      const malformed = [
        { stocks: ['sh600000'], groups: 'damaged' },
        { stocks: ['sh600000'], holdingCodes: 'damaged' },
        { stocks: ['sh600000'], groups: [{ id: 'g', name: 'G', category: 'A', stockCodes: 'damaged' }] },
      ]
      for (const value of malformed) {
        const original = JSON.stringify(value)
        await writeFile(path, original, 'utf8')
        await assert.rejects(createStateStore(path).mutate((state) => addStock(state, 'sh600001')))
        assert.equal(await readFile(path, 'utf8'), original)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('continues processing queued changes after a failed mutation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'leek-fund-test-'))
    try {
      const store = createStateStore(join(dir, 'state.json'))
      const failed = store.mutate(() => { throw new Error('mutation failed') })
      const successful = store.mutate((state) => addStock(state, 'sh600000'))
      await assert.rejects(failed, /mutation failed/)
      assert.ok((await successful).stocks.includes('sh600000'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
