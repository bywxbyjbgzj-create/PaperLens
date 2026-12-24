import { useState } from 'react'
import { ArrowUpRight, Atom, Binary, BookOpen, Check, Dna, Globe, Grid2X2, List, Search, ShieldCheck } from 'lucide-react'
import type { CatalogPackItem, MarketCategory } from '../../types'
import { useI18n } from '../../i18n'

export function categoriesFor(categories: MarketCategory[], items: CatalogPackItem[]) {
  const index = new Map(categories.map(c => [c.id, c]))
  for (const item of items) {
    for (const id of item.categories ?? [item.category]) {
      if (!index.has(id)) index.set(id, { id, name: id })
    }
  }
  function contains(item: CatalogPackItem, category: string) {
    return (item.categories ?? [item.category]).some(id => {
      let current: string | undefined = id
      while (current) {
        if (category === current) return true
        current = index.get(current)?.parentId
      }
      return false
    })
  }
  const tree = (parentId?: string, depth = 0): Array<MarketCategory & { depth: number; count: number }> =>
    [...index.values()].filter(c => (c.parentId || undefined) === parentId).flatMap(c => [
      { ...c, depth, count: items.filter(p => contains(p, c.id)).length },
      ...tree(c.id, depth + 1),
    ])
  return { options: tree(), contains }
}

export type CatalogFilter = 'all' | 'offline' | 'updates'

interface Props {
  filter: CatalogFilter
  onFilter: (value: CatalogFilter) => void
  items: CatalogPackItem[]
  category: string
  groups: ReturnType<typeof categoriesFor>
  onSelect: (item: CatalogPackItem) => void
  query: string
  onSearch: (value: string) => void
  loading: boolean
  indexSynced?: boolean
}

function formatSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function Catalog({ filter, onFilter, items, category, groups, onSelect, query, onSearch, loading, indexSynced = false }: Props) {
  const { bi } = useI18n()
  const [list, setList] = useState(false)
  const group = groups.options.find(c => c.id === category)
  const q = query.trim().toLowerCase()
  const matches = items.filter(item =>
    (!category || groups.contains(item, category)) &&
    (!q || [item.name, item.nameEn, item.author, item.domain, item.description, ...(item.tags ?? [])]
      .join(' ').toLowerCase().includes(q)))
  const offline = matches.filter(item => item.sourceType === 'builtin' || item.sourceType === 'trial' ||
    (item.sourceType === 'official' && item.cached))
  const updates = matches.filter(item => item.updateAvailable)
  const visible = filter === 'offline' ? offline : filter === 'updates' ? updates : matches
  const filters = [
    ['all', bi('全部', 'All'), matches.length],
    ['offline', bi('可离线预览', 'Available offline'), offline.length],
    ['updates', bi('有更新', 'Updates'), updates.length],
  ] as const
  return <>
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="mr-auto text-lg font-semibold">{group ? bi(group.name, group.nameEn || group.name) : bi('全部学科', 'All disciplines')}</h2>
      <label className="mk-search max-w-sm"><Search size={15} />
        <input value={query} onChange={e => onSearch(e.target.value)} placeholder={bi('搜索术语包、领域或作者', 'Search packs, fields or authors')} />
      </label>
      <button className="mk-btn" aria-label={bi('切换视图', 'Toggle layout')} onClick={() => setList(!list)}>
        {list ? <Grid2X2 size={15} /> : <List size={15} />}
      </button>
    </div>
    <div className="flex flex-wrap gap-1.5 mt-3 mb-4" role="group" aria-label={bi('筛选术语包', 'Filter packs')}>
      {filters.map(([key, label, count]) => <button key={key} type="button" aria-pressed={filter === key}
        onClick={() => onFilter(key)} className="mk-btn"
        style={filter === key ? { background: 'var(--accent-soft)', color: 'var(--accent)', borderColor: 'var(--accent)' } : undefined}>
        {label} <span className="tabular-nums">{count}</span>
      </button>)}
      {!indexSynced && q && (
        <span className="mk-muted self-center ml-auto text-xs">
          {bi('尚未同步推荐索引，当前仅按词包元数据搜索', 'Indexes unsynced — searching metadata only')}
        </span>
      )}
    </div>
    {loading && !visible.length ? <div className="mk-empty">{bi('正在读取目录…', 'Loading catalog…')}</div> :
      !visible.length ? <div className="mk-empty">{filter === 'updates' ? bi('当前范围内没有可用更新。', 'No updates in this selection.') :
        filter === 'offline' ? bi('当前范围内没有离线包。联网预览官方包后，可在这里找到它。', 'No offline packs here. Preview an official pack online first.') :
        bi('未找到匹配的术语包，请更换搜索词或学科。', 'No matches. Try another search or discipline.')}</div> :
      <div className={list ? 'mk-list' : 'mk-grid'}>
        {visible.map(item => {
          const icon = item.category === 'AI' ? [Binary, 'method'] as const :
            item.category === 'Math' ? [Atom, 'formula'] as const :
            item.category === 'Biology' ? [Dna, 'experiment'] as const : [BookOpen, 'neutral'] as const
          const Icon = icon[0]
          return <button key={item.sourceType + (item.registryId || '') + item.id + item.downloadUrl}
            className="mk-card" onClick={() => onSelect(item)}>
            <div className="flex items-center gap-2">
              <span className="mk-icon" style={{ background: 'var(--mm-' + icon[1] + '-soft)', color: 'var(--mm-' + icon[1] + ')' }}>
                <Icon size={19} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-sm font-semibold">{item.name}</div>
                <div className="mk-muted mt-1 flex items-center gap-1">
                  {item.sourceType === 'trial' ? <BookOpen size={12} /> : item.sourceType === 'remote_url' ? <Globe size={12} /> : <ShieldCheck size={12} />}
                  {item.sourceType === 'trial' ? bi('离线试用 · 待审核', 'Offline trial · Unreviewed') : item.sourceType === 'builtin' ? bi('内置离线', 'Bundled') : item.sourceType === 'official' ?
                    bi('官方目录', 'Official catalog') : bi('第三方', 'Third party') + ' · ' + item.registryName}
                  <span className="ml-1">v{item.version}</span>
                </div>
              </div>
            </div>
            <p className="line-clamp-2 leading-5 text-[var(--text-secondary)]">{item.description || item.domain}</p>
            <div className="mt-auto flex flex-wrap items-center gap-2">
              <span className="mk-muted mr-auto">
                {item.termCount || '—'} {bi('条', 'entries')}
                {item.sizeBytes ? ` · ${formatSize(item.sizeBytes)}` : ''}
                {' · '}{item.license === 'NOASSERTION' ? bi('许可未声明', 'No license declared') : item.license}
              </span>
              {item.requiresUpgrade && (
                <span className="mk-chip" style={{ color: 'var(--status-warn)' }}>{bi('需升级客户端', 'Upgrade required')}</span>
              )}
              {item.quality?.entryLevel === 'basic' && (
                <span className="mk-chip">{bi('双语基础', 'Basic bilingual')}</span>
              )}
              {item.sourceType === 'official' && item.cached && (
                <span className="mk-chip">{bi('已缓存', 'Cached')}</span>
              )}
              {item.updateAvailable && <span className="mk-chip" style={{ background: 'var(--accent-soft)', color: 'var(--accent)' }}>{bi('可更新', 'Update')} v{item.version}</span>}
              {item.installed && <span className="mk-chip"><Check size={12} />{bi('已安装', 'Installed')}</span>}
              <span className="mk-back">{item.requiresUpgrade ? bi('暂不可装', 'Locked') : item.sourceType === 'official' && !item.cached ? bi('下载预览', 'Download preview') : bi('查看详情', 'Details')}<ArrowUpRight size={14} /></span>
            </div>
          </button>
        })}
      </div>}
  </>
}
