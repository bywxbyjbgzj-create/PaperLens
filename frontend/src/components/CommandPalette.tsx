import { useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react'
import { command, paperResults, rank, type Command } from '../commands/registry'
import { keys } from '../shortcuts/registry'
import { formatShortcutList } from '../utils/platform'
import { useI18n } from '../i18n'
import type { Paper } from '../types'
import { ShortcutsTab } from './settings/ShortcutsTab'

interface Props {
  mode: 'palette' | 'help'
  close: () => void
  commands: Command[]
  papers: Paper[]
  openPaper: (id: string) => void
  jump?: (page: number) => void
}
export function CommandPalette({ mode, close, commands, papers, openPaper, jump }: Props) {
  const { bi } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const [recent] = useState<string[]>(() => {
    try {
      const value = JSON.parse(localStorage.getItem('pl_cmd_recent') || '[]')
      return Array.isArray(value) ? value : []
    } catch {
      return []
    }
  })
  const items = useMemo(
    () =>
      papers
        .filter((p) => !p.deletedAt)
        .map((p) => ({
          paper: p,
          text: [p.title, ...p.authors, p.arxivId, ...p.tags].join(' ').toLowerCase(),
        })),
    [papers],
  )
  const q = query.trim()
  const match = rank(commands, q.replace(/^>/, ''), recent)
  if (jump && /^:[1-9]\d*$/.test(q))
    match.unshift(
      command('jump', '跳到第 ' + q.slice(1) + ' 页', 'Go to page ' + q.slice(1), () =>
        jump(Number(q.slice(1))),
      ),
    )
  const found =
    q && !q.startsWith('>')
      ? paperResults(items, q).map(({ paper: p }) =>
          command('paper.' + p.id, p.title, p.title, () => openPaper(p.id)),
        )
      : []
  const results = [...match, ...found]
  useLayoutEffect(() => {
    const el = dialog.current!
    const previous = document.activeElement
    el.showModal()
    return () => {
      el.close()
      if (previous instanceof HTMLElement && previous.isConnected)
        previous.focus({ preventScroll: true })
    }
  }, [])
  useEffect(() => {
    document.getElementById('pl-cmd-' + index)?.scrollIntoView({ block: 'nearest' })
  }, [index, query])
  function execute(item?: Command) {
    if (!item) return
    if (commands.includes(item))
      localStorage.setItem(
        'pl_cmd_recent',
        JSON.stringify([item.id, ...recent.filter((id) => id !== item.id)].slice(0, 5)),
      )
    close()
    Promise.resolve()
      .then(item.run)
      .catch((err) => alert(String(err)))
  }
  return (
    <dialog
      ref={dialog}
      aria-label={bi('命令与快捷键', 'Commands and shortcuts')}
      onCancel={close}
      onClick={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      className="m-auto rounded-2xl shadow-xl backdrop:bg-black/40 w-[570px] max-h-[78vh]"
      style={{ background: 'var(--bg-elevated)', color: 'var(--text-primary)' }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') {
          e.preventDefault()
          close()
          return
        }
        if (mode === 'help' || e.nativeEvent.isComposing) return
        if (e.key === 'Enter') {
          e.preventDefault()
          if (!e.repeat) execute(results[index])
        }
        if (results.length && ['ArrowDown', 'ArrowUp'].includes(e.key)) {
          e.preventDefault()
          setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length)
        }
      }}
    >
      {mode === 'help' ? (
        <div className="p-5">
          <div className="flex justify-between mb-3">
            <strong>{bi('快捷键速查', 'Shortcuts')}</strong>
            <button onClick={close}>Esc ×</button>
          </div>
          <ShortcutsTab readOnly />
        </div>
      ) : (
        <div className="p-3">
          <input
            role="combobox"
            aria-label={bi('搜索', 'Search')}
            aria-expanded="true"
            aria-controls="pl-results"
            aria-activedescendant={results[index] ? 'pl-cmd-' + index : undefined}
            className="w-full p-3 rounded-xl"
            style={{ background: 'var(--bg-canvas)' }}
            value={query}
            onChange={(e) => {
              setIndex(0)
              setQuery(e.target.value)
            }}
            placeholder={bi(
              '搜索命令或论文 · > 仅命令 · :12 跳页',
              'Commands or papers · > Commands · :12 Page',
            )}
          />
          <div role="listbox" id="pl-results" className="max-h-[54vh] overflow-auto mt-2 text-sm">
            {!results.length && <p className="p-3">{bi('无匹配结果', 'No results')}</p>}
            {results.map((item, i) => (
              <div key={item.id}>
                {(i === 0 || i === match.length) && (
                  <p className="text-xs px-3 py-2 opacity-60">
                    {i === match.length ? bi('论文', 'Papers') : bi('命令', 'Commands')}
                  </p>
                )}
                <div
                  role="option"
                  aria-selected={index === i}
                  id={'pl-cmd-' + i}
                  className="flex items-center justify-between gap-2 px-3 py-2 cursor-pointer rounded-lg"
                  style={{
                    background: index === i ? 'var(--accent-soft)' : undefined,
                    color: index === i ? 'var(--accent)' : undefined,
                  }}
                  onClick={() => {
                    if (item.ai) {
                      setIndex(i)
                      dialog.current?.querySelector('input')?.focus()
                    } else execute(item)
                  }}
                >
                  <span className="truncate">{bi(item.zh, item.en)}</span>
                  <kbd className="shrink-0 text-xs">
                    {item.ai ? 'AI · Enter' : formatShortcutList(keys[item.id])}
                  </kbd>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </dialog>
  )
}
