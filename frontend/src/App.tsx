import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { PanelLeftOpen, PanelRightOpen } from 'lucide-react'
import { api, consumeSseStream } from './api/client'
import { DeleteConfirmModal } from './components/DeleteConfirmModal'
import { DuplicatesModal } from './components/DuplicatesModal'
import { FormulaSnipPopover, type FormulaSnipState } from './components/FormulaSnipPopover'
import { GlossaryView } from './components/GlossaryView'
import { ImportModal } from './components/ImportModal'
import { LibraryView } from './components/LibraryView'
import type { PendingMindmapAttach } from './components/mindmap/MindmapWorkbench'
import { PdfReaderCanvas, type SnipCapturePayload } from './components/PdfReaderCanvas'
import { ReaderLibrarySidebar } from './components/ReaderLibrarySidebar'
import { ReaderToolbar } from './components/ReaderToolbar'
import { ResizeHandle } from './components/ResizeHandle'
import { RulesModal } from './components/RulesModal'
import { SelectionFloatMenu, type TextSelectionState } from './components/SelectionFloatMenu'
import { SplitPdfPane } from './components/SplitPdfPane'
import { SummaryPanel } from './components/SummaryPanel'
import type { NoteFocusRequest } from './components/NotesWorkbench'
import { TermBubbleCard } from './components/TermBubbleCard'
import { TopBar } from './components/TopBar'
import { XrefPreviewCard } from './components/XrefPreviewCard'

const LiteratureMatrixModal = lazy(() =>
  import('./components/LiteratureMatrixModal').then((m) => ({
    default: m.LiteratureMatrixModal,
  })),
)
const SettingsModal = lazy(() =>
  import('./components/SettingsModal').then((m) => ({
    default: m.SettingsModal,
  })),
)
const SmartOrganizeModal = lazy(() =>
  import('./components/SmartOrganizeModal').then((m) => ({
    default: m.SmartOrganizeModal,
  })),
)
const TermPackMarketModal = lazy(() =>
  import('./components/TermPackMarketModal').then((m) => ({
    default: m.TermPackMarketModal,
  })),
)
const MindmapWorkbench = lazy(() =>
  import('./components/mindmap/MindmapWorkbench').then((m) => ({
    default: m.MindmapWorkbench,
  })),
)
import { isLocalProvider, useI18n } from './i18n'
import { formatBibtex } from './utils/bibtex'
import { getDescendantIds, getPaperCollectionIds } from './utils/collections'
import { matchesShortcut } from './utils/shortcut'
import { clampZoom, ZOOM_STEP } from './utils/zoom'
import {
  INITIAL_COLLECTIONS,
  INITIAL_PAPERS,
  INITIAL_PROVIDERS,
  INITIAL_TASK_ROUTES,
} from './data/mockData'
import { SEED_TERMS } from './data/seedTerms'
import type {
  ActiveTermHover,
  ActiveXrefHover,
  AnnotationColor,
  Collection,
  CustomHeader,
  FormulaNote,
  HoverTriggerMode,
  IndexQueueStatus,
  IngestPreferences,
  MindmapTemplateId,
  ModelProvider,
  NavTab,
  NoteType,
  PageBookmark,
  PageXref,
  Paper,
  PaperAnnotation,
  PaperFindHit,
  PaperNotation,
  PaperUndoSnapshot,
  ReadStatus,
  ReaderViewMode,
  SavedFilter,
  SearchHit,
  StoredNote,
  TaskKey,
  TaskRouteConfig,
  TermEntry,
  TermPack,
  ThemeMode,
  TocItem,
  ZoteroConfig,
  ZoteroProbeResult,
} from './types'
import { type BootstrapResponse } from './api/client'

function loadStored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function hasNativeTextSelection(): boolean {
  const sel = window.getSelection()
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
}

