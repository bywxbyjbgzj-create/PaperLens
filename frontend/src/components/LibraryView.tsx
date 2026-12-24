import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  Clock,
  Lock,
  LockOpen,
  MoreHorizontal,
  Pin,
  RotateCcw,
  ShieldCheck,
  Star,
  Trash2,
} from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import type {
  Collection,
  Paper,
  ReadStatus,
  SavedFilter,
  SearchHit,
  ZoteroConfig,
  ZoteroProbeResult,
} from '../types'
import {
  getCollectionPath,
  isPaperInInbox,
  paperMatchesCollectionFilter,
  SYSTEM_COLLECTION_IDS,
} from '../utils/collections'
import { downloadTextFile } from '../utils/termMatcher'
import { formatBibtex } from '../utils/bibtex'
import { LibraryBatchBar, type BatchActionPayload } from './library/LibraryBatchBar'
import {
  LibraryFilterHeader,
  type SortKey,
  type SourceFilter,
} from './library/LibraryFilterHeader'
import { LibraryInspector } from './library/LibraryInspector'
import { LibrarySidebar } from './library/LibrarySidebar'
import { PaperContextMenu } from './PaperContextMenu'

interface LibraryViewProps {
  collections: Collection[]
  papers: Paper[]
  trashPapers: Paper[]
  savedFilters: SavedFilter[]
  activeCollectionId: string
  onSelectCollection: (id: string) => void
  onCreateCollection: (name: string, parentId: string | null) => Promise<Collection | null> | void
  onRenameCollection: (colId: string, name: string) => void
  onMoveCollectionParent: (colId: string, newParentId: string | null) => void
  onDeleteCollection: (colId: string) => void
  onOpenPaperInReader: (paperId: string) => void
  onOpenMatchedNote?: (hit: SearchHit) => void
  onDeletePaper: (paperId: string, permanent?: boolean) => void
  onRestorePaper: (paperId: string) => void
  onEmptyTrash: () => void
  onUpdatePaperStatus: (paperId: string, status: ReadStatus) => void
  onUpdatePaperCollections: (
    paperId: string,
    collectionIds: string[],
    opts?: { lockZotero?: boolean },
  ) => void
  onTogglePaperCollection?: (paperId: string, colId: string) => void
  onUpdatePaperMeta: (paperId: string, patch: Partial<Paper>) => Promise<void> | void
  onEnrichPaper: (paperId: string) => Promise<void> | void
  onBatchAction: (payload: BatchActionPayload) => Promise<void> | void
  onDropPapersToCollection: (paperIds: string[], targetColId: string, appendMode: boolean) => void
  onOpenSmartOrganize: (paperIds: string[], label: string) => void
  onOpenMatrix?: (paperIds: string[], label: string, collectionId?: string | null) => void
  onOpenRulesModal: () => void
  onOpenDuplicatesModal: () => void
  onSaveFilter: (name: string, filter: SavedFilter['filter']) => Promise<void> | void
  onDeleteSavedFilter: (id: string) => void
  onOpenImport: () => void
  onCopyBibtex: (paper: Paper) => void
  zoteroProbe?: ZoteroProbeResult | null
  zoteroConfig?: ZoteroConfig | null
  syncingZotero?: boolean
  onSyncZotero: () => void
  onOpenZoteroSettings: () => void
  onToast: (msg: string) => void
}

const STATUS_OPTIONS: { value: ReadStatus; label: string; color: string }[] = [
  { value: 'unread', label: '未读', color: 'var(--text-muted)' },
  { value: 'reading', label: '在读', color: 'var(--accent)' },
  { value: 'done', label: '已读', color: 'var(--status-ok)' },
]

const STATUS_RANK: Record<ReadStatus, number> = { reading: 0, unread: 1, done: 2 }

