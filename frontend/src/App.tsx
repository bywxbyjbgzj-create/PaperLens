import { isPaperInInbox } from './utils/collections'
import { flushPreferences } from './DataNotice'
import { useCommandContext } from './hooks/useCommandContext'
import { command } from './commands/registry'
import { CommandPalette } from './components/CommandPalette'
import { saveKeys } from './shortcuts/store'
import { preset } from './shortcuts/registry'
import { buildPaperSummaryMarkdown, downloadTextFile } from './utils/termMatcher'
import { Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { PanelLeftOpen, PanelRightOpen } from 'lucide-react'
import { api, type BootstrapResponse } from './api/client'
import { DeleteConfirmModal } from './components/DeleteConfirmModal'
import { DuplicatesModal } from './components/DuplicatesModal'
import { FormulaSnipPopover, type FormulaSnipState } from './components/FormulaSnipPopover'
import { GlossaryView } from './components/GlossaryView'
import { ImportModal } from './components/ImportModal'
import { LibraryView } from './components/LibraryView'
import type { PendingMindmapAttach } from './components/mindmap/MindmapWorkbench'
import type { NoteFocusRequest } from './components/NotesWorkbench'
import { PdfReaderCanvas } from './components/PdfReaderCanvas'
import { ReaderLibrarySidebar } from './components/ReaderLibrarySidebar'
import { ReaderToolbar } from './components/ReaderToolbar'
import { ResizeHandle } from './components/ResizeHandle'
import { RulesModal } from './components/RulesModal'
import { SelectionFloatMenu, type TextSelectionState } from './components/SelectionFloatMenu'
import { SplitPdfPane } from './components/SplitPdfPane'
import { SummaryPanel } from './components/SummaryPanel'
import { TermBubbleCard } from './components/TermBubbleCard'
import { TopBar } from './components/TopBar'
import { XrefPreviewCard } from './components/XrefPreviewCard'
import {
  INITIAL_COLLECTIONS,
  INITIAL_PAPERS,
  INITIAL_PROVIDERS,
  INITIAL_TASK_ROUTES,
} from './data/mockData'
import { SEED_TERMS } from './data/seedTerms'
import { useNotesAndAnnotationsActions } from './hooks/useNotesAndAnnotationsActions'
import {
  usePaperLibraryActions,
  type PendingDeleteDialogState,
} from './hooks/usePaperLibraryActions'
import { useProviderRoutingActions } from './hooks/useProviderRoutingActions'
import {
  useReaderInteractions,
  type SplitRestoreSnapshot,
} from './hooks/useReaderInteractions'
import { useTermGlossaryActions } from './hooks/useTermGlossaryActions'
import { useI18n } from './i18n'
import type {
  ActiveTermHover,
  ActiveXrefHover,
  Collection,
  HoverTriggerMode,
  IndexQueueStatus,
  IngestPreferences,
  MindmapTemplateId,
  ModelProvider,
  NavTab,
  PageBookmark,
  PageXref,
  Paper,
  PaperAnnotation,
  PaperNotation,
  ReadStatus,
  ReaderViewMode,
  SavedFilter,
  StoredNote,
  TaskRouteConfig,
  TermEntry,
  TermPack,
  ThemeMode,
  TocItem,
  ZoteroConfig,
  ZoteroProbeResult,
} from './types'
import { createPaperFind, emptyFind } from './utils/paperFind'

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

function loadStored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

export default function App() {
  const { bi, lang, setLang } = useI18n()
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
  const [pendingDelete, setPendingDelete] = useState<PendingDeleteDialogState | null>(null)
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
  const splitRestoreRef = useRef<SplitRestoreSnapshot | null>(null)

  // Core state (hydrated from SQLite via /api/bootstrap on mount)
  const [collections, setCollections] = useState<Collection[]>(INITIAL_COLLECTIONS)
  const [papers, setPapers] = useState<Paper[]>(INITIAL_PAPERS)
  const [trashPapers, setTrashPapers] = useState<Paper[]>([])
  const [savedFilters, setSavedFilters] = useState<SavedFilter[]>([])
  const [terms, setTerms] = useState<TermEntry[]>(SEED_TERMS)
  const [termsCount, setTermsCount] = useState<number>(SEED_TERMS.length)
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
    'routing' | 'providers' | 'appearance' | 'zotero' | 'usage' | 'data' | 'shortcuts'
  >('routing')
  const [zoteroProbe, setZoteroProbe] = useState<ZoteroProbeResult | null>(null)
  const [zoteroConfig, setZoteroConfig] = useState<ZoteroConfig | null>(null)
  const [syncingZotero, setSyncingZotero] = useState(false)
  const [pushingZoteroPaperId, setPushingZoteroPaperId] = useState<string | null>(null)
  const [indexStatus, setIndexStatus] = useState<IndexQueueStatus | null>(null)

  // Reader state: TOC, Xrefs, Ctrl+F Find, Annotations, Notations & Jump History
  const [tocItems, setTocItems] = useState<TocItem[]>([])
  const [pageBookmarks, setPageBookmarks] = useState<PageBookmark[]>([])
  const [annotations, setAnnotations] = useState<PaperAnnotation[]>([])
  const [annotationsLoading, setAnnotationsLoading] = useState(false)
  const [flashedAnnotationId, setFlashedAnnotationId] = useState<string | null>(null)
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
  const [find, setFind] = useState(emptyFind)
  const findSession = useRef<ReturnType<typeof createPaperFind> | null>(null)

  const [toast, setToast] = useState<{
    message: string
    actionLabel?: string
    onAction?: () => void
  } | null>(null)

  const xrefRequestedPagesRef = useRef<Set<number>>(new Set())
  const toastTimer = useRef<number | null>(null)
  const hydratedPaperIdsRef = useRef<Set<string>>(new Set())
  const didAutoSyncRef = useRef(false)
  const findPageChange = useRef<(page: number) => void>(() => {})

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
      else if (data.termsMode === 'summary') setTerms([])
      if (typeof data.termsCount === 'number') setTermsCount(data.termsCount)
      else if (data.terms.length > 0) setTermsCount(data.terms.length)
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
    localStorage.setItem('pl_single_page_wheel_flip', JSON.stringify(singlePageWheelFlip))
  }, [singlePageWheelFlip])

  useEffect(() => {
    localStorage.setItem('pl_split_width', JSON.stringify(splitWidth))
  }, [splitWidth])

  useEffect(() => {
    localStorage.setItem('pl_mindmap_width', JSON.stringify(mindmapWidth))
  }, [mindmapWidth])

  // Background index queue status polling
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
                if (!cancelled) {
                  if (boot.terms.length > 0) setTerms(boot.terms)
                  if (typeof boot.termsCount === 'number') setTermsCount(boot.termsCount)
                  setTermsVersion((v) => v + 1)
                }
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

  // Lazy-load TOC, bookmarks, annotations & notations when switching activePaper
  useEffect(() => {
    const pid = activePaper?.id
    setJumpHistory([])
    setJumpTargetNy(null)
    setMindmapSelectedNodeId(null)
    setXrefsByPage({})
    xrefRequestedPagesRef.current.clear()
    setXrefHover(null)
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

  // Load persisted learner notes for the active paper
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

  const searchTerm = findQuery.trim()
  useEffect(() => {
    const pid = activePaper?.id
    if (!findOpen || !pid || !searchTerm) {
      setFind(emptyFind)
      return
    }
    setFind({ ...emptyFind, loading: true })
    let firstJump = true
    const session = createPaperFind(
      (cursor, signal) => api.findInPaper(pid, searchTerm, cursor, signal),
      (state, hit) => {
        setFind(state)
        if (!hit) return
        setJumpTargetNy(hit.rect[1])
        setJumpNonce((n) => n + 1)
        if (!firstJump) {
          findPageChange.current(hit.pageNum)
          return
        }
        firstJump = false
        setPapers((prev) =>
          prev.map((p) =>
            p.id === pid && p.lastReadPage !== hit.pageNum ? { ...p, lastReadPage: hit.pageNum } : p,
          ),
        )
      },
    )
    findSession.current = session
    const timer = window.setTimeout(session.load, 220)
    return () => {
      session.dispose()
      findSession.current = null
      window.clearTimeout(timer)
    }
  }, [findOpen, searchTerm, activePaper?.id])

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

  const {
    handleSelectionChange,
    handleCancelPendingHover,
    handlePageChange,
    handleZoomChange,
    handleToggleSplit,
    handleSetMindmapMode,
    handleTermHoverStart,
    handleTermHoverEnd,
    handleCardMouseEnter,
    handleCardMouseLeave,
    handleTermClick,
    handleXrefHoverStart,
    handleXrefHoverEnd,
    handleXrefCardMouseEnter,
    handleXrefCardMouseLeave,
    handleOpenMatchedXrefPaper,
    handleEnsurePageXrefs,
    jumpToPageWithHistory,
    handleJumpBack,
    handleOpenPaperAtPage,
    handleSnipComplete,
    handleCloseSnip,
  } = useReaderInteractions({
    activeTab,
    setActiveTab,
    activePaper,
    papers,
    setPapers,
    setActivePaperId,
    zoom,
    setZoom,
    leftOpen,
    setLeftOpen,
    rightOpen,
    setRightOpen,
    rightWidth,
    setRightWidth,
    splitOpen,
    setSplitOpen,
    splitWidth,
    setSplitWidth,
    mindmapMode,
    setMindmapMode,
    mindmapWidth,
    setMindmapDrawerOpen,
    splitRestoreRef,
    triggerMode,
    fitWidthZoom,
    snipMode,
    setSnipMode,
    snipState,
    setSnipState,
    snipPinned,
    setSnipPinned,
    activeHover,
    setActiveHover,
    pinnedHover,
    setPinnedHover,
    selectionState,
    setSelectionState,
    xrefHover,
    setXrefHover,
    setXrefsByPage,
    xrefRequestedPagesRef,
    jumpHistory,
    setJumpHistory,
    setJumpNonce,
    setJumpTargetNy,
    setFindOpen,
    findPageChange,
    anyModalOpen,
    importOpen,
    settingsOpen,
    setMatrixState,
    showToast,
  })

  const {
    handleCreateAnnotation,
    handleUpdateAnnotation,
    handleDeleteAnnotation,
    handleJumpToAnnotation,
    handleUpdateStoredNote,
    handleDeleteStoredNote,
    handleStoredNoteSaved,
    handleViewStoredNote,
    handleFormulaNoteSaved,
    handleViewFormulaNote,
    handleDeleteFormulaNote,
    handleNotationCreated,
    handleOpenMatchedNote,
    handleRetryNotes,
    handleRefreshNotations,
    handleCreateNotation,
    handleUpdateNotation,
    handleDeleteNotation,
  } = useNotesAndAnnotationsActions({
    activePaper,
    papers,
    setPapers,
    currentPaperRef,
    setAnnotations,
    setFlashedAnnotationId,
    setStoredNotes,
    setNotesError,
    setNotesLoading,
    setNotesReloadNonce,
    setNoteFocusRequest,
    setNotations,
    setActivePaperId,
    setActiveTab,
    setRightOpen,
    setRightPanelTab,
    jumpToPageWithHistory,
    bi,
    showToast,
  })

  const {
    handleTotalPagesDetected,
    applyZoteroBootstrap,
    triggerUndoSnapshots,
    handleSyncZotero,
    handlePaperIndexed,
    handleAttachPdfToPaper,
    handlePushNoteToZotero,
    handleCreateCollection,
    handleRenameCollection,
    handleMoveCollectionParent,
    handleDeleteCollection,
    handleCopyBibtex,
    runSummaryGeneration,
    handleImportLocalPdf,
    handleRestorePaper,
    handleDeletePaper,
    handleEmptyTrash,
    handleUpdatePaperCollections,
    handleUpdatePaperMeta,
    handleTogglePaperCollection,
    handleTogglePageBookmark,
    handleUpdatePageBookmarkLabel,
    handleDeletePageBookmark,
    handleEnrichPaper,
    handleBatchAction,
    handleDropPapersToCollection,
    handleSaveFilter,
    handleDeleteSavedFilter,
  } = usePaperLibraryActions({
    activePaper,
    papers,
    setPapers,
    trashPapers,
    setTrashPapers,
    collections,
    setCollections,
    activeCollectionId,
    setActiveCollectionId,
    setActivePaperId,
    setActiveTab,
    setSavedFilters,
    pageBookmarks,
    setPageBookmarks,
    setTerms,
    setTermsCount,
    setTermsVersion,
    ingestPrefs,
    confirmBeforeDelete,
    setPendingDelete,
    syncingZotero,
    setSyncingZotero,
    pushingZoteroPaperId,
    setPushingZoteroPaperId,
    setZoteroProbe,
    setZoteroConfig,
    setSettingsInitialTab,
    setSettingsOpen,
    setSummarizingPaperId,
    applyBootstrap,
    showToast,
  })

  const {
    handleUpdateRoute,
    handleUpdateProvider,
    handleAddProvider,
    handleSaveProviderHeaders,
    handleDeleteProvider,
    handleProbeProvider,
    getRouteLabel,
  } = useProviderRoutingActions({
    providers,
    setProviders,
    taskRoutes,
    setTaskRoutes,
    showToast,
  })

  const {
    activeTermsForPaper,
    isHoverTermInL1,
    handleJumpToTerm,
    handleSaveTermToL1,
    handleToggleIgnoreTerm,
    handleVerifyTerm,
    handleResetTermOverride,
    handleInstallPackData,
  } = useTermGlossaryActions({
    terms,
    setTerms,
    termPacks,
    setTermsVersion,
    collections,
    activePaper,
    activeHover,
    setActiveHover,
    setPinnedHover,
    setHighlightedTermId,
    setMarketImport,
    setMarketOpen,
    showToast,
  })

  function openSettings(id:string){
    setSettingsInitialTab(id as typeof settingsInitialTab)
    setSettingsOpen(true)
  }
  function openPaper(id:string){
    setSettingsOpen(false)
    setActivePaperId(id)
    setActiveTab('reader')
    handleSelectionChange(null)
  }
  const {mode,setMode}=useCommandContext(anyModalOpen,snipShortcut,setSnipShortcut,openSettings)
  const [hint,setHint]=useState(()=>!localStorage.getItem('pl_shortcut_hint'))
  function dismissHint(){
    localStorage.setItem('pl_shortcut_hint','1')
    setHint(false)
  }
  function commands(){
    const list=[
      command('library','文献库','Library',()=>setActiveTab('library'),'wxk'),
      command('glossary','术语库','Glossary',()=>setActiveTab('glossary'),'syk'),
      command('market','术语包市场','Term marketplace',()=>setMarketOpen(true)),
      command('import','导入论文','Import paper',()=>setImportOpen(true),'dr'),
      command('rules','规则管理','Rules',()=>setRulesOpen(true)),
      command('duplicates','重复文献检测','Detect duplicates',()=>setDuplicatesOpen(true)),
      command('matrix','对比矩阵','Comparison matrix',()=>setMatrixState({open:true,label:bi('文献库','Library'),paperIds:[],collectionId:null})),
      command('theme','切换主题','Toggle theme',()=>setTheme(theme==='dark'?'light':'dark'),'dark light 深色'),
      command('language','切换语言','Language',()=>setLang(lang==='en'?'zh-CN':'en')),
      command('underline','术语下划线','Toggle underlines',()=>setShowUnderlines(v=>!v)),
      command('trigger','切换术语触发方式','Term trigger',()=>setTriggerMode(triggerMode==='auto'?'alt':triggerMode==='alt'?'click':'auto')),
      command('global.help','快捷键速查','Shortcut reference',()=>setMode('help')),
      command('global.palette','命令面板快捷键','Command palette shortcut',()=>openSettings('shortcuts')),
      command('backup','立即备份','Run backup',async()=>{
        await flushPreferences()
        const res=await fetch('/api/system/backup/run',{method:'POST'})
        showToast(res.ok&&(await res.json())?.lastResult==='ok'?bi('备份已完成','Backup complete'):bi('备份失败','Backup failed'))
      }),
      command('restore','从备份恢复','Restore backup',()=>openSettings('data')),
      ...[['routing','模型路由','Routing'],['providers','端点','Endpoints'],['appearance','外观','Appearance'],['zotero','Zotero','Zotero'],['shortcuts','快捷键','Shortcuts'],['usage','用量与费用','Usage & costs'],['data','数据与备份','Data & backup']].map(([id,zh,en])=>command(id,'设置 · '+zh,'Settings · '+en,()=>openSettings(id)))
    ]
    if(activeTab==='library'){
      const inbox=papers.filter(p=>!p.deletedAt&&isPaperInInbox(p))
      if(inbox.length)list.push(command('organize','一键整理未整理','Organize inbox',()=>setSmartOrganizeState({open:true,paperIds:inbox.map(p=>p.id),label:bi('未整理','Inbox')}),'classify',true))
      if(document.querySelector('[data-pl-save-view]'))list.push(command('saveView','存为视图','Save view',()=>document.querySelector<HTMLButtonElement>('[data-pl-save-view]')?.click()))
    }
    const desktop=window.paperlensDesktop
    if(desktop)list.push(
      command('docs','使用说明书','User guide',()=>desktop.openDocs()),
      command('license','许可与源码','Licenses and source',()=>desktop.openLicenses?.()),
      command('folder','打开数据目录','Open data folder',async()=>desktop.openPath((await api.getSystemInfo()).dataDir)),
    )
    const p=activePaper
    if(activeTab==='reader'&&p){
      const md=()=>buildPaperSummaryMarkdown(p,terms,annotations,notations,storedNotes,p.formulaNotes)
      list.push(
        command('reader.find','文内查找','Find in paper',()=>setFindOpen(true)),
        command('reader.fit','适合宽度','Fit width',()=>handleZoomChange(fitWidthZoom)),
        command('reader.back','返回','Jump back',handleJumpBack),
        command('reader.first','首页','First page',()=>jumpToPageWithHistory(1)),
        command('reader.last','末页','Last page',()=>jumpToPageWithHistory(p.pageCount)),
        command('reader.snip','截图识图','Snip',()=>setSnipMode(v=>!v)),
        command('view','单页 / 连续滚动','Single / continuous',()=>setViewMode(viewMode==='single'?'continuous':'single')),
        command('split','同篇分屏','Split view',handleToggleSplit),
        command('mindmap','导图对照','Mind map',()=>handleSetMindmapMode(mindmapMode==='closed'?'split':'closed')),
        command('key','切换关键论文标记','Toggle key paper',()=>handleUpdatePaperMeta(p.id,{isKeyPaper:!p.isKeyPaper})),
        command('read','切换待读标记','Toggle to read',()=>handleUpdatePaperMeta(p.id,{isToRead:!p.isToRead})),
        command('bookmark','切换书签','Toggle bookmark',()=>handleTogglePageBookmark()),
        command('copy','复制 Markdown','Copy Markdown',()=>navigator.clipboard.writeText(md())),
        command('export','导出 Markdown','Export Markdown',()=>downloadTextFile(p.shortTitle+'.md',md()),'dc daochu'),
        command('guide','生成导读','Generate guide',()=>runSummaryGeneration(p.id,false),'summary',true)
      )
      if(p.pdfUrl)list.push(command('pdf','导出带高亮 PDF','Export annotated PDF',()=>{
        const a=document.createElement('a')
        a.href=api.getAnnotatedPdfDownloadUrl(p.id)
        a.download=p.shortTitle+'.pdf'
        a.click()
      },'dc daochu'))
      if(p.source==='zotero')list.push(command('push','回写 Zotero','Push to Zotero',()=>handlePushNoteToZotero(p.id)))
    }
    return list
  }
  return (
    <div
      className="h-screen w-screen flex flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
    >
      {mode&&<CommandPalette key={mode} mode={mode} close={()=>setMode(null)} commands={commands()} papers={papers} openPaper={openPaper}
        jump={activeTab==='reader'&&activePaper?(n)=>jumpToPageWithHistory(n):undefined}/>}
      {hint&&activeTab==='reader'&&activePaper&&!anyModalOpen&&<div className="fixed bottom-5 left-1/2 -translate-x-1/2 z-50 rounded-xl shadow-lg px-4 py-3 flex gap-3 text-xs" style={{background:'var(--bg-elevated)'}}>
        {bi('现在可以自定义 PageUp / PageDown','Customize PageUp / PageDown')}
        <button style={{color:'var(--accent)'}} onClick={()=>void saveKeys(preset(true)).then(dismissHint).catch(()=>showToast(bi('保存失败','Save failed')))}>{bi('改为翻页','Turn pages')}</button>
        <button onClick={()=>{dismissHint();openSettings('shortcuts')}}>{bi('快捷键设置','Shortcuts')}</button>
        <button onClick={dismissHint}>{bi('知道了','Dismiss')}</button>
      </div>}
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
                  setNoteFocusRequest({
                    seq: Date.now(),
                    paperId: activePaper.id,
                    noteType: 'annotation',
                    noteId: ann.id,
                  })
                  setFlashedAnnotationId(ann.id)
                  window.setTimeout(() => setFlashedAnnotationId(null), 1400)
                }}
                findOpen={findOpen}
                findQuery={findQuery}
                onFindQueryChange={setFindQuery}
                findHits={find.hits}
                activeFindIdx={find.index}
                findLoading={find.loading}
                findMore={find.more}
                findFailed={find.failed}
                onFindRetry={() => findSession.current?.load()}
                onFindPage={(page) => findSession.current?.jumpToPage(page)}
                onFindNext={() => findSession.current?.move(1)}
                onFindPrev={() => findSession.current?.move(-1)}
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
            onMouseEnter={handleXrefCardMouseEnter}
            onMouseLeave={handleXrefCardMouseLeave}
            onClose={() => setXrefHover(null)}
            onJumpTo={(tp, ny) => jumpToPageWithHistory(tp, ny ?? null)}
            onOpenMatchedPaper={handleOpenMatchedXrefPaper}
          />

          {/* Selection Floating Menu */}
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
            onClose={handleCloseSnip}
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
          termsCount={termsCount}
          termsRevision={termsVersion}
          termPacks={termPacks}
          onAddTerm={(entry) => {
            void api
              .createTerm(entry)
              .then((created) => {
                setTerms((prev) => [created, ...prev])
                setTermsCount((c) => c + 1)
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
                setTermsCount((c) => Math.max(0, c - 1))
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
                setTermsCount((c) => c + res.count)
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
            papers={papers}
            currentId={activePaper?.id}
            initialImport={marketImport}
            onClose={() => {
              setMarketOpen(false)
              setMarketImport(undefined)
            }}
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
            onOpenPaper={openPaper}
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
