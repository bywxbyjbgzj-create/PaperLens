import { useEffect, useMemo, useState } from 'react'
import { api } from '../../api/client'
import { useI18n } from '../../i18n'
import type { CatalogPackItem, Paper } from '../../types'

type Result = Awaited<ReturnType<typeof api.paperCoverage>>

function fmtBytes(b?: number): string {
  if (!b || b <= 0) return ''
  if (b < 1024 * 1024) return `${Math.max(1, Math.round(b / 1024))} KB`
  return `${(b / (1024 * 1024)).toFixed(1)} MB`
}

export function Coverage({ papers, id, select, items, loading, installed, preview, onSyncIndexes, syncingIndexes }: {
  papers: Paper[]; id: string; select: (id: string) => void; items: CatalogPackItem[]
  loading: boolean; installed: () => void; preview: (item: CatalogPackItem) => void
  onSyncIndexes?: () => void; syncingIndexes?: boolean
}) {
  const { bi } = useI18n()
  const [data, setData] = useState<Result>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [limit, setLimit] = useState(50)
  const [query, setQuery] = useState('')
  const [missingOnly, setMissingOnly] = useState(false)
  const [selectedIds, setSelectedIds] = useState<string[]>([])

  const filtered = data?.details.filter(t => (!missingOnly || !t.covered) &&
    [t.name, t.translation].some(s => s?.toLowerCase().includes(query.trim().toLowerCase()))) ?? []

  useEffect(() => {
    setQuery('')
    setMissingOnly(false)
    setSelectedIds([])
    setData(undefined)
    setLimit(50)
    setError(false)
    if (!id || loading) return
    const controller = new AbortController()
    api.paperCoverage(id, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [id, loading, retry])

  const pct = data?.total ? Math.round(100 * data.covered / data.total) : null
  const bilingualCount = data?.bilingual ?? data?.covered ?? 0
  const definedCount = data?.defined ?? 0
  const textScopeLabel = data?.scope?.textScope === 'full_text'
    ? bi('含已提取正文', 'includes extracted text')
    : data?.scope?.textScope === 'title_abstract_only'
      ? bi('仅标题和摘要', 'title and abstract only')
      : bi('无可分析文本（可能为扫描件）', 'no extractable text')
  const indexStatusLabel = data?.scope?.indexStatus === 'synced'
    ? bi(`推荐索引已同步 (${data.scope.syncedIndexes ?? 0}/${data.scope.totalIndexes ?? 0})`, `Indexes synced (${data.scope.syncedIndexes ?? 0}/${data.scope.totalIndexes ?? 0})`)
    : data?.scope?.indexStatus === 'partial'
      ? bi(`部分索引可用 (${data.scope.syncedIndexes ?? 0}/${data.scope.totalIndexes ?? 0})`, `Partial indexes (${data.scope.syncedIndexes ?? 0}/${data.scope.totalIndexes ?? 0})`)
      : data?.scope?.indexStatus === 'stale'
        ? bi('索引已过期', 'Indexes stale')
        : bi('尚未同步外部索引（仅用本地可读词包估算）', 'External indexes unsynced (local packs only)')

  const selectedSummary = useMemo(() => {
    if (!data || !selectedIds.length) return null
    const chosen = data.recommendations.filter(r => selectedIds.includes(r.id))
    const estAdded = chosen.reduce((sum, r) => sum + (r.additional ?? r.gain), 0)
    const totalBytes = chosen.reduce((sum, r) => sum + (r.sizeBytes ?? 0), 0)
    return { count: chosen.length, estAdded: Math.min(estAdded, data.missing ?? estAdded), totalBytes }
  }, [data, selectedIds])

  return <section className="space-y-4">
    <div className="flex flex-wrap items-center gap-2">
      <h2 className="text-lg font-semibold mr-auto">{bi('论文术语覆盖率', 'Paper terminology coverage')}</h2>
      {onSyncIndexes && (
        <button className="mk-btn" disabled={syncingIndexes} onClick={onSyncIndexes}>
          {syncingIndexes ? bi('同步索引中…', 'Syncing…') : bi('同步推荐索引', 'Sync indexes')}
        </button>
      )}
    </div>
    <select className="w-full p-2 rounded-lg border text-sm" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
      value={id} onChange={e => select(e.target.value)} aria-label={bi('选择论文', 'Select paper')}>
      {!papers.length && <option value="">{bi('暂无论文', 'No papers')}</option>}
      {papers.map(p => <option key={p.id} value={p.id}>{p.title || p.shortTitle}</option>)}
    </select>
    {!id ? <div className="mk-empty">{bi('请先导入论文', 'Import a paper first')}</div> : error ?
      <button className="mk-btn" onClick={() => setRetry(n => n + 1)}>{bi('分析失败，点击重试', 'Analysis failed. Retry')}</button>
      : !data ? <div className="mk-empty">{bi('正在本地分析…', 'Analyzing locally…')}</div> : <>
      <div className="rounded-xl p-4 space-y-2.5" style={{ background: 'var(--accent-soft)' }}>
        <div className="flex flex-wrap items-center gap-4">
          <strong className="text-3xl tabular-nums" style={{ color: 'var(--accent)' }}>
            <span className="block text-xs font-medium">{bi('已识别概念覆盖率', 'Recognized concepts')}</span>
            {pct == null ? '—' : pct + '%'}
          </strong>
          <div className="space-y-1 text-xs">
            <div className="text-sm font-medium">
              {bi(`已安装 ${data.covered} / 可识别 ${data.total}`, `Installed ${data.covered} / Recognized ${data.total}`)}
              {data.total === 1 && <span className="ml-2 mk-chip">{bi('样本有限', 'Limited sample')}</span>}
            </div>
            <div className="flex flex-wrap gap-3 tabular-nums">
              <span>{bi(`双语 ${bilingualCount} / ${data.total}`, `Bilingual ${bilingualCount} / ${data.total}`)}</span>
              <span>{bi(`有简释 ${definedCount} / ${data.total}`, `Defined ${definedCount} / ${data.total}`)}</span>
              {(data.ambiguousCount ?? 0) > 0 && (
                <span className="mk-muted">{bi(`歧义未计入 ${data.ambiguousCount} 处`, `${data.ambiguousCount} ambiguous excluded`)}</span>
              )}
            </div>
          </div>
        </div>
        {pct != null && <div className="h-1.5 rounded-full" style={{ background: 'var(--border)' }}>
          <div className="h-full rounded-full" style={{ width: pct + '%', background: 'var(--accent)' }} />
        </div>}
        <p className="text-xs leading-5">
          {bi(
            `本地分析（零外发） · ${textScopeLabel} · ${indexStatusLabel} · 对照个人词条和 ${data.scanned} 个本地可读包/索引。`,
            `Offline local analysis · ${textScopeLabel} · ${indexStatusLabel} · Personal terms and ${data.scanned} local readable packs/indexes.`,
          )}
        </p>
      </div>
      {selectedSummary && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl p-2.5 text-xs" style={{ background: 'var(--bg-canvas)', border: '1px solid var(--accent-border)' }}>
          <span>
            {bi(
              `已选 ${selectedSummary.count} 包 · 合计预计新增约 ${selectedSummary.estAdded} 词${selectedSummary.totalBytes ? ` · ${fmtBytes(selectedSummary.totalBytes)}` : ''}`,
              `Selected ${selectedSummary.count} packs · est. +${selectedSummary.estAdded} terms${selectedSummary.totalBytes ? ` · ${fmtBytes(selectedSummary.totalBytes)}` : ''}`,
            )}
          </span>
          <button className="mk-btn ml-auto" onClick={() => setSelectedIds([])}>{bi('清空勾选', 'Clear')}</button>
        </div>
      )}
      {data.total > 0 && <details>
        <summary className="cursor-pointer text-sm">{bi(`匹配明细 · ${data.total - data.covered} 个未覆盖`, `Matches · ${data.total - data.covered} uncovered`)}</summary>
        <div className="flex flex-wrap items-center gap-3 my-2 text-sm">
          <input type="search" className="flex-1 min-w-32 p-2 rounded-lg border" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
            value={query} placeholder={bi('搜索中英文术语', 'Search English or Chinese')} aria-label={bi('搜索明细', 'Search matches')}
            onChange={e => { setQuery(e.target.value); setLimit(50) }} />
          <label><input type="checkbox" checked={missingOnly} onChange={e => { setMissingOnly(e.target.checked); setLimit(50) }} /> {bi('仅未覆盖', 'Missing only')}</label>
        </div>
        {!filtered.length && <p className="mk-muted">{bi('没有符合条件的术语', 'No matching terms')}</p>}
        <div className="mt-2 max-h-56 overflow-y-auto">
          {filtered.slice(0, limit).map(t => <div key={t.id || t.name} className="flex items-center gap-3 py-1 text-sm">
            <span className="flex-1 break-words min-w-0">
              {t.name} {t.translation && <small className="mk-muted">{t.translation}</small>}
              {t.covered && t.hasDefinition === false && <small className="ml-1 mk-muted">{bi('（仅译名）', '(no def)')}</small>}
            </span>
            <span className="mk-muted">× {t.hits}</span>
            <span style={{ color: t.covered ? 'var(--text-muted)' : 'var(--accent)' }}>
              {t.covered ? bi('已覆盖', 'Covered') : bi('待补充', 'Missing')}
            </span>
          </div>)}
          {limit < filtered.length && <button className="mk-btn" onClick={() => setLimit(n => n + 50)}>{bi('加载更多', 'Load more')}</button>}
        </div>
      </details>}
      {data.candidates?.length > 0 && <div>
        <h3 className="font-semibold">{bi('可能未收录的术语', 'Possible glossary gaps')}</h3>
        <p className="mk-muted my-1">{bi('按缩写和短语特征提取，最多展示 20 项，未计入上方覆盖率分母。', 'Up to 20 heuristic suggestions, excluded from coverage denominator.')}</p>
        <div className="flex flex-wrap gap-2">
          {(data.candidateDetails?.length ? data.candidateDetails : data.candidates.map(c => ({ phrase: c, hits: 0, reason: 'unlisted_phrase' }))).map(c => (
            <span key={c.phrase} className="mk-chip" title={bi('未收录候选短语', 'Unlisted candidate')}>
              {c.phrase}{c.hits > 1 ? ` ×${c.hits}` : ''}
            </span>
          ))}
        </div>
      </div>}
      <h3 className="font-semibold">{bi('推荐补充', 'Recommended additions')}</h3>
      <p className="mk-muted">{bi('按剩余缺词的位置权重（标题 4 / 摘要 2 / 正文 1，上限 10）确定性排序。预览前请留意冲突策略。', 'Ranked deterministically by remaining missing concept weight (title 4 / abstract 2 / body 1, cap 10).')}</p>
      {!data.recommendations.length && <p>{data.total ? bi('当前可比对的词包已覆盖全部识别概念或暂无更多建议。', 'No more suggestions from available packs.') :
        bi('未识别到术语，请检查 PDF 是否含文本或先同步推荐索引。', 'No recognized terms. Check PDF text or sync recommendation indexes.')}</p>}
      {data.recommendations.filter(r => !r.duplicateOf).map(row => {
        const item = items.find(x => x.id === row.id && x.sourceType !== 'remote_url')
        if (!item && !row.installed) return null
        const checked = selectedIds.includes(row.id)
        const actionLabel = row.action === 'enable'
          ? bi('已安装未启用 · 去启用', 'Enable pack')
          : row.action === 'adjust_scope'
            ? bi('文件夹不匹配 · 调整范围', 'Adjust scope')
            : row.action === 'update'
              ? bi('预览更新', 'Preview update')
              : bi('预览术语包', 'Preview pack')
        return <div key={row.id} className="flex flex-wrap gap-3 items-center rounded-xl p-3 border" style={{ borderColor: checked ? 'var(--accent)' : 'var(--border)' }}>
          {!row.installed && (
            <input
              type="checkbox"
              checked={checked}
              aria-label={bi(`勾选 ${item?.name || row.id}`, `Select ${item?.name || row.id}`)}
              onChange={e => setSelectedIds(prev => e.target.checked ? [...prev, row.id] : prev.filter(x => x !== row.id))}
            />
          )}
          <div className="flex-1 min-w-40">
            <strong>{item?.name || row.id}</strong>
            <span className="ml-2 text-xs" style={{ color: 'var(--accent)' }}>{bi(`可补 ${row.gain} 词`, `+${row.gain} terms`)}</span>
            {row.sizeBytes ? <span className="ml-2 mk-muted text-xs">{fmtBytes(row.sizeBytes)}</span> : null}
            {row.additional < row.gain && <p className="mk-muted">{bi(`去重后另补 ${row.additional} 词`, `${row.additional} more after previous suggestions`)}</p>}
            {row.alternatives && row.alternatives.length > 0 && (
              <p className="mk-muted">{bi('等价替代包：', 'Alternatives: ')}{row.alternatives.join(', ')}</p>
            )}
            <p className="mk-muted mt-1">{row.examples.join(' · ')}</p>
          </div>
          {row.installed ? <button className="mk-btn" onClick={installed}>{actionLabel}</button>
            : item && <button className="mk-btn mk-primary" onClick={() => preview(item)}>{actionLabel}</button>}
        </div>
      })}
    </>}
  </section>
}