export function LibraryView({
  collections,
  papers,
  trashPapers,
  savedFilters,
  activeCollectionId,
  onSelectCollection,
  onCreateCollection,
  onRenameCollection,
  onMoveCollectionParent,
  onDeleteCollection,
  onOpenPaperInReader,
  onOpenMatchedNote,
  onDeletePaper,
  onRestorePaper,
  onEmptyTrash,
  onUpdatePaperStatus,
  onUpdatePaperCollections,
  onTogglePaperCollection,
  onUpdatePaperMeta,
  onEnrichPaper,
  onBatchAction,
  onDropPapersToCollection,
  onOpenSmartOrganize,
  onOpenMatrix,
  onOpenRulesModal,
  onOpenDuplicatesModal,
  onSaveFilter,
  onDeleteSavedFilter,
  onOpenImport,
  onCopyBibtex,
  zoteroProbe,
  zoteroConfig,
  syncingZotero = false,
  onSyncZotero,
  onOpenZoteroSettings,
  onToast,
}: LibraryViewProps) {
  const { bi } = useI18n()
  const inboxPapers = useMemo(() => papers.filter((p) => isPaperInInbox(p)), [papers])
  const [query, setQuery] = useState('')
  const [ftsHits, setFtsHits] = useState<Record<string, SearchHit> | null>(null)
  const [statusFilter, setStatusFilter] = useState<'all' | ReadStatus>('all')
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all')
  const [selectedTags, setSelectedTags] = useState<string[]>([])
  const [tagsStripOpen, setTagsStripOpen] = useState(false)
  const [sortBy, setSortBy] = useState<SortKey>('added_desc')
  const [activeSavedFilterId, setActiveSavedFilterId] = useState<string | null>(null)

  const [selectedPaperId, setSelectedPaperId] = useState<string>(papers[0]?.id ?? '')
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const lastClickedIndexRef = useRef<number | null>(null)

  const [renamingColId, setRenamingColId] = useState<string | null>(null)
  const [leftOpen, setLeftOpen] = useState(true)
  const [rightOpen, setRightOpen] = useState(true)
  const [leftWidth, setLeftWidth] = useState(264)
  const [rightWidth, setRightWidth] = useState(332)

  const [ctxMenu, setCtxMenu] = useState<{ paperId: string; x: number; y: number } | null>(null)

  // Windowed virtual list state for large libraries (> 60 items)
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(640)

  const isTrashView = activeCollectionId === 'col-trash'
  const ctxPaper = useMemo(
    () => (ctxMenu ? papers.find((p) => p.id === ctxMenu.paperId) ?? null : null),
    [ctxMenu, papers],
  )

  // Debounced FTS5 full-text search
  useEffect(() => {
    const q = query.trim()
    if (!q) {
      setFtsHits(null)
      return
    }
    let cancelled = false
    const timer = window.setTimeout(() => {
      api
        .searchPapers(q)
        .then((res) => {
          if (cancelled) return
          const map: Record<string, SearchHit> = {}
          for (const h of res.hits) {
            map[h.paperId] = h
          }
          setFtsHits(map)
        })
        .catch(() => {
          if (!cancelled) setFtsHits(null)
        })
    }, 240)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [query])

  // Clear selection when switching folders
  useEffect(() => {
    setSelectedIds(new Set())
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0
      setScrollTop(0)
    }
  }, [activeCollectionId])

  const allTags = useMemo(() => {
    const set = new Set<string>()
    papers.forEach((p) => p.tags.forEach((t) => set.add(t)))
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [papers])

  const filteredPapers = useMemo(() => {
    const basePool = isTrashView ? trashPapers : papers
    const q = query.trim().toLowerCase()

    const list = basePool.filter((p) => {
      if (!isTrashView && !paperMatchesCollectionFilter(p, collections, activeCollectionId)) {
        return false
      }
      if (statusFilter !== 'all' && p.readStatus !== statusFilter) return false
      if (sourceFilter === 'zotero' && p.source !== 'zotero') return false
      if (sourceFilter === 'local' && p.source === 'zotero') return false
      if (sourceFilter === 'missing_pdf' && p.pdfUrl) return false
      if (selectedTags.length > 0 && !selectedTags.every((t) => p.tags.includes(t))) return false

      if (!q) return true
      const localMatch =
        p.title.toLowerCase().includes(q) ||
        p.authors.some((a) => a.toLowerCase().includes(q)) ||
        p.venue.toLowerCase().includes(q) ||
        p.tags.some((t) => t.toLowerCase().includes(q)) ||
        (p.arxivId?.toLowerCase().includes(q) ?? false) ||
        (p.doi?.toLowerCase().includes(q) ?? false) ||
        (p.abstractText?.toLowerCase().includes(q) ?? false)
      const ftsMatch = ftsHits ? Object.prototype.hasOwnProperty.call(ftsHits, p.id) : false
      return localMatch || ftsMatch
    })

    const sorted = [...list]
    if (sortBy === 'year_desc') {
      sorted.sort(
        (a, b) =>
          Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
          b.year - a.year ||
          a.title.localeCompare(b.title),
      )
    } else if (sortBy === 'year_asc') {
      sorted.sort(
        (a, b) =>
          Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
          a.year - b.year ||
          a.title.localeCompare(b.title),
      )
    } else if (sortBy === 'title_asc') {
      sorted.sort(
        (a, b) =>
          Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
          a.title.localeCompare(b.title),
      )
    } else if (sortBy === 'status') {
      sorted.sort(
        (a, b) =>
          Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
          STATUS_RANK[a.readStatus] - STATUS_RANK[b.readStatus],
      )
    } else {
      sorted.sort(
        (a, b) =>
          Number(Boolean(b.isPinned)) - Number(Boolean(a.isPinned)) ||
          b.addedAt.localeCompare(a.addedAt),
      )
    }
    return sorted
  }, [
    isTrashView,
    trashPapers,
    papers,
    collections,
    activeCollectionId,
    statusFilter,
    sourceFilter,
    selectedTags,
    query,
    ftsHits,
    sortBy,
  ])

  const inspectedPaper = useMemo(() => {
    const pool = isTrashView ? trashPapers : papers
    return pool.find((p) => p.id === selectedPaperId) ?? filteredPapers[0] ?? pool[0]
  }, [isTrashView, trashPapers, papers, selectedPaperId, filteredPapers])

  // Track viewport size for lightweight windowing
  useEffect(() => {
    const el = listScrollRef.current
    if (!el) return
    const update = () => setViewportHeight(el.clientHeight || 640)
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // Keyboard shortcuts inside LibraryView
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const inInput = Boolean(
        target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable),
      )
      if (inInput || e.isComposing) return

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
        e.preventDefault()
        setSelectedIds(new Set(filteredPapers.map((p) => p.id)))
        return
      }
      if (e.key === 'Escape') {
        if (selectedIds.size > 0) {
          setSelectedIds(new Set())
        }
        return
      }
      if (e.key === 'F2' && !SYSTEM_COLLECTION_IDS.has(activeCollectionId)) {
        e.preventDefault()
        setRenamingColId(activeCollectionId)
        return
      }
      if (e.key === 'Delete') {
        e.preventDefault()
        const targets =
          selectedIds.size > 0
            ? Array.from(selectedIds)
            : inspectedPaper
              ? [inspectedPaper.id]
              : []
        if (targets.length === 0) return
        if (isTrashView) {
          void onBatchAction({ paperIds: targets, action: 'hard_delete' })
          setSelectedIds(new Set())
        } else if (targets.length === 1) {
          onDeletePaper(targets[0], false)
        } else {
          void onBatchAction({ paperIds: targets, action: 'soft_delete' })
          setSelectedIds(new Set())
        }
        return
      }
      if (e.key === 'Enter' && inspectedPaper && !isTrashView && selectedIds.size <= 1) {
        onOpenPaperInReader(inspectedPaper.id)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    filteredPapers,
    selectedIds,
    activeCollectionId,
    inspectedPaper,
    isTrashView,
    onBatchAction,
    onDeletePaper,
    onOpenPaperInReader,
  ])

  const hasActiveFilters =
    Boolean(query.trim()) ||
    statusFilter !== 'all' ||
    sourceFilter !== 'all' ||
    selectedTags.length > 0

  const handleToggleSelect = (idx: number, paperId: string, shiftKey: boolean) => {
    setSelectedIds((prev) => {
      const next = new Set(prev)
      if (shiftKey && lastClickedIndexRef.current !== null) {
        const start = Math.min(lastClickedIndexRef.current, idx)
        const end = Math.max(lastClickedIndexRef.current, idx)
        for (let i = start; i <= end; i += 1) {
          if (filteredPapers[i]) next.add(filteredPapers[i].id)
        }
      } else {
        if (next.has(paperId)) next.delete(paperId)
        else next.add(paperId)
      }
      lastClickedIndexRef.current = idx
      return next
    })
  }

  const handleExportAllBib = () => {
    const target =
      selectedIds.size > 0
        ? filteredPapers.filter((p) => selectedIds.has(p.id))
        : filteredPapers
    const bibContent = target.map((p) => formatBibtex(p.bibtex, { arxivId: p.arxivId })).join('\n\n')
    downloadTextFile('paperlens_references.bib', bibContent)
    onToast(`已导出 ${target.length} 篇文献为 .bib 文件`)
  }

  const handleBackupZip = () => {
    const a = document.createElement('a')
    a.href = '/api/system/backup'
    a.download = ''
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    onToast('正在生成全量安全备份包（含数据库与托管 PDF）…')
  }

  const handleApplySavedFilter = (sf: SavedFilter) => {
    setActiveSavedFilterId(sf.id)
    setQuery(sf.filter.query ?? '')
    setStatusFilter(sf.filter.status ?? 'all')
    setSourceFilter((sf.filter.source as SourceFilter) ?? 'all')
    setSelectedTags(sf.filter.tags ?? [])
    if (sf.filter.collectionId) onSelectCollection(sf.filter.collectionId)
    if (sf.filter.sort) setSortBy(sf.filter.sort as SortKey)
  }

  const handleClearFilters = () => {
    setQuery('')
    setStatusFilter('all')
    setSourceFilter('all')
    setSelectedTags([])
    setActiveSavedFilterId(null)
  }

  // Virtual window computation when > 60 cards
  const useVirtual = filteredPapers.length > 60
  const EST_ROW_HEIGHT = 120
  const startIdx = useVirtual ? Math.max(0, Math.floor(scrollTop / EST_ROW_HEIGHT) - 6) : 0
  const visibleCount = useVirtual ? Math.ceil(viewportHeight / EST_ROW_HEIGHT) + 12 : filteredPapers.length
  const endIdx = useVirtual ? Math.min(filteredPapers.length, startIdx + visibleCount) : filteredPapers.length
  const topPad = useVirtual ? startIdx * EST_ROW_HEIGHT : 0
  const bottomPad = useVirtual ? Math.max(0, (filteredPapers.length - endIdx) * EST_ROW_HEIGHT) : 0
  const visiblePapers = useVirtual ? filteredPapers.slice(startIdx, endIdx) : filteredPapers

  const headerTitle = activeSavedFilterId
    ? `视图 · ${savedFilters.find((f) => f.id === activeSavedFilterId)?.name ?? '已保存筛选'}`
    : getCollectionPath(collections, activeCollectionId)

  const selectedArray = Array.from(selectedIds)

  return (
    <div
      className="flex-1 flex min-h-0 overflow-hidden relative"
      style={{ backgroundColor: 'var(--bg-canvas)' }}
    >
      <LibrarySidebar
        leftOpen={leftOpen}
        setLeftOpen={setLeftOpen}
        leftWidth={leftWidth}
        setLeftWidth={setLeftWidth}
        collections={collections}
        papers={papers}
        trashCount={trashPapers.length}
        savedFilters={savedFilters}
        activeCollectionId={activeCollectionId}
        activeSavedFilterId={activeSavedFilterId}
        renamingColId={renamingColId}
        onClearRenamingCol={() => setRenamingColId(null)}
        onSelectCollection={(id) => {
          setActiveSavedFilterId(null)
          onSelectCollection(id)
        }}
        onSelectSavedFilter={handleApplySavedFilter}
        onDeleteSavedFilter={onDeleteSavedFilter}
        onCreateCollection={onCreateCollection}
        onRenameCollection={onRenameCollection}
        onMoveCollectionParent={onMoveCollectionParent}
        onDeleteCollection={onDeleteCollection}
        onOpenSmartOrganize={onOpenSmartOrganize}
        onOpenMatrix={onOpenMatrix}
        onDropPapersToCollection={onDropPapersToCollection}
        zoteroProbe={zoteroProbe}
        zoteroConfig={zoteroConfig}
        syncingZotero={syncingZotero}
        onSyncZotero={onSyncZotero}
        onOpenZoteroSettings={onOpenZoteroSettings}
      />

      {/* Center: Calm Minimalist Literature List & Filters */}
      <section className="flex-1 min-w-0 flex flex-col overflow-hidden p-5 gap-3.5 relative">
        <LibraryFilterHeader
          headerTitle={headerTitle}
          activeCollectionId={activeCollectionId}
          activeSavedFilterId={activeSavedFilterId}
          isTrashView={isTrashView}
          trashCount={trashPapers.length}
          filteredPapers={filteredPapers}
          inboxPapers={inboxPapers}
          query={query}
          onQueryChange={setQuery}
          statusFilter={statusFilter}
          onStatusFilterChange={setStatusFilter}
          sourceFilter={sourceFilter}
          onSourceFilterChange={setSourceFilter}
          sortBy={sortBy}
          onSortByChange={setSortBy}
          allTags={allTags}
          selectedTags={selectedTags}
          onToggleTag={(tag) =>
            setSelectedTags((prev) =>
              prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag],
            )
          }
          onClearTags={() => setSelectedTags([])}
          tagsStripOpen={tagsStripOpen}
          onToggleTagsStrip={() => setTagsStripOpen((v) => !v)}
          hasActiveFilters={hasActiveFilters}
          onClearFilters={handleClearFilters}
          onSaveFilter={onSaveFilter}
          onEmptyTrash={onEmptyTrash}
          onOpenMatrix={onOpenMatrix}
          onOpenSmartOrganize={onOpenSmartOrganize}
          onOpenImport={onOpenImport}
          onOpenRulesModal={onOpenRulesModal}
          onOpenDuplicatesModal={onOpenDuplicatesModal}
          onExportAllBib={handleExportAllBib}
          onBackupZip={handleBackupZip}
        />

        {/* Windowed Paper Cards List */}
        <div
          ref={listScrollRef}
          onScroll={(e) => {
            if (useVirtual) setScrollTop(e.currentTarget.scrollTop)
          }}
          className="flex-1 overflow-y-auto pr-1"
        >
          <div style={{ paddingTop: topPad, paddingBottom: bottomPad }} className="space-y-2.5">
            {visiblePapers.map((p, vIdx) => {
              const realIdx = startIdx + vIdx
              const isInspected = inspectedPaper?.id === p.id
              const isChecked = selectedIds.has(p.id)
              const statusObj = STATUS_OPTIONS.find((s) => s.value === p.readStatus)!
              const ftsHit = ftsHits?.[p.id]
              const ftsSnip = ftsHit?.snippet
              const matchedNotes = ftsHit?.matchedNotes ?? []
              const shownTags = p.tags.slice(0, 4)
              const extraTags = Math.max(0, p.tags.length - 4)

              return (
                <div
                  key={p.id}
                  draggable={!isTrashView}
                  onDragStart={(e) => {
                    const dragIds = selectedIds.has(p.id) ? Array.from(selectedIds) : [p.id]
                    e.dataTransfer.setData(
                      'application/x-paperlens-papers',
                      JSON.stringify(dragIds),
                    )
                    e.dataTransfer.effectAllowed = 'copyMove'
                  }}
                  onClick={() => setSelectedPaperId(p.id)}
                  onDoubleClick={() => {
                    if (!isTrashView) onOpenPaperInReader(p.id)
                  }}
                  onContextMenu={(e) => {
                    if (isTrashView) return
                    e.preventDefault()
                    e.stopPropagation()
                    setCtxMenu({ paperId: p.id, x: e.clientX, y: e.clientY })
                  }}
                  className="group p-3.5 rounded-xl cursor-pointer transition-all"
                  style={{
                    backgroundColor: isChecked ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                    border: `1px solid ${
                      isChecked
                        ? 'var(--resize-active)'
                        : isInspected
                          ? 'var(--border-strong)'
                          : 'var(--border)'
                    }`,
                  }}
                >
                  <div className="flex items-start gap-3">
                    {/* Hover-only or multi-select checkbox */}
                    <button
                      onClick={(e) => {
                        e.stopPropagation()
                        handleToggleSelect(realIdx, p.id, e.shiftKey)
                      }}
                      title="多选（支持 Shift 连选）"
                      className={`mt-1 w-4 h-4 rounded flex items-center justify-center shrink-0 cursor-pointer transition-opacity ${
                        isChecked || selectedIds.size > 0
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100'
                      }`}
                      style={{
                        backgroundColor: isChecked ? 'var(--resize-active)' : 'var(--bg-canvas)',
                        border: `1px solid ${isChecked ? 'var(--resize-active)' : 'var(--border-strong)'}`,
                        color: '#FFFFFF',
                      }}
                    >
                      {isChecked && <Check className="w-3 h-3" />}
                    </button>

                    <div className="flex-1 min-w-0 flex items-start justify-between gap-4">
                      <div className="min-w-0 space-y-1">
                        <div className="font-editorial text-[15px] font-semibold leading-snug flex items-center gap-1.5">
                          {p.isPinned && (
                            <span
                              data-pinned-badge={p.id}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                              style={{
                                backgroundColor: 'var(--accent-soft)',
                                color: 'var(--accent)',
                              }}
                              title={bi('已置顶论文', 'Pinned paper')}
                            >
                              <Pin className="w-2.5 h-2.5" />
                              <span>{bi('置顶', 'Pin')}</span>
                            </span>
                          )}
                          {p.isKeyPaper && (
                            <span
                              data-key-badge={p.id}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                              style={{
                                backgroundColor: 'var(--accent-soft)',
                                color: 'var(--accent)',
                              }}
                              title={bi('关键论文', 'Key Paper')}
                            >
                              <Star className="w-2.5 h-2.5" fill="currentColor" />
                              <span>{bi('关键', 'Key')}</span>
                            </span>
                          )}
                          {p.isToRead && (
                            <span
                              data-toread-badge={p.id}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-secondary)',
                              }}
                              title={bi('待读论文', 'To Read')}
                            >
                              <Clock className="w-2.5 h-2.5" />
                              <span>{bi('待读', 'To-Read')}</span>
                            </span>
                          )}
                          <span className="truncate">{p.title}</span>
                          {p.deleteLocked && (
                            <span
                              data-locked-badge={p.id}
                              className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium shrink-0"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                border: '1px solid var(--border-strong)',
                                color: 'var(--status-ok)',
                              }}
                              title={bi('已锁定防误删', 'Protected from deletion')}
                            >
                              <ShieldCheck className="w-2.5 h-2.5" />
                              <span>{bi('防误删', 'Locked')}</span>
                            </span>
                          )}
                          {p.source === 'zotero' && (
                            <span
                              className="px-1.5 py-0.5 rounded text-[10px] font-mono-code font-normal shrink-0"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                border: '1px solid var(--border)',
                                color: 'var(--accent)',
                              }}
                              title={p.collectionLocked ? '来自 Zotero（分类已本地锁定）' : '来自 Zotero'}
                            >
                              Z{p.collectionLocked ? '·锁' : ''}
                            </span>
                          )}
                        </div>

                        <div className="text-xs truncate" style={{ color: 'var(--text-secondary)' }}>
                          {p.authors.length > 0 ? p.authors.join(', ') : '未知作者'}
                        </div>

                        {ftsHit && (ftsSnip || matchedNotes.length > 0) && (
                          <div className="space-y-0.5 min-w-0">
                            {ftsSnip && (
                              <div
                                className="text-[11.5px] truncate italic"
                                style={{ color: 'var(--text-muted)' }}
                              >
                                命中：{ftsSnip}
                              </div>
                            )}
                            {matchedNotes.length > 0 && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  onOpenMatchedNote?.(ftsHit)
                                }}
                                onDoubleClick={(e) => e.stopPropagation()}
                                title={bi(
                                  '在右侧「笔记」中定位命中的笔记',
                                  'Open the matched note in the Notes panel',
                                )}
                                className="w-full min-w-0 text-left text-[11.5px] cursor-pointer rounded-md px-1.5 py-0.5 flex items-center gap-1"
                                style={{
                                  backgroundColor: 'var(--accent-soft)',
                                  border: '1px solid var(--accent-border)',
                                  color: 'var(--accent)',
                                }}
                              >
                                <span className="shrink-0 font-medium">
                                  {bi('笔记命中', 'Note hit')}
                                  {matchedNotes.length > 1 ? ` ×${matchedNotes.length}` : ''}
                                </span>
                                <span
                                  className="truncate min-w-0"
                                  style={{ color: 'var(--text-secondary)' }}
                                >
                                  {matchedNotes[0].snippet ||
                                    matchedNotes[0].sourceLabel ||
                                    matchedNotes[0].sourceKey ||
                                    ''}
                                </span>
                              </button>
                            )}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-1.5 pt-0.5 text-[11.5px]">
                          <span
                            className="px-2 py-0.5 rounded-md font-mono-code"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            {p.venue} · {p.year}
                          </span>
                          {p.arxivId && (
                            <span className="font-mono-code" style={{ color: 'var(--text-muted)' }}>
                              arXiv:{p.arxivId}
                            </span>
                          )}
                          <span
                            className="inline-flex items-center gap-1"
                            style={{ color: statusObj.color }}
                          >
                            ● {statusObj.label}
                          </span>
                          {shownTags.map((tag) => (
                            <span
                              key={tag}
                              className="px-2 py-0.5 rounded-full text-[11px]"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                color: 'var(--text-muted)',
                              }}
                            >
                              #{tag}
                            </span>
                          ))}
                          {extraTags > 0 && (
                            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                              +{extraTags}
                            </span>
                          )}
                        </div>
                      </div>

                      {isTrashView ? (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            data-lock-paper={p.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              void onUpdatePaperMeta(p.id, { deleteLocked: !p.deleteLocked })
                            }}
                            title={
                              p.deleteLocked
                                ? bi('已锁定防误删（点击解锁）', 'Protected (click to unlock)')
                                : bi('锁定防误删', 'Lock to prevent deletion')
                            }
                            className="p-1.5 rounded-lg cursor-pointer"
                            style={{
                              backgroundColor: p.deleteLocked ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                              border: `1px solid ${p.deleteLocked ? 'var(--accent-border)' : 'var(--border)'}`,
                              color: p.deleteLocked ? 'var(--status-ok)' : 'var(--text-muted)',
                            }}
                          >
                            {p.deleteLocked ? <Lock className="w-3 h-3" /> : <LockOpen className="w-3 h-3" />}
                          </button>
                          <button
                            onClick={(e) => {
                              e.stopPropagation()
                              onRestorePaper(p.id)
                            }}
                            className="px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 cursor-pointer"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: 'var(--text-primary)',
                            }}
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>恢复</span>
                          </button>
                          <button
                            data-delete-paper={p.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              onDeletePaper(p.id, true)
                            }}
                            className={`px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center gap-1 cursor-pointer ${
                              p.deleteLocked ? 'opacity-45' : ''
                            }`}
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: p.deleteLocked ? 'var(--text-muted)' : 'var(--accent)',
                            }}
                          >
                            <Trash2 className="w-3 h-3" />
                            <span>{p.deleteLocked ? bi('已锁定', 'Locked') : bi('彻底删除', 'Delete Forever')}</span>
                          </button>
                        </div>
                      ) : (
                        <div
                          className={`flex items-center gap-1 shrink-0 transition-opacity ${
                            ctxMenu?.paperId === p.id
                              ? 'opacity-100'
                              : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                          }`}
                        >
                          <button
                            type="button"
                            data-pin-paper={p.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              void onUpdatePaperMeta(p.id, { isPinned: !p.isPinned })
                            }}
                            title={
                              p.isPinned
                                ? bi('取消置顶', 'Unpin paper')
                                : bi('置顶论文到列表最前', 'Pin paper to top')
                            }
                            className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer transition-colors"
                            style={{
                              backgroundColor: p.isPinned ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                              border: `1px solid ${p.isPinned ? 'var(--accent-border)' : 'var(--border)'}`,
                              color: p.isPinned ? 'var(--accent)' : 'var(--text-muted)',
                            }}
                          >
                            <Pin className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            data-key-paper={p.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              void onUpdatePaperMeta(p.id, { isKeyPaper: !p.isKeyPaper })
                            }}
                            title={
                              p.isKeyPaper
                                ? bi('取消关键论文', 'Remove key paper')
                                : bi('加入关键论文（自动锁定）', 'Mark key paper (auto-lock)')
                            }
                            className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer transition-colors"
                            style={{
                              backgroundColor: p.isKeyPaper ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                              border: `1px solid ${p.isKeyPaper ? 'var(--accent-border)' : 'var(--border)'}`,
                              color: p.isKeyPaper ? 'var(--accent)' : 'var(--text-muted)',
                            }}
                          >
                            <Star
                              className="w-3.5 h-3.5"
                              fill={p.isKeyPaper ? 'currentColor' : 'none'}
                            />
                          </button>
                          <button
                            type="button"
                            data-delete-paper={p.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              onDeletePaper(p.id, false)
                            }}
                            title={
                              p.deleteLocked
                                ? bi('该论文已锁定防误删，请先解锁后再删除', 'Locked against deletion; unlock first')
                                : bi('移入回收站（30 天内可恢复）', 'Move to Trash (recoverable for 30 days)')
                            }
                            className={`w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer transition-opacity ${
                              p.deleteLocked ? 'opacity-45' : 'opacity-90 hover:opacity-100'
                            }`}
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border)',
                              color: p.deleteLocked ? 'var(--text-muted)' : 'var(--accent)',
                            }}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            data-paper-menu-btn={p.id}
                            onClick={(e) => {
                              e.stopPropagation()
                              const r = e.currentTarget.getBoundingClientRect()
                              setCtxMenu({ paperId: p.id, x: r.right - 210, y: r.bottom + 4 })
                            }}
                            title={bi('更多操作（集合、目录、锁定、BibTeX）', 'More actions')}
                            className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer transition-colors"
                            style={{
                              backgroundColor:
                                ctxMenu?.paperId === p.id ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                              border: `1px solid ${
                                ctxMenu?.paperId === p.id ? 'var(--accent-border)' : 'var(--border)'
                              }`,
                              color:
                                ctxMenu?.paperId === p.id ? 'var(--accent)' : 'var(--text-muted)',
                            }}
                          >
                            <MoreHorizontal className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )
            })}

            {filteredPapers.length === 0 && (
              <div className="py-16 text-center text-xs" style={{ color: 'var(--text-muted)' }}>
                {isTrashView ? '回收站为空' : '当前目录或筛选条件下暂无文献'}
              </div>
            )}
          </div>
        </div>

        <LibraryBatchBar
          selectedArray={selectedArray}
          selectedCount={selectedIds.size}
          isTrashView={isTrashView}
          activeCollectionId={activeCollectionId}
          collections={collections}
          papers={papers}
          onBatchAction={onBatchAction}
          onCreateCollection={onCreateCollection}
          onOpenMatrix={onOpenMatrix}
          onOpenSmartOrganize={onOpenSmartOrganize}
          onExportAllBib={handleExportAllBib}
          onClearSelection={() => setSelectedIds(new Set())}
        />
      </section>

      {inspectedPaper && (
        <LibraryInspector
          inspectedPaper={inspectedPaper}
          activeCollectionId={activeCollectionId}
          isTrashView={isTrashView}
          rightOpen={rightOpen}
          setRightOpen={setRightOpen}
          rightWidth={rightWidth}
          setRightWidth={setRightWidth}
          collections={collections}
          allTags={allTags}
          onCreateCollection={onCreateCollection}
          onOpenPaperInReader={onOpenPaperInReader}
          onDeletePaper={onDeletePaper}
          onUpdatePaperStatus={onUpdatePaperStatus}
          onUpdatePaperCollections={onUpdatePaperCollections}
          onUpdatePaperMeta={onUpdatePaperMeta}
          onEnrichPaper={onEnrichPaper}
          onCopyBibtex={onCopyBibtex}
          onToast={onToast}
        />
      )}

      <PaperContextMenu
        paper={ctxPaper}
        anchor={ctxMenu ? { x: ctxMenu.x, y: ctxMenu.y } : null}
        collections={collections}
        onClose={() => setCtxMenu(null)}
        onOpenPaper={(pid) => onOpenPaperInReader(pid)}
        onToggleKeyPaper={(p) => void onUpdatePaperMeta(p.id, { isKeyPaper: !p.isKeyPaper })}
        onToggleToRead={(p) => void onUpdatePaperMeta(p.id, { isToRead: !p.isToRead })}
        onToggleDeleteLock={(p) =>
          void onUpdatePaperMeta(p.id, { deleteLocked: !p.deleteLocked })
        }
        onTogglePaperCollection={onTogglePaperCollection}
        onTogglePin={(p) => void onUpdatePaperMeta(p.id, { isPinned: !p.isPinned })}
        onCopyBibtex={onCopyBibtex}
        onDeletePaper={(pid) => onDeletePaper(pid, false)}
      />
    </div>
  )
}