export default function App() {
  const { bi } = useI18n()
  const [activeTab, setActiveTab] = useState<NavTab>('reader')
  const [theme, setTheme] = useState<ThemeMode>(() => loadStored('pl_theme', 'light'))
  const [showUnderlines, setShowUnderlines] = useState<boolean>(() =>
    loadStored('pl_underlines', true),
  )
  const [triggerMode, setTriggerMode] = useState<HoverTriggerMode>(() =>
    loadStored('pl_trigger_mode', 'auto'),
  )
  const [zoom, setZoom] = useState(100)
  const [leftOpen, setLeftOpen] = useState<boolean>(() => loadStored('pl_left_open', true))
  const [rightOpen, setRightOpen] = useState<boolean>(() => loadStored('pl_right_open', true))
  const [leftWidth, setLeftWidth] = useState<number>(() => loadStored('pl_left_width', 264))
  const [rightWidth, setRightWidth] = useState<number>(() => loadStored('pl_right_width', 336))
  const [snipShortcut, setSnipShortcut] = useState<string>(() =>
    loadStored('pl_snip_shortcut', 'Alt+Q'),
  )
  const [confirmBeforeDelete, setConfirmBeforeDelete] = useState<boolean>(() =>
    loadStored('pl_confirm_before_delete', true),
  )
  const [ingestPrefs, setIngestPrefs] = useState<IngestPreferences>({
    autoSummaryOnImport: false,
    autoIndexOnImport: true,
  })
  const [pendingDelete, setPendingDelete] = useState<{
    title: string
    description: string
    warningNote?: string
    confirmLabel: string
    isPermanent: boolean
    execute: () => Promise<void>
  } | null>(null)
  const [rightPanelTab, setRightPanelTab] = useState<'summary' | 'notes' | 'formula'>('summary')
  const [viewMode, setViewMode] = useState<ReaderViewMode>(() =>
    loadStored('pl_view_mode', 'single'),
  )
  const [singlePageWheelFlip, setSinglePageWheelFlip] = useState<boolean>(() =>
    loadStored('pl_single_page_wheel_flip', false),
  )
  const [splitOpen, setSplitOpen] = useState(false)
  const [splitWidth, setSplitWidth] = useState<number>(() => loadStored('pl_split_width', 440))
  const [mindmapMode, setMindmapMode] = useState<'closed' | 'split' | 'modal'>('closed')
  const [mindmapWidth, setMindmapWidth] = useState<number>(() => loadStored('pl_mindmap_width', 480))
  const [mindmapTemplateId, setMindmapTemplateId] = useState<MindmapTemplateId>('logic')
  const [mindmapSelectedNodeId, setMindmapSelectedNodeId] = useState<string | null>(null)
  const [mindmapDrawerOpen, setMindmapDrawerOpen] = useState(false)
  const [pendingMindmapAttach, setPendingMindmapAttach] = useState<PendingMindmapAttach | null>(null)
  const [fitWidthZoom, setFitWidthZoom] = useState(100)
  const splitRestoreRef = useRef<{
    leftOpen: boolean
    rightOpen: boolean
    rightWidth: number
    didCollapseLeft: boolean
    didCollapseRight: boolean
    didTightenRight: boolean
  } | null>(null)

  // Core state (hydrated from SQLite via /api/bootstrap on mount)
  const [collections, setCollections] = useState<Collection[]>(INITIAL_COLLECTIONS)
  const [papers, setPapers] = useState<Paper[]>(INITIAL_PAPERS)
  const [trashPapers, setTrashPapers] = useState<Paper[]>([])
  const [savedFilters, setSavedFilters] = useState<SavedFilter[]>([])
  const [terms, setTerms] = useState<TermEntry[]>(SEED_TERMS)
  const [termPacks, setTermPacks] = useState<TermPack[]>([])
  const [termsVersion, setTermsVersion] = useState(0)
  const [providers, setProviders] = useState<ModelProvider[]>(INITIAL_PROVIDERS)
  const [taskRoutes, setTaskRoutes] = useState<TaskRouteConfig[]>(INITIAL_TASK_ROUTES)

  const [activeCollectionId, setActiveCollectionId] = useState('col-all')
  const [activePaperId, setActivePaperId] = useState<string>(INITIAL_PAPERS[0].id)

  // Modals & floating popovers
  const [importOpen, setImportOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [smartOrganizeState, setSmartOrganizeState] = useState<{
    open: boolean
    paperIds: string[]
    label: string
  }>({ open: false, paperIds: [], label: '' })
  const [rulesOpen, setRulesOpen] = useState(false)
  const [duplicatesOpen, setDuplicatesOpen] = useState(false)
  const [marketImport, setMarketImport] = useState<Record<string, unknown> | undefined>()
  const [marketOpen, setMarketOpen] = useState(false)
  const [matrixState, setMatrixState] = useState<{
    open: boolean
    paperIds: string[]
    label: string
    collectionId: string | null
  }>({ open: false, paperIds: [], label: '', collectionId: null })
  const [activeHover, setActiveHover] = useState<ActiveTermHover | null>(null)
  const [pinnedHover, setPinnedHover] = useState(false)
  const [highlightedTermId, setHighlightedTermId] = useState<string | null>(null)
  const [selectionState, setSelectionState] = useState<TextSelectionState | null>(null)
  const [snipMode, setSnipMode] = useState(false)
  const [snipState, setSnipState] = useState<FormulaSnipState | null>(null)
  const [snipPinned, setSnipPinned] = useState(false)
  const [summarizingPaperId, setSummarizingPaperId] = useState<string | null>(null)
  const [settingsInitialTab, setSettingsInitialTab] = useState<
    'routing' | 'providers' | 'appearance' | 'zotero'
  >('routing')
  const [zoteroProbe, setZoteroProbe] = useState<ZoteroProbeResult | null>(null)
  const [zoteroConfig, setZoteroConfig] = useState<ZoteroConfig | null>(null)
  const [syncingZotero, setSyncingZotero] = useState(false)
  const [pushingZoteroPaperId, setPushingZoteroPaperId] = useState<string | null>(null)
  const [indexStatus, setIndexStatus] = useState<IndexQueueStatus | null>(null)

  // Reader v1.3 state: TOC, Xrefs, Ctrl+F Find, Annotations, Notations & Jump History
  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [pageBookmarks, setPageBookmarks] = useState<PageBookmark[]>([])
  const [annotations, setAnnotations] = useState<PaperAnnotation[]>([])
  const [annotationsLoading, setAnnotationsLoading] = useState(false)
  const [flashedAnnotationId, setFlashedAnnotationId] = useState<string | null>(null)
  // Unified notes workbench: persisted term / translation notes of the active paper
  const [storedNotes, setStoredNotes] = useState<StoredNote[]>([])
  const [notesLoading, setNotesLoading] = useState(false)
  const [notesError, setNotesError] = useState<string | null>(null)
  const [notesReloadNonce, setNotesReloadNonce] = useState(0)
  const [noteFocusRequest, setNoteFocusRequest] = useState<NoteFocusRequest | null>(null)
  const [notations, setNotations] = useState<PaperNotation[]>([])
  const [notationsLoading, setNotationsLoading] = useState(false)
  const [xrefsByPage, setXrefsByPage] = useState<Record<number, PageXref[]>>({})
  const [xrefHover, setXrefHover] = useState<ActiveXrefHover | null>(null)
  const [jumpHistory, setJumpHistory] = useState<number[]>([])
  const [jumpNonce, setJumpNonce] = useState(0)
  const [jumpTargetNy, setJumpTargetNy] = useState<number | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findHits, setFindHits] = useState<PaperFindHit[]>([])
  const [activeFindIdx, setActiveFindIdx] = useState(0)
  const [findLoading, setFindLoading] = useState(false)

  const [toast, setToast] = useState<{
    message: string
    actionLabel?: string
    onAction?: () => void
  } | null>(null)

  const hoverShowTimer = useRef<number | null>(null)
  const hoverHideTimer = useRef<number | null>(null)
  const xrefShowTimerRef = useRef<number | null>(null)
  const xrefHideTimerRef = useRef<number | null>(null)
  const isHoveringXrefCardRef = useRef(false)
  const xrefRequestedPagesRef = useRef<Set<number>>(new Set())
  const toastTimer = useRef<number | null>(null)
  const snipAbortRef = useRef<AbortController | null>(null)
  const providerSaveTimers = useRef<Record<string, number>>({})
  const hydratedPaperIdsRef = useRef<Set<string>>(new Set())
  const didAutoSyncRef = useRef(false)
  const lastArrowTurnRef = useRef<number>(0)
  const lastZoomKeyRef = useRef<number>(0)
  const selectionActiveRef = useRef(false)
  selectionActiveRef.current = Boolean(selectionState)
  const isHoveringCardRef = useRef(false)
  const pinnedHoverRef = useRef(false)
  pinnedHoverRef.current = pinnedHover
  const snipPinnedRef = useRef(false)
  snipPinnedRef.current = snipPinned

  const activePaper: Paper | undefined = papers.find((p) => p.id === activePaperId) ?? papers[0]
  const currentPaperRef = useRef(activePaper?.id)
  currentPaperRef.current = activePaper?.id

  const showToast = useCallback(
    (message: string, action?: { actionLabel: string; onAction: () => void }) => {
      setToast({ message, actionLabel: action?.actionLabel, onAction: action?.onAction })
      if (toastTimer.current) window.clearTimeout(toastTimer.current)
      toastTimer.current = window.setTimeout(() => setToast(null), action ? 5600 : 2800)
    },
    [],
  )

  const applyBootstrap = useCallback(
    (
      data: BootstrapResponse,
      toastMsg?: string,
      action?: { actionLabel: string; onAction: () => void },
    ) => {
      if (data.collections.length > 0) setCollections(data.collections)
      setPapers(data.papers)
      setTrashPapers(data.trashPapers ?? [])
      setSavedFilters(data.savedFilters ?? [])
      if (data.papers.length > 0) {
        setActivePaperId((prev) =>
          data.papers.some((p) => p.id === prev) ? prev : data.papers[0].id,
        )
      }
      if (data.terms.length > 0) setTerms(data.terms)
      setTermPacks(data.termPacks ?? [])
      setTermsVersion((v) => v + 1)
      if (data.providers.length > 0) setProviders(data.providers)
      if (data.taskRoutes.length > 0) setTaskRoutes(data.taskRoutes)
      hydratedPaperIdsRef.current.clear()
      void api.getIndexStatus().then(setIndexStatus).catch(() => {})
      if (toastMsg) showToast(toastMsg, action)
    },
    [showToast],
  )

  // Bootstrap from FastAPI SQLite backend
  useEffect(() => {
    let cancelled = false
    api
      .bootstrap()
      .then((data) => {
        if (cancelled) return
        applyBootstrap(data)
        void api
          .getIngestConfig()
          .then((cfg) => {
            if (!cancelled) setIngestPrefs(cfg)
          })
          .catch(() => {})
        void api
          .getZoteroConfig()
          .then((z) => {
            if (cancelled) return
            setZoteroProbe(z.probe)
            setZoteroConfig(z.config)
            if (
              z.config.autoSyncOnStartup &&
              !didAutoSyncRef.current &&
              (z.probe.sqliteFound || z.probe.localApiOnline || z.probe.webApiConfigured)
            ) {
              didAutoSyncRef.current = true
              void api
                .syncZotero('auto')
                .then((res) => {
                  if (!cancelled) {
                    applyBootstrap(res.bootstrap)
                    setZoteroConfig(res.config)
                  }
                })
                .catch(() => {})
            }
          })
          .catch(() => {})
      })
      .catch(() => {
        if (!cancelled) {
          showToast('未检测到本地后端（127.0.0.1:8000），当前以纯前端展示模式运行')
        }
      })
    return () => {
      cancelled = true
    }
  }, [applyBootstrap, showToast])

  // Lazy-load full paper details (demoPages, formulaNotes.imageDataUrl) when opened
  useEffect(() => {
    if (!activePaper?.id) return
    if (hydratedPaperIdsRef.current.has(activePaper.id)) return
    const needsFullDetail =
      (activePaper.hasDemoPages && !activePaper.demoPages) ||
      activePaper.formulaNotes === undefined ||
      activePaper.formulaNotes.some((n) => n.imageDataUrl == null)
    if (!needsFullDetail) return

    let cancelled = false
    hydratedPaperIdsRef.current.add(activePaper.id)
    api
      .getPaper(activePaper.id)
      .then((full) => {
        if (cancelled) return
        setPapers((prev) => prev.map((p) => (p.id === full.id ? full : p)))
      })
      .catch(() => {
        hydratedPaperIdsRef.current.delete(activePaper.id)
      })
    return () => {
      cancelled = true
    }
  }, [activePaper?.id, activePaper?.hasDemoPages, activePaper?.demoPages, activePaper?.formulaNotes])

  // UI preference persistence in localStorage
  useEffect(() => {
    document.documentElement.setAttribute('data-theme', theme)
    localStorage.setItem('pl_theme', JSON.stringify(theme))
    window.paperlensDesktop?.setNativeTheme(theme)
  }, [theme])

  useEffect(() => {
    localStorage.setItem('pl_underlines', JSON.stringify(showUnderlines))
  }, [showUnderlines])

  useEffect(() => {
    localStorage.setItem('pl_trigger_mode', JSON.stringify(triggerMode))
  }, [triggerMode])

  useEffect(() => {
    if ((splitOpen || mindmapMode === 'split') && splitRestoreRef.current?.didCollapseLeft && !leftOpen) return
    localStorage.setItem('pl_left_open', JSON.stringify(leftOpen))
  }, [leftOpen, splitOpen, mindmapMode])

  useEffect(() => {
    if ((splitOpen || mindmapMode === 'split') && splitRestoreRef.current?.didCollapseRight && !rightOpen) return
    localStorage.setItem('pl_right_open', JSON.stringify(rightOpen))
  }, [rightOpen, splitOpen, mindmapMode])

  useEffect(() => {
    localStorage.setItem('pl_left_width', JSON.stringify(leftWidth))
  }, [leftWidth])

  useEffect(() => {
    if ((splitOpen || mindmapMode === 'split') && splitRestoreRef.current?.didTightenRight) return
    localStorage.setItem('pl_right_width', JSON.stringify(rightWidth))
  }, [rightWidth, splitOpen, mindmapMode])

  useEffect(() => {
    localStorage.setItem('pl_snip_shortcut', JSON.stringify(snipShortcut))
  }, [snipShortcut])

  useEffect(() => {
    localStorage.setItem('pl_confirm_before_delete', JSON.stringify(confirmBeforeDelete))
  }, [confirmBeforeDelete])

  useEffect(() => {
    localStorage.setItem('pl_view_mode', JSON.stringify(viewMode))
  }, [viewMode])

  useEffect(() => {
    localStorage.setItem(
      'pl_single_page_wheel_flip',
      JSON.stringify(singlePageWheelFlip),
    )
  }, [singlePageWheelFlip])

  useEffect(() => {
    localStorage.setItem('pl_split_width', JSON.stringify(splitWidth))
  }, [splitWidth])

  useEffect(() => {
    localStorage.setItem('pl_mindmap_width', JSON.stringify(mindmapWidth))
  }, [mindmapWidth])

  // Background index queue status polling (only active while indexing work remains)
  useEffect(() => {
    const active = Boolean(indexStatus && (indexStatus.running || indexStatus.pending > 0))
    if (!active) return
    const timer = window.setInterval(() => {
      void api
        .getIndexStatus()
        .then((st) => setIndexStatus(st))
        .catch(() => {})
    }, 2500)
    return () => window.clearInterval(timer)
  }, [indexStatus?.running, indexStatus?.pending])

  // Refresh reader panel when background auto-summary completes for the currently open paper
  useEffect(() => {
    const pid = activePaper?.id
    const modelUsed = activePaper?.summary?.modelUsed || ''
    if (
      activeTab !== 'reader' ||
      !ingestPrefs.autoSummaryOnImport ||
      !pid ||
      !modelUsed.includes('待生成 AI 导读')
    ) {
      return
    }
    let cancelled = false
    let attempts = 0
    const timer = window.setInterval(() => {
      attempts += 1
      if (attempts > 30) {
        window.clearInterval(timer)
        return
      }
      void api
        .getPaper(pid)
        .then((fetched) => {
          if (cancelled) return
          const nextModel = fetched.summary?.modelUsed || ''
          if (nextModel && !nextModel.includes('待生成 AI 导读')) {
            window.clearInterval(timer)
            setPapers((prev) => prev.map((p) => (p.id === fetched.id ? fetched : p)))
            void api
              .bootstrap()
              .then((boot) => {
                if (!cancelled && boot.terms.length > 0) setTerms(boot.terms)
              })
              .catch(() => {})
          }
        })
        .catch(() => {})
    }, 3000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [
    activeTab,
    ingestPrefs.autoSummaryOnImport,
    activePaper?.id,
    activePaper?.summary?.modelUsed,
  ])

  // Lazy-load TOC, annotations & zero-AI mathematical notations when switching activePaper
  useEffect(() => {
    const pid = activePaper?.id
    setJumpHistory([])
    setJumpTargetNy(null)
    setMindmapSelectedNodeId(null)
    setXrefsByPage({})
    xrefRequestedPagesRef.current.clear()
    setXrefHover(null)
    setFindHits([])
    setActiveFindIdx(0)
    setFindQuery('')

    if (!pid) {
      setTocItems([])
      setPageBookmarks([])
      setAnnotations([])
      setAnnotationsLoading(false)
      setNotations([])
      setStoredNotes([])
      setNotesError(null)
      setNotesLoading(false)
      return
    }
    let cancelled = false
    api
      .getPaperToc(pid)
      .then((res) => {
        if (!cancelled) setTocItems(res.items ?? [])
      })
      .catch(() => {
        if (!cancelled) setTocItems([])
      })
    api
      .listPaperBookmarks(pid)
      .then((list) => {
        if (!cancelled) setPageBookmarks(list)
      })
      .catch(() => {
        if (!cancelled) setPageBookmarks([])
      })
    setAnnotationsLoading(true)
    api
      .getPaperAnnotations(pid)
      .then((res) => {
        if (!cancelled) setAnnotations(res.items ?? [])
      })
      .catch(() => {
        if (!cancelled) setAnnotations([])
      })
      .finally(() => {
        if (!cancelled) setAnnotationsLoading(false)
      })
    setNotationsLoading(true)
    api
      .getPaperNotations(pid)
      .then((res) => {
        if (!cancelled) setNotations(res.items ?? [])
      })
      .catch(() => {
        if (!cancelled) setNotations([])
      })
      .finally(() => {
        if (!cancelled) setNotationsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activePaper?.id])

  // Load persisted learner notes (term explanations / translations) for the active paper,
  // independently of the legacy annotations & notations requests so one failure cannot
  // blank the whole notes workbench.
  useEffect(() => {
    const pid = activePaper?.id
    if (!pid) return
    let cancelled = false
    setStoredNotes([])
    setNotesError(null)
    setNotesLoading(true)
    api
      .getPaperNotes(pid)
      .then((res) => {
        if (!cancelled) setStoredNotes(res.notes ?? [])
      })
      .catch((err) => {
        if (!cancelled) setNotesError(err instanceof Error ? err.message : '加载笔记失败')
      })
      .finally(() => {
        if (!cancelled) setNotesLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [activePaper?.id, notesReloadNonce])

  // Debounced in-paper Ctrl+F PDF search
  useEffect(() => {
    const pid = activePaper?.id
    const q = findQuery.trim()
    if (!findOpen || !pid || !q) {
      setFindHits([])
      setActiveFindIdx(0)
      setFindLoading(false)
      return
    }
    let cancelled = false
    setFindLoading(true)
    const timer = window.setTimeout(() => {
      api
        .findInPaper(pid, q, 150)
        .then((res) => {
          if (cancelled) return
          const hits = res.hits ?? []
          setFindHits(hits)
          setActiveFindIdx(0)
          if (hits.length > 0) {
            setJumpTargetNy(hits[0].rect[1])
            setJumpNonce((n) => n + 1)
            if (hits[0].pageNum !== activePaper.lastReadPage) {
              setPapers((prev) =>
                prev.map((p) => (p.id === pid ? { ...p, lastReadPage: hits[0].pageNum } : p)),
              )
            }
          }
        })
        .catch(() => {
          if (!cancelled) setFindHits([])
        })
        .finally(() => {
          if (!cancelled) setFindLoading(false)
        })
    }, 220)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [findOpen, findQuery, activePaper?.id])

  const clearHoverTimers = useCallback(() => {
    if (hoverShowTimer.current) {
      window.clearTimeout(hoverShowTimer.current)
      hoverShowTimer.current = null
    }
    if (hoverHideTimer.current) {
      window.clearTimeout(hoverHideTimer.current)
      hoverHideTimer.current = null
    }
  }, [])

  useEffect(() => {
    if (!activeHover) isHoveringCardRef.current = false
  }, [activeHover])

  const handleSelectionChange = useCallback(
    (sel: TextSelectionState | null) => {
      selectionActiveRef.current = Boolean(sel)
      setSelectionState(sel)
      if (sel) {
        clearHoverTimers()
        setActiveHover(null)
        setPinnedHover(false)
      }
    },
    [clearHoverTimers],
  )

  const handleCancelPendingHover = useCallback(() => {
    clearHoverTimers()
    setActiveHover((curr) => (pinnedHover ? curr : null))
  }, [clearHoverTimers, pinnedHover])

  const handlePageChange = useCallback(
    (page: number) => {
      if (!activePaper) return
      const maxPage = Math.max(1, activePaper.pageCount)
      const clamped = Math.min(maxPage, Math.max(1, page))
      if (clamped === activePaper.lastReadPage) return
      setPapers((prev) =>
        prev.map((p) => (p.id === activePaper.id ? { ...p, lastReadPage: clamped } : p)),
      )
      setActiveHover(null)
      setPinnedHover(false)
      handleSelectionChange(null)
      void api.patchPaper(activePaper.id, { lastReadPage: clamped }).catch(() => {})
    },
    [activePaper, handleSelectionChange],
  )

  const handleZoomChange = useCallback(
    (next: number) => {
      const clamped = clampZoom(next)
      if (clamped === zoom) return
      setZoom(clamped)
      setActiveHover(null)
      setPinnedHover(false)
      handleSelectionChange(null)
    },
    [zoom, handleSelectionChange],
  )

  const handleToggleSplit = useCallback(() => {
    if (!splitOpen) {
      if (mindmapMode === 'split') {
        setMindmapMode('closed')
      }
      if (!splitRestoreRef.current) {
        const snap = {
          leftOpen,
          rightOpen,
          rightWidth,
          didCollapseLeft: leftOpen,
          didCollapseRight: false,
          didTightenRight: false,
        }
        if (leftOpen) setLeftOpen(false)
        const targetSplitW = Math.max(
          300,
          Math.min(splitWidth, Math.floor(window.innerWidth * 0.4)),
        )
        if (targetSplitW !== splitWidth) setSplitWidth(targetSplitW)
        if (rightOpen && window.innerWidth - targetSplitW - rightWidth < 500) {
          const tightened = Math.max(250, Math.min(rightWidth, 288))
          if (tightened < rightWidth) {
            snap.didTightenRight = true
            setRightWidth(tightened)
          }
        }
        splitRestoreRef.current = snap
      }
      setSplitOpen(true)
      return
    }

    const snap = splitRestoreRef.current
    splitRestoreRef.current = null
    setSplitOpen(false)
    if (snap) {
      if (snap.didCollapseLeft) setLeftOpen(snap.leftOpen)
      if (snap.didCollapseRight) setRightOpen(snap.rightOpen)
      if (snap.didTightenRight) setRightWidth(snap.rightWidth)
    }
  }, [splitOpen, mindmapMode, leftOpen, rightOpen, rightWidth, splitWidth])

  const handleSetMindmapMode = useCallback(
    (nextMode: 'closed' | 'split' | 'modal') => {
      if (nextMode === 'split') {
        if (splitOpen) setSplitOpen(false)
        if (!splitRestoreRef.current) {
          const snap = {
            leftOpen,
            rightOpen,
            rightWidth,
            didCollapseLeft: leftOpen,
            didCollapseRight: false,
            didTightenRight: false,
          }
          if (leftOpen) setLeftOpen(false)
          const effectiveMapW = Math.max(
            360,
            Math.min(mindmapWidth, Math.floor(window.innerWidth * 0.45)),
          )
          if (rightOpen && window.innerWidth < 1660) {
            snap.didCollapseRight = true
            setRightOpen(false)
          } else if (rightOpen && window.innerWidth - effectiveMapW - rightWidth < 560) {
            const tightened = Math.max(250, Math.min(rightWidth, 288))
            if (tightened < rightWidth) {
              snap.didTightenRight = true
              setRightWidth(tightened)
            }
          }
          splitRestoreRef.current = snap
        }
        setMindmapMode('split')
        return
      }

      if (mindmapMode === 'split' && !splitOpen) {
        const snap = splitRestoreRef.current
        splitRestoreRef.current = null
        if (snap) {
          if (snap.didCollapseLeft) setLeftOpen(snap.leftOpen)
          if (snap.didCollapseRight) setRightOpen(snap.rightOpen)
          if (snap.didTightenRight) setRightWidth(snap.rightWidth)
        }
      }
      if (nextMode === 'closed') {
        setMindmapDrawerOpen(false)
      }
      setMindmapMode(nextMode)
    },
    [leftOpen, mindmapMode, mindmapWidth, rightOpen, rightWidth, splitOpen],
  )

  const anyModalOpen =
    settingsOpen ||
    importOpen ||
    matrixState.open ||
    smartOrganizeState.open ||
    rulesOpen ||
    duplicatesOpen ||
    marketOpen ||
    mindmapMode === 'modal' ||
    Boolean(pendingDelete)

  useEffect(() => {
    if (!anyModalOpen && activeTab === 'reader') return
    clearHoverTimers()
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (xrefHideTimerRef.current) {
      window.clearTimeout(xrefHideTimerRef.current)
      xrefHideTimerRef.current = null
    }
    setSnipMode(false)
    setActiveHover(null)
    setPinnedHover(false)
    setXrefHover(null)
    handleSelectionChange(null)
    if (anyModalOpen) {
      window.getSelection()?.removeAllRanges()
      if (!snipPinnedRef.current) {
        snipAbortRef.current?.abort()
        setSnipState(null)
      }
    }
  }, [anyModalOpen, activeTab, clearHoverTimers, handleSelectionChange])

  // 切到另一篇论文时，丢掉所有绑定在旧论文上的浮层（公式精读、划词菜单、悬停卡片、交叉引用预览），
  // 并中止仍在流式生成的公式请求，避免迟到的「保存到笔记」落到新论文里。
  useEffect(() => {
    snipAbortRef.current?.abort()
    snipAbortRef.current = null
    setSnipState(null)
    setSnipPinned(false)
    setSnipMode(false)
    setActiveHover(null)
    setPinnedHover(false)
    setXrefHover(null)
    clearHoverTimers()
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (xrefHideTimerRef.current) {
      window.clearTimeout(xrefHideTimerRef.current)
      xrefHideTimerRef.current = null
    }
    handleSelectionChange(null)
  }, [activePaper?.id, clearHoverTimers, handleSelectionChange])

  // Dismiss popovers on background click or Escape key + global customizable snip shortcut, arrow page nav & zoom
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSnipMode(false)
        setActiveHover(null)
        setPinnedHover(false)
        setXrefHover(null)
        setFindOpen(false)
        handleSelectionChange(null)
        const target = e.target as HTMLElement | null
        const isEditable = Boolean(
          target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.tagName === 'SELECT' ||
              target.isContentEditable),
        )
        if (!isEditable) {
          window.getSelection()?.removeAllRanges()
        }
        setSnipState(null)
        setSnipPinned(false)
        return
      }

      if (
        activeTab === 'reader' &&
        !importOpen &&
        !settingsOpen &&
        !rulesOpen &&
        !duplicatesOpen &&
        !smartOrganizeState.open &&
        !marketOpen &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === 'f'
      ) {
        e.preventDefault()
        setFindOpen(true)
        return
      }

      if (
        activeTab === 'reader' &&
        !importOpen &&
        !settingsOpen &&
        !e.ctrlKey &&
        !e.metaKey &&
        e.altKey &&
        e.key === 'ArrowLeft'
      ) {
        e.preventDefault()
        jumpBackRef.current()
        return
      }

      if (activeTab === 'reader' && !importOpen && !settingsOpen && matchesShortcut(e, snipShortcut)) {
        e.preventDefault()
        if (e.repeat) return
        setActiveHover(null)
        handleSelectionChange(null)
        setSnipMode((v) => !v)
        return
      }

      if (
        activeTab === 'reader' &&
        !importOpen &&
        !settingsOpen &&
        !e.isComposing &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'PageUp' ||
          e.key === 'PageDown')
      ) {
        const target = e.target as HTMLElement | null
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return
        }
        e.preventDefault()
        const now = Date.now()
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          if (e.repeat && now - lastArrowTurnRef.current < 220) return
          lastArrowTurnRef.current = now
          if (!activePaper) return
          const delta = e.key === 'ArrowRight' ? 1 : -1
          setJumpTargetNy(null)
          setJumpNonce((n) => n + 1)
          handlePageChange(activePaper.lastReadPage + delta)
          return
        }
        if (e.repeat && now - lastZoomKeyRef.current < 180) return
        lastZoomKeyRef.current = now
        const delta = e.key === 'PageUp' ? ZOOM_STEP : -ZOOM_STEP
        handleZoomChange(zoom + delta)
      }
    }
    const onClick = () => {
      if (pinnedHover || triggerMode === 'click') {
        setActiveHover(null)
        setPinnedHover(false)
      }
      setXrefHover(null)
      if (!snipPinned) {
        setSnipState((curr) => (curr && !curr.loading ? null : curr))
      }
      if (!hasNativeTextSelection()) {
        handleSelectionChange(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('click', onClick)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('click', onClick)
    }
  }, [
    pinnedHover,
    triggerMode,
    activeTab,
    importOpen,
    settingsOpen,
    snipShortcut,
    snipPinned,
    activePaper,
    handlePageChange,
    zoom,
    handleZoomChange,
    handleSelectionChange,
  ])

  const handleTermHoverStart = (hover: ActiveTermHover, immediate = false) => {
    clearHoverTimers()
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (!isHoveringXrefCardRef.current) {
      setXrefHover(null)
    }
    if (
      pinnedHoverRef.current ||
      isHoveringCardRef.current ||
      selectionActiveRef.current ||
      hasNativeTextSelection()
    ) {
      return
    }
    if (immediate) {
      setActiveHover(hover)
    } else {
      hoverShowTimer.current = window.setTimeout(() => {
        hoverShowTimer.current = null
        if (
          pinnedHoverRef.current ||
          isHoveringCardRef.current ||
          selectionActiveRef.current ||
          hasNativeTextSelection()
        ) {
          return
        }
        setActiveHover(hover)
      }, 260)
    }
  }

  const handleTermHoverEnd = () => {
    if (hoverShowTimer.current) {
      window.clearTimeout(hoverShowTimer.current)
      hoverShowTimer.current = null
    }
    if (hoverHideTimer.current) {
      window.clearTimeout(hoverHideTimer.current)
      hoverHideTimer.current = null
    }
    if (pinnedHoverRef.current || isHoveringCardRef.current) return
    hoverHideTimer.current = window.setTimeout(() => {
      hoverHideTimer.current = null
      if (pinnedHoverRef.current || isHoveringCardRef.current) return
      setActiveHover(null)
    }, 340)
  }

  const handleCardMouseEnter = () => {
    isHoveringCardRef.current = true
    clearHoverTimers()
  }

  const handleCardMouseLeave = () => {
    isHoveringCardRef.current = false
    handleTermHoverEnd()
  }

  const handleTermClick = (hover: ActiveTermHover) => {
    clearHoverTimers()
    handleSelectionChange(null)
    setActiveHover(hover)
    if (triggerMode === 'click') {
      setPinnedHover(true)
    }
  }

  const clearXrefTimers = useCallback(() => {
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (xrefHideTimerRef.current) {
      window.clearTimeout(xrefHideTimerRef.current)
      xrefHideTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!xrefHover) isHoveringXrefCardRef.current = false
  }, [xrefHover])

  const handleXrefHoverStart = useCallback(
    (hover: ActiveXrefHover) => {
      clearXrefTimers()
      if (selectionActiveRef.current || hasNativeTextSelection()) return
      clearHoverTimers()
      if (!pinnedHoverRef.current) {
        setActiveHover(null)
      }
      if (xrefHover?.xref.id === hover.xref.id) return
      xrefShowTimerRef.current = window.setTimeout(
        () => {
          xrefShowTimerRef.current = null
          if (selectionActiveRef.current || hasNativeTextSelection()) return
          setXrefHover(hover)
        },
        xrefHover ? 60 : 140,
      )
    },
    [clearHoverTimers, clearXrefTimers, xrefHover],
  )

  const handleXrefHoverEnd = useCallback(() => {
    clearXrefTimers()
    if (isHoveringXrefCardRef.current) return
    xrefHideTimerRef.current = window.setTimeout(() => {
      xrefHideTimerRef.current = null
      if (isHoveringXrefCardRef.current) return
      setXrefHover(null)
    }, 320)
  }, [clearXrefTimers])

  const handleEnsurePageXrefs = useCallback(
    (pageNum: number) => {
      const pid = activePaper?.id
      if (!pid || xrefRequestedPagesRef.current.has(pageNum)) return
      xrefRequestedPagesRef.current.add(pageNum)
      api
        .getPaperXrefs(pid, pageNum)
        .then((res) => {
          setXrefsByPage((prev) => ({ ...prev, [pageNum]: res.items ?? [] }))
        })
        .catch(() => {
          xrefRequestedPagesRef.current.delete(pageNum)
        })
    },
    [activePaper?.id],
  )

  const jumpToPageWithHistory = useCallback(
    (targetPage: number, targetNy: number | null = null) => {
      if (!activePaper) return
      const maxP = Math.max(1, activePaper.pageCount || 1)
      const clamped = Math.max(1, Math.min(maxP, targetPage))
      const curPage = activePaper.lastReadPage || 1
      if (clamped !== curPage) {
        setJumpHistory((prev) => [...prev.slice(-19), curPage])
      }
      setJumpTargetNy(targetNy)
      setJumpNonce((n) => n + 1)
      handlePageChange(clamped)
    },
    [activePaper, handlePageChange],
  )

  const handleJumpBack = useCallback(() => {
    if (!activePaper || jumpHistory.length === 0) return
    const prevPage = jumpHistory[jumpHistory.length - 1]
    setJumpHistory((prev) => prev.slice(0, -1))
    setJumpTargetNy(null)
    setJumpNonce((n) => n + 1)
    handlePageChange(prevPage)
  }, [activePaper, jumpHistory, handlePageChange])

  const jumpBackRef = useRef(handleJumpBack)
  jumpBackRef.current = handleJumpBack

  const handleOpenPaperAtPage = useCallback(
    (paperId: string, pageNum: number) => {
      const targetPaper = papers.find((p) => p.id === paperId)
      const maxP = Math.max(1, targetPaper?.pageCount || pageNum || 1)
      const clampedPage = Math.max(1, Math.min(maxP, pageNum))
      setMatrixState((s) => ({ ...s, open: false }))
      setActiveHover(null)
      setPinnedHover(false)
      setSelectionState(null)
      setXrefHover(null)
      setActivePaperId(paperId)
      setPapers((prev) =>
        prev.map((p) => (p.id === paperId ? { ...p, lastReadPage: clampedPage } : p)),
      )
      setJumpTargetNy(null)
      setJumpNonce((n) => n + 1)
      setActiveTab('reader')
      void api.patchPaper(paperId, { lastReadPage: clampedPage }).catch(() => {})
      showToast(`已定位至第 ${clampedPage} 页`)
    },
    [papers, showToast],
  )

  const navigateFindHit = useCallback(
    (delta: number) => {
      if (!activePaper || findHits.length === 0) return
      const nextIdx = (activeFindIdx + delta + findHits.length) % findHits.length
      setActiveFindIdx(nextIdx)
      const hit = findHits[nextIdx]
      setJumpTargetNy(hit.rect[1])
      setJumpNonce((n) => n + 1)
      if (hit.pageNum !== activePaper.lastReadPage) {
        handlePageChange(hit.pageNum)
      }
    },
    [activePaper, findHits, activeFindIdx, handlePageChange],
  )

  const handleCreateAnnotation = useCallback(
    async (payload: {
      pageNum: number
      color: AnnotationColor
      quote: string
      note: string
      rects: [number, number, number, number][]
    }) => {
      if (!activePaper) return
      try {
        const result = await api.setPaperHighlight(activePaper.id, payload)
        if (currentPaperRef.current !== activePaper.id) return
        setAnnotations(result.items)
        setFlashedAnnotationId(result.id)
        window.setTimeout(() => setFlashedAnnotationId(null), 1400)
        window.getSelection()?.removeAllRanges()
        showToast(payload.color === 'none' ? bi('已取消高亮', 'Highlight removed')
          : payload.note ? bi('已保存高亮与批注', 'Annotation saved') : bi('已更新高亮', 'Highlight updated'))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存高亮批注失败')
        throw err
      }
    },
    [activePaper, bi, showToast],
  )

  const handleUpdateAnnotation = useCallback(
    async (annId: string, patch: { color?: AnnotationColor; note?: string }) => {
      if (!activePaper) return
      try {
        const updated = await api.updatePaperAnnotation(activePaper.id, annId, patch)
        setAnnotations((prev) => prev.map((a) => (a.id === annId ? updated : a)))
        showToast('已更新批注')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新批注失败')
        throw err
      }
    },
    [activePaper, showToast],
  )

  const handleDeleteAnnotation = useCallback(
    async (annId: string) => {
      if (!activePaper) return
      try {
        await api.deletePaperAnnotation(activePaper.id, annId)
        setAnnotations((prev) => prev.filter((a) => a.id !== annId))
        showToast('已删除高亮批注')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除高亮批注失败')
        throw err
      }
    },
    [activePaper, showToast],
  )

  const handleJumpToAnnotation = useCallback(
    (ann: PaperAnnotation) => {
      jumpToPageWithHistory(ann.pageNum, (ann.anchorRects ?? ann.rects)[0]?.[1] ?? null)
      setFlashedAnnotationId(ann.id)
      window.setTimeout(() => setFlashedAnnotationId(null), 1500)
    },
    [jumpToPageWithHistory],
  )

  // ---- Unified notes workbench handlers (term / translation notes) ----
  const handleUpdateStoredNote = useCallback(
    async (noteId: string, patch: { content?: string; sourceLabel?: string; question?: string }) => {
      if (!activePaper) throw new Error('未选择论文')
      try {
        const updated = await api.updatePaperNote(activePaper.id, noteId, patch)
        setStoredNotes((prev) => prev.map((n) => (n.id === noteId ? updated : n)))
        showToast(bi('已更新笔记', 'Note updated'))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新笔记失败')
        throw err
      }
    },
    [activePaper, showToast, bi],
  )

  const handleDeleteStoredNote = useCallback(
    async (noteId: string) => {
      if (!activePaper) throw new Error('未选择论文')
      try {
        await api.deletePaperNote(activePaper.id, noteId)
        setStoredNotes((prev) => prev.filter((n) => n.id !== noteId))
        showToast(bi('已删除该条笔记', 'Note deleted'))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除笔记失败')
        throw err
      }
    },
    [activePaper, showToast, bi],
  )

  const handleStoredNoteSaved = useCallback((note: StoredNote) => {
    if (!note || !note.id) return
    setStoredNotes((prev) => {
      const idx = prev.findIndex((n) => n.id === note.id)
      if (idx >= 0) {
        const next = prev.slice()
        next[idx] = note
        return next
      }
      return [...prev, note]
    })
    setNotesError(null)
  }, [])

  const handleViewStoredNote = useCallback(
    (note: StoredNote) => {
      if (!note?.id) return
      const targetPaperId = note.paperId || activePaper?.id || ''
      setRightOpen(true)
      setRightPanelTab('notes')
      setNoteFocusRequest({
        seq: Date.now(),
        paperId: targetPaperId,
        noteType: note.kind,
        noteId: note.id,
      })
    },
    [activePaper?.id],
  )

  const handleFormulaNoteSaved = useCallback((note: FormulaNote) => {
    if (!note || !note.id) return
    setPapers((prev) =>
      prev.map((p) => {
        if (p.id !== note.paperId) return p
        const list = p.formulaNotes ?? []
        const idx = list.findIndex((n) => n.id === note.id)
        const nextList =
          idx >= 0 ? list.map((n) => (n.id === note.id ? note : n)) : [note, ...list]
        return { ...p, formulaNotes: nextList }
      }),
    )
    setNotesError(null)
  }, [])

  const handleViewFormulaNote = useCallback(
    (note: FormulaNote) => {
      if (!note?.id) return
      const targetPaperId = note.paperId || activePaper?.id || ''
      setRightOpen(true)
      setRightPanelTab('formula')
      setNoteFocusRequest({
        seq: Date.now(),
        paperId: targetPaperId,
        noteType: 'formula',
        noteId: note.id,
      })
    },
    [activePaper?.id],
  )

  const handleNotationCreated = useCallback((notation: PaperNotation) => {
    if (!notation || !notation.id) return
    setNotations((prev) => (prev.some((n) => n.id === notation.id) ? prev : [...prev, notation]))
  }, [])

  const handleOpenMatchedNote = useCallback(
    (hit: SearchHit) => {
      const target = papers.find((p) => p.id === hit.paperId)
      if (!target) {
        showToast(bi('目标笔记所在论文已删除或不可用', 'The paper containing this note is no longer available'))
        return
      }
      const m = hit.matchedNotes?.[0]
      if (!m) {
        showToast(bi('这篇论文只有正文命中，没有可直接定位的笔记', 'Text match only — no locatable note'))
        return
      }
      const k = String(m.noteType ?? m.kind ?? 'term')
      const noteType: NoteType = k === 'formula' || k === 'translation' || k === 'annotation' || k === 'term' ? k : 'term'
      if (hit.paperId !== activePaper?.id) {
        // Clear stale note data immediately so the workbench focus waiter cannot
        // match against the previous paper while the new paper is loading.
        setAnnotations([])
        setStoredNotes([])
        setNotesError(null)
        setNotesLoading(true)
      }
      setActivePaperId(hit.paperId)
      setActiveTab('reader')
      setRightOpen(true)
      setRightPanelTab(noteType === 'formula' ? 'formula' : 'notes')
      setNoteFocusRequest({ seq: Date.now(), paperId: hit.paperId, noteType, noteId: m.noteId })
    },
    [papers, activePaper?.id, showToast, bi],
  )

  const handleRetryNotes = useCallback(() => {
    setNotesReloadNonce((n) => n + 1)
  }, [])

  const handleRefreshNotations = useCallback(async () => {
    if (!activePaper) return
    try {
      const res = await api.refreshPaperNotations(activePaper.id)
      setNotations(res.items ?? [])
      showToast(`已从原文定义句提取 ${res.items?.length ?? 0} 个数学符号`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '提取符号失败')
    }
  }, [activePaper, showToast])

  const handleCreateNotation = useCallback(
    async (payload: {
      symbol: string
      definition: string
      pageNum: number
      sourceSentence?: string
    }) => {
      if (!activePaper) return
      try {
        const created = await api.createPaperNotation(activePaper.id, payload)
        setNotations((prev) => [...prev, created])
        showToast(`已添加符号 ${created.symbol}`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加符号失败')
      }
    },
    [activePaper, showToast],
  )

  const handleUpdateNotation = useCallback(
    async (
      notId: string,
      patch: Partial<Pick<PaperNotation, 'symbol' | 'definition' | 'pageNum' | 'sourceSentence'>>,
    ) => {
      if (!activePaper) return
      try {
        const updated = await api.updatePaperNotation(activePaper.id, notId, patch)
        setNotations((prev) => prev.map((n) => (n.id === notId ? updated : n)))
        showToast('已更新符号定义')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新符号失败')
      }
    },
    [activePaper, showToast],
  )

  const handleDeleteNotation = useCallback(
    async (notId: string) => {
      if (!activePaper) return
      try {
        await api.deletePaperNotation(activePaper.id, notId)
        setNotations((prev) => prev.filter((n) => n.id !== notId))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除符号失败')
      }
    },
    [activePaper, showToast],
  )

  const handleTotalPagesDetected = useCallback((paperId: string, pageCount: number) => {
    setPapers((prev) =>
      prev.map((p) => (p.id === paperId && p.pageCount !== pageCount ? { ...p, pageCount } : p)),
    )
  }, [])

  const applyZoteroBootstrap = useCallback(
    (data: BootstrapResponse, summaryText: string) => {
      applyBootstrap(data, summaryText)
    },
    [applyBootstrap],
  )

  const triggerUndoSnapshots = useCallback(
    async (snapshots: PaperUndoSnapshot[]) => {
      if (snapshots.length === 0) return
      try {
        const res = await api.batchPapers({
          paperIds: snapshots.map((s) => s.paperId),
          action: 'restore_snapshots',
          snapshots,
        })
        applyBootstrap(res.bootstrap, '已撤销刚才的操作')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '撤销失败')
      }
    },
    [applyBootstrap, showToast],
  )

  const handleSyncZotero = useCallback(async () => {
    if (syncingZotero) return
    setSyncingZotero(true)
    try {
      const res = await api.syncZotero('auto')
      applyZoteroBootstrap(res.bootstrap, res.summaryText)
      setZoteroConfig(res.config)
      const fresh = await api.getZoteroConfig().catch(() => null)
      if (fresh) {
        setZoteroProbe(fresh.probe)
        setZoteroConfig(fresh.config)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '同步 Zotero 失败，已打开设置')
      setSettingsInitialTab('zotero')
      setSettingsOpen(true)
    } finally {
      setSyncingZotero(false)
    }
  }, [syncingZotero, applyZoteroBootstrap, showToast])

  const handlePaperIndexed = useCallback(
    (_paperId: string) => {
      void api
        .bootstrap()
        .then((boot) => {
          setPapers(boot.papers)
          showToast('已按需完成该文献的 L1 术语坐标索引')
        })
        .catch(() => {})
    },
    [showToast],
  )

  const handleAttachPdfToPaper = async (paperId: string, file: File) => {
    showToast(`正在绑定并索引 ${file.name}…`)
    try {
      const updated = await api.attachPdfToPaper(paperId, file)
      setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      showToast(`已绑定 PDF 并完成术语索引（共 ${updated.pageCount} 页）`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '绑定 PDF 失败')
    }
  }

  const handlePushNoteToZotero = async (paperId: string) => {
    if (pushingZoteroPaperId) return
    setPushingZoteroPaperId(paperId)
    try {
      const res = await api.pushNoteToZotero(paperId)
      if (res.paper) {
        setPapers((prev) => prev.map((p) => (p.id === paperId ? res.paper! : p)))
      }
      showToast(
        res.updated
          ? `已手动更新 Zotero 子笔记（${res.noteKey}）`
          : `已手动回写到 Zotero 子笔记（${res.noteKey}）`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : '回写 Zotero 失败'
      showToast(msg)
      if (msg.includes('User ID') || msg.includes('API Key') || msg.includes('权限')) {
        setSettingsInitialTab('zotero')
        setSettingsOpen(true)
      }
    } finally {
      setPushingZoteroPaperId(null)
    }
  }

  const handleCreateCollection = async (
    name: string,
    parentId: string | null,
  ): Promise<Collection | null> => {
    try {
      const created = await api.createCollection(name, parentId)
      setCollections((prev) => [...prev, created])
      showToast(`已新建文件夹「${created.name}」`)
      return created
    } catch {
      const fallback: Collection = { id: `col-${Date.now()}`, parentId, name, source: 'local' }
      setCollections((prev) => [...prev, fallback])
      showToast(`已新建文件夹「${name}」`)
      return fallback
    }
  }

  const handleRenameCollection = async (colId: string, name: string) => {
    try {
      const updated = await api.updateCollection(colId, { name })
      setCollections((prev) => prev.map((c) => (c.id === colId ? updated : c)))
      showToast(`已重命名为「${updated.name}」`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重命名文件夹失败')
    }
  }

  const handleMoveCollectionParent = async (colId: string, newParentId: string | null) => {
    try {
      const updated = await api.updateCollection(colId, { parentId: newParentId })
      setCollections((prev) => prev.map((c) => (c.id === colId ? updated : c)))
      showToast('已更新文件夹层级位置')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移动文件夹失败')
    }
  }

  const handleDeleteCollection = async (colId: string) => {
    try {
      const res = await api.deleteCollection(colId)
      if (activeCollectionId === colId) {
        setActiveCollectionId('col-all')
      }
      applyBootstrap(res.bootstrap, '已安全删除文件夹（内部论文已保留）')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除文件夹失败')
    }
  }

  const handleCopyBibtex = async (paper: Paper) => {
    try {
      const formatted = formatBibtex(paper.bibtex, { arxivId: paper.arxivId }) || paper.bibtex
      await navigator.clipboard.writeText(formatted)
      showToast(`已复制「${paper.shortTitle}」的 BibTeX 引用`)
    } catch {
      showToast('剪贴板访问受限，请在文献详情中手动复制')
    }
  }

  const runSummaryGeneration = useCallback(
    async (paperId: string, silentOnMissingKey = false) => {
      setSummarizingPaperId(paperId)
      try {
        const updated = await api.generateSummary(paperId)
        setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
        // Refresh full glossary in case new L3 paper terms were extracted
        const freshBoot = await api.bootstrap()
        setTerms(freshBoot.terms)
        showToast('中文导读与本篇新术语表已生成')
      } catch (err) {
        const msg = err instanceof Error ? err.message : '生成中文导读失败'
        if (!silentOnMissingKey) {
          showToast(msg)
        }
      } finally {
        setSummarizingPaperId((curr) => (curr === paperId ? null : curr))
      }
    },
    [showToast],
  )

  const handleImportLocalPdf = async (file: File, collectionId = 'col-attn') => {
    const targetCol = collectionId === 'col-all' ? 'col-attn' : collectionId
    showToast(`正在上传并解析 ${file.name}…`)
    try {
      const created = await api.uploadPdf(file, targetCol)
      setPapers((prev) => [created, ...prev])
      setActivePaperId(created.id)
      setActiveTab('reader')
      const sumHint =
        created.autoSummaryQueued || ingestPrefs.autoSummaryOnImport
          ? '，后台正在排队生成中文导读'
          : ''
      const idxHint = ingestPrefs.autoIndexOnImport
        ? 'L1 术语坐标已索引'
        : '将在首次打开 PDF 时按需索引'
      showToast(`已导入「${created.shortTitle}」，${idxHint}${sumHint}`)
    } catch {
      // Offline fallback: render locally via PDF.js
      const url = URL.createObjectURL(file)
      const cleanTitle = file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ')
      const localPaper: Paper = {
        id: `paper-local-${Date.now()}`,
        title: cleanTitle,
        shortTitle: cleanTitle.slice(0, 56),
        authors: ['本地导入 PDF'],
        year: new Date().getFullYear(),
        venue: 'Local PDF',
        bibtex: `@misc{local_${Date.now()},\n  title={${cleanTitle}},\n  year={${new Date().getFullYear()}}\n}`,
        collectionId: targetCol,
        tags: ['本地PDF'],
        readStatus: 'reading',
        pageCount: 1,
        lastReadPage: 1,
        addedAt: new Date().toISOString().slice(0, 10),
        localPdfUrl: url,
        localFileName: file.name,
        termContexts: {},
        summary: {
          oneLiner: `已通过 PDF.js 在本地加载「${file.name}」。`,
          problem: '本地后端未连接，无法持久化或调用 AI 导读。',
          method: '请启动 FastAPI 后端服务以启用完整 PyMuPDF 索引与模型导读。',
          results: '',
          limitations: '',
          keyTermIds: [],
          modelUsed: '纯前端离线直读',
          updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
        },
      }
      setPapers((prev) => [localPaper, ...prev])
      setActivePaperId(localPaper.id)
      setActiveTab('reader')
      showToast(`后端未连接，已使用本地直读模式打开 ${file.name}`)
    }
  }

  const handleRestorePaper = async (paperId: string) => {
    try {
      await api.restorePaper(paperId)
      const boot = await api.bootstrap()
      applyBootstrap(boot, '已从回收站恢复该论文')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '恢复论文失败')
    }
  }

  const executeDeletePaper = async (paperId: string, permanent = false) => {
    try {
      const res = await api.deletePaper(paperId, permanent)
      const boot = await api.bootstrap()
      if (permanent) {
        applyBootstrap(boot, '已永久移除该文献记录（不删除 Zotero 原始磁盘文件）')
      } else {
        const snapshots = res.undoSnapshots || []
        applyBootstrap(boot, '已移入回收站（30 天内可恢复）', {
          actionLabel: '撤销',
          onAction: () => {
            if (snapshots.length > 0) void triggerUndoSnapshots(snapshots)
            else void handleRestorePaper(paperId)
          },
        })
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除论文失败')
    }
  }

  const handleDeletePaper = async (paperId: string, permanent = false) => {
    const targetPaper =
      papers.find((p) => p.id === paperId) ?? trashPapers.find((p) => p.id === paperId)
    if (targetPaper?.deleteLocked) {
      showToast('该论文已开启「防误删锁定」，请先解锁后再删除')
      return
    }
    if (!confirmBeforeDelete) {
      await executeDeletePaper(paperId, permanent)
      return
    }
    const label = targetPaper?.shortTitle || targetPaper?.title || '该论文'
    setPendingDelete({
      title: permanent ? '永久删除论文' : '移入回收站',
      description: permanent
        ? `确定要从本地文献库永久移除「${label}」吗？此操作不可撤销（若来自 Zotero 同步，不会删除 Zotero 原始磁盘文件）。`
        : `确定要将「${label}」移入回收站吗？30 天内可从左侧「回收站」恢复。`,
      confirmLabel: permanent ? '永久删除' : '移入回收站',
      isPermanent: permanent,
      execute: () => executeDeletePaper(paperId, permanent),
    })
  }

  const executeEmptyTrash = async () => {
    try {
      const res = await api.emptyTrash()
      const lockedLeft = res.bootstrap.trashPapers?.length ?? 0
      const msg =
        lockedLeft > 0
          ? `已清空未锁定记录（移除 ${res.purgedCount} 篇，保留 ${lockedLeft} 篇已锁定论文）`
          : `已清空回收站（共彻底移除 ${res.purgedCount} 篇记录）`
      applyBootstrap(res.bootstrap, msg)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清空回收站失败')
    }
  }

  const handleEmptyTrash = async () => {
    if (trashPapers.length === 0) return
    if (trashPapers.length > 0 && trashPapers.every((p) => p.deleteLocked)) {
      showToast('回收站中的论文均已锁定防误删，请先解锁后再清空')
      return
    }
    const unlockedCount = trashPapers.filter((p) => !p.deleteLocked).length
    const lockedCount = trashPapers.length - unlockedCount
    if (!confirmBeforeDelete) {
      await executeEmptyTrash()
      return
    }
    setPendingDelete({
      title: '清空回收站',
      description: `确定要清空回收站中 ${unlockedCount} 篇未锁定论文的本地记录吗？此操作不可恢复（不会删除 Zotero 原始磁盘文件）。`,
      warningNote:
        lockedCount > 0
          ? `其中 ${lockedCount} 篇已锁定防误删的论文将被自动跳过并保留在回收站中。`
          : undefined,
      confirmLabel: '确认清空',
      isPermanent: true,
      execute: executeEmptyTrash,
    })
  }

  const handleUpdatePaperCollections = async (
    paperId: string,
    collectionIds: string[],
    opts?: { lockZotero?: boolean },
  ) => {
    setPapers((prev) =>
      prev.map((p) =>
        p.id === paperId
          ? {
              ...p,
              collectionIds,
              collectionId: collectionIds[0] || 'col-inbox',
              ...(opts?.lockZotero !== undefined ? { collectionLocked: opts.lockZotero } : {}),
            }
          : p,
      ),
    )
    try {
      const updated = await api.patchPaper(paperId, {
        collectionIds,
        ...(opts?.lockZotero !== undefined ? { collectionLocked: opts.lockZotero } : {}),
      })
      setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      showToast('已更新论文所属文件夹')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新文件夹失败')
    }
  }

  const handleUpdatePaperMeta = async (paperId: string, patch: Partial<Paper>) => {
    const effectivePatch: Partial<Paper> =
      patch.isKeyPaper === true && patch.deleteLocked === undefined
        ? { ...patch, isKeyPaper: true, deleteLocked: true }
        : patch
    try {
      const updated = await api.patchPaper(paperId, effectivePatch)
      setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      setTrashPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      if (effectivePatch.isKeyPaper === true) {
        showToast('已加入「关键论文」并自动开启防误删锁定')
      } else if (patch.isKeyPaper === false) {
        showToast(
          updated.deleteLocked
            ? '已取消关键论文（防误删锁定仍保留，可在右键菜单解锁）'
            : '已取消关键论文标记',
        )
      } else if (Object.keys(effectivePatch).length === 1 && effectivePatch.isPinned !== undefined) {
        showToast(updated.isPinned ? '已置顶该论文' : '已取消论文置顶')
      } else if (
        Object.keys(effectivePatch).length === 1 &&
        effectivePatch.deleteLocked !== undefined
      ) {
        showToast(updated.deleteLocked ? '已锁定论文（防误删保护已开启）' : '已解除防误删锁定')
      } else if (
        Object.keys(effectivePatch).length === 1 &&
        effectivePatch.isToRead !== undefined
      ) {
        showToast(updated.isToRead ? '已加入「待读论文」集合' : '已移出「待读论文」集合')
      } else {
        showToast('已更新文献信息')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新文献信息失败')
    }
  }

  const handleTogglePaperCollection = (paperId: string, colId: string) => {
    const target = papers.find((p) => p.id === paperId)
    if (!target) return
    const curr = getPaperCollectionIds(target)
    const exists = curr.includes(colId)
    const next = exists ? curr.filter((c) => c !== colId) : [...curr, colId]
    void handleUpdatePaperCollections(paperId, next, { lockZotero: true })
    const cname = collections.find((c) => c.id === colId)?.name || '目标文件夹'
    showToast(exists ? `已从「${cname}」移除` : `已加入「${cname}」`)
  }

  const handleTogglePageBookmark = async (pageNum?: number) => {
    if (!activePaper) return
    const targetPage = pageNum ?? activePaper.lastReadPage
    const existing = pageBookmarks.find((b) => b.pageNum === targetPage)
    try {
      if (existing) {
        await api.deletePaperBookmark(activePaper.id, targetPage)
        const nextCount = Math.max(0, pageBookmarks.length - 1)
        setPageBookmarks((prev) => prev.filter((b) => b.pageNum !== targetPage))
        setPapers((prev) =>
          prev.map((p) => (p.id === activePaper.id ? { ...p, pageBookmarkCount: nextCount } : p)),
        )
        showToast(`已取消第 ${targetPage} 页关键页书签`)
      } else {
        const saved = await api.upsertPaperBookmark(activePaper.id, targetPage, '')
        const nextList = [
          ...pageBookmarks.filter((b) => b.pageNum !== targetPage),
          saved,
        ].sort((a, b) => a.pageNum - b.pageNum)
        setPageBookmarks(nextList)
        setPapers((prev) =>
          prev.map((p) =>
            p.id === activePaper.id ? { ...p, pageBookmarkCount: nextList.length } : p,
          ),
        )
        showToast(`已收藏第 ${targetPage} 页为关键页书签`)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作关键页书签失败')
    }
  }

  const handleUpdatePageBookmarkLabel = async (pageNum: number, label: string) => {
    if (!activePaper) return
    try {
      const saved = await api.upsertPaperBookmark(activePaper.id, pageNum, label)
      setPageBookmarks((prev) =>
        [...prev.filter((b) => b.pageNum !== pageNum), saved].sort(
          (a, b) => a.pageNum - b.pageNum,
        ),
      )
      showToast('已更新书签备注')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新书签备注失败')
    }
  }

  const handleDeletePageBookmark = async (pageNum: number) => {
    if (!activePaper) return
    try {
      await api.deletePaperBookmark(activePaper.id, pageNum)
      const nextList = pageBookmarks.filter((b) => b.pageNum !== pageNum)
      setPageBookmarks(nextList)
      setPapers((prev) =>
        prev.map((p) =>
          p.id === activePaper.id ? { ...p, pageBookmarkCount: nextList.length } : p,
        ),
      )
      showToast(`已移除第 ${pageNum} 页书签`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除书签失败')
    }
  }

  const handleEnrichPaper = async (paperId: string) => {
    showToast('正在联网查询 arXiv / Crossref 元数据…')
    try {
      const res = await api.enrichPaper(paperId)
      setPapers((prev) => prev.map((p) => (p.id === paperId ? res.paper : p)))
      showToast(
        res.enrichedFrom ? `已从 ${res.enrichedFrom} 补全文献信息` : '当前文献信息已较完整',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '联网补全失败')
    }
  }

  const executeBatchAction = async (payload: {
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
  }) => {
    try {
      const res = await api.batchPapers(payload)
      const labelMap: Record<string, string> = {
        move: `已移动 ${res.affected} 篇论文`,
        add_collections: `已添加到目标文件夹（${res.affected} 篇）`,
        remove_collection: `已从当前文件夹移除（${res.affected} 篇）`,
        add_tags: `已批量补充标签（${res.affected} 篇）`,
        set_status: `已更新阅读状态（${res.affected} 篇）`,
        pin: `已置顶 ${res.affected} 篇论文`,
        unpin: `已取消置顶 ${res.affected} 篇论文`,
        lock_delete: `已为 ${res.affected} 篇论文开启防误删锁定`,
        unlock_delete: `已为 ${res.affected} 篇论文解除防误删锁定`,
        mark_key: `已将 ${res.affected} 篇论文加入「关键论文」并自动锁定`,
        unmark_key: `已取消 ${res.affected} 篇关键论文标记`,
        mark_to_read: `已将 ${res.affected} 篇论文加入「待读论文」`,
        unmark_to_read: `已将 ${res.affected} 篇论文移出「待读论文」`,
        soft_delete: `已移入回收站（${res.affected} 篇）`,
        restore: `已从回收站恢复 ${res.affected} 篇论文`,
        hard_delete: `已永久移除 ${res.affected} 篇记录`,
      }
      const skipped = res.skippedLockedCount ?? 0
      let toastMsg = labelMap[payload.action] || `已处理 ${res.affected} 篇论文`
      if (skipped > 0) {
        toastMsg =
          res.affected === 0
            ? `选中的 ${skipped} 篇论文均已锁定防误删，请先解锁后再删除`
            : `${toastMsg}（已跳过 ${skipped} 篇防误删锁定论文）`
      }
      const undo = res.undoSnapshots || []
      applyBootstrap(
        res.bootstrap,
        toastMsg,
        payload.action !== 'hard_delete' && undo.length > 0
          ? { actionLabel: '撤销', onAction: () => void triggerUndoSnapshots(undo) }
          : undefined,
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '批量操作失败')
    }
  }

  const handleBatchAction = async (payload: {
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
  }) => {
    if (payload.action === 'soft_delete' || payload.action === 'hard_delete') {
      const byId = new Map([...papers, ...trashPapers].map((p) => [p.id, p]))
      const targets = payload.paperIds
        .map((id) => byId.get(id))
        .filter((p): p is Paper => Boolean(p))
      const lockedCount = targets.filter((p) => p.deleteLocked).length
      const unlockedCount = targets.length - lockedCount
      if (targets.length > 0 && unlockedCount === 0) {
        showToast(
          lockedCount === 1
            ? '该论文已开启「防误删锁定」，请先解锁后再删除'
            : `选中的 ${lockedCount} 篇论文均已锁定防误删，请先解锁后再删除`,
        )
        return
      }
      if (confirmBeforeDelete) {
        const isPerm = payload.action === 'hard_delete'
        const effectiveCount = targets.length > 0 ? unlockedCount : payload.paperIds.length
        setPendingDelete({
          title: isPerm ? '批量永久删除论文' : '批量移入回收站',
          description: isPerm
            ? `确定要永久移除所选 ${effectiveCount} 篇论文的本地记录吗？此操作不可撤销（不会删除 Zotero 原始磁盘文件）。`
            : `确定要将所选 ${effectiveCount} 篇论文移入回收站吗？30 天内可随时恢复。`,
          warningNote:
            lockedCount > 0
              ? `其中 ${lockedCount} 篇论文已锁定防误删，将在删除时自动跳过。`
              : undefined,
          confirmLabel: isPerm ? '确认永久删除' : '移入回收站',
          isPermanent: isPerm,
          execute: () => executeBatchAction(payload),
        })
        return
      }
    }
    await executeBatchAction(payload)
  }

  const handleDropPapersToCollection = (
    paperIds: string[],
    targetColId: string,
    appendMode: boolean,
  ) => {
    if (paperIds.length === 0) return
    if (targetColId === 'col-trash') {
      void handleBatchAction({ paperIds, action: 'soft_delete' })
      return
    }
    if (targetColId === 'col-key-papers') {
      void handleBatchAction({ paperIds, action: 'mark_key' })
      return
    }
    if (targetColId === 'col-to-read') {
      void handleBatchAction({ paperIds, action: 'mark_to_read' })
      return
    }
    if (targetColId === 'col-inbox') {
      void handleBatchAction({ paperIds, action: 'move', collectionIds: [] })
      return
    }
    void handleBatchAction({
      paperIds,
      action: appendMode ? 'add_collections' : 'move',
      collectionIds: [targetColId],
    })
  }

  const handleSaveFilter = async (name: string, filter: SavedFilter['filter']) => {
    try {
      const created = await api.createSavedFilter(name, filter)
      setSavedFilters((prev) => [created, ...prev])
      showToast(`已保存视图「${created.name}」`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存视图失败')
    }
  }

  const handleDeleteSavedFilter = async (id: string) => {
    try {
      await api.deleteSavedFilter(id)
      setSavedFilters((prev) => prev.filter((f) => f.id !== id))
      showToast('已删除保存的视图')
    } catch {
      showToast('删除视图失败')
    }
  }

  const handleJumpToTerm = (termId: string) => {
    const el = document.querySelector(`[data-term-id="${termId}"]`) as HTMLElement | null
    const term = terms.find((t) => t.id === termId)
    if (!term) return

    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' })
      setHighlightedTermId(termId)
      window.setTimeout(() => setHighlightedTermId(null), 1500)
      window.setTimeout(() => {
        const r = el.getBoundingClientRect()
        setActiveHover({
          term,
          contextNote: activePaper?.termContexts?.[term.id],
          surfaceText: el.textContent ?? term.termEn,
          pageNum: activePaper?.lastReadPage || 1,
          anchorRect: { left: r.left, top: r.top, bottom: r.bottom, right: r.right },
        })
        setPinnedHover(true)
      }, 220)
    } else {
      showToast(`「${term.termEn}」不在当前页，可翻页定位`)
    }
  }

  const handleSaveTermToL1 = async (hover: ActiveTermHover) => {
    try {
      const payload: Omit<TermEntry, 'id' | 'updatedAt'> = {
        termEn: hover.term.termEn,
        aliases: hover.term.aliases,
        termZh: hover.term.termZh,
        briefDef: hover.term.briefDef,
        detailDef: hover.term.detailDef,
        domain: hover.term.domain,
        origin: 'l1',
      }
      const saved = await api.createTerm(payload)
      setTerms((prev) => {
        const exists = prev.some((t) => t.id === saved.id)
        return exists ? prev.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...prev]
      })
      setActiveHover({ ...hover, term: saved })
      showToast(`已将「${saved.termEn}」沉淀至 L1 本地术语库`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存术语失败')
    }
  }

  const handleUpdateRoute = (taskKey: TaskKey, providerId: string, modelName: string) => {
    setTaskRoutes((prev) =>
      prev.map((r) => (r.taskKey === taskKey ? { ...r, providerId, modelName } : r)),
    )
    void api.updateRoute(taskKey, providerId, modelName).catch(() => {})
  }

  const handleUpdateProvider = (prov: ModelProvider) => {
    const isImmediateSecretChange = Boolean(prov.clearApiKey || (prov.apiKey && prov.apiKey.trim()))
    const optimistic: ModelProvider = {
      ...prov,
      apiKey: '',
      clearApiKey: undefined,
      hasApiKey: prov.clearApiKey
        ? isLocalProvider(prov)
        : prov.apiKey && prov.apiKey.trim()
          ? true
          : prov.hasApiKey,
    }
    setProviders((prev) => prev.map((p) => (p.id === prov.id ? optimistic : p)))
    if (providerSaveTimers.current[prov.id]) {
      window.clearTimeout(providerSaveTimers.current[prov.id])
    }
    const commit = () => {
      void api
        .updateProvider(prov)
        .then((saved) => {
          setProviders((prev) => prev.map((p) => (p.id === saved.id ? saved : p)))
        })
        .catch(() => {})
    }
    if (isImmediateSecretChange) {
      commit()
    } else {
      providerSaveTimers.current[prov.id] = window.setTimeout(commit, 320)
    }
  }

  const handleAddProvider = async (prov: ModelProvider) => {
    setProviders((prev) => [...prev, prov])
    try {
      const saved = await api.createProvider(prov)
      setProviders((prev) => prev.map((p) => (p.id === prov.id ? saved : p)))
    } catch (err) {
      setProviders((prev) => prev.filter((p) => p.id !== prov.id))
      showToast(err instanceof Error ? err.message : '添加模型端点失败')
    }
  }

  const handleSaveProviderHeaders = async (
    prov: ModelProvider,
    customHeaders: CustomHeader[],
  ): Promise<ModelProvider | null> => {
    // 取消该端点尚未触发的其他字段防抖提交，避免旧快照覆盖刚保存的请求头。
    if (providerSaveTimers.current[prov.id]) {
      window.clearTimeout(providerSaveTimers.current[prov.id])
      delete providerSaveTimers.current[prov.id]
    }
    try {
      const saved = await api.updateProvider({
        ...prov,
        apiKey: '',
        clearApiKey: false,
        customHeaders,
      })
      setProviders((prev) => prev.map((p) => (p.id === saved.id ? saved : p)))
      return saved
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存自定义请求头失败')
      return null
    }
  }

  const handleDeleteProvider = async (providerId: string) => {
    try {
      const res = await api.deleteProvider(providerId)
      if (!res.deleted) return
      setProviders((prev) => prev.filter((p) => p.id !== providerId))
      if (res.reassignedRoutes.length > 0 && res.fallbackProviderId) {
        const fallbackProv = providers.find((p) => p.id === res.fallbackProviderId)
        const fallbackModel = fallbackProv?.models[0] ?? 'deepseek-flash'
        setTaskRoutes((prev) =>
          prev.map((r) =>
            r.providerId === providerId
              ? { ...r, providerId: res.fallbackProviderId!, modelName: fallbackModel }
              : r,
          ),
        )
      }
      showToast(
        res.reassignedRoutes.length > 0
          ? `已删除端点，并将 ${res.reassignedRoutes.length} 个关联路由切换至默认模型`
          : '已删除自定义模型端点',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除模型端点失败')
    }
  }

  const handleProbeProvider = async (prov: ModelProvider, apiKeyDraft?: string): Promise<boolean> => {
    try {
      const res = await api.probeProvider({
        providerId: prov.id,
        baseUrl: prov.baseUrl,
        apiKey: apiKeyDraft?.trim() || undefined,
        type: prov.type,
        persist: true,
      })
      if (res.models.length > 0) {
        setProviders((prev) =>
          prev.map((p) =>
            p.id === prov.id
              ? {
                  ...(res.provider ?? p),
                  models: res.models,
                  status: isLocalProvider(p) ? 'local-ready' : (res.provider?.status ?? p.status),
                }
              : p,
          ),
        )
        const preview = res.models.slice(0, 6).join('、')
        const extra = res.models.length > 6 ? ` 等 ${res.models.length} 个` : ''
        showToast(`已从 ${prov.name} 自动获取 ${res.models.length} 个模型：${preview}${extra}`)
        return true
      }
      showToast(`${prov.name} 服务在线，但暂未返回模型列表`)
      return false
    } catch (err) {
      showToast(err instanceof Error ? err.message : `自动获取 ${prov.name} 模型列表失败`)
      return false
    }
  }

  const getRouteLabel = (taskKey: TaskKey) => {
    const r = taskRoutes.find((item) => item.taskKey === taskKey)
    if (!r) return 'DeepSeek-V4.1-Flash'
    const p = providers.find((item) => item.id === r.providerId)
    return isLocalProvider(p) ? `本地 · ${r.modelName}` : `云端 · ${r.modelName}`
  }

  const activeTermsForPaper = useMemo(() => {
    const packMap = new Map(termPacks.map((p) => [p.id, p]))
    const paperColSet = activePaper ? new Set(getPaperCollectionIds(activePaper)) : new Set<string>()
    return terms.filter((t) => {
      if (t.ignored) return false
      const memberPackIds = t.packIds && t.packIds.length > 0 ? t.packIds : (t.packId ? [t.packId] : [])
      if (memberPackIds.length === 0) return true
      let anyKnown = false
      for (const pid of memberPackIds) {
        const pack = packMap.get(pid)
        if (!pack) {
          anyKnown = true
          continue
        }
        if (!pack.enabled) continue
        if (pack.boundCollectionIds.length === 0) return true
        for (const boundId of pack.boundCollectionIds) {
          for (const desc of getDescendantIds(collections, boundId)) {
            if (paperColSet.has(desc)) return true
          }
        }
      }
      return anyKnown && memberPackIds.every((pid) => !packMap.has(pid))
    })
  }, [terms, termPacks, collections, activePaper])

  const handleToggleIgnoreTerm = async (termId: string, ignored: boolean) => {
    try {
      const saved = await api.patchTerm(termId, { ignored })
      setTerms((prev) => prev.map((t) => (t.id === saved.id ? saved : t)))
      setTermsVersion((v) => v + 1)
      if (ignored) {
        setActiveHover((curr) => (curr?.term.id === termId ? null : curr))
        setPinnedHover(false)
      }
      showToast(ignored ? `已屏蔽「${saved.termEn}」高亮显示` : `已恢复「${saved.termEn}」高亮显示`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新术语状态失败')
    }
  }

  const handleVerifyTerm = async (termId: string) => {
    try {
      const saved = await api.patchTerm(termId, { verified: true })
      setTerms((prev) => prev.map((t) => (t.id === saved.id ? saved : t)))
      setTermsVersion((v) => v + 1)
      showToast(`已将「${saved.termEn}」标记为已核验`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '核验更新失败')
    }
  }

  const handleResetTermOverride = async (termId: string) => {
    try {
      const reset = await api.resetTermOverride(termId)
      setTerms((prev) => prev.map((t) => (t.id === reset.id ? reset : t)))
      setTermsVersion((v) => v + 1)
      showToast(`已将「${reset.termEn}」还原为术语包原始释义`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '还原术语失败')
    }
  }

  const handleInstallPackData = (packData: Record<string, unknown>) => {
    setMarketImport(packData)
    setMarketOpen(true)
  }

  const isHoverTermInL1 = Boolean(
    activeHover &&
      terms.some(
        (t) =>
          (t.id === activeHover.term.id ||
            t.termEn.toLowerCase() === activeHover.term.termEn.toLowerCase()) &&
          t.origin === 'l1',
      ),
  )

  const handleSnipComplete = (payload: SnipCapturePayload) => {
    if (!activePaper) return
    snipAbortRef.current?.abort()
    const ctrl = new AbortController()
    snipAbortRef.current = ctrl

    const snipId = `snip-${Date.now()}`
    setSnipPinned(false)
    setSnipState({
      id: snipId,
      pageNum: payload.pageNum,
      imageDataUrl: payload.imageDataUrl,
      fallbackText: payload.fallbackText,
      anchorRect: payload.anchorRect,
      loading: true,
      streaming: true,
      output: '',
      error: null,
    })

    void consumeSseStream(
      '/api/ai/vision-formula',
      {
        imageBase64: payload.imageDataUrl ?? null,
        fallbackText: payload.fallbackText ?? null,
        paperId: activePaper.id,
        pageNum: payload.pageNum,
      },
      (delta) => {
        setSnipState((curr) =>
          curr && curr.id === snipId ? { ...curr, loading: false, output: curr.output + delta } : curr,
        )
      },
      () => {
        setSnipState((curr) =>
          curr && curr.id === snipId ? { ...curr, loading: false, streaming: false } : curr,
        )
      },
      (err) => {
        setSnipState((curr) =>
          curr && curr.id === snipId
            ? { ...curr, loading: false, streaming: false, error: err }
            : curr,
        )
      },
      ctrl.signal,
    )
  }

  const handleDeleteFormulaNote = async (noteId: string) => {
    if (!activePaper) return
    try {
      await api.deleteFormulaNote(activePaper.id, noteId)
      setPapers((prev) =>
        prev.map((p) =>
          p.id === activePaper.id
            ? { ...p, formulaNotes: (p.formulaNotes ?? []).filter((n) => n.id !== noteId) }
            : p,
        ),
      )
      showToast('已删除该条公式笔记')
    } catch (err) {
      showToast('删除公式笔记失败')
      throw err
    }
  }

  return (
    <div
      className="h-screen w-screen flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {/* Single-row 3-column Fixed Top Navigation & Action Bar */}
      <TopBar
        activeTab={activeTab}
        onTabChange={setActiveTab}
        theme={theme}
        onToggleTheme={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}
        indexStatus={indexStatus}
        leftOpen={leftOpen}
        onToggleLeft={() => {
          if (splitRestoreRef.current) splitRestoreRef.current.didCollapseLeft = false
          setLeftOpen((v) => !v)
        }}
        rightOpen={rightOpen}
        onToggleRight={() => setRightOpen((v) => !v)}
        onOpenImport={() => setImportOpen(true)}
        onOpenSettings={() => {
          setSettingsInitialTab('routing')
          setSettingsOpen(true)
        }}
        providers={providers}
        taskRoutes={taskRoutes}
        onUpdateRoute={handleUpdateRoute}
      />

      {/* Main Content Area */}
      {activeTab === 'reader' && !activePaper && (
        <div className="flex-1 flex flex-col items-center justify-center gap-3 px-6 text-center">
          <p className="text-sm font-medium" style={{ color: 'var(--text-primary)' }}>
            {bi(
              '当前文献库为空，请前往「文献库」导入论文或从「回收站」恢复',
              'Your library is empty. Open Library to import papers or restore from Trash.',
            )}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveTab('library')}
              className="rounded-lg px-3.5 py-1.5 text-xs font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {bi('前往「文献库」', 'Go to Library')}
            </button>
            <button
              type="button"
              onClick={() => setImportOpen(true)}
              className="rounded-lg border px-3.5 py-1.5 text-xs font-medium cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              立即导入论文
            </button>
          </div>
        </div>
      )}

      {activeTab === 'reader' && activePaper && (
        <div className="flex-1 flex min-h-0 overflow-hidden relative">
          {leftOpen ? (
            <>
              <ReaderLibrarySidebar
                width={leftWidth}
                onCollapse={() => {
                  if (splitRestoreRef.current) splitRestoreRef.current.didCollapseLeft = false
                  setLeftOpen(false)
                }}
                collections={collections}
                papers={papers}
                activePaperId={activePaper.id}
                activeCollectionId={activeCollectionId}
                onSelectCollection={setActiveCollectionId}
                onSelectPaper={(id) => {
                  setActivePaperId(id)
                  setActiveHover(null)
                  setPinnedHover(false)
                  handleSelectionChange(null)
                }}
                onCreateCollection={handleCreateCollection}
                onRenameCollection={(id, name) => void handleRenameCollection(id, name)}
                onMoveCollectionParent={(id, pid) => void handleMoveCollectionParent(id, pid)}
                onDeleteCollection={(id) => void handleDeleteCollection(id)}
                onDropPapersToCollection={handleDropPapersToCollection}
                onOpenMatrix={(paperIds, label, collectionId = null) =>
                  setMatrixState({ open: true, paperIds, label, collectionId })
                }
                onCopyBibtex={handleCopyBibtex}
                onTogglePinPaper={(id, nextPinned) =>
                  void handleUpdatePaperMeta(id, { isPinned: nextPinned })
                }
                onToggleDeleteLock={(id, nextLocked) =>
                  void handleUpdatePaperMeta(id, { deleteLocked: nextLocked })
                }
                onToggleKeyPaper={(id, nextKey) =>
                  void handleUpdatePaperMeta(id, { isKeyPaper: nextKey })
                }
                onToggleToRead={(id, nextToRead) =>
                  void handleUpdatePaperMeta(id, { isToRead: nextToRead })
                }
                onTogglePaperCollection={handleTogglePaperCollection}
                onDeletePaper={(id) => void handleDeletePaper(id, false)}
                onSyncZotero={() => void handleSyncZotero()}
                syncingZotero={syncingZotero}
                tocItems={tocItems}
                pageBookmarks={pageBookmarks}
                onTogglePageBookmark={(p) => void handleTogglePageBookmark(p)}
                onUpdatePageBookmarkLabel={handleUpdatePageBookmarkLabel}
                onDeletePageBookmark={(p) => void handleDeletePageBookmark(p)}
                currentPage={activePaper.lastReadPage}
                onJumpToPage={(p) => jumpToPageWithHistory(p, null)}
              />
              <ResizeHandle
                side="left"
                onResize={(d) => setLeftWidth((w) => Math.min(440, Math.max(190, w + d)))}
                onReset={() => setLeftWidth(264)}
              />
            </>
          ) : (
            <button
              onClick={() => {
                if (splitRestoreRef.current) splitRestoreRef.current.didCollapseLeft = false
                setLeftOpen(true)
              }}
              title="展开左侧文献栏"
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

          <div className="flex-1 flex flex-col min-w-0 min-h-0 overflow-hidden relative">
            <ReaderToolbar
              showUnderlines={showUnderlines}
              onToggleUnderlines={() => {
                setShowUnderlines((v) => !v)
                showToast(
                  !showUnderlines
                    ? '已开启极淡虚线术语标记'
                    : '已切换为纯无痕模式（隐藏下划线，光标悬停仍生效）',
                )
              }}
              triggerMode={triggerMode}
              onTriggerModeChange={(m) => {
                setTriggerMode(m)
                setActiveHover(null)
                setPinnedHover(false)
              }}
              currentPage={activePaper.lastReadPage}
              totalPages={activePaper.pageCount}
              onPageChange={(p) => jumpToPageWithHistory(p, null)}
              zoom={zoom}
              fitWidthZoom={fitWidthZoom}
              onZoomChange={handleZoomChange}
              viewMode={viewMode}
              onViewModeChange={(m) => {
                setViewMode(m)
                setJumpTargetNy(null)
                setJumpNonce((n) => n + 1)
              }}
              singlePageWheelFlip={singlePageWheelFlip}
              onToggleSinglePageWheelFlip={() => {
                setSinglePageWheelFlip((v) => {
                  const next = !v
                  showToast(next ? '已开启单页滚轮换页' : '已关闭单页滚轮换页')
                  return next
                })
              }}
              splitOpen={splitOpen}
              onToggleSplit={handleToggleSplit}
              mindmapOpen={mindmapMode !== 'closed'}
              onToggleMindmap={() =>
                handleSetMindmapMode(mindmapMode === 'closed' ? 'split' : 'closed')
              }
              findOpen={findOpen}
              onToggleFind={() => setFindOpen((v) => !v)}
              isCurrentPageBookmarked={pageBookmarks.some(
                (b) => b.pageNum === activePaper.lastReadPage,
              )}
              onTogglePageBookmark={() => void handleTogglePageBookmark()}
              isActivePaperKey={Boolean(activePaper.isKeyPaper)}
              onToggleActivePaperKey={() =>
                void handleUpdatePaperMeta(activePaper.id, {
                  isKeyPaper: !activePaper.isKeyPaper,
                })
              }
              isActivePaperToRead={Boolean(activePaper.isToRead)}
              onToggleActivePaperToRead={() =>
                void handleUpdatePaperMeta(activePaper.id, {
                  isToRead: !activePaper.isToRead,
                })
              }
              isActivePaperDeleteLocked={Boolean(activePaper.deleteLocked)}
              onToggleActivePaperDeleteLocked={() =>
                void handleUpdatePaperMeta(activePaper.id, {
                  deleteLocked: !activePaper.deleteLocked,
                })
              }
            />
            <div className="flex-1 flex min-w-0 min-h-0 overflow-hidden relative">
              <PdfReaderCanvas
                paper={activePaper}
                terms={activeTermsForPaper}
                termsVersion={termsVersion}
                currentPage={activePaper.lastReadPage}
                onPageChange={handlePageChange}
                onTotalPagesDetected={handleTotalPagesDetected}
                zoom={zoom}
                onZoomChange={handleZoomChange}
                onFitWidthZoomChange={setFitWidthZoom}
                viewMode={viewMode}
                singlePageWheelFlip={singlePageWheelFlip}
                jumpNonce={jumpNonce}
                jumpTargetNy={jumpTargetNy}
                showUnderlines={showUnderlines}
                triggerMode={triggerMode}
                snipMode={snipMode}
                onExitSnipMode={() => setSnipMode(false)}
                onSnipComplete={handleSnipComplete}
                activeTermId={activeHover?.term.id ?? null}
                highlightedTermId={highlightedTermId}
                onTermHoverStart={handleTermHoverStart}
                onTermHoverEnd={handleTermHoverEnd}
                onTermClick={handleTermClick}
                hasSelection={Boolean(selectionState)}
                onCancelPendingHover={handleCancelPendingHover}
                onSelectionChange={handleSelectionChange}
                onDropLocalPdf={(f) => void handleImportLocalPdf(f, activeCollectionId)}
                onPaperIndexed={handlePaperIndexed}
                onAttachPdfToPaper={(pid, f) => void handleAttachPdfToPaper(pid, f)}
                annotations={annotations}
                flashedAnnotationId={flashedAnnotationId}
                onFocusAnnotation={(ann) => {
                  setRightOpen(true)
                  setRightPanelTab('notes')
                  setNoteFocusRequest({ seq: Date.now(), paperId: activePaper.id, noteType: 'annotation', noteId: ann.id })
                  setFlashedAnnotationId(ann.id)
                  window.setTimeout(() => setFlashedAnnotationId(null), 1400)
                }}
                findOpen={findOpen}
                findQuery={findQuery}
                onFindQueryChange={setFindQuery}
                findHits={findHits}
                activeFindIdx={activeFindIdx}
                findLoading={findLoading}
                onFindNext={() => navigateFindHit(1)}
                onFindPrev={() => navigateFindHit(-1)}
                onCloseFind={() => setFindOpen(false)}
                xrefsByPage={xrefsByPage}
                onEnsurePageXrefs={handleEnsurePageXrefs}
                activeXrefId={xrefHover?.xref.id ?? null}
                onXrefHoverStart={handleXrefHoverStart}
                onXrefHoverEnd={handleXrefHoverEnd}
                onXrefClick={(xr) => jumpToPageWithHistory(xr.targetPage, xr.targetNy)}
                jumpHistory={jumpHistory}
                onJumpBack={handleJumpBack}
              />

              {splitOpen && (
                <>
                  <ResizeHandle
                    side="right"
                    onResize={(d) =>
                      setSplitWidth((w) =>
                        Math.min(
                          Math.max(560, Math.floor(window.innerWidth * 0.52)),
                          Math.max(280, w + d),
                        ),
                      )
                    }
                    onReset={() => setSplitWidth(440)}
                  />
                  <div style={{ width: `${splitWidth}px` }} className="shrink-0 h-full overflow-hidden">
                    <SplitPdfPane
                      paper={activePaper}
                      mainPage={activePaper.lastReadPage}
                      onClose={handleToggleSplit}
                    />
                  </div>
                </>
              )}

              {mindmapMode === 'split' && (
                <>
                  <ResizeHandle
                    side="right"
                    onResize={(d) =>
                      setMindmapWidth((w) =>
                        Math.min(
                          Math.max(600, Math.floor(window.innerWidth * 0.58)),
                          Math.max(380, w + d),
                        ),
                      )
                    }
                    onReset={() => setMindmapWidth(480)}
                  />
                  <div
                    style={{ width: `min(${mindmapWidth}px, max(360px, calc(100vw - 440px)))` }}
                    className="shrink-0 h-full overflow-hidden"
                  >
                    <Suspense fallback={null}>
                      <MindmapWorkbench
                        open
                        mode="split"
                        paneWidth={mindmapWidth}
                        paper={activePaper}
                        theme={theme}
                        currentPage={activePaper.lastReadPage}
                        annotations={annotations}
                        formulaNotes={activePaper.formulaNotes ?? []}
                        storedNotes={storedNotes}
                        mindmapModelLabel={getRouteLabel('mindmap')}
                        templateId={mindmapTemplateId}
                        onTemplateIdChange={setMindmapTemplateId}
                        selectedNodeId={mindmapSelectedNodeId}
                        onSelectedNodeIdChange={setMindmapSelectedNodeId}
                        drawerOpen={mindmapDrawerOpen}
                        onDrawerOpenChange={setMindmapDrawerOpen}
                        pendingAttach={pendingMindmapAttach}
                        onPendingAttachHandled={() => setPendingMindmapAttach(null)}
                        onModeChange={(nextM) => handleSetMindmapMode(nextM)}
                        onClose={() => handleSetMindmapMode('closed')}
                        onJumpToPage={(p, ny) => jumpToPageWithHistory(p, ny ?? null)}
                        onJumpToAnnotation={handleJumpToAnnotation}
                        onOpenNoteInPanel={(noteType, noteId) => {
                          setRightOpen(true)
                          setRightPanelTab(noteType === 'formula' ? 'formula' : 'notes')
                          setNoteFocusRequest({
                            seq: Date.now(),
                            paperId: activePaper.id,
                            noteType,
                            noteId,
                          })
                        }}
                        onToast={showToast}
                      />
                    </Suspense>
                  </div>
                </>
              )}
            </div>
          </div>

          {rightOpen ? (
            <>
              <ResizeHandle
                side="right"
                onResize={(d) => {
                  if (splitRestoreRef.current) splitRestoreRef.current.didTightenRight = false
                  setRightWidth((w) => Math.min(560, Math.max(250, w + d)))
                }}
                onReset={() => {
                  if (splitRestoreRef.current) splitRestoreRef.current.didTightenRight = false
                  setRightWidth(336)
                }}
              />
              <SummaryPanel
                width={rightWidth}
                onCollapse={() => setRightOpen(false)}
                paper={activePaper}
                terms={terms}
                summaryModelLabel={getRouteLabel('summary')}
                isSummarizing={summarizingPaperId === activePaper.id}
                activeTab={rightPanelTab}
                onTabChange={setRightPanelTab}
                snipShortcut={snipShortcut}
                onDeleteFormulaNote={(nid) => handleDeleteFormulaNote(nid)}
                onRegenerateSummary={() => void runSummaryGeneration(activePaper.id, false)}
                onPushNoteToZotero={(pid) => void handlePushNoteToZotero(pid)}
                pushingZoteroNote={pushingZoteroPaperId === activePaper.id}
                onJumpToTerm={handleJumpToTerm}
                onJumpToPage={(p, ny) => jumpToPageWithHistory(p, ny ?? null)}
                annotations={annotations}
                annotationsLoading={annotationsLoading}
                onUpdateAnnotation={handleUpdateAnnotation}
                onDeleteAnnotation={handleDeleteAnnotation}
                onJumpToAnnotation={handleJumpToAnnotation}
                notations={notations}
                notationsLoading={notationsLoading}
                onRefreshNotations={handleRefreshNotations}
                onCreateNotation={handleCreateNotation}
                onUpdateNotation={handleUpdateNotation}
                onDeleteNotation={handleDeleteNotation}
                onTextSelection={handleSelectionChange}
                onToast={showToast}
                storedNotes={storedNotes}
                notesLoading={notesLoading}
                notesError={notesError}
                onRetryNotes={handleRetryNotes}
                noteFocusRequest={noteFocusRequest}
                onNoteFocusHandled={() => setNoteFocusRequest(null)}
                onUpdateStoredNote={handleUpdateStoredNote}
                onDeleteStoredNote={handleDeleteStoredNote}
                onOpenMindmap={() =>
                  handleSetMindmapMode(mindmapMode === 'closed' ? 'split' : 'closed')
                }
                onAttachToMindmap={(ref) => {
                  setPendingMindmapAttach({ seq: Date.now(), ref })
                  if (mindmapMode === 'closed') handleSetMindmapMode('split')
                }}
              />
            </>
          ) : (
            <button
              onClick={() => {
                if (splitRestoreRef.current) splitRestoreRef.current.didCollapseRight = false
                setRightOpen(true)
              }}
              title="展开右侧中文导读"
              className={`absolute right-3 ${
                mindmapMode === 'split' ? 'top-14' : 'top-3'
              } z-20 w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-transform hover:scale-105`}
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
                boxShadow: 'var(--popover-shadow)',
              }}
            >
              <PanelRightOpen className="w-4 h-4" />
            </button>
          )}

          {/* Compact Bubble Term Hover Card */}
          <TermBubbleCard
            paperId={activePaper.id}
            hover={activeHover}
            pinned={pinnedHover}
            onTogglePin={() => setPinnedHover((v) => !v)}
            onClose={() => {
              setActiveHover(null)
              setPinnedHover(false)
            }}
            onMouseEnter={handleCardMouseEnter}
            onMouseLeave={handleCardMouseLeave}
            onSaveToGlossary={(h) => void handleSaveTermToL1(h)}
            onIgnoreTerm={(tid) => void handleToggleIgnoreTerm(tid, true)}
            isSavedInL1={isHoverTermInL1}
            l3ModelLabel={getRouteLabel('term_l3')}
            onNoteSaved={handleStoredNoteSaved}
            onViewNote={handleViewStoredNote}
          />

          {/* In-place Cross-Reference Preview Card */}
          <XrefPreviewCard
            paperId={activePaper.id}
            hover={xrefHover}
            onMouseEnter={() => {
              isHoveringXrefCardRef.current = true
              clearXrefTimers()
            }}
            onMouseLeave={() => {
              isHoveringXrefCardRef.current = false
              handleXrefHoverEnd()
            }}
            onClose={() => setXrefHover(null)}
            onJumpTo={(tp, ny) => jumpToPageWithHistory(tp, ny ?? null)}
            onOpenMatchedPaper={(mpId) => {
              isHoveringXrefCardRef.current = false
              clearXrefTimers()
              setXrefHover(null)
              setActivePaperId(mpId)
              showToast('已切换到库内对应参考文献')
            }}
          />

          {/* Selection Floating Menu (SSE Streaming Translate & Contextual Explain + Highlight/Note) */}
          <SelectionFloatMenu
            paperId={activePaper.id}
            selection={selectionState}
            translateModelLabel={getRouteLabel('translate')}
            explainModelLabel={getRouteLabel('explain')}
            onClose={() => handleSelectionChange(null)}
            onCreateAnnotation={handleCreateAnnotation}
            onNoteSaved={handleStoredNoteSaved}
            onViewNote={handleViewStoredNote}
            onFormulaNoteSaved={handleFormulaNoteSaved}
            onViewFormulaNote={handleViewFormulaNote}
            onNotationCreated={handleNotationCreated}
          />

          {/* Formula / Figure Vision Snip Popover */}
          <FormulaSnipPopover
            paperId={activePaper.id}
            snip={snipState}
            pinned={snipPinned}
            visionModelLabel={getRouteLabel('vision_formula')}
            existingNotations={notations}
            onTogglePin={() => setSnipPinned((v) => !v)}
            onClose={() => {
              snipAbortRef.current?.abort()
              setSnipState(null)
              setSnipPinned(false)
            }}
            onFormulaNoteSaved={handleFormulaNoteSaved}
            onViewFormulaNote={handleViewFormulaNote}
            onNotationCreated={handleNotationCreated}
          />
        </div>
      )}

      {activeTab === 'library' && (
        <LibraryView
          collections={collections}
          papers={papers}
          trashPapers={trashPapers}
          savedFilters={savedFilters}
          activeCollectionId={activeCollectionId}
          onSelectCollection={setActiveCollectionId}
          onCreateCollection={handleCreateCollection}
          onRenameCollection={(id, name) => void handleRenameCollection(id, name)}
          onMoveCollectionParent={(id, pid) => void handleMoveCollectionParent(id, pid)}
          onDeleteCollection={(id) => void handleDeleteCollection(id)}
          onOpenPaperInReader={(id) => {
            setActivePaperId(id)
            setActiveTab('reader')
          }}
          onOpenMatchedNote={handleOpenMatchedNote}
          onDeletePaper={(id, permanent) => void handleDeletePaper(id, permanent)}
          onRestorePaper={(id) => void handleRestorePaper(id)}
          onEmptyTrash={() => void handleEmptyTrash()}
          onUpdatePaperStatus={(paperId, readStatus: ReadStatus) => {
            setPapers((prev) =>
              prev.map((p) => (p.id === paperId ? { ...p, readStatus } : p)),
            )
            void api.patchPaper(paperId, { readStatus }).catch(() => {})
          }}
          onUpdatePaperCollections={(paperId, collectionIds, opts) =>
            void handleUpdatePaperCollections(paperId, collectionIds, opts)
          }
          onTogglePaperCollection={handleTogglePaperCollection}
          onUpdatePaperMeta={handleUpdatePaperMeta}
          onEnrichPaper={handleEnrichPaper}
          onBatchAction={handleBatchAction}
          onDropPapersToCollection={handleDropPapersToCollection}
          onOpenSmartOrganize={(paperIds, label) =>
            setSmartOrganizeState({ open: true, paperIds, label })
          }
          onOpenMatrix={(paperIds, label, collectionId = null) =>
            setMatrixState({ open: true, paperIds, label, collectionId })
          }
          onOpenRulesModal={() => setRulesOpen(true)}
          onOpenDuplicatesModal={() => setDuplicatesOpen(true)}
          onSaveFilter={handleSaveFilter}
          onDeleteSavedFilter={(id) => void handleDeleteSavedFilter(id)}
          onOpenImport={() => setImportOpen(true)}
          onCopyBibtex={handleCopyBibtex}
          zoteroProbe={zoteroProbe}
          zoteroConfig={zoteroConfig}
          syncingZotero={syncingZotero}
          onSyncZotero={() => void handleSyncZotero()}
          onOpenZoteroSettings={() => {
            setSettingsInitialTab('zotero')
            setSettingsOpen(true)
          }}
          onToast={showToast}
        />
      )}

      {activeTab === 'glossary' && (
        <GlossaryView
          terms={terms}
          termPacks={termPacks}
          onAddTerm={(entry) => {
            void api
              .createTerm(entry)
              .then((created) => {
                setTerms((prev) => [created, ...prev])
                setTermsVersion((v) => v + 1)
                showToast(`已新建术语「${created.termEn}」`)
              })
              .catch((err) => showToast(err instanceof Error ? err.message : '新建术语失败'))
          }}
          onUpdateTerm={(updated) => {
            void api
              .updateTerm(updated.id, updated)
              .then((saved) => {
                setTerms((prev) => prev.map((t) => (t.id === saved.id ? saved : t)))
                setTermsVersion((v) => v + 1)
                showToast(`已更新术语「${saved.termEn}」`)
              })
              .catch((err) => showToast(err instanceof Error ? err.message : '更新术语失败'))
          }}
          onDeleteTerm={(id) => {
            void api
              .deleteTerm(id)
              .then(() => {
                setTerms((prev) => prev.filter((t) => t.id !== id))
                setTermsVersion((v) => v + 1)
                showToast('已删除该术语词条')
              })
              .catch((err) => showToast(err instanceof Error ? err.message : '删除术语失败'))
          }}
          onImportTerms={(entries) => {
            void api
              .importTerms(entries)
              .then((res) => {
                setTerms((prev) => [...res.inserted, ...prev])
                setTermsVersion((v) => v + 1)
                showToast(`成功导入 ${res.count} 条新术语（自动去重）`)
              })
              .catch((err) => showToast(err instanceof Error ? err.message : '导入术语失败'))
          }}
          onOpenMarket={() => setMarketOpen(true)}
          onInstallPackData={(pd) => void handleInstallPackData(pd)}
          onToggleIgnoreTerm={(tid, ignored) => void handleToggleIgnoreTerm(tid, ignored)}
          onVerifyTerm={(tid) => void handleVerifyTerm(tid)}
          onResetTermOverride={(tid) => void handleResetTermOverride(tid)}
          onToast={showToast}
        />
      )}

      {/* Import Modal */}
      <ImportModal
        open={importOpen}
        onClose={() => setImportOpen(false)}
        collections={collections}
        defaultCollectionId={activeCollectionId}
        onCreateCollection={handleCreateCollection}
        onImported={(importedPapers, msg, bootstrap) => {
          if (bootstrap) {
            applyBootstrap(bootstrap, msg || '导入完成')
          } else if (importedPapers.length > 0) {
            setPapers((prev) => [...importedPapers, ...prev])
            if (msg) showToast(msg)
          }
          if (importedPapers.length === 1 && activeTab === 'reader') {
            setActivePaperId(importedPapers[0].id)
          }
        }}
      />

      {/* Smart Organize Modal */}
      <Suspense fallback={null}>
        {smartOrganizeState.open && (
          <SmartOrganizeModal
            isOpen={smartOrganizeState.open}
            onClose={() => setSmartOrganizeState((s) => ({ ...s, open: false }))}
            paperIds={smartOrganizeState.paperIds}
            scopeLabel={smartOrganizeState.label}
            collections={collections}
            onCreateCollection={handleCreateCollection}
            onOpenRules={() => setRulesOpen(true)}
            onApplied={(bootstrap, summaryMsg, undoSnapshots) => {
              applyBootstrap(
                bootstrap,
                summaryMsg,
                undoSnapshots.length > 0
                  ? { actionLabel: '撤销', onAction: () => void triggerUndoSnapshots(undoSnapshots) }
                  : undefined,
              )
            }}
          />
        )}
      </Suspense>

      {/* Classification Rules Modal */}
      <RulesModal
        isOpen={rulesOpen}
        onClose={() => setRulesOpen(false)}
        collections={collections}
        onCreateCollection={handleCreateCollection}
      />

      {/* Duplicates Merge Modal */}
      <DuplicatesModal
        isOpen={duplicatesOpen}
        onClose={() => setDuplicatesOpen(false)}
        collections={collections}
        onMerged={(bootstrap, summaryMsg) => applyBootstrap(bootstrap, summaryMsg)}
      />

      {/* Term Pack Market Modal */}
      <Suspense fallback={null}>
        {marketOpen && (
          <TermPackMarketModal
            isOpen={marketOpen}
            initialImport={marketImport}
            onClose={() => { setMarketOpen(false); setMarketImport(undefined) }}
            collections={collections}
            activeCollectionId={activeCollectionId}
            onApplied={(bootstrap, toastMsg) => applyBootstrap(bootstrap, toastMsg)}
            onTermPacksUpdated={(nextPacks, msg) => {
              setTermPacks(nextPacks)
              setTermsVersion((v) => v + 1)
              if (msg) showToast(msg)
            }}
            onToast={showToast}
          />
        )}
      </Suspense>

      {/* Literature Comparison Matrix Modal */}
      <Suspense fallback={null}>
        {matrixState.open && (
          <LiteratureMatrixModal
            open={matrixState.open}
            onClose={() => setMatrixState((s) => ({ ...s, open: false }))}
            initialPaperIds={matrixState.paperIds}
            initialCollectionId={matrixState.collectionId}
            initialTitle={matrixState.label || '文献横向对比矩阵'}
            allPapers={papers}
            summaryModelLabel={getRouteLabel('summary')}
            onJumpToPaperPage={handleOpenPaperAtPage}
            onToast={showToast}
          />
        )}
      </Suspense>

      {/* Full-Screen Paper Mind Map Modal */}
      <Suspense fallback={null}>
        {mindmapMode === 'modal' && activePaper && (
          <MindmapWorkbench
            open
            mode="modal"
            paper={activePaper}
            theme={theme}
            currentPage={activePaper.lastReadPage}
            annotations={annotations}
            formulaNotes={activePaper.formulaNotes ?? []}
            storedNotes={storedNotes}
            mindmapModelLabel={getRouteLabel('mindmap')}
            templateId={mindmapTemplateId}
            onTemplateIdChange={setMindmapTemplateId}
            selectedNodeId={mindmapSelectedNodeId}
            onSelectedNodeIdChange={setMindmapSelectedNodeId}
            drawerOpen={mindmapDrawerOpen}
            onDrawerOpenChange={setMindmapDrawerOpen}
            pendingAttach={pendingMindmapAttach}
            onPendingAttachHandled={() => setPendingMindmapAttach(null)}
            onModeChange={(nextM) => handleSetMindmapMode(nextM)}
            onClose={() => handleSetMindmapMode('closed')}
            onJumpToPage={(p, ny) => {
              handleSetMindmapMode('split')
              jumpToPageWithHistory(p, ny ?? null)
            }}
            onJumpToAnnotation={(ann) => {
              handleSetMindmapMode('split')
              handleJumpToAnnotation(ann)
            }}
            onOpenNoteInPanel={(noteType, noteId) => {
              setRightOpen(true)
              setRightPanelTab(noteType === 'formula' ? 'formula' : 'notes')
              setNoteFocusRequest({
                seq: Date.now(),
                paperId: activePaper.id,
                noteType,
                noteId,
              })
            }}
            onToast={showToast}
          />
        )}
      </Suspense>

      {/* Settings & Model Routing Modal */}
      <Suspense fallback={null}>
        {settingsOpen && (
          <SettingsModal
            open={settingsOpen}
            initialTab={settingsInitialTab}
            onClose={() => setSettingsOpen(false)}
            providers={providers}
            taskRoutes={taskRoutes}
            onUpdateRoute={handleUpdateRoute}
            onUpdateProvider={handleUpdateProvider}
            onAddProvider={handleAddProvider}
            onSaveProviderHeaders={handleSaveProviderHeaders}
            onDeleteProvider={handleDeleteProvider}
            onProbeProvider={handleProbeProvider}
            theme={theme}
            onSetTheme={setTheme}
            showUnderlines={showUnderlines}
            onSetShowUnderlines={setShowUnderlines}
            triggerMode={triggerMode}
            onSetTriggerMode={setTriggerMode}
            snipShortcut={snipShortcut}
            onSetSnipShortcut={setSnipShortcut}
            confirmBeforeDelete={confirmBeforeDelete}
            onSetConfirmBeforeDelete={setConfirmBeforeDelete}
            ingestPrefs={ingestPrefs}
            onUpdateIngestPrefs={async (patch) => {
              try {
                const saved = await api.saveIngestConfig(patch)
                setIngestPrefs(saved)
                if (patch.autoSummaryOnImport !== undefined) {
                  showToast(
                    saved.autoSummaryOnImport
                      ? '已开启「文档加入后自动生成全文导读」'
                      : '已关闭「文档加入后自动生成全文导读」',
                  )
                } else if (patch.autoIndexOnImport !== undefined) {
                  showToast(
                    saved.autoIndexOnImport
                      ? '已开启「文档加入后自动建立关键词/术语检索索引」'
                      : '已关闭「文档加入后自动建立关键词/术语检索索引」',
                  )
                }
              } catch (err) {
                showToast(err instanceof Error ? err.message : '保存导入偏好设置失败')
              }
            }}
            onZoteroSynced={applyZoteroBootstrap}
            onZoteroStatusUpdated={(probe, cfg) => {
              setZoteroProbe(probe)
              setZoteroConfig(cfg)
            }}
            onToast={showToast}
          />
        )}
      </Suspense>

      <DeleteConfirmModal
        open={Boolean(pendingDelete)}
        title={pendingDelete?.title || '确认删除'}
        description={pendingDelete?.description || ''}
        warningNote={pendingDelete?.warningNote}
        confirmLabel={pendingDelete?.confirmLabel || '确认删除'}
        isPermanent={Boolean(pendingDelete?.isPermanent)}
        onCancel={() => setPendingDelete(null)}
        onConfirm={(dontAskAgain) => {
          if (dontAskAgain) {
            setConfirmBeforeDelete(false)
            showToast('已关闭删除前确认弹窗，可在「设置 → 外观与偏好」重新开启')
          }
          const fn = pendingDelete?.execute
          setPendingDelete(null)
          if (fn) void fn()
        }}
      />

      {/* Subtle Warm Toast */}
      {toast && (
        <div
          className={`animate-bubble fixed bottom-5 left-1/2 -translate-x-1/2 px-4 py-2 rounded-xl text-xs font-medium z-[95] flex items-center gap-3 ${
            toast.actionLabel ? 'pointer-events-auto' : 'pointer-events-none'
          }`}
          style={{
            backgroundColor: theme === 'light' ? '#22201E' : '#EDEAE3',
            color: theme === 'light' ? '#FAF9F5' : '#1F1E1C',
            boxShadow: 'var(--popover-shadow)',
          }}
        >
          <span>{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              onClick={() => {
                const fn = toast.onAction
                setToast(null)
                fn?.()
              }}
              className="rounded-md px-2 py-0.5 text-[11px] font-semibold underline-offset-2 hover:underline cursor-pointer"
              style={{ color: theme === 'light' ? '#F3A88A' : '#B4532A' }}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
