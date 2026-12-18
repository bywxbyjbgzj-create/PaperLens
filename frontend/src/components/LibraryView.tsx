import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Archive,
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronDown,
  Clock,
  CopyCheck,
  Download,
  FolderPlus,
  Lock,
  LockOpen,
  MoreHorizontal,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRightClose,
  PanelRightOpen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Star,
  Table2,
  Tag,
  Trash2,
  Upload,
  Wand2,
  X,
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
  getPaperCollectionIds,
  isPaperInInbox,
  paperMatchesCollectionFilter,
  SYSTEM_COLLECTION_IDS,
} from '../utils/collections'
import { downloadTextFile } from '../utils/termMatcher'
import { formatBibtex } from '../utils/bibtex'
import { BibtexBlock } from './BibtexBlock'
import { CollectionPicker } from './CollectionPicker'
import { CollectionTree } from './CollectionTree'
import { PaperContextMenu } from './PaperContextMenu'
import { ResizeHandle } from './ResizeHandle'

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
  onBatchAction: (payload: {
    paperIds: string[]
    action:
      | 'move'
      | 'add_collections'
      | 'remove_collection'
      | 'add_tags'
      | 'set_status'
      | 'pin'
      | 'unpin'
      | 'lock_delete'
      | 'unlock_delete'
      | 'mark_key'
      | 'unmark_key'
      | 'mark_to_read'
      | 'unmark_to_read'
      | 'soft_delete'
      | 'restore'
      | 'hard_delete'
    collectionIds?: string[]
    sourceCollectionId?: string
    tags?: string[]
    readStatus?: ReadStatus
  }) => Promise<void> | void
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

