import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, BookOpen, ChevronLeft, ChevronRight, ExternalLink, Search } from 'lucide-react'
import { api } from '../../api/client'
import { useI18n } from '../../i18n'
import type { Collection, PackPreview, TermPack } from '../../types'
import { getCollectionPath } from '../../utils/collections'

type Mode = 'keep_local' | 'coexist' | 'overwrite_pack_only' | 'overwrite_all'
interface Props {
  preview: PackPreview
  installed?: TermPack
  collections: Collection[]
  activeId: string
  busy: boolean
  onBack: () => void
  onInstall: (mode: Mode, folders?: string[], syncRemoved?: boolean) => void
}

const pageSize = 25

function Source({ url, title }: { url?: string; title?: string }) {
  if (!url || !/^https?:\/\//i.test(url)) return <span>{title}</span>
  return <a className="inline-flex items-center gap-1 underline" href={url} target="_blank" rel="noreferrer">
    {title || url}<ExternalLink size={11} />
  </a>
}

export function PackDetail({ preview, installed, collections, activeId, busy, onBack, onInstall }: Props) {
  const { bi } = useI18n()
  const { pack, previewId } = preview
  const versionDiff = preview.versionDiff ?? null
  const [view, setView] = useState<'terms' | 'about' | 'sources' | 'diff'>('terms')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [page, setPage] = useState(0)
  const scrollArea = useRef<HTMLDivElement>(null)
  const turnPage = (next: number) => {
    setPage(next)
    scrollArea.current?.scrollTo(0, 0)
  }
  const [mode, setMode] = useState<Mode>('keep_local')
  const [confirmed, setConfirmed] = useState(false)
  const [syncRemoved, setSyncRemoved] = useState(false)
  const folders = collections.filter(c => !['all', 'col-all', 'col-inbox', 'col-trash'].includes(c.id))
  const [scope, setScope] = useState(installed ? 'keep' : folders.some(c => c.id === activeId) ? activeId : '')
  const conflicts = useMemo(() => new Set(preview.conflicts), [preview])
  const aliasConflictsByIdx = useMemo(() => {
    const map = new Map<number, string[]>()
    for (const ac of preview.aliasConflicts ?? []) {
      const list = map.get(ac.index) ?? []
      list.push(`${ac.matchedSurface} ↔ ${ac.existingTermEn}`)
      map.set(ac.index, list)
    }
    return map
  }, [preview])
  const untrusted = ['remote_url', 'local_file', 'folder_gen'].includes(pack.sourceType)
  const rights = pack.license === 'NOASSERTION' ? bi('未声明许可', 'No license declared') : pack.license
  const totalPackTerms = pack.termCount ?? pack.terms.length
  const sourceCount = pack.terms.filter(t => t.sourceUrl || t.sources?.length).length
  const isServerPaged = Boolean(preview.summaryOnly && previewId)
  const [serverPageItems, setServerPageItems] = useState<PackPreview['pack']['terms'] | null>(null)
  const [serverTotal, setServerTotal] = useState<number>(totalPackTerms)
  useEffect(() => {
    if (!isServerPaged || !previewId || (view !== 'terms' && view !== 'sources')) return
    const ctrl = new AbortController()
    const mappedFilter = filter === 'new' ? 'missing_only' : filter === 'existing' ? 'conflicts' : 'all'
    api.getPreviewEntries(previewId, { q: query, filter: mappedFilter, offset: page * pageSize, limit: pageSize }, ctrl.signal)
      .then(res => {
        if (!ctrl.signal.aborted) {
          setServerPageItems(res.items)
          setServerTotal(res.total)
        }
      })
      .catch(() => { /* keep initial loaded entries on transient error */ })
    return () => ctrl.abort()
  }, [isServerPaged, previewId, view, query, filter, page])
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    return pack.terms.map((term, i) => ({ term, i })).filter(({ term, i }) => {
      if (filter === 'new' && conflicts.has(i)) return false
      if (filter === 'existing' && !conflicts.has(i)) return false
      if (filter === 'sources' && !term.sourceUrl && !term.sources?.length) return false
      if (filter === 'reviewed' && !term.verified) return false
      return !q || [term.termEn, term.termZh, ...term.aliases, term.briefDef, term.detailDef,
        term.sourceName, term.domain, ...(term.sources || []).flatMap(s => [s.title, s.name, s.doi])].join(' ').toLowerCase().includes(q)
    })
  }, [pack, filter, conflicts, query])
  const displayCount = isServerPaged ? serverTotal : matches.length
  const total = Math.max(1, Math.ceil(displayCount / pageSize))
  const displayRows = isServerPaged && serverPageItems
    ? serverPageItems.map((term, i) => ({ term, i: page * pageSize + i }))
    : matches.slice(page * pageSize, (page + 1) * pageSize)
  return <div className="flex h-full min-h-0 flex-col">
    <div className="market-body flex-1 overflow-y-auto" key={view} ref={scrollArea}>
      <button className="mk-back" onClick={onBack}><ArrowLeft size={14} />{bi('返回', 'Back')}</button>
      <h2 className="mt-3 text-xl font-semibold">{pack.name}</h2>
      <p className="mk-muted mt-1">
        {pack.nameEn} {pack.author} · v{pack.version} · {totalPackTerms} {bi('条术语', 'entries')} · {rights}
        {pack.quality && (
          <>
            {' · '}{bi('双语', 'Bilingual')} {Math.round((pack.quality.bilingualRate ?? 0) * 100)}%
            {' · '}{bi('简释', 'Defs')} {Math.round((pack.quality.briefDefRate ?? 0) * 100)}%
            {' · '}AI {Math.round((pack.quality.aiRate ?? 0) * 100)}%
            {' · '}{bi('人工复核', 'Reviewed')} {Math.round((pack.quality.humanReviewedRate ?? 0) * 100)}%
          </>
        )}
      </p>
      {pack.sourceType === 'official' && pack.integrity?.signed && (
        <p className="mk-muted mt-1">
          {bi('已验证官方签名', 'Signature verified')} · {pack.integrity.fromCache
            ? bi('使用本地缓存', 'Loaded from cache')
            : pack.integrity.cached ? bi('已缓存，可离线预览', 'Cached for offline preview') : bi('在线预览', 'Online preview')}
        </p>
      )}
      {untrusted && <p className="mk-warning">{bi('非官方来源。作者及核验声明来自文件，请自行核对。', 'Unofficial source. Check the publisher and review claims before use.')}</p>}
      {pack.invalidRows?.length ? <p className="mk-warning">{bi('跳过无效词条，行号', 'Skipped invalid rows')} ({pack.invalidRows.length}) · {pack.invalidRows.slice(0, 50).join(', ')}{pack.invalidRows.length > 50 ? '…' : ''}</p> : null}
      <nav className="mk-tabs">
        {([
          ['terms', bi('词条预览', 'Entries')],
          ...(versionDiff
            ? [['diff', bi(`版本差异 (${versionDiff.added.length + versionDiff.updated.length + versionDiff.removed.length})`, `Version diff (${versionDiff.added.length + versionDiff.updated.length + versionDiff.removed.length})`)]]
            : []),
          ['about', bi('概览', 'Overview')],
          ['sources', bi('来源与许可', 'Sources & rights')],
        ] as Array<['terms' | 'diff' | 'about' | 'sources', string]>).map(([id, label]) =>
          <button key={id} aria-pressed={view === id} onClick={() => { setPage(0); setView(id) }}>{label}</button>)}
      </nav>
      {view === 'diff' && versionDiff ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 rounded-xl p-3 text-xs" style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}>
            <span>
              v{versionDiff.installedVersion} → <strong>v{versionDiff.incomingVersion}</strong>
            </span>
            <span className="mk-chip">+{versionDiff.added.length} {bi('新增', 'added')}</span>
            <span className="mk-chip">~{versionDiff.updated.length} {bi('变更', 'updated')}</span>
            <span className="mk-chip">-{versionDiff.removed.length} {bi('移除', 'removed')}</span>
            <span className="mk-muted ml-auto">{versionDiff.unchangedCount} {bi('条未变化', 'unchanged')}</span>
          </div>
          {versionDiff.added.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold">{bi('新增词条', 'Added')} ({versionDiff.added.length})</div>
              {versionDiff.added.map((a) => (
                <div key={a.entryKey} className="mk-entry">
                  <div className="flex items-center gap-2"><strong>{a.termEn}</strong><span>{a.termZh}</span></div>
                  <p>{a.briefDef}</p>
                </div>
              ))}
            </div>
          )}
          {versionDiff.updated.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold">{bi('更新词条', 'Updated')} ({versionDiff.updated.length})</div>
              {versionDiff.updated.map((u) => (
                <div key={u.entryKey} className="mk-entry">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong>{u.termEn}</strong>
                    <span className="mk-muted">{u.changedFields.join(', ')}</span>
                    {u.hasPersonalOverride && <span className="mk-chip">{bi('有个人修改（保留）', 'Edited locally')}</span>}
                  </div>
                  <p className="mk-muted">{bi('旧：', 'Old: ')}{u.before.termZh} — {u.before.briefDef}</p>
                  <p>{bi('新：', 'New: ')}{u.after.termZh} — {u.after.briefDef}</p>
                </div>
              ))}
            </div>
          )}
          {versionDiff.removed.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-semibold">{bi('新版已删词条', 'Removed in incoming')} ({versionDiff.removed.length})</div>
              {versionDiff.removed.map((r) => (
                <div key={r.entryKey} className="mk-entry">
                  <div className="flex items-center gap-2">
                    <strong>{r.termEn}</strong><span>{r.termZh}</span>
                    {r.hasPersonalOverride && <span className="mk-chip">{bi('有个人修改（自动保留）', 'Personal edit kept')}</span>}
                  </div>
                  <p>{r.briefDef}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : view === 'about' ? <>
        <p className="my-4 leading-6">{pack.description}</p>
        <dl className="mk-meta">
          <dt>ID</dt><dd>{pack.id}</dd>
          <dt>{bi('学科', 'Discipline')}</dt><dd>{pack.categories?.join(' / ') || pack.domain}</dd>
          <dt>{bi('标签', 'Tags')}</dt><dd>{pack.tags?.join(' · ') || '—'}</dd>
          <dt>{bi('语言', 'Languages')}</dt><dd>{pack.languages?.join(' · ') || '—'}</dd>
          <dt>{bi('数据格式', 'Schema')}</dt><dd>V{pack.schemaVersion}</dd>
          <dt>{bi('最低客户端版本', 'Required version')}</dt><dd>{pack.compatibility?.minAppVersion || '—'}</dd>
          <dt>{bi('范围', 'Access')}</dt><dd>{pack.distribution?.access || '—'}</dd>
        </dl>
      </> : <>
        {view === 'sources' && <dl className="mk-meta mb-4">
          <dt>{bi('内容许可', 'License')}</dt><dd><Source url={pack.licensing?.licenseUrl} title={rights} /></dd>
          <dt>{bi('署名', 'Attribution')}</dt><dd>{pack.licensing?.attribution || pack.author || '—'}</dd>
          <dt>{bi('有链接或来源记录', 'Linked or referenced')}</dt><dd>{sourceCount} / {pack.terms.length}</dd>
          <dt>{bi('完整性', 'Integrity')}</dt><dd>{pack.integrity?.signed ? bi('官方签名已验证', 'Official signature verified') :
            pack.sourceType === 'builtin' ? bi('内置文件摘要已验证', 'Bundled checksum verified') : bi('无官方签名信息', 'No official signature information')}</dd>
          {pack.integrity && <><dt>SHA-256</dt><dd>{pack.integrity.sha256}</dd></>}
          {pack.legacyLicense && <><dt>{bi('旧标注待核实', 'Unconfirmed legacy label')}</dt><dd>{pack.legacyLicense}</dd></>}
        </dl>}
        <div className="flex flex-wrap items-center gap-2">
          <label className="mk-search"><Search size={14} />
            <input value={query} placeholder={bi('搜索中英文、别名、释义或出处', 'Search terms, aliases, definitions or sources')}
              onChange={e => { setQuery(e.target.value); setPage(0) }} />
          </label>
          <select className="mk-input" value={filter} onChange={e => { setFilter(e.target.value); setPage(0) }}>
            <option value="all">{bi('全部词条', 'All entries')}</option>
            {previewId && <option value="new">{bi('本地未收录', 'New terms')}</option>}
            {previewId && <option value="existing">{bi('本地同名', 'Same name locally')}</option>}
            <option value="sources">{bi('有来源记录', 'With sources')}</option>
            <option value="reviewed">{bi('已核验', 'Verified')}</option>
          </select>
          <span className="mk-muted">{displayCount} {bi('条', 'entries')}</span>
        </div>
        {displayRows.map(({ term: t, i }) =>
          <article key={i} className="mk-entry">
            <div className="flex flex-wrap items-center gap-2">
              <strong>{t.termEn}</strong><span>{t.hasTranslation === false ? bi('暂无译名', 'No translation') : t.termZh}</span>
              {t.entryLevel === 'basic' && <span className="mk-chip">{bi('基础双语', 'Basic')}</span>}
              {previewId && conflicts.has(i) && <span className="mk-chip">{bi('同名', 'Overlap')}</span>}
              {previewId && aliasConflictsByIdx.has(i) && (
                <span className="mk-chip" title={aliasConflictsByIdx.get(i)?.join('；')}>{bi('别名冲突', 'Alias overlap')}</span>
              )}
              {t.matching?.strictAcronym && <span className="mk-chip">{bi('严格缩写', 'Strict acronym')}</span>}
              {t.matching?.caseSensitive && !t.matching?.strictAcronym && <span className="mk-chip">{bi('区分大小写', 'Case-sensitive')}</span>}
              {t.matching?.sections?.length ? <span className="mk-chip">{t.matching.sections.join(', ')}</span> : null}
              <span className="mk-muted ml-auto">{t.verified ? bi('已核验', 'Verified') :
                t.isAiGenerated ? bi('AI 草稿', 'AI draft') : bi('未核验', 'Unverified')}</span>
            </div>
            {t.aliases.length > 0 && <p className="mk-muted">{t.aliases.join(' · ')}</p>}
            {view === 'terms' && <>
              <p>{t.briefDef || (t.entryLevel === 'basic' ? bi('已有译名，暂无释义', 'Translation available, no definition yet') : '')}</p>
              {(t.detailDef || t.formula || t.relatedTerms?.length) ? <details>
                <summary>{bi('详细释义', 'Full definition')}</summary>
                <p>{t.detailDef}</p>{t.formula && <code>{t.formula}</code>}
                <p>{t.relatedTerms?.join(' · ')}</p>
              </details> : null}
            </>}
            <div className="mk-muted flex flex-wrap gap-2">
              <span>{t.domain}</span>
              <Source title={t.sourceName} url={t.sourceUrl} />
              {view === 'sources' && <span>{t.sourceRights?.author} · {t.sourceRights?.license || rights} {t.sourceRights?.attribution}</span>}
            </div>
            {view === 'sources' && t.sources?.map((s, j) =>
              <div key={j} className="mk-muted"><Source url={s.url} title={s.title || s.name} /> {s.doi} {s.license}</div>)}
          </article>)}
        {!displayRows.length && <div className="mk-empty">{bi('没有符合条件的词条', 'No matching entries')}</div>}
        {total > 1 && <div className="mt-4 flex items-center justify-center gap-3">
          <button className="mk-btn" disabled={!page} onClick={() => turnPage(page - 1)}><ChevronLeft size={14} /></button>
          {page + 1} / {total}
          <button className="mk-btn" disabled={page + 1 === total} onClick={() => turnPage(page + 1)}><ChevronRight size={14} /></button>
        </div>}
      </>}
    </div>
    {previewId && <footer className="mk-footer">
      <span className="mk-muted mr-auto">
        {bi('本地同名', 'Name matches')} {preview.conflictCount ?? conflicts.size} / {totalPackTerms}
        {(preview.aliasConflictCount ?? preview.aliasConflicts?.length ?? 0) > 0 ? ` · ${bi('别名冲突', 'Alias overlap')} ${preview.aliasConflictCount ?? preview.aliasConflicts?.length}` : ''}
      </span>
      <select className="mk-input" aria-label={bi('冲突处理', 'Conflicts')} value={mode}
        onChange={e => { setMode(e.target.value as Mode); setConfirmed(false) }}>
        <option value="keep_local">{bi('保留本地词条', 'Keep local entries')}</option>
        <option value="coexist">{bi('多义词共存（不同包并存）', 'Coexist as separate senses')}</option>
        <option value="overwrite_pack_only">{bi('仅更新同包未修改词条', 'Update unedited pack entries')}</option>
        <option value="overwrite_all">{bi('强制覆盖同名词条', 'Overwrite all matches')}</option>
      </select>
      <select aria-label={bi('安装范围', 'Scope')} className="mk-input" value={scope} onChange={e => setScope(e.target.value)}>
        {installed && <option value="keep">{bi('保留原作用范围', 'Keep current scope')}</option>}
        <option value="">{bi('全局安装', 'All papers')}</option>
        {folders.map(c => <option key={c.id} value={c.id}>{getCollectionPath(collections, c.id)}</option>)}
      </select>
      {versionDiff && versionDiff.removed.length > 0 && (
        <label className="flex items-center gap-1 text-xs">
          <input type="checkbox" checked={syncRemoved} onChange={e => setSyncRemoved(e.target.checked)} />
          {bi(`同步移除已删词条 (${versionDiff.removed.length})`, `Remove deleted (${versionDiff.removed.length})`)}
        </label>
      )}
      {mode === 'overwrite_all' && <label className="text-[var(--status-warn)]"><input type="checkbox" checked={confirmed}
        onChange={e => setConfirmed(e.target.checked)} /> {bi('确认覆盖个人修改', 'Overwrite personal edits')}</label>}
      <button disabled={busy || (mode === 'overwrite_all' && !confirmed)} className="mk-btn mk-primary"
        onClick={() => onInstall(mode, scope === 'keep' ? undefined : scope ? [scope] : [], syncRemoved)}>
        <BookOpen size={14} />{busy ? bi('安装中…', 'Installing…') : bi('确认安装', 'Confirm installation')}
      </button>
    </footer>}
  </div>
}
