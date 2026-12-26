import { useEffect, useRef, useState } from 'react'
import {
  Archive,
  Bookmark,
  ChevronDown,
  CopyCheck,
  Download,
  Search,
  SlidersHorizontal,
  Sparkles,
  Table2,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import type { Paper, ReadStatus, SavedFilter } from '../../types'

export type SortKey = 'added_desc' | 'year_desc' | 'year_asc' | 'title_asc' | 'status'
export type SourceFilter = 'all' | 'zotero' | 'local' | 'missing_pdf'

interface LibraryFilterHeaderProps {
  headerTitle: string
  activeCollectionId: string
  activeSavedFilterId: string | null
  isTrashView: boolean
  trashCount: number
  filteredPapers: Paper[]
  inboxPapers: Paper[]
  query: string
  onQueryChange: (q: string) => void
  statusFilter: 'all' | ReadStatus
  onStatusFilterChange: (s: 'all' | ReadStatus) => void
  sourceFilter: SourceFilter
  onSourceFilterChange: (s: SourceFilter) => void
  sortBy: SortKey
  onSortByChange: (s: SortKey) => void
  allTags: string[]
  selectedTags: string[]
  onToggleTag: (tag: string) => void
  onClearTags: () => void
  tagsStripOpen: boolean
  onToggleTagsStrip: () => void
  hasActiveFilters: boolean
  onClearFilters: () => void
  onSaveFilter: (name: string, filter: SavedFilter['filter']) => Promise<void> | void
  onEmptyTrash: () => void
  onOpenMatrix?: (paperIds: string[], label: string, collectionId?: string | null) => void
  onOpenSmartOrganize: (paperIds: string[], label: string) => void
  onOpenImport: () => void
  onOpenRulesModal: () => void
  onOpenDuplicatesModal: () => void
  onExportAllBib: () => void
  onBackupZip: () => void
}

export function LibraryFilterHeader({
  headerTitle,
  activeCollectionId,
  activeSavedFilterId,
  isTrashView,
  trashCount,
  filteredPapers,
  inboxPapers,
  query,
  onQueryChange,
  statusFilter,
  onStatusFilterChange,
  sourceFilter,
  onSourceFilterChange,
  sortBy,
  onSortByChange,
  allTags,
  selectedTags,
  onToggleTag,
  onClearTags,
  tagsStripOpen,
  onToggleTagsStrip,
  hasActiveFilters,
  onClearFilters,
  onSaveFilter,
  onEmptyTrash,
  onOpenMatrix,
  onOpenSmartOrganize,
  onOpenImport,
  onOpenRulesModal,
  onOpenDuplicatesModal,
  onExportAllBib,
  onBackupZip,
}: LibraryFilterHeaderProps) {
  const { bi, isEn } = useI18n()
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [addingFilterOpen, setAddingFilterOpen] = useState(false)
  const [newFilterName, setNewFilterName] = useState('')
  const moreMenuRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const closeMenu = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const target = e.target as HTMLElement | null
        const inInput = Boolean(
          target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.tagName === 'SELECT' ||
              target.isContentEditable),
        )
        if (inInput || e.isComposing) return
        setMoreMenuOpen(false)
        setAddingFilterOpen(false)
      }
    }
    document.addEventListener('mousedown', closeMenu)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', closeMenu)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [])

  const handleSaveCurrentFilter = async () => {
    const name = newFilterName.trim()
    if (!name) return
    await onSaveFilter(name, {
      query: query.trim() || undefined,
      status: statusFilter,
      source: sourceFilter,
      tags: selectedTags.length > 0 ? selectedTags : undefined,
      collectionId: activeCollectionId,
      sort: sortBy,
    })
    setNewFilterName('')
    setAddingFilterOpen(false)
  }

  return (
    <>
      {/* Clean Header: 1 Secondary (Smart Organize) + 1 Primary (Import) + 1 More Dropdown */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-editorial text-xl font-semibold tracking-tight truncate">
            {isEn && activeCollectionId === 'col-all' && !activeSavedFilterId
              ? 'All Papers'
              : isEn && activeCollectionId === 'col-inbox' && !activeSavedFilterId
                ? 'Inbox'
                : isEn && activeCollectionId === 'col-key-papers' && !activeSavedFilterId
                  ? 'Key Papers'
                  : isEn && activeCollectionId === 'col-to-read' && !activeSavedFilterId
                    ? 'To Read'
                    : isEn && activeCollectionId === 'col-trash' && !activeSavedFilterId
                      ? 'Trash'
                      : headerTitle}
          </h1>
          <p className="text-xs mt-0.5 m-0" style={{ color: 'var(--text-muted)' }}>
            {isTrashView
              ? bi(
                  `回收站共 ${filteredPapers.length} 篇（30 天后自动清理，不会删 Zotero 原文件）`,
                  `${filteredPapers.length} in Trash (auto-purged after 30 days; original Zotero PDFs untouched)`,
                )
              : bi(
                  `共 ${filteredPapers.length} 篇 · 拖卡片到左侧可移动（按住 Ctrl 拖=多分类追加）`,
                  `${filteredPapers.length} papers · Drag onto folders to move (hold Ctrl to add to multiple)`,
                )}
          </p>
        </div>

        {isTrashView ? (
          <div className="flex items-center gap-2">
            {trashCount > 0 && (
              <button
                onClick={onEmptyTrash}
                className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--accent)',
                }}
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>{bi('清空回收站', 'Empty Trash')}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2 relative" ref={moreMenuRef}>
            {onOpenMatrix && (
              <button
                type="button"
                data-open-matrix-btn="true"
                onClick={() => {
                  const colId =
                    activeCollectionId.startsWith('col-all') ||
                    activeCollectionId === 'col-trash' ||
                    activeCollectionId === 'col-inbox' ||
                    activeCollectionId === 'col-key-papers' ||
                    activeCollectionId === 'col-to-read'
                      ? null
                      : activeCollectionId
                  onOpenMatrix(
                    filteredPapers.map((p) => p.id),
                    headerTitle,
                    colId,
                  )
                }}
                disabled={filteredPapers.length === 0}
                title={bi('生成当前筛选/文件夹的横向文献对比矩阵', 'Open side-by-side comparison matrix')}
                className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <Table2 className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
                <span>{bi('对比矩阵', 'Matrix')}</span>
              </button>
            )}

            <button
              type="button"
              data-organize-inbox-btn="true"
              onClick={() =>
                onOpenSmartOrganize(
                  inboxPapers.map((p) => p.id),
                  bi(
                    `未整理论文（${inboxPapers.length} 篇）`,
                    `Uncategorized (${inboxPapers.length})`,
                  ),
                )
              }
              disabled={inboxPapers.length === 0}
              title={bi(
                '仅针对全库尚未归类到具体文件夹的论文运行智能整理',
                'Run Smart Organize on all uncategorized papers only',
              )}
              className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor:
                  inboxPapers.length > 0 ? 'var(--accent-soft)' : 'var(--bg-surface)',
                border: `1px solid ${inboxPapers.length > 0 ? 'var(--accent-border)' : 'var(--border)'}`,
                color: inboxPapers.length > 0 ? 'var(--accent)' : 'var(--text-muted)',
              }}
            >
              <Sparkles className="w-3.5 h-3.5" />
              <span>
                {bi(
                  `一键整理未整理 (${inboxPapers.length})`,
                  `Organize Inbox (${inboxPapers.length})`,
                )}
              </span>
            </button>

            <button
              onClick={() =>
                onOpenSmartOrganize(
                  filteredPapers.map((p) => p.id),
                  headerTitle,
                )
              }
              disabled={filteredPapers.length === 0}
              className="px-3 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Sparkles className="w-3.5 h-3.5" style={{ color: 'var(--accent)' }} />
              <span>{bi('智能整理', 'Organize')}</span>
            </button>

            <button
              onClick={onOpenImport}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-white flex items-center gap-1.5 cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              <Upload className="w-3.5 h-3.5" />
              <span>{bi('导入', 'Import')}</span>
            </button>

            <button
              onClick={() => setMoreMenuOpen((v) => !v)}
              className="px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
              title={bi('更多文献管理工具', 'More library tools')}
            >
              <span>{bi('更多', 'More')}</span>
              <ChevronDown className="w-3.5 h-3.5" />
            </button>

            {moreMenuOpen && (
              <div
                className="animate-bubble absolute right-0 top-10 z-40 w-[204px] rounded-xl p-1 text-xs space-y-0.5"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  boxShadow: 'var(--popover-shadow)',
                }}
              >
                <button
                  onClick={() => {
                    setMoreMenuOpen(false)
                    onOpenRulesModal()
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <SlidersHorizontal className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  <span>{bi('离线分类规则表', 'Classification Rules')}</span>
                </button>
                <button
                  onClick={() => {
                    setMoreMenuOpen(false)
                    onOpenDuplicatesModal()
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <CopyCheck className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  <span>{bi('重复文献查重与合并', 'Find & Merge Duplicates')}</span>
                </button>
                <button
                  onClick={() => {
                    setMoreMenuOpen(false)
                    onExportAllBib()
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <Download className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  <span>{bi('导出当前 .bib 引用', 'Export BibTeX (.bib)')}</span>
                </button>
                <button
                  onClick={() => {
                    setMoreMenuOpen(false)
                    onBackupZip()
                  }}
                  className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                >
                  <Archive className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                  <span>{bi('一键备份数据 (.zip)', 'Backup Snapshot (.zip)')}</span>
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Single Calm Filter Row */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <div
            className="flex-1 min-w-[200px] flex items-center gap-2 px-3 py-1.5 rounded-xl"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border)',
            }}
          >
            <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
            <input
              type="text"
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              placeholder={bi(
                '全文检索标题、作者、摘要、导读或正文...',
                'Full-text search title, author, abstract, guide, or PDF...',
              )}
              className="w-full text-xs bg-transparent outline-none"
              style={{ color: 'var(--text-primary)' }}
            />
            {query && (
              <button
                onClick={() => onQueryChange('')}
                className="p-0.5 cursor-pointer opacity-60 hover:opacity-100"
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>

          <div
            className="inline-flex items-center p-0.5 rounded-xl text-xs"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border)',
            }}
          >
            {(
              [
                { id: 'all', label: bi('全部', 'All') },
                { id: 'unread', label: bi('未读', 'Unread') },
                { id: 'reading', label: bi('在读', 'Reading') },
                { id: 'done', label: bi('已读', 'Done') },
              ] as const
            ).map((s) => {
              const active = statusFilter === s.id
              return (
                <button
                  key={s.id}
                  onClick={() => onStatusFilterChange(s.id)}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  {s.label}
                </button>
              )
            })}
          </div>

          <select
            value={sourceFilter}
            onChange={(e) => onSourceFilterChange(e.target.value as SourceFilter)}
            className="px-2.5 py-1.5 rounded-xl text-xs outline-none cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value="all">{bi('全部来源', 'All Sources')}</option>
            <option value="zotero">Zotero</option>
            <option value="local">{bi('本地导入', 'Local Import')}</option>
            <option value="missing_pdf">{bi('暂缺 PDF', 'Missing PDF')}</option>
          </select>

          <select
            value={sortBy}
            onChange={(e) => onSortByChange(e.target.value as SortKey)}
            className="px-2.5 py-1.5 rounded-xl text-xs outline-none cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            <option value="added_desc">{bi('最新添加', 'Recently Added')}</option>
            <option value="year_desc">{bi('年份 新→旧', 'Year: Newest')}</option>
            <option value="year_asc">{bi('年份 旧→新', 'Year: Oldest')}</option>
            <option value="title_asc">{bi('标题 A→Z', 'Title A→Z')}</option>
            <option value="status">{bi('阅读状态', 'Read Status')}</option>
          </select>

          {allTags.length > 0 && (
            <button
              onClick={onToggleTagsStrip}
              className="px-2.5 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor:
                  tagsStripOpen || selectedTags.length > 0 ? 'var(--accent-soft)' : 'var(--bg-surface)',
                border: `1px solid ${tagsStripOpen || selectedTags.length > 0 ? 'var(--accent-border)' : 'var(--border)'}`,
                color: tagsStripOpen || selectedTags.length > 0 ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <Tag className="w-3 h-3" />
              <span>
                {selectedTags.length > 0
                  ? `${bi('标签', 'Tags')} (${selectedTags.length})`
                  : bi('标签', 'Tags')}
              </span>
            </button>
          )}

          {hasActiveFilters && !isTrashView && (
            <>
              <button
                data-pl-save-view="true"
                onClick={() => setAddingFilterOpen((v) => !v)}
                className="px-2.5 py-1.5 rounded-xl text-xs font-medium flex items-center gap-1 cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
                title="将当前筛选条件保存为智能视图"
              >
                <Bookmark className="w-3 h-3" />
                <span>{bi('保存视图', 'Save View')}</span>
              </button>
              <button
                onClick={onClearFilters}
                className="px-2 py-1.5 text-xs cursor-pointer hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                {bi('重置', 'Reset')}
              </button>
            </>
          )}
        </div>

        {/* Save current filter inline input */}
        {addingFilterOpen && (
          <div className="flex items-center gap-2 text-xs">
            <input
              type="text"
              autoFocus
              value={newFilterName}
              onChange={(e) => setNewFilterName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleSaveCurrentFilter()
                if (e.key === 'Escape') setAddingFilterOpen(false)
              }}
              placeholder="输入视图名称（如：2024 未读 Mamba），回车保存"
              className="w-72 px-2.5 py-1 rounded-lg outline-none"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border-strong)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              onClick={() => void handleSaveCurrentFilter()}
              className="px-2.5 py-1 rounded-lg text-white font-medium cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              保存
            </button>
          </div>
        )}

        {/* Collapsible Tag Filter Strip */}
        {(tagsStripOpen || selectedTags.length > 0) && allTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {allTags.map((tag) => {
              const active = selectedTags.includes(tag)
              return (
                <button
                  key={tag}
                  onClick={() => onToggleTag(tag)}
                  className="px-2 py-0.5 rounded-full text-[11px] cursor-pointer transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-surface)',
                    border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  #{tag}
                </button>
              )
            })}
            {selectedTags.length > 0 && (
              <button
                onClick={onClearTags}
                className="text-[11px] px-1.5 cursor-pointer hover:underline"
                style={{ color: 'var(--text-muted)' }}
              >
                清空标签
              </button>
            )}
          </div>
        )}
      </div>
    </>
  )
}
