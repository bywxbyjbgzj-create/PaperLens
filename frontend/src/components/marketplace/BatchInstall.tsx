import { useEffect, useRef, useState } from 'react'
import { api } from '../../api/client'
import { useI18n } from '../../i18n'
import type { TermJob, TermPackCatalogResponse } from '../../types'

type Row = { packId: string; error?: string; installed?: boolean; addedCount?: number; skippedCount?: number }
type Result = { sessionId?: string; prepared?: Row[]; succeeded?: Row[]; failed?: Row[]; notStarted?: string[] }
const pendingKey = 'paperlens.market.pendingBatch'

export function BatchInstall({ catalog, applied }: {
  catalog: TermPackCatalogResponse
  applied: (message: string) => Promise<void>
}) {
  const { bi } = useI18n()
  const [ids, setIds] = useState<string[]>([])
  const [pending, setPending] = useState(() => localStorage.getItem(pendingKey) || '')
  const [starting, setStarting] = useState(false)
  const [job, setJob] = useState<TermJob>()
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const unprepared = useRef<Row[]>([])
  const done = useRef(applied)
  done.current = applied
  const busy = !!pending || starting
  const result = (job?.result || {}) as Result
  const failed = result.failed || []
  const ready = job?.status === 'completed' && job.action === 'prepare_group' && !!result.sessionId && !!result.prepared?.length
  const items = catalog.official.filter(p => p.groupId && !p.requiresUpgrade)
  const selected = items.filter(p => ids.includes(p.id))

  useEffect(() => {
    if (!pending) return
    const ctrl = new AbortController()
    let timer = 0
    const poll = async () => {
      try {
        const st = await api.getTermJob(pending, ctrl.signal)
        if (ctrl.signal.aborted) return
        if (st.action === 'install_group' && st.result && unprepared.current.length) {
          const r = st.result as Result
          st.result = { ...r, failed: [...unprepared.current, ...(r.failed || [])] }
          st.failed += unprepared.current.length
        }
        setJob(st)
        if (!['completed', 'failed', 'interrupted', 'cancelled'].includes(st.status)) {
          timer = window.setTimeout(poll, 350)
          return
        }
        localStorage.removeItem(pendingKey)
        setPending('')
        const r = (st.result || {}) as Result
        if (st.action === 'install_group') setIds([...(r.failed || []).map(row => row.packId), ...(r.notStarted || [])])
        else if (r.failed?.length) setIds(r.failed.map(row => row.packId))
        if (st.status !== 'completed') setError(st.error || st.status)
        if (st.action === 'install_group') {
          const count = (r.succeeded || []).filter(row => row.installed).length
          await done.current(bi(`已安装 ${count} 个包，失败 ${st.failed} 个`, `Installed ${count} packs, ${st.failed} failed`))
        }
      } catch (e) {
        if (!ctrl.signal.aborted) setError(String(e))
      }
    }
    void poll()
    return () => { ctrl.abort(); window.clearTimeout(timer) }
  }, [pending, retry])

  async function start(install: boolean) {
    if (busy) return
    setStarting(true)
    setError('')
    try {
      unprepared.current = install ? failed : []
      const action = install ? 'install_group' : 'prepare_group'
      const payload = install
        ? { sessionId: result.sessionId, conflictMode: 'keep_local' }
        : { packIds: selected.map(p => p.id) }
      const next = await api.createTermJob(action, payload, crypto.randomUUID())
      localStorage.setItem(pendingKey, next.id)
      setJob(next)
      setPending(next.id)
    } catch (e) { setError(String(e)) }
    finally { setStarting(false) }
  }

  return <details className="mb-3 rounded-lg border p-2 text-xs" style={{ borderColor: 'var(--border)' }} open={busy || !!job || !!error || undefined}>
    <summary className="cursor-pointer font-semibold">{bi('组合安装', 'Batch install')}</summary>
    <fieldset disabled={busy} className="mt-2 flex flex-wrap items-center gap-2">
      <button className="mk-btn" onClick={() => { setJob(undefined); setIds(items.map(p => p.id)) }}>{bi('全选', 'Select all')}</button>
      <button className="mk-btn" onClick={() => { setJob(undefined); setIds([]) }}>{bi('清空', 'Clear')}</button>
      <div className="w-full max-h-44 overflow-auto">
        {items.map(p => <label key={p.id} className="flex items-center gap-2 py-1">
          <input type="checkbox" checked={ids.includes(p.id)} onChange={e => {
            setJob(undefined)
            setIds(e.target.checked ? [...ids, p.id] : ids.filter(id => id !== p.id))
          }} />
          {bi(p.name, p.nameEn || p.name)} · {p.termCount} · {p.license}
        </label>)}
      </div>
      <button className="mk-btn" disabled={!selected.length} onClick={() => void start(false)}>
        {failed.length ? bi('重新准备失败项', 'Retry failed packs') : bi('下载并预览', 'Download and preview')} ({selected.length})
      </button>
      {ready && <>
        <span>{bi('保留本地修改。新包全局生效，更新保留原范围。', 'Keep local edits. New packs apply globally. Updates keep their scope.')}</span>
        <button className="mk-btn" onClick={() => void start(true)}>{bi('确认安装', 'Confirm install')} ({result.prepared?.length})</button>
        <button className="mk-btn" onClick={() => setJob(undefined)}>{bi('放弃预览', 'Discard preview')}</button>
      </>}
    </fieldset>
    {pending && <button className="mk-btn" onClick={() => void api.cancelTermJob(pending).catch(e => setError(String(e)))}>
      {bi('取消任务', 'Cancel job')} {job?.completed || 0}/{job?.total || 0}
    </button>}
    <div role="status" className="max-h-32 overflow-auto break-all">
      {result.prepared?.map(row => <div key={row.packId}>{bi('已验证', 'Verified')} · {row.packId}</div>)}
      {result.succeeded?.map(row => <div key={row.packId}>{row.packId} · {bi('新增', 'Added')} {row.addedCount} · {bi('跳过', 'Skipped')} {row.skippedCount}</div>)}
      {failed.map(row => <div key={row.packId}>{row.packId} · {row.error}</div>)}
      {error && <div role="alert">{error} {pending && <>
        <button className="mk-btn" onClick={() => { setError(''); setRetry(retry + 1) }}>{bi('重新查询', 'Retry status')}</button>
        <button className="mk-btn" onClick={() => { localStorage.removeItem(pendingKey); setPending(''); setError('') }}>{bi('停止跟踪', 'Stop tracking')}</button>
      </>}</div>}
    </div>
  </details>
}
