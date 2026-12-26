import test from 'node:test'
import assert from 'node:assert/strict'
import { preset, applyKeys, conflict, matchAction } from '../src/shortcuts/registry.ts'
import { formatShortcutEvent } from '../src/utils/shortcut.ts'
const key = (key, extra = {}) => ({
  key,
  code: key,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  shiftKey: false,
  ...extra,
})
test('Classic keeps reader defaults, Universal moves PageUp and PageDown to page turns', () => {
  applyKeys(preset())
  assert.ok(matchAction(key('PageUp'), 'reader.zoomIn'))
  assert.ok(matchAction(key('ArrowLeft'), 'reader.prev'))
  assert.ok(matchAction(key('Home'), 'reader.first'))
  assert.ok(matchAction(key('End'), 'reader.last'))
  assert.ok(matchAction(key('0', { ctrlKey: true }), 'reader.fit'))
  assert.ok(!matchAction(key('End', { target: { tagName: 'INPUT' } }), 'reader.last'))
  applyKeys(preset(true))
  assert.ok(matchAction(key('PageDown'), 'reader.next'))
  assert.ok(!matchAction(key('PageDown'), 'reader.zoomOut'))
  assert.ok(matchAction(key('=', { ctrlKey: true }), 'reader.zoomIn'))
})
test('Conflicts cross global scope and prevent duplicates', () => {
  assert.equal(conflict(preset(), 'reader.prev', 'Ctrl+K').id, 'global.palette')
  assert.equal(conflict(preset(), 'reader.prev', 'Right').id, 'reader.next')
  assert.equal(conflict(preset(), 'reader.prev', 'F2'), undefined)
  assert.equal(formatShortcutEvent(key('PageDown')), null)
  assert.equal(formatShortcutEvent(key('PageDown'), true), 'PageDown')
  assert.equal(formatShortcutEvent(key('a'), true), null)
})
