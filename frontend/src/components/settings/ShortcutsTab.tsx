import { useState } from 'react'
import { actions, conflict, keys, preset } from '../../shortcuts/registry'
import { saveKeys } from '../../shortcuts/store'
import { formatShortcutEvent } from '../../utils/shortcut'
import { formatShortcutLabel, formatShortcutList } from '../../utils/platform'
import { useI18n } from '../../i18n'

export function ShortcutsTab({ readOnly = false }: { readOnly?: boolean }) {
  const { bi } = useI18n()
  const [record, setRecord] = useState('')
  const [busy, setBusy] = useState(false)
  const [conflictMsg, setConflictMsg] = useState('')
  async function change(id: string, list: string[]) {
    setConflictMsg('')
    const next = { ...keys }
    for (const key of list) {
      const hit = conflict(next, id, key)
      if (!hit) continue
      if (!hit.customizable) {
        const displayKey = formatShortcutLabel(key)
        setConflictMsg(
          bi(
            `快捷键冲突：${displayKey} 已被「${hit.zh}」占用（只读动作，无法替换）`,
            `Shortcut conflict: ${displayKey} is reserved by "${hit.en}" (read-only)`,
          ),
        )
        return
      }
      if (!confirm(bi('替换此快捷键？', 'Replace shortcut?') + ' ' + formatShortcutLabel(key) + ' · ' + bi(hit.zh, hit.en)))
        return
      next[hit.id] = next[hit.id].filter((k) => k !== key)
    }
    await save({ ...next, [id]: [...new Set(list)] })
  }
  async function save(map: typeof keys) {
    setBusy(true)
    try {
      await saveKeys(map)
    } catch {
      alert(bi('快捷键保存失败', 'Could not save shortcuts'))
    } finally {
      setBusy(false)
    }
  }
  const button = 'px-3 py-1.5 border rounded-lg hover:opacity-70 cursor-pointer'
  return (
    <fieldset disabled={busy} className="space-y-3 text-sm">
      {!readOnly && (
        <div className="flex gap-2">
          <button className={button} onClick={() => { setConflictMsg(''); void save(preset()) }}>
            {bi('经典 · 重置全部', 'Classic · Reset all')}
          </button>
          <button className={button} onClick={() => { setConflictMsg(''); void save(preset(true)) }}>
            {bi('通用阅读器', 'Universal reader')}
          </button>
        </div>
      )}
      {conflictMsg && (
        <div
          role="alert"
          className="px-3 py-2 rounded-lg text-xs flex items-center justify-between gap-2"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--status-warn)',
            color: 'var(--status-warn)',
          }}
        >
          <span>{conflictMsg}</span>
          <button type="button" onClick={() => setConflictMsg('')} className="cursor-pointer opacity-80 hover:opacity-100">
            ×
          </button>
        </div>
      )}
      {Object.entries({
        global: bi('全局', 'Global'),
        reader: bi('阅读器', 'Reader'),
        library: bi('文献库', 'Library'),
        mindmap: bi('思维导图', 'Mind map'),
      }).map(([scope, name]) => (
        <section key={scope}>
          <h3 className="font-semibold py-2" style={{ color: 'var(--accent)' }}>
            {name}
          </h3>
          {actions
            .filter((a) => a.scope === scope)
            .map((a) => (
              <div className="flex gap-2 items-center py-1" key={a.id}>
                <span className="flex-1">{bi(a.zh, a.en)}</span>
                {readOnly || !a.customizable ? (
                  <kbd>{formatShortcutList(keys[a.id]) || '—'}</kbd>
                ) : (
                  <>
                    {[0, 1].map((i) => {
                      const bound = keys[a.id][i]
                      return (
                        <span key={i} className="inline-flex items-center gap-0.5">
                          <button
                            className={button}
                            onBlur={() => setRecord('')}
                            onClick={(e) => {
                              e.currentTarget.focus()
                              setRecord(a.id + i)
                            }}
                            onKeyDown={(e) => {
                              if (record !== a.id + i) return
                              e.preventDefault()
                              e.stopPropagation()
                              if (e.key === 'Escape') {
                                setRecord('')
                                return
                              }
                              const combo = formatShortcutEvent(e.nativeEvent, a.allowBareKey)
                              if (!combo) return
                              setRecord('')
                              const next = [...keys[a.id]]
                              next[Math.min(i, next.length)] = combo
                              void change(a.id, next)
                            }}
                          >
                            {record === a.id + i ? bi('请按键…', 'Press a key…') : bound ? formatShortcutLabel(bound) : '+'}
                          </button>
                          {bound && (
                            <button
                              type="button"
                              title={bi('清除此键位', 'Clear binding')}
                              aria-label={bi(`清除 ${a.zh} 键位 ${formatShortcutLabel(bound)}`, `Clear ${a.en} binding ${formatShortcutLabel(bound)}`)}
                              className="px-1.5 py-1 text-xs opacity-60 hover:opacity-100 cursor-pointer"
                              onClick={() => {
                                const next = keys[a.id].filter((_, idx) => idx !== i)
                                void change(a.id, next)
                              }}
                            >
                              ×
                            </button>
                          )}
                        </span>
                      )
                    })}
                    <button onClick={() => void change(a.id, preset()[a.id])}>{bi('重置', 'Reset')}</button>
                  </>
                )}
              </div>
            ))}
        </section>
      ))}
    </fieldset>
  )
}