type SortKey = 'added_desc' | 'year_desc' | 'year_asc' | 'title_asc' | 'status'
type SourceFilter = 'all' | 'zotero' | 'local' | 'missing_pdf'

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
  const { bi, isEn, statusLabel } = useI18n()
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

  const [newColName, setNewColName] = useState('')
  const [addingCol, setAddingCol] = useState(false)
  const [renamingColId, setRenamingColId] = useState<string | null>(null)
  const [leftOpen, setLeftOpen] = useState(true)
  const [rightOpen, setRightOpen] = useState(true)
  const [leftWidth, setLeftWidth] = useState(264)
  const [rightWidth, setRightWidth] = useState(332)

  // Popovers & Inspector editing
  const [moreMenuOpen, setMoreMenuOpen] = useState(false)
  const [addingFilterOpen, setAddingFilterOpen] = useState(false)
  const [newFilterName, setNewFilterName] = useState('')
  const [batchPopover, setBatchPopover] = useState<'move' | 'add' | 'tag' | null>(null)
  const [batchTagInput, setBatchTagInput] = useState('')
  const [inspectorColPickerOpen, setInspectorColPickerOpen] = useState(false)
  const [newTagText, setNewTagText] = useState('')
  const [editingMeta, setEditingMeta] = useState(false)
  const [enrichingId, setEnrichingId] = useState<string | null>(null)
  const [bibtexWrap, setBibtexWrap] = useState(true)
  const [bibtexViewMode, setBibtexViewMode] = useState<'card' | 'source'>('card')
  const [copiedBibId, setCopiedBibId] = useState<string | null>(null)
  const [ctxMenu, setCtxMenu] = useState<{ paperId: string; x: number; y: number } | null>(null)
  const [metaDraft, setMetaDraft] = useState<{
    title: string
    shortTitle: string
    authors: string
    year: string
    venue: string
    doi: string
    arxivId: string
    bibtex: string
  } | null>(null)

  // Windowed virtual list state for large libraries (> 60 items)
  const listScrollRef = useRef<HTMLDivElement | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(640)

  const moreMenuRef = useRef<HTMLDivElement>(null)
  const colPickerRef = useRef<HTMLDivElement>(null)

  const isTrashView = activeCollectionId === 'col-trash'
  const ctxPaper = useMemo(
    () => (ctxMenu ? papers.find((p) => p.id === ctxMenu.paperId) ?? null : null),
    [ctxMenu, papers],
  )

  useEffect(() => {
    const closeMenus = (e: MouseEvent) => {
      if (moreMenuRef.current && !moreMenuRef.current.contains(e.target as Node)) {
        setMoreMenuOpen(false)
      }
      if (colPickerRef.current && !colPickerRef.current.contains(e.target as Node)) {
        setInspectorColPickerOpen(false)
      }
    }
    document.addEventListener('mousedown', closeMenus)
    return () => document.removeEventListener('mousedown', closeMenus)
  }, [])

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

  // Clear selection & editing state when switching folders
  useEffect(() => {
    setSelectedIds(new Set())
    setBatchPopover(null)
    setEditingMeta(false)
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

  // Sync editing draft when inspected paper changes
  useEffect(() => {
    setEditingMeta(false)
    setMetaDraft(null)
    setInspectorColPickerOpen(false)
  }, [inspectedPaper?.id])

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
        setBatchPopover(null)
        setMoreMenuOpen(false)
        setAddingFilterOpen(false)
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

  const handleStartEditMeta = (p: Paper) => {
    setMetaDraft({
      title: p.title,
      shortTitle: p.shortTitle,
      authors: p.authors.join(', '),
      year: String(p.year),
      venue: p.venue,
      doi: p.doi ?? '',
      arxivId: p.arxivId ?? '',
      bibtex: formatBibtex(p.bibtex, { arxivId: p.arxivId }),
    })
    setEditingMeta(true)
  }

  const handleSaveMeta = async () => {
    if (!inspectedPaper || !metaDraft) return
    const parsedYear = parseInt(metaDraft.year, 10)
    await onUpdatePaperMeta(inspectedPaper.id, {
      title: metaDraft.title.trim() || inspectedPaper.title,
      shortTitle: metaDraft.shortTitle.trim() || metaDraft.title.trim() || inspectedPaper.shortTitle,
      authors: metaDraft.authors
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      year: Number.isFinite(parsedYear) ? parsedYear : inspectedPaper.year,
      venue: metaDraft.venue.trim(),
      doi: metaDraft.doi.trim(),
      arxivId: metaDraft.arxivId.trim(),
      bibtex: metaDraft.bibtex,
    })
    setEditingMeta(false)
    setMetaDraft(null)
  }

  const handleAddInspectorTag = () => {
    if (!inspectedPaper) return
    const tag = newTagText.trim().replace(/^#/, '')
    if (!tag) return
    if (!inspectedPaper.tags.includes(tag)) {
      void onUpdatePaperMeta(inspectedPaper.id, { tags: [...inspectedPaper.tags, tag] })
    }
    setNewTagText('')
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
      {/* Left: Clean Multi-level Collection Tree + Zotero Bridge Card */}
      {leftOpen ? (
        <>
          <aside
            className="shrink-0 p-3.5 flex flex-col justify-between overflow-y-auto"
            style={{
              width: `${leftWidth}px`,
              backgroundColor: 'var(--bg-sidebar)',
              borderRight: '1px solid var(--border)',
            }}
          >
            <div className="space-y-3">
              <div className="px-1.5 flex items-center justify-between">
                <span
                  className="text-[11px] font-semibold tracking-wider uppercase"
                  style={{ color: 'var(--text-muted)' }}
                >
                  我的文献目录
                </span>
                <div className="flex items-center gap-0.5">
                  <button
                    onClick={() => setAddingCol((v) => !v)}
                    className="p-1 rounded cursor-pointer hover:opacity-80"
                    style={{ color: 'var(--text-muted)' }}
                    title="新建一级文件夹"
                  >
                    <FolderPlus className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => setLeftOpen(false)}
                    className="p-1 rounded cursor-pointer hover:opacity-80"
                    style={{ color: 'var(--text-muted)' }}
                    title={bi('收起目录栏', 'Collapse folders')}
                  >
                    <PanelLeftClose className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {addingCol && (
                <div className="px-1 pb-1">
                  <input
                    autoFocus
                    type="text"
                    value={newColName}
                    onChange={(e) => setNewColName(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && newColName.trim()) {
                        void onCreateCollection(newColName.trim(), null)
                        setNewColName('')
                        setAddingCol(false)
                      }
                      if (e.key === 'Escape') setAddingCol(false)
                    }}
                    placeholder={bi('输入文件夹名回车...', 'Folder name, press Enter...')}
                    className="w-full px-2.5 py-1.5 rounded-lg text-xs outline-none"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      border: '1px solid var(--border-strong)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              )}

              <CollectionTree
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
                onSmartOrganizeCollection={(cid) => {
                  const subset = papers
                    .filter((p) => paperMatchesCollectionFilter(p, collections, cid))
                    .map((p) => p.id)
                  onOpenSmartOrganize(subset, getCollectionPath(collections, cid))
                }}
                onOpenMatrixCollection={
                  onOpenMatrix
                    ? (cid) => {
                        const subset = papers
                          .filter((p) => paperMatchesCollectionFilter(p, collections, cid))
                          .map((p) => p.id)
                        onOpenMatrix(subset, getCollectionPath(collections, cid), cid)
                      }
                    : undefined
                }
                onDropPapersToCollection={onDropPapersToCollection}
              />
            </div>

            {/* Hybrid Zotero Bridge Card */}
            <div
              className="mt-5 p-3 rounded-xl space-y-2"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-xs font-semibold">{bi('Zotero 混合联动', 'Zotero Bridge')}</span>
                <span
                  className="px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                  style={{
                    backgroundColor:
                      zoteroProbe?.sqliteFound ||
                      zoteroProbe?.localApiOnline ||
                      zoteroProbe?.webApiOnline
                        ? 'var(--badge-l1-bg)'
                        : 'var(--bg-canvas)',
                    color:
                      zoteroProbe?.sqliteFound ||
                      zoteroProbe?.localApiOnline ||
                      zoteroProbe?.webApiOnline
                        ? 'var(--badge-l1-fg)'
                        : 'var(--text-muted)',
                  }}
                >
                  {zoteroProbe?.sqliteFound
                    ? bi('本地库就绪', 'SQLite Ready')
                    : zoteroProbe?.localApiOnline
                      ? bi('本地端口在线', 'Local API')
                      : zoteroProbe?.webApiOnline
                        ? bi('云端就绪', 'Cloud Ready')
                        : bi('待配置/建库', 'Not Set')}
                </span>
              </div>
              <p className="text-[11px] leading-relaxed m-0" style={{ color: 'var(--text-muted)' }}>
                {zoteroConfig?.lastSyncSummary
                  ? `${bi('上次：', 'Last: ')}${zoteroConfig.lastSyncSummary}`
                  : zoteroProbe?.hint ??
                    bi(
                      '只读快照同步本地目录与 PDF（不锁库，本地整理防覆盖）。',
                      'Read-only snapshot sync (never locks Zotero or alters original PDFs).',
                    )}
              </p>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={onSyncZotero}
                  disabled={syncingZotero}
                  className="flex-1 py-1.5 rounded-lg text-xs font-medium text-white flex items-center justify-center gap-1 cursor-pointer disabled:opacity-60"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  <RefreshCw className={`w-3 h-3 ${syncingZotero ? 'animate-spin' : ''}`} />
                  <span>{syncingZotero ? bi('同步中', 'Syncing') : bi('立即同步', 'Sync Now')}</span>
                </button>
                <button
                  onClick={onOpenZoteroSettings}
                  title={bi('配置 Zotero 数据目录与 Web API Key', 'Configure Zotero directory & Web API key')}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-medium flex items-center justify-center cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  <Settings2 className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </aside>
          <ResizeHandle
            side="left"
            onResize={(d) => setLeftWidth((w) => Math.min(400, Math.max(200, w + d)))}
            onReset={() => setLeftWidth(264)}
          />
        </>
      ) : (
        <button
          onClick={() => setLeftOpen(true)}
          title={bi('展开文献目录栏', 'Expand folders')}
          className="absolute left-3 top-3 z-20 w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
            boxShadow: 'var(--popover-shadow)',
          }}
        >
          <PanelLeftOpen className="w-4 h-4" />
        </button>
      )}

      {/* Center: Calm Minimalist Literature List & Filters */}
      <section className="flex-1 min-w-0 flex flex-col overflow-hidden p-5 gap-3.5 relative">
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
              {trashPapers.length > 0 && (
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
                      handleExportAllBib()
                    }}
                    className="w-full px-2.5 py-1.5 rounded-lg flex items-center gap-2 hover:bg-[var(--bg-hover)] cursor-pointer text-left"
                  >
                    <Download className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                    <span>{bi('导出当前 .bib 引用', 'Export BibTeX (.bib)')}</span>
                  </button>
                  <button
                    onClick={() => {
                      setMoreMenuOpen(false)
                      handleBackupZip()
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
                onChange={(e) => setQuery(e.target.value)}
                placeholder={bi(
                  '全文检索标题、作者、摘要、导读或正文...',
                  'Full-text search title, author, abstract, guide, or PDF...',
                )}
                className="w-full text-xs bg-transparent outline-none"
                style={{ color: 'var(--text-primary)' }}
              />
              {query && (
                <button
                  onClick={() => setQuery('')}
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
                    onClick={() => setStatusFilter(s.id)}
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
              onChange={(e) => setSourceFilter(e.target.value as SourceFilter)}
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
              onChange={(e) => setSortBy(e.target.value as SortKey)}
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
                onClick={() => setTagsStripOpen((v) => !v)}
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
                  onClick={handleClearFilters}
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
                    onClick={() =>
                      setSelectedTags((prev) =>
                        active ? prev.filter((t) => t !== tag) : [...prev, tag],
                      )
                    }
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
                  onClick={() => setSelectedTags([])}
                  className="text-[11px] px-1.5 cursor-pointer hover:underline"
                  style={{ color: 'var(--text-muted)' }}
                >
                  清空标签
                </button>
              )}
            </div>
          )}
        </div>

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

        {/* Conditional Floating Batch Action Bar (ONLY when selectedIds.size > 0) */}
        {selectedIds.size > 0 && (
          <div
            className="animate-bubble sticky bottom-2 self-center z-30 px-3 py-2 rounded-2xl flex flex-wrap items-center gap-1.5 text-xs relative"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border-strong)',
              boxShadow: 'var(--popover-shadow)',
            }}
          >
            <span className="font-semibold px-1.5">已选 {selectedIds.size} 篇</span>

            {isTrashView ? (
              <>
                <button
                  onClick={() => {
                    void onBatchAction({ paperIds: selectedArray, action: 'restore' })
                    setSelectedIds(new Set())
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  全部恢复
                </button>
                <button
                  onClick={() => {
                    void onBatchAction({ paperIds: selectedArray, action: 'hard_delete' })
                    setSelectedIds(new Set())
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{ color: 'var(--accent)', backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  彻底删除
                </button>
              </>
            ) : (
              <>
                <div className="relative">
                  <button
                    onClick={() => setBatchPopover((v) => (v === 'move' ? null : 'move'))}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                  >
                    移动到
                  </button>
                  {batchPopover === 'move' && (
                    <div className="absolute bottom-10 left-0 z-50">
                      <CollectionPicker
                        collections={collections}
                        selectedIds={[]}
                        mode="single"
                        onChange={(cids) => {
                          void onBatchAction({
                            paperIds: selectedArray,
                            action: 'move',
                            collectionIds: cids,
                            sourceCollectionId: activeCollectionId,
                          })
                          setBatchPopover(null)
                          setSelectedIds(new Set())
                        }}
                        onCreateCollection={onCreateCollection}
                        onClose={() => setBatchPopover(null)}
                      />
                    </div>
                  )}
                </div>

                <div className="relative">
                  <button
                    onClick={() => setBatchPopover((v) => (v === 'add' ? null : 'add'))}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                  >
                    + 追加目录
                  </button>
                  {batchPopover === 'add' && (
                    <div className="absolute bottom-10 left-0 z-50">
                      <CollectionPicker
                        collections={collections}
                        selectedIds={[]}
                        mode="single"
                        onChange={(cids) => {
                          void onBatchAction({
                            paperIds: selectedArray,
                            action: 'add_collections',
                            collectionIds: cids,
                          })
                          setBatchPopover(null)
                          setSelectedIds(new Set())
                        }}
                        onCreateCollection={onCreateCollection}
                        onClose={() => setBatchPopover(null)}
                      />
                    </div>
                  )}
                </div>

                <div className="relative">
                  <button
                    onClick={() => setBatchPopover((v) => (v === 'tag' ? null : 'tag'))}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                  >
                    加标签
                  </button>
                  {batchPopover === 'tag' && (
                    <div
                      className="absolute bottom-10 left-0 z-50 p-2 rounded-xl flex items-center gap-1.5"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        border: '1px solid var(--border)',
                        boxShadow: 'var(--popover-shadow)',
                      }}
                    >
                      <input
                        type="text"
                        autoFocus
                        value={batchTagInput}
                        onChange={(e) => setBatchTagInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && batchTagInput.trim()) {
                            void onBatchAction({
                              paperIds: selectedArray,
                              action: 'add_tags',
                              tags: batchTagInput
                                .split(/[,，\s]+/)
                                .map((t) => t.replace(/^#/, '').trim())
                                .filter(Boolean),
                            })
                            setBatchTagInput('')
                            setBatchPopover(null)
                          }
                        }}
                        placeholder="逗号分隔标签，回车"
                        className="w-40 px-2 py-1 rounded-md outline-none"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                        }}
                      />
                    </div>
                  )}
                </div>

                <select
                  value=""
                  onChange={(e) => {
                    if (!e.target.value) return
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: 'set_status',
                      readStatus: e.target.value as ReadStatus,
                    })
                    setSelectedIds(new Set())
                  }}
                  className="px-2 py-1 rounded-lg outline-none cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  <option value="">{bi('改状态…', 'Status…')}</option>
                  <option value="unread">{bi('设为未读', 'Set Unread')}</option>
                  <option value="reading">{bi('设为在读', 'Set Reading')}</option>
                  <option value="done">{bi('设为已读', 'Set Done')}</option>
                </select>

                {onOpenMatrix && (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenMatrix(
                        selectedArray,
                        bi(`已选 ${selectedIds.size} 篇文献`, `${selectedIds.size} Selected Papers`),
                        null,
                      )
                    }
                    className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <Table2 className="w-3 h-3" style={{ color: 'var(--accent)' }} />
                    <span>{bi('对比矩阵', 'Matrix')}</span>
                  </button>
                )}

                <button
                  onClick={() => {
                    onOpenSmartOrganize(
                      selectedArray,
                      bi(`已选 ${selectedIds.size} 篇文献`, `${selectedIds.size} Selected Papers`),
                    )
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    color: 'var(--accent)',
                  }}
                >
                  <Sparkles className="w-3 h-3" />
                  <span>{bi('智能整理', 'Organize')}</span>
                </button>

                <button
                  onClick={handleExportAllBib}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  {bi('导出 .bib', 'Export .bib')}
                </button>

                <button
                  onClick={() => {
                    const allKey = selectedArray.every(
                      (id) => papers.find((p) => p.id === id)?.isKeyPaper,
                    )
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: allKey ? 'unmark_key' : 'mark_key',
                    })
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  <Star className="w-3 h-3" />
                  <span>
                    {selectedArray.every((id) => papers.find((p) => p.id === id)?.isKeyPaper)
                      ? bi('取消关键', 'Unmark Key')
                      : bi('关键论文', 'Key Paper')}
                  </span>
                </button>

                <button
                  onClick={() => {
                    const allToRead = selectedArray.every(
                      (id) => papers.find((p) => p.id === id)?.isToRead,
                    )
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: allToRead ? 'unmark_to_read' : 'mark_to_read',
                    })
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  <Clock className="w-3 h-3" />
                  <span>
                    {selectedArray.every((id) => papers.find((p) => p.id === id)?.isToRead)
                      ? bi('移出待读', 'Unmark To-Read')
                      : bi('标为待读', 'To Read')}
                  </span>
                </button>

                <button
                  onClick={() => {
                    const allPinned = selectedArray.every(
                      (id) => papers.find((p) => p.id === id)?.isPinned,
                    )
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: allPinned ? 'unpin' : 'pin',
                    })
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  <Pin className="w-3 h-3" />
                  <span>
                    {selectedArray.every((id) => papers.find((p) => p.id === id)?.isPinned)
                      ? bi('取消置顶', 'Unpin')
                      : bi('置顶', 'Pin')}
                  </span>
                </button>

                <button
                  onClick={() => {
                    const allLocked = selectedArray.every(
                      (id) => papers.find((p) => p.id === id)?.deleteLocked,
                    )
                    void onBatchAction({
                      paperIds: selectedArray,
                      action: allLocked ? 'unlock_delete' : 'lock_delete',
                    })
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  <ShieldCheck className="w-3 h-3" />
                  <span>
                    {selectedArray.every((id) => papers.find((p) => p.id === id)?.deleteLocked)
                      ? bi('解锁防删', 'Unlock')
                      : bi('防误删锁', 'Lock')}
                  </span>
                </button>

                <button
                  onClick={() => {
                    void onBatchAction({ paperIds: selectedArray, action: 'soft_delete' })
                    setSelectedIds(new Set())
                  }}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{ color: 'var(--accent)', backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                >
                  {bi('删入回收站', 'Move to Trash')}
                </button>
              </>
            )}

            <button
              onClick={() => setSelectedIds(new Set())}
              className="px-2 py-1 rounded-lg cursor-pointer opacity-75 hover:opacity-100"
              style={{ color: 'var(--text-muted)' }}
            >
              {bi('取消', 'Cancel')}
            </button>
          </div>
        )}
      </section>

      {/* Right: Clean Metadata, Multi-Collection, Tags & BibTeX Inspector */}
      {inspectedPaper &&
        (rightOpen ? (
          <>
            <ResizeHandle
              side="right"
              onResize={(d) => setRightWidth((w) => Math.min(520, Math.max(260, w + d)))}
              onReset={() => setRightWidth(332)}
            />
            <aside
              className="flex shrink-0 flex-col p-4 gap-3.5 overflow-y-auto"
              style={{
                width: `${rightWidth}px`,
                backgroundColor: 'var(--bg-surface)',
                borderLeft: '1px solid var(--border)',
              }}
            >
              <div
                data-library-inspector-header="true"
                className="flex flex-wrap items-center gap-1.5"
              >
                <span
                  className={`text-xs font-semibold uppercase tracking-wider shrink-0 ${
                    rightWidth < 290 ? '' : 'mr-auto'
                  }`}
                  style={{ color: 'var(--text-muted)' }}
                >
                  {bi('文献详情', 'Details')}
                </span>
                {!isTrashView && (
                  <>
                    <button
                      type="button"
                      data-inspector-key-paper="true"
                      onClick={() =>
                        void onUpdatePaperMeta(inspectedPaper.id, {
                          isKeyPaper: !inspectedPaper.isKeyPaper,
                        })
                      }
                      className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                      style={{
                        color: inspectedPaper.isKeyPaper ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                      title={
                        inspectedPaper.isKeyPaper
                          ? bi('取消关键论文书签', 'Remove key paper bookmark')
                          : bi('标记为关键论文书签', 'Mark as key paper')
                      }
                    >
                      <Star
                        className="w-3.5 h-3.5"
                        fill={inspectedPaper.isKeyPaper ? 'currentColor' : 'none'}
                      />
                    </button>
                    <button
                      type="button"
                      data-inspector-toread="true"
                      onClick={() =>
                        void onUpdatePaperMeta(inspectedPaper.id, {
                          isToRead: !inspectedPaper.isToRead,
                        })
                      }
                      className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                      style={{
                        color: inspectedPaper.isToRead ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                      title={
                        inspectedPaper.isToRead
                          ? bi('移出「待读论文」文件夹', 'Remove from To-Read folder')
                          : bi('加入「待读论文」专属文件夹', 'Add to To-Read folder')
                      }
                    >
                      <Clock className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      data-inspector-pin="true"
                      onClick={() =>
                        void onUpdatePaperMeta(inspectedPaper.id, {
                          isPinned: !inspectedPaper.isPinned,
                        })
                      }
                      className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                      style={{ color: inspectedPaper.isPinned ? 'var(--accent)' : 'var(--text-muted)' }}
                      title={
                        inspectedPaper.isPinned
                          ? bi('取消置顶', 'Unpin paper')
                          : bi('置顶论文', 'Pin paper to top')
                      }
                    >
                      {inspectedPaper.isPinned ? (
                        <PinOff className="w-3.5 h-3.5" />
                      ) : (
                        <Pin className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      data-inspector-lock="true"
                      onClick={() =>
                        void onUpdatePaperMeta(inspectedPaper.id, {
                          deleteLocked: !inspectedPaper.deleteLocked,
                        })
                      }
                      className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                      style={{
                        color: inspectedPaper.deleteLocked ? 'var(--status-ok)' : 'var(--text-muted)',
                      }}
                      title={
                        inspectedPaper.deleteLocked
                          ? bi('已锁定防误删（点击解锁）', 'Locked against deletion (click to unlock)')
                          : bi('锁定防误删', 'Lock against deletion')
                      }
                    >
                      {inspectedPaper.deleteLocked ? (
                        <Lock className="w-3.5 h-3.5" />
                      ) : (
                        <LockOpen className="w-3.5 h-3.5" />
                      )}
                    </button>
                    <button
                      type="button"
                      data-inspector-delete="true"
                      onClick={() => onDeletePaper(inspectedPaper.id, false)}
                      className={`p-1 rounded cursor-pointer hover:opacity-80 shrink-0 ${
                        inspectedPaper.deleteLocked ? 'opacity-45' : ''
                      }`}
                      style={{
                        color: inspectedPaper.deleteLocked ? 'var(--text-muted)' : 'var(--accent)',
                      }}
                      title={
                        inspectedPaper.deleteLocked
                          ? bi('已锁定防误删，请先解锁', 'Locked against deletion')
                          : bi('移入回收站', 'Move to Trash')
                      }
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => {
                        if (editingMeta) setEditingMeta(false)
                        else handleStartEditMeta(inspectedPaper)
                      }}
                      className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                      style={{ color: editingMeta ? 'var(--accent)' : 'var(--text-muted)' }}
                      title={bi('编辑文献元信息', 'Edit metadata')}
                    >
                      <Pencil className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => onOpenPaperInReader(inspectedPaper.id)}
                      className="text-xs font-medium flex items-center gap-0.5 cursor-pointer hover:underline shrink-0"
                      style={{ color: 'var(--accent)' }}
                    >
                      <span>{rightWidth < 295 ? bi('阅读', 'Open') : bi('打开阅读', 'Open Reader')}</span>
                      <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  </>
                )}
                <button
                  onClick={() => setRightOpen(false)}
                  className="p-1 rounded cursor-pointer hover:opacity-80 shrink-0"
                  style={{ color: 'var(--text-muted)' }}
                  title={bi('收起详情栏', 'Collapse inspector')}
                >
                  <PanelRightClose className="w-3.5 h-3.5" />
                </button>
              </div>

              {editingMeta && metaDraft ? (
                <div className="space-y-2 text-xs">
                  <label className="block space-y-1">
                    <span style={{ color: 'var(--text-muted)' }}>论文标题</span>
                    <input
                      value={metaDraft.title}
                      onChange={(e) => setMetaDraft({ ...metaDraft, title: e.target.value })}
                      className="w-full px-2.5 py-1.5 rounded-lg outline-none"
                      style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span style={{ color: 'var(--text-muted)' }}>简称（用于侧栏列表）</span>
                    <input
                      value={metaDraft.shortTitle}
                      onChange={(e) => setMetaDraft({ ...metaDraft, shortTitle: e.target.value })}
                      className="w-full px-2.5 py-1.5 rounded-lg outline-none"
                      style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                    />
                  </label>
                  <label className="block space-y-1">
                    <span style={{ color: 'var(--text-muted)' }}>作者（逗号分隔）</span>
                    <input
                      value={metaDraft.authors}
                      onChange={(e) => setMetaDraft({ ...metaDraft, authors: e.target.value })}
                      className="w-full px-2.5 py-1.5 rounded-lg outline-none"
                      style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>年份</span>
                      <input
                        value={metaDraft.year}
                        onChange={(e) => setMetaDraft({ ...metaDraft, year: e.target.value })}
                        className="w-full px-2 py-1.5 rounded-lg font-mono-code outline-none"
                        style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                      />
                    </label>
                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>会议 / 期刊</span>
                      <input
                        value={metaDraft.venue}
                        onChange={(e) => setMetaDraft({ ...metaDraft, venue: e.target.value })}
                        className="w-full px-2 py-1.5 rounded-lg outline-none"
                        style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                      />
                    </label>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>arXiv ID</span>
                      <input
                        value={metaDraft.arxivId}
                        onChange={(e) => setMetaDraft({ ...metaDraft, arxivId: e.target.value })}
                        className="w-full px-2 py-1.5 rounded-lg font-mono-code outline-none"
                        style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                      />
                    </label>
                    <label className="space-y-1">
                      <span style={{ color: 'var(--text-muted)' }}>DOI</span>
                      <input
                        value={metaDraft.doi}
                        onChange={(e) => setMetaDraft({ ...metaDraft, doi: e.target.value })}
                        className="w-full px-2 py-1.5 rounded-lg font-mono-code outline-none"
                        style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                      />
                    </label>
                  </div>
                  <label className="block space-y-1">
                    <span style={{ color: 'var(--text-muted)' }}>BibTeX</span>
                    <textarea
                      rows={4}
                      value={metaDraft.bibtex}
                      onChange={(e) => setMetaDraft({ ...metaDraft, bibtex: e.target.value })}
                      className="w-full px-2.5 py-1.5 rounded-lg font-mono-code text-[11px] outline-none"
                      style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                    />
                  </label>
                  <div className="flex justify-end gap-2 pt-1">
                    <button
                      onClick={() => setEditingMeta(false)}
                      className="px-3 py-1 rounded-lg cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      取消
                    </button>
                    <button
                      onClick={() => void handleSaveMeta()}
                      className="px-3 py-1 rounded-lg text-white font-medium cursor-pointer"
                      style={{ backgroundColor: 'var(--accent)' }}
                    >
                      保存修改
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <h2 className="font-editorial text-[15px] font-semibold leading-snug m-0">
                    {inspectedPaper.title}
                  </h2>

                  <div className="space-y-2.5 text-xs">
                    <div className="flex items-center justify-between">
                      <span style={{ color: 'var(--text-muted)' }}>{bi('阅读状态', 'Read Status')}</span>
                      <select
                        value={inspectedPaper.readStatus}
                        onChange={(e) =>
                          onUpdatePaperStatus(inspectedPaper.id, e.target.value as ReadStatus)
                        }
                        className="px-2 py-1 rounded-md outline-none cursor-pointer"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {STATUS_OPTIONS.map((s) => (
                          <option key={s.value} value={s.value}>
                            {statusLabel(s.value)}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* Multi-collection Folder Chips */}
                    <div className="space-y-1.5 relative" ref={colPickerRef}>
                      <div className="flex items-center justify-between">
                        <span style={{ color: 'var(--text-muted)' }}>
                          {bi('所属文件夹（支持多分类）', 'Folders (Multi-Assign)')}
                        </span>
                        <button
                          onClick={() => setInspectorColPickerOpen((v) => !v)}
                          className="text-[11px] flex items-center gap-0.5 cursor-pointer hover:underline"
                          style={{ color: 'var(--accent)' }}
                        >
                          <Plus className="w-3 h-3" />
                          <span>{bi('增减目录', 'Assign')}</span>
                        </button>
                      </div>

                      <div className="flex flex-wrap gap-1">
                        {getPaperCollectionIds(inspectedPaper).map((cid) => {
                          const path = getCollectionPath(collections, cid)
                          const leaf = path.split(' / ').pop() ?? path
                          return (
                            <span
                              key={cid}
                              title={path}
                              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px]"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-secondary)',
                              }}
                            >
                              <span className="truncate max-w-[170px]">{leaf}</span>
                              <button
                                onClick={() => {
                                  const next = getPaperCollectionIds(inspectedPaper).filter(
                                    (id) => id !== cid,
                                  )
                                  onUpdatePaperCollections(inspectedPaper.id, next)
                                }}
                                className="opacity-60 hover:opacity-100 cursor-pointer"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            </span>
                          )
                        })}
                        {getPaperCollectionIds(inspectedPaper).length === 0 && (
                          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                            {bi('待整理（未归入文件夹）', 'Inbox (unassigned)')}
                          </span>
                        )}
                      </div>

                      {inspectorColPickerOpen && (
                        <div className="absolute right-0 top-6 z-40">
                          <CollectionPicker
                            collections={collections}
                            selectedIds={getPaperCollectionIds(inspectedPaper)}
                            mode="multi"
                            onChange={(nextIds) =>
                              onUpdatePaperCollections(inspectedPaper.id, nextIds)
                            }
                            onCreateCollection={onCreateCollection}
                            onClose={() => setInspectorColPickerOpen(false)}
                          />
                        </div>
                      )}
                    </div>

                    {/* Anti-accidental deletion lock toggle (all papers) */}
                    <div className="flex items-center justify-between text-[11px]">
                      <span style={{ color: 'var(--text-muted)' }}>
                        {bi('防误删保护', 'Deletion Lock')}
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          void onUpdatePaperMeta(inspectedPaper.id, {
                            deleteLocked: !inspectedPaper.deleteLocked,
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: `1px solid ${inspectedPaper.deleteLocked ? 'var(--status-ok)' : 'var(--border)'}`,
                          color: inspectedPaper.deleteLocked
                            ? 'var(--status-ok)'
                            : 'var(--text-muted)',
                        }}
                      >
                        {inspectedPaper.deleteLocked ? (
                          <>
                            <ShieldCheck className="w-3 h-3" />
                            <span>{bi('已锁定（禁止删除）', 'Locked')}</span>
                          </>
                        ) : (
                          <>
                            <LockOpen className="w-3 h-3" />
                            <span>{bi('未锁定（可删除）', 'Unlocked')}</span>
                          </>
                        )}
                      </button>
                    </div>

                    {/* Zotero lock indicator & quick toggle */}
                    {inspectedPaper.source === 'zotero' && (
                      <div className="flex items-center justify-between text-[11px]">
                        <span style={{ color: 'var(--text-muted)' }}>
                          {bi('Zotero 目录策略', 'Zotero Sync Lock')}
                        </span>
                        <button
                          onClick={() =>
                            void onUpdatePaperMeta(inspectedPaper.id, {
                              collectionLocked: !inspectedPaper.collectionLocked,
                            })
                          }
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md cursor-pointer"
                          style={{
                            backgroundColor: 'var(--bg-canvas)',
                            border: '1px solid var(--border)',
                            color: inspectedPaper.collectionLocked
                              ? 'var(--text-primary)'
                              : 'var(--text-muted)',
                          }}
                          title={bi(
                            '本地调整分类后自动锁定，避免再次同步 Zotero 时被覆盖',
                            'Locks local folder assignments so future Zotero syncs will not overwrite them',
                          )}
                        >
                          {inspectedPaper.collectionLocked ? (
                            <>
                              <Lock className="w-3 h-3" />
                              <span>{bi('已锁定本地分类', 'Local Locked')}</span>
                            </>
                          ) : (
                            <>
                              <LockOpen className="w-3 h-3" />
                              <span>{bi('跟随 Zotero 同步', 'Follow Zotero')}</span>
                            </>
                          )}
                        </button>
                      </div>
                    )}

                    {/* Inline Tags Editor */}
                    <div className="space-y-1.5">
                      <span style={{ color: 'var(--text-muted)' }}>{bi('标签', 'Tags')}</span>
                      <div className="flex flex-wrap gap-1">
                        {inspectedPaper.tags.map((tag) => (
                          <span
                            key={tag}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px]"
                            style={{
                              backgroundColor: 'var(--bg-canvas)',
                              border: '1px solid var(--border-soft)',
                              color: 'var(--text-secondary)',
                            }}
                          >
                            <span>#{tag}</span>
                            <button
                              onClick={() =>
                                void onUpdatePaperMeta(inspectedPaper.id, {
                                  tags: inspectedPaper.tags.filter((t) => t !== tag),
                                })
                              }
                              className="opacity-55 hover:opacity-100 cursor-pointer"
                            >
                              <X className="w-2.5 h-2.5" />
                            </button>
                          </span>
                        ))}
                        <input
                          type="text"
                          list="pl-tag-suggestions"
                          value={newTagText}
                          onChange={(e) => setNewTagText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') handleAddInspectorTag()
                          }}
                          placeholder="+ 添加标签"
                          className="w-20 px-1.5 py-0.5 rounded-full text-[11px] bg-transparent outline-none"
                          style={{
                            border: '1px dashed var(--border-strong)',
                            color: 'var(--text-primary)',
                          }}
                        />
                        <datalist id="pl-tag-suggestions">
                          {allTags.map((t) => (
                            <option key={t} value={t} />
                          ))}
                        </datalist>
                      </div>
                    </div>

                    <div className="flex items-center justify-between">
                      <span style={{ color: 'var(--text-muted)' }}>阅读进度</span>
                      <span className="font-mono-code">
                        第 {inspectedPaper.lastReadPage} / {inspectedPaper.pageCount} 页
                      </span>
                    </div>
                  </div>

                  {/* One-line Chinese summary preview */}
                  <div
                    className="p-3 rounded-xl space-y-1"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-soft)',
                    }}
                  >
                    <div className="text-[11px] font-semibold" style={{ color: 'var(--accent)' }}>
                      中文一句话导读
                    </div>
                    <p
                      className="font-editorial text-xs leading-relaxed m-0"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      {inspectedPaper.summary.oneLiner}
                    </p>
                  </div>

                  {/* BibTeX & Enrich Block */}
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-medium">{bi('引用与元数据', 'Citation & Metadata')}</span>
                      <div className="flex flex-wrap items-center gap-2">
                        {!isTrashView && (
                          <button
                            onClick={() => {
                              setEnrichingId(inspectedPaper.id)
                              void Promise.resolve(onEnrichPaper(inspectedPaper.id)).finally(() =>
                                setEnrichingId(null),
                              )
                            }}
                            disabled={enrichingId === inspectedPaper.id}
                            className="text-[11px] flex items-center gap-0.5 cursor-pointer hover:underline disabled:opacity-50"
                            style={{ color: 'var(--text-secondary)' }}
                            title="从 PDF 首页/文件名识别 arXiv ID 或 DOI 并联网补全作者、年份、会议和 BibTeX"
                          >
                            <Wand2 className="w-3 h-3" />
                            <span>{enrichingId === inspectedPaper.id ? '补全中…' : '自动补全'}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          data-bibtex-source-toggle="true"
                          onClick={() =>
                            setBibtexViewMode((v) => (v === 'card' ? 'source' : 'card'))
                          }
                          className="text-[11px] cursor-pointer hover:underline"
                          style={{ color: 'var(--text-secondary)' }}
                        >
                          {bibtexViewMode === 'card'
                            ? bi('查看源码', 'Source')
                            : bi('字段卡片', 'Card')}
                        </button>
                        {bibtexViewMode === 'source' && (
                          <button
                            type="button"
                            data-bibtex-wrap-toggle="true"
                            onClick={() => setBibtexWrap((v) => !v)}
                            className="text-[11px] cursor-pointer hover:underline"
                            style={{ color: 'var(--text-muted)' }}
                            title={
                              bibtexWrap
                                ? bi('切换为不折行横向滚动视图', 'Switch to single-line horizontal scroll')
                                : bi('切换为自动折行视图', 'Switch to wrapped view')
                            }
                          >
                            {bibtexWrap ? bi('单行滚动', 'No wrap') : bi('自动折行', 'Wrap')}
                          </button>
                        )}
                        <button
                          type="button"
                          data-bibtex-copy-btn="true"
                          onClick={() => {
                            onCopyBibtex(inspectedPaper)
                            setCopiedBibId(inspectedPaper.id)
                            window.setTimeout(() => {
                              setCopiedBibId((curr) => (curr === inspectedPaper.id ? null : curr))
                            }, 1600)
                          }}
                          className="text-[11px] cursor-pointer hover:underline"
                          style={{ color: 'var(--accent)' }}
                        >
                          {copiedBibId === inspectedPaper.id
                            ? bi('已复制', 'Copied')
                            : bi('复制 BibTeX', 'Copy BibTeX')}
                        </button>
                        <button
                          type="button"
                          data-bibtex-export-btn="true"
                          onClick={() => {
                            const formatted = formatBibtex(inspectedPaper.bibtex, {
                              arxivId: inspectedPaper.arxivId,
                            })
                            const fname = `${(inspectedPaper.arxivId || inspectedPaper.id).replace(/[^a-zA-Z0-9._-]+/g, '_')}.bib`
                            downloadTextFile(fname, formatted)
                            onToast(bi(`已导出 ${fname}`, `Exported ${fname}`))
                          }}
                          className="text-[11px] cursor-pointer hover:underline"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {bi('导出 .bib', 'Export .bib')}
                        </button>
                      </div>
                    </div>
                    <BibtexBlock
                      raw={inspectedPaper.bibtex}
                      arxivId={inspectedPaper.arxivId}
                      wrap={bibtexWrap}
                      viewMode={bibtexViewMode}
                    />
                  </div>
                </>
              )}
            </aside>
          </>
        ) : (
          <button
            onClick={() => setRightOpen(true)}
            title="展开文献详情栏"
            className="absolute right-3 top-3 z-20 w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-transform hover:scale-105"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
              boxShadow: 'var(--popover-shadow)',
            }}
          >
            <PanelRightOpen className="w-4 h-4" />
          </button>
        ))}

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
