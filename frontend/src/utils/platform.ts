export function isMacPlatform(override?: string): boolean {
  const source =
    override !== undefined
      ? override
      : (typeof window !== 'undefined' && window.paperlensDesktop?.platform) ||
        (typeof navigator !== 'undefined' ? navigator.platform || navigator.userAgent : '')
  return /darwin|mac/i.test(source)
}

const MAC_KEY_MAP: Record<string, string> = {
  left: '←',
  right: '→',
  up: '↑',
  down: '↓',
  backspace: '⌫',
  delete: '⌦',
  enter: '↩',
  pageup: 'PgUp',
  pagedown: 'PgDn',
  plus: '+',
}

export function formatShortcutLabel(combo: string, isMac = isMacPlatform()): string {
  if (!combo) return ''
  if (!isMac) return combo

  const tokens = combo
    .split('+')
    .map((t) => t.trim())
    .filter(Boolean)
  if (tokens.length === 0) return ''

  let hasCtrl = false
  let hasAlt = false
  let hasShift = false
  let hasMeta = false
  let keyToken = ''

  for (const token of tokens) {
    const lower = token.toLowerCase()
    if (lower === 'ctrl' || lower === 'control') hasCtrl = true
    else if (lower === 'alt' || lower === 'option') hasAlt = true
    else if (lower === 'shift') hasShift = true
    else if (lower === 'meta' || lower === 'cmd' || lower === 'command') hasMeta = true
    else keyToken = token
  }

  let mods = ''
  if (hasCtrl) mods += '⌃'
  if (hasAlt) mods += '⌥'
  if (hasShift) mods += '⇧'
  if (hasMeta) mods += '⌘'

  const keyLabel = keyToken ? MAC_KEY_MAP[keyToken.toLowerCase()] ?? keyToken : ''
  return `${mods}${keyLabel}`
}

export function modKeyLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌘' : 'Ctrl'
}

export function altKeyLabel(isMac = isMacPlatform()): string {
  return isMac ? '⌥' : 'Alt'
}

export function formatShortcutList(
  combos: string[] | undefined,
  isMac = isMacPlatform(),
): string {
  if (!combos || combos.length === 0) return ''
  return combos
    .filter(Boolean)
    .map((c) => formatShortcutLabel(c, isMac))
    .join(' / ')
}
