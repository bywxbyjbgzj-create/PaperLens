const MODIFIER_KEYS = new Set(['Control', 'Alt', 'Shift', 'Meta', 'AltGraph'])

const CODE_TO_KEY: Record<string, string> = {
  Minus: '-',
  Equal: '=',
  Slash: '/',
  BracketLeft: '[',
  BracketRight: ']',
}

function keyFromCode(code: string | undefined): string | null {
  if (!code) return null
  const keyMatch = /^Key([A-Z])$/.exec(code)
  if (keyMatch) return keyMatch[1]
  const digitMatch = /^Digit([0-9])$/.exec(code)
  if (digitMatch) return digitMatch[1]
  return CODE_TO_KEY[code] ?? null
}

export function formatShortcutEvent(e: KeyboardEvent, allowBareKey = false): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null

  const parts: string[] = []
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.altKey) parts.push('Alt')
  if (e.shiftKey) parts.push('Shift')
  if (e.metaKey) parts.push('Meta')

  let keyName = (e.altKey && keyFromCode(e.code)) || e.key
  if (keyName === '+') keyName = 'Plus'
  else if (keyName === ' ') keyName = 'Space'
  else if (keyName.length === 1) keyName = keyName.toUpperCase()
  else if (keyName.startsWith('Arrow')) keyName = keyName.slice(5)

  // Require at least one modifier or a function key (F1-F12) so normal typing isn't hijacked
  const isFunctionKey = /^F\d{1,2}$/i.test(keyName)
  if (
    parts.length === 0 &&
    !isFunctionKey &&
    !(allowBareKey && /^(PageUp|PageDown|Home|End|Left|Right|Up|Down)$/.test(keyName))
  )
    return null

  return [...parts, keyName].join('+')
}

export function matchesShortcut(e: KeyboardEvent, combo: string): boolean {
  if (!combo) return false
  const target = e.target as HTMLElement | null
  if (target) {
    const tag = target.tagName
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) {
      return false
    }
  }

  const tokens = combo.split('+').map((t) => t.trim().toLowerCase())
  const needCtrl = tokens.includes('ctrl')
  const needAlt = tokens.includes('alt')
  const needShift = tokens.includes('shift')
  const needMeta = tokens.includes('meta')
  const mainKey = tokens.find((t) => !['ctrl', 'alt', 'shift', 'meta'].includes(t))
  if (!mainKey) return false

  if (
    e.ctrlKey !== needCtrl ||
    e.altKey !== needAlt ||
    e.shiftKey !== needShift ||
    e.metaKey !== needMeta
  ) {
    return false
  }

  const pressed = e.key === ' ' ? 'space' : e.key.toLowerCase()
  if (
    (pressed === '+' && mainKey === 'plus') ||
    pressed === mainKey ||
    pressed === 'arrow' + mainKey
  )
    return true
  const code = e.code || ''
  if (code.toLowerCase() === `key${mainKey}`) return true
  const codeKey = keyFromCode(code)
  if (codeKey && codeKey.toLowerCase() === mainKey) return true
  return false
}
