import test from 'node:test'
import assert from 'node:assert/strict'
import { preset, applyKeys, conflict, matchAction } from '../src/shortcuts/registry.ts'
import { formatShortcutEvent, matchesShortcut } from '../src/utils/shortcut.ts'
import {
  altKeyLabel,
  formatShortcutLabel,
  formatShortcutList,
  isMacPlatform,
  modKeyLabel,
} from '../src/utils/platform.ts'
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

test('macOS presets use Cmd defaults with Ctrl fallbacks', () => {
  const macClassic = preset(false, true)
  assert.deepEqual(macClassic['global.palette'], ['Meta+K', 'Ctrl+K'])
  assert.deepEqual(macClassic['global.help'], ['Meta+/', 'Ctrl+/'])
  assert.deepEqual(macClassic['reader.fit'], ['Meta+0', 'Ctrl+0'])
  assert.deepEqual(macClassic['reader.zoomIn'], ['PageUp', 'Meta+='])
  assert.deepEqual(macClassic['reader.zoomOut'], ['PageDown', 'Meta+-'])
  assert.deepEqual(macClassic['reader.find'], ['Meta+F', 'Ctrl+F'])
  assert.deepEqual(macClassic['reader.back'], ['Alt+Left', 'Meta+['])
  assert.deepEqual(macClassic['library.all'], ['Meta+A', 'Ctrl+A'])
  assert.deepEqual(macClassic['library.delete'], ['Delete', 'Meta+Backspace'])

  const macUniversal = preset(true, true)
  assert.deepEqual(macUniversal['reader.prev'], ['Left', 'PageUp'])
  assert.deepEqual(macUniversal['reader.next'], ['Right', 'PageDown'])
  assert.deepEqual(macUniversal['reader.zoomIn'], ['Meta+=', 'Ctrl+='])
  assert.deepEqual(macUniversal['reader.zoomOut'], ['Meta+-', 'Ctrl+-'])
  assert.deepEqual(macUniversal['global.palette'], ['Meta+K', 'Ctrl+K'])

  const winClassic = preset(false, false)
  assert.deepEqual(winClassic['global.palette'], ['Ctrl+K'])
  assert.deepEqual(winClassic['reader.zoomIn'], ['PageUp', 'Ctrl+='])
})

test('macOS Option composition and punctuation e.code fallbacks', () => {
  assert.equal(formatShortcutEvent(key('œ', { code: 'KeyQ', altKey: true })), 'Alt+Q')
  assert.equal(formatShortcutEvent(key('Dead', { code: 'KeyN', altKey: true })), 'Alt+N')
  assert.equal(formatShortcutEvent(key('º', { code: 'Digit0', altKey: true })), 'Alt+0')
  assert.equal(formatShortcutEvent(key('–', { code: 'Minus', altKey: true })), 'Alt+-')
  assert.equal(formatShortcutEvent(key('≠', { code: 'Equal', altKey: true })), 'Alt+=')
  assert.equal(formatShortcutEvent(key('÷', { code: 'Slash', altKey: true })), 'Alt+/')
  assert.equal(formatShortcutEvent(key('“', { code: 'BracketLeft', altKey: true })), 'Alt+[')
  assert.equal(formatShortcutEvent(key('‘', { code: 'BracketRight', altKey: true })), 'Alt+]')

  assert.ok(matchesShortcut(key('œ', { code: 'KeyQ', altKey: true }), 'Alt+Q'))
  assert.ok(matchesShortcut(key('≠', { code: 'Equal', altKey: true }), 'Alt+='))
  assert.ok(matchesShortcut(key('–', { code: 'Minus', altKey: true }), 'Alt+-'))
  assert.ok(matchesShortcut(key('÷', { code: 'Slash', metaKey: true, altKey: true }), 'Meta+Alt+/'))
  assert.ok(matchesShortcut(key('“', { code: 'BracketLeft', metaKey: true }), 'Meta+['))
  assert.ok(matchesShortcut(key('‘', { code: 'BracketRight', metaKey: true }), 'Meta+]'))
  assert.ok(matchesShortcut(key('º', { code: 'Digit0', metaKey: true }), 'Meta+0'))
})

test('Platform detection and shortcut label formatting', () => {
  assert.equal(isMacPlatform('darwin'), true)
  assert.equal(isMacPlatform('MacIntel'), true)
  assert.equal(isMacPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0)'), true)
  assert.equal(isMacPlatform('win32'), false)
  assert.equal(isMacPlatform('linux'), false)
  assert.equal(isMacPlatform(''), false)

  assert.equal(modKeyLabel(true), '⌘')
  assert.equal(modKeyLabel(false), 'Ctrl')
  assert.equal(altKeyLabel(true), '⌥')
  assert.equal(altKeyLabel(false), 'Alt')

  assert.equal(formatShortcutLabel('Meta+K', true), '⌘K')
  assert.equal(formatShortcutLabel('Shift+Meta+Z', true), '⇧⌘Z')
  assert.equal(formatShortcutLabel('Meta+Shift+Alt+Ctrl+K', true), '⌃⌥⇧⌘K')
  assert.equal(formatShortcutLabel('Alt+Left', true), '⌥←')
  assert.equal(formatShortcutLabel('Alt+Q', true), '⌥Q')
  assert.equal(formatShortcutLabel('Meta+Backspace', true), '⌘⌫')
  assert.equal(formatShortcutLabel('Delete', true), '⌦')
  assert.equal(formatShortcutLabel('Enter', true), '↩')
  assert.equal(formatShortcutLabel('PageUp', true), 'PgUp')
  assert.equal(formatShortcutLabel('PageDown', true), 'PgDn')
  assert.equal(formatShortcutLabel('', true), '')
  assert.equal(formatShortcutLabel('Meta+K', false), 'Meta+K')
  assert.equal(formatShortcutLabel('Ctrl+K', false), 'Ctrl+K')

  assert.equal(formatShortcutList(['Meta+K', 'Ctrl+K'], true), '⌘K / ⌃K')
  assert.equal(formatShortcutList(['Meta+K', 'Ctrl+K'], false), 'Meta+K / Ctrl+K')
  assert.equal(formatShortcutList(undefined, true), '')
  assert.equal(formatShortcutList([], true), '')
})
