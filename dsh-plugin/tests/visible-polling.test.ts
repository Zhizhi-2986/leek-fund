import test from 'node:test'
import assert from 'node:assert/strict'
import { startVisiblePolling } from '../src/client/visible-polling.js'

test('quote polling pauses while hidden and refreshes immediately on return', (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'document')
  const documentStub = Object.assign(new EventTarget(), { hidden: false })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: documentStub })
  let refreshes = 0
  let aborts = 0
  try {
    const stop = startVisiblePolling(() => { refreshes++ }, () => { aborts++ }, 100)
    assert.equal(refreshes, 1)
    t.mock.timers.tick(100)
    assert.equal(refreshes, 2)
    documentStub.hidden = true
    documentStub.dispatchEvent(new Event('visibilitychange'))
    assert.equal(aborts, 1)
    t.mock.timers.tick(500)
    assert.equal(refreshes, 2)
    documentStub.hidden = false
    documentStub.dispatchEvent(new Event('visibilitychange'))
    assert.equal(refreshes, 3)
    t.mock.timers.tick(100)
    assert.equal(refreshes, 4)
    stop()
    assert.equal(aborts, 2)
    documentStub.dispatchEvent(new Event('visibilitychange'))
    t.mock.timers.tick(500)
    assert.equal(refreshes, 4)
  } finally {
    if (previous) Object.defineProperty(globalThis, 'document', previous)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})
