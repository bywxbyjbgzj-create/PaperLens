import { useEffect, useState } from 'react'
import { loadKeys } from '../shortcuts/store'
import { matchAction } from '../shortcuts/registry'

export function useCommandContext(
  modal: boolean,
  combo: string,
  setCombo: (s: string) => void,
  settings: (s: string) => void,
) {
  const [mode, setMode] = useState<'palette' | 'help' | null>(null)
  useEffect(() => {
    const onSettings = (e: Event) => settings((e as CustomEvent).detail)
    const refresh = (e: Event) => setCombo((e as CustomEvent).detail)
    window.addEventListener('pl-settings', onSettings)
    window.addEventListener('pl-shortcuts', refresh)
    void loadKeys(combo)
    return () => {
      window.removeEventListener('pl-settings', onSettings)
      window.removeEventListener('pl-shortcuts', refresh)
    }
  }, [])
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (modal || mode || e.defaultPrevented || e.repeat) return
      const next = matchAction(e, 'global.palette')
        ? 'palette'
        : matchAction(e, 'global.help')
          ? 'help'
          : null
      if (next) {
        e.preventDefault()
        e.stopImmediatePropagation()
        setMode(next)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [mode, modal])
  return { mode, setMode }
}
