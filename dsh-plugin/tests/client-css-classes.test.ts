import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'

/**
 * Static contract check for CSS Modules references: the node:test runner
 * cannot import `.module.css`, so this guards against a component referring
 * to a class the stylesheet does not define (which renders "undefined").
 */
const clientDir = new URL('../src/client/', import.meta.url)
const css = readFileSync(new URL('styles.module.css', clientDir), 'utf8')
const defined = new Set([...css.matchAll(/\.([A-Za-z_][A-Za-z0-9_-]*)/g)].map((match) => match[1]))
const sources = readdirSync(clientDir)
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => ({ file, text: readFileSync(new URL(file, clientDir), 'utf8') }))

test('every s.<class> reference exists in the CSS module', () => {
  const missing: string[] = []
  for (const { file, text } of sources) {
    for (const match of text.matchAll(/\bs\.([A-Za-z_][A-Za-z0-9_]*)/g)) {
      if (!defined.has(match[1])) missing.push(`${file}: s.${match[1]}`)
    }
  }
  assert.deepEqual(missing, [])
})

test('dynamically selected class names exist', () => {
  for (const name of ['level0', 'level1', 'level2', 'redUp', 'greenUp', 'densityComfortable', 'densityCompact']) {
    assert.ok(defined.has(name), `missing dynamic class .${name}`)
  }
})
