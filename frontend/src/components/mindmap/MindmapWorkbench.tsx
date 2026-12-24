import { localizeMindmap } from './mindmapLanguage'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  ChevronRight,
  Columns2,
  Compass,
  Download,
  FileCode2,
  FileImage,
  FileJson,
  FileText,
  Filter,
  History,
  ListTree,
  Loader2,
  Maximize2,
  MoreHorizontal,
  Network,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  X,
} from 'lucide-react'
import { api } from '../../api/client'
import { useI18n } from '../../i18n'
import type {
  FormulaNote,
  MindmapAttachedRef,
  MindmapTemplateId,
  NoteType,
  Paper,
  PaperAnnotation,
  StoredNote,
  ThemeMode,
} from '../../types'
import { MindmapCanvas } from './MindmapCanvas'
import { exportMindmapToPng, exportMindmapToSvg } from './mindmapExport'
import {
  computeTidyTreeLayout,
  findNodesForPage,
  revealSearchPath, searchMindmap, type NodeFilterKind,
  type MindmapLayoutResult,
} from './mindmapLayout'
import { MindmapNodeDrawer } from './MindmapNodeDrawer'
import { MindmapOutlineView } from './MindmapOutlineView'
import { useMindmapController } from './useMindmapController'

export interface PendingMindmapAttach {
  seq: number
  ref: MindmapAttachedRef
}

interface MindmapWorkbenchProps {
  open: boolean
  mode: 'split' | 'modal'
  paneWidth?: number
  paper: Paper
  theme: ThemeMode
  currentPage: number
  annotations: PaperAnnotation[]
  formulaNotes: FormulaNote[]
  storedNotes: StoredNote[]
  mindmapModelLabel: string
  templateId?: MindmapTemplateId
  onTemplateIdChange?: (tid: MindmapTemplateId) => void
  selectedNodeId?: string | null
  onSelectedNodeIdChange?: (nid: string | null) => void
  drawerOpen?: boolean
  onDrawerOpenChange?: (open: boolean) => void
  pendingAttach?: PendingMindmapAttach | null
  onPendingAttachHandled?: () => void
  onModeChange: (mode: 'split' | 'modal') => void
  onClose: () => void
  onJumpToPage: (pageNum: number, ny?: number | null) => void
  onJumpToAnnotation: (ann: PaperAnnotation) => void
  onOpenNoteInPanel: (noteType: NoteType, noteId: string) => void
  onToast: (msg: string) => void
}

export function MindmapWorkbench({
  open,
  mode,
  paneWidth = 460,
  paper,
  theme,
  currentPage,
  annotations,
  formulaNotes,
  storedNotes,
  mindmapModelLabel,
  templateId: controlledTemplateId,
  onTemplateIdChange,
  selectedNodeId: controlledSelectedNodeId,
  onSelectedNodeIdChange,
  drawerOpen: controlledDrawerOpen,
  onDrawerOpenChange,
  pendingAttach,
  onPendingAttachHandled,
  onModeChange,
  onClose,
  onJumpToPage,
  onJumpToAnnotation,
  onOpenNoteInPanel,
  onToast,
}: MindmapWorkbenchProps) {
  const { bi, lang } = useI18n()
  const [viewType, setViewType] = useState<'canvas' | 'outline'>('canvas')
  const [searchOpen, setSearchOpen] = useState(false)
  const [cursor, setCursor] = useState(0)
  const [searchQuery, setSearchQuery] = useState('')
  const [filterKind, setFilterKind] = useState<NodeFilterKind>('all')
  const [moreOpen, setMoreOpen] = useState(false)
  const [headingMode, setHeadingMode] = useState<'auto' | 'original' | 'both'>(() => {
    const saved = localStorage.getItem('pl_mindmap_headings')
    return saved === 'original' || saved === 'both' ? saved : 'auto'
  })
  const [snapshotsExpanded, setSnapshotsExpanded] = useState(false)
  const [internalDrawerOpen, setInternalDrawerOpen] = useState(false)
  const drawerOpen = controlledDrawerOpen ?? internalDrawerOpen
  const setDrawerOpen = useCallback(
    (updater: boolean | ((prev: boolean) => boolean)) => {
      const nextVal = typeof updater === 'function' ? updater(drawerOpen) : updater
      if (onDrawerOpenChange) onDrawerOpenChange(nextVal)
      else setInternalDrawerOpen(nextVal)
    },
    [drawerOpen, onDrawerOpenChange],
  )
  const latestLayoutRef = useRef<MindmapLayoutResult | null>(null)
  const handledAttachSeqRef = useRef(0)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const popoverGroupRef = useRef<HTMLDivElement>(null)
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null)

  const ctrl = useMindmapController({
    paperId: paper.id,
    paperTitle: paper.shortTitle || paper.title,
    lang,
    open,
    currentPage,
    templateId: controlledTemplateId,
    onTemplateIdChange,
    selectedNodeId: controlledSelectedNodeId,
    onSelectedNodeIdChange,
    onToast,
  })

  const {
    templateId,
    setTemplateId,
    mindmap,
    loading,
    generating,
    progressInfo,
    error,
    saveState,
    conflictLatest,
    versions,
    selectedNodeId,
    setSelectedNodeId,
    editingNodeId,
    setEditingNodeId,
    followCurrentPage,
    setFollowCurrentPage,
    canUndo,
    canRedo,
    undo,
    redo,
    handleAddChild,
    handleAddSibling,
    handleUpdateNode,
    handleDeleteNode,
    handleReparent,
    handleToggleCollapse,
    handleSetAllCollapsed,
    handleAttachRef,
    handleDetachRef,
    attachRefToBestNode,
    rebuildSkeleton,
    startAiGenerate,
    cancelGenerate,
    loadVersions,
    restoreVersion,
    acceptConflictLatest,
    forceSaveCurrent,
    flushPendingSave,
  } = ctrl

  const leaveAfterSave = useCallback(async (leave: () => void) => {
    if (await flushPendingSave() || window.confirm(bi(
      '修改尚未保存。确定放弃本次修改并离开？取消可返回导图重试。',
      'Changes have not been saved. Discard them and leave? Cancel to retry.',
    ))) leave()
  }, [bi, flushPendingSave])

  // Track actual rendered workbench width so narrow split toolbars collapse accurately
  useEffect(() => {
    if (!open || mode !== 'split') {
      setMeasuredWidth(null)
      return
    }
    const host = popoverGroupRef.current?.closest('[data-mindmap-workbench="true"]') as HTMLElement | null
    if (!host) return
    const syncWidth = () => {
      const w = Math.round(host.getBoundingClientRect().width)
      if (w > 0) setMeasuredWidth(w)
    }
    syncWidth()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(syncWidth)
    ro.observe(host)
    return () => ro.disconnect()
  }, [mode, open])

  // Close unified menu popover on outside click
  useEffect(() => {
    if (!moreOpen) return
    const onDown = (e: MouseEvent) => {
      if (popoverGroupRef.current && !popoverGroupRef.current.contains(e.target as Node)) {
        setMoreOpen(false)
      }
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [moreOpen])

  // Keyboard shortcut `/` to focus search inside mind map
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (e.defaultPrevented || e.isComposing || t?.closest('input, textarea, select, [contenteditable=true]')) return
      if (e.key === 'Escape' && (searchOpen || filterKind !== 'all')) {
        e.preventDefault()
        setSearchOpen(false)
        setSearchQuery('')
        setFilterKind('all')
        return
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault()
        setSearchOpen(true)
        window.requestAnimationFrame(() => searchInputRef.current?.focus())
      } else if (e.key === 'Escape' && mode === 'modal' && !editingNodeId) {
        void leaveAfterSave(onClose)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [editingNodeId, mode, onClose, open, searchOpen, filterKind, leaveAfterSave])

  // Handle incoming attach requests from NotesWorkbench
  useEffect(() => {
    if (!open || !pendingAttach || !mindmap) return
    if (handledAttachSeqRef.current === pendingAttach.seq) return
    handledAttachSeqRef.current = pendingAttach.seq
    void attachRefToBestNode(pendingAttach.ref).then(() => {
      setDrawerOpen(true)
      onPendingAttachHandled?.()
    })
  }, [attachRefToBestNode, mindmap, onPendingAttachHandled, open, pendingAttach])

  const sourceTree = mindmap?.tree
  const tree = useMemo(() => sourceTree ? localizeMindmap(sourceTree, lang, headingMode) : null, [sourceTree, lang, headingMode])

  const activePageMatches = useMemo(() => {
    if (!tree) return []
    return findNodesForPage(tree, currentPage)
  }, [currentPage, tree])

  const activePageMatchIds = useMemo(
    () => new Set(activePageMatches.map((n) => n.id)),
    [activePageMatches],
  )
  const focusTargetNodeId = activePageMatches[0]?.id ?? null

  const matchedFilterIds = useMemo(
    () => tree && searchMindmap(tree, searchQuery, filterKind, sourceTree), [tree, searchQuery, filterKind, sourceTree],
  )
  const results = useMemo(() => Array.from(matchedFilterIds ?? []), [matchedFilterIds])
  const position = results.length ? cursor % results.length : 0
  const resultId = results[position] ?? null
  const displayTree = useMemo(() => tree && revealSearchPath(tree, resultId), [tree, resultId])
  const moveResult = (step: number) => {
    if (results.length) setCursor((position + step + results.length) % results.length)
  }
  const closeSearch = () => {
    setSearchOpen(false)
    setSearchQuery('')
    setFilterKind('all')
    setCursor(0)
  }
  useEffect(() => { setCursor(0) }, [paper.id, templateId, searchQuery, filterKind])

  const handleSelectNode = useCallback(
    (nodeId: string | null, jumpIfGrounded = false) => {
      setSelectedNodeId(nodeId)
      if (!nodeId) {
        setDrawerOpen(false)
        return
      }
      if (jumpIfGrounded && mode === 'split' && tree?.nodes[nodeId]) {
        const n = tree.nodes[nodeId]
        const page = n.evidence?.pageNum ?? (n.id !== tree.rootId ? n.pageStart : null)
        if (page) {
          onJumpToPage(page, n.evidence?.ny ?? null)
        }
      }
    },
    [mode, onJumpToPage, setDrawerOpen, setSelectedNodeId, tree],
  )

  const handleExport = async (fmt: 'md' | 'mm' | 'opml' | 'json' | 'svg' | 'png') => {
    setMoreOpen(false)
    if (!tree) return
    const safeStem =
      (paper.shortTitle || 'mindmap')
        .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_')
        .slice(0, 44) || 'mindmap'

    if (fmt === 'svg' || fmt === 'png') {
      const layout = viewType === 'canvas' && displayTree === tree && latestLayoutRef.current ? latestLayoutRef.current : computeTidyTreeLayout(tree)
      if (fmt === 'svg') {
        exportMindmapToSvg(tree, layout, theme, `${safeStem}_${templateId}.svg`, lang)
        onToast(bi('已导出 SVG 矢量思维导图', 'Exported SVG mind map'))
      } else {
        try {
          await exportMindmapToPng(tree, layout, theme, `${safeStem}_${templateId}.png`, lang)
          onToast(bi('已导出高清 PNG 思维导图', 'Exported HiDPI PNG mind map'))
        } catch (err) {
          onToast(err instanceof Error ? err.message : bi('PNG 导出失败', 'PNG export failed'))
        }
      }
      return
    }

    if (!await flushPendingSave()) return
    const url = api.getMindmapExportUrl(paper.id, templateId, fmt)
    const a = document.createElement('a')
    a.href = url
    a.download = `${safeStem}_${templateId}.${fmt}`
    document.body.appendChild(a)
    a.click()
    a.remove()
    onToast(bi(`正在导出 .${fmt.toUpperCase()} 文件`, `Downloading .${fmt.toUpperCase()} export`))
  }

  if (!open) return null

  const effectivePaneWidth = mode === 'split' ? (measuredWidth ?? paneWidth) : 1200
  const isNarrow = mode === 'split' && effectivePaneWidth < 580
  const isCompact = mode === 'split' && effectivePaneWidth < 420
  const selectedNode = tree && selectedNodeId ? tree.nodes[selectedNodeId] ?? null : null

  const shellContent = (
    <div
      data-mindmap-workbench="true"
      className={`flex flex-col overflow-hidden ${
        mode === 'modal' ? 'w-full h-full rounded-2xl' : 'h-full w-full'
      }`}
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderLeft: mode === 'split' ? '1px solid var(--border)' : undefined,
        border: mode === 'modal' ? '1px solid var(--border)' : undefined,
        boxShadow: mode === 'modal' ? 'var(--modal-shadow)' : undefined,
      }}
    >
      {/* Top Toolbar */}
      <div
        ref={popoverGroupRef}
        className="h-11 px-2 flex items-center justify-between gap-1 shrink-0 select-none relative z-40"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderBottom: '1px solid var(--border-soft)',
        }}
      >
        {/* Left: Template + View Switcher */}
        <div className="flex items-center gap-1 shrink-0">
          {mode === 'modal' && (
            <div className="flex items-center gap-1.5 mr-1 min-w-0 max-w-[230px]">
              <Network className="w-4 h-4 shrink-0" style={{ color: 'var(--accent)' }} />
              <span
                className="font-editorial font-semibold text-[13px] truncate"
                style={{ color: 'var(--text-primary)' }}
              >
                {paper.shortTitle || paper.title}
              </span>
            </div>
          )}

          {/* Templates */}
          <div
            className={`inline-flex items-center p-0.5 rounded-lg font-medium shrink-0 ${
              isNarrow ? 'text-[11px]' : 'text-[11.5px]'
            }`}
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
            }}
          >
            {(
              [
                { id: 'logic', zh: '逻辑流', en: 'Logic' },
                { id: 'toc', zh: '章节', en: 'TOC' },
                { id: 'notes', zh: '笔记', en: 'Notes' },
              ] as { id: MindmapTemplateId; zh: string; en: string }[]
            ).map((tpl) => {
              const active = templateId === tpl.id
              return (
                <button
                  key={tpl.id}
                  type="button"
                  data-mm-template={tpl.id}
                  onClick={() => void leaveAfterSave(() => setTemplateId(tpl.id))}
                  className={`${
                    isNarrow ? 'px-1.5 py-0.5' : 'px-2 py-1'
                  } rounded-[6px] cursor-pointer transition-all whitespace-nowrap`}
                  style={{
                    backgroundColor: active ? 'var(--bg-surface)' : 'transparent',
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                    boxShadow: active ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
                  }}
                >
                  {bi(tpl.zh, tpl.en)}
                </button>
              )
            })}
          </div>

          {/* Canvas / Outline switch */}
          <div
            className="inline-flex items-center p-0.5 rounded-lg text-[11.5px] font-medium shrink-0"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
            }}
          >
            <button
              type="button"
              data-mm-view="canvas"
              onClick={() => setViewType('canvas')}
              title={bi('导图画布视图', 'Canvas view')}
              className={`${
                isNarrow ? 'w-6 h-6 justify-center' : 'px-2 py-1 gap-1'
              } rounded-[6px] inline-flex items-center cursor-pointer transition-all`}
              style={{
                backgroundColor: viewType === 'canvas' ? 'var(--bg-surface)' : 'transparent',
                color: viewType === 'canvas' ? 'var(--accent)' : 'var(--text-secondary)',
                boxShadow: viewType === 'canvas' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
              }}
            >
              <Network className="w-3 h-3" />
              {!isNarrow && <span>{bi('画布', 'Canvas')}</span>}
            </button>
            <button
              type="button"
              data-mm-view="outline"
              onClick={() => setViewType('outline')}
              title={bi('大纲树视图', 'Outline view')}
              className={`${
                isNarrow ? 'w-6 h-6 justify-center' : 'px-2 py-1 gap-1'
              } rounded-[6px] inline-flex items-center cursor-pointer transition-all`}
              style={{
                backgroundColor: viewType === 'outline' ? 'var(--bg-surface)' : 'transparent',
                color: viewType === 'outline' ? 'var(--accent)' : 'var(--text-secondary)',
                boxShadow: viewType === 'outline' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
              }}
            >
              <ListTree className="w-3 h-3" />
              {!isNarrow && <span>{bi('大纲', 'Outline')}</span>}
            </button>
          </div>
        </div>

        {/* Right Controls: High-frequency actions + Unified "..." secondary menu */}
        <div className={`flex items-center shrink-0 ${isNarrow ? 'gap-0.5' : 'gap-1'}`}>
          {!isCompact && (
              <button
                type="button"
                data-mm-search-btn="true"
                onClick={() => {
                  setMoreOpen(false)
                  setSearchOpen((v) => {
                    const next = !v
                    if (next) window.requestAnimationFrame(() => searchInputRef.current?.focus())
                    else setSearchQuery('')
                    return next
                  })
                }}
                title={bi('搜索导图节点 (/)', 'Search mind map (/)')}
                className={`${
                  isNarrow ? 'w-6 h-6' : 'w-7 h-7'
                } rounded-lg flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]`}
                style={{
                  backgroundColor: searchOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  border: `1px solid ${searchOpen ? 'var(--accent-border)' : 'var(--border)'}`,
                  color: searchOpen ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                <Search className="w-3.5 h-3.5" />
              </button>
            )}

          {/* AI Generate / Stop */}
          {generating ? (
            <button
              type="button"
              onClick={cancelGenerate}
              title={bi('中止 AI 生成', 'Stop AI generation')}
              className={`${
                isNarrow ? 'h-6 px-1.5 text-[10.5px]' : 'h-7 px-2.5 text-[11.5px]'
              } rounded-lg font-medium inline-flex items-center gap-1 cursor-pointer`}
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <Loader2 className="w-3 h-3 animate-spin" />
              <span>{bi('停止', 'Stop')}</span>
              <Square className="w-2.5 h-2.5 fill-current" />
            </button>
          ) : (
            <button
              type="button"
              data-mm-ai-generate="true"
              disabled={templateId === 'notes'}
              onClick={() => void startAiGenerate()}
              title={
                templateId === 'notes'
                  ? bi('笔记模板基于个人高亮与笔记自动归拢，无需 AI', 'Notes template uses your saved notes')
                  : bi(`使用路由模型（${mindmapModelLabel}）生成可溯源导图`, `Generate grounded map via ${mindmapModelLabel}`)
              }
              className={`${
                isNarrow ? 'h-6 px-1.5 text-[11px]' : 'h-7 px-2.5 text-[11.5px]'
              } rounded-lg font-medium text-white inline-flex items-center gap-1 cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-45`}
              style={{ backgroundColor: 'var(--accent)' }}
            >
              <Sparkles className="w-3 h-3 shrink-0" />
              <span>{isNarrow ? 'AI' : bi('AI 溯源', 'AI Map')}</span>
            </button>
          )}

          {/* Unified Secondary Menu ("..."): Follow PDF, Filters, 6-format Export/Download, History Snapshots, Skeleton Reset */}
          <div className="relative">
            <button
              type="button"
              data-mm-more-btn="true"
              onClick={() => {
                const next = !moreOpen
                setMoreOpen(next)
                if (next) void loadVersions()
              }}
              title={bi('更多功能：导出下载 / 筛选 / 跟随 / 历史快照 / 重置骨架', 'More: Export, Filter, Sync, Snapshots, Reset')}
              className={`${
                isNarrow ? 'w-6 h-6' : 'w-7 h-7'
              } rounded-lg flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)] relative`}
              style={{
                backgroundColor:
                  moreOpen || filterKind !== 'all' ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                border: `1px solid ${
                  moreOpen || filterKind !== 'all' ? 'var(--accent-border)' : 'var(--border)'
                }`,
                color:
                  moreOpen || filterKind !== 'all' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <MoreHorizontal className="w-3.5 h-3.5" />
              {filterKind !== 'all' && (
                <span
                  aria-hidden="true"
                  className="absolute -top-0.5 -right-0.5 w-1.5 h-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--accent)' }}
                />
              )}
            </button>
            {moreOpen && (
              <div
                data-mm-more-menu="true"
                className="animate-bubble absolute right-0 top-full mt-1.5 w-[252px] max-w-[calc(100vw-24px)] max-h-[min(480px,calc(100vh-120px))] overflow-y-auto p-2 rounded-xl z-50 text-xs space-y-2"
                style={{
                  backgroundColor: 'var(--bg-elevated)',
                  border: '1px solid var(--border)',
                  boxShadow: 'var(--popover-shadow)',
                }}
              >
                <label className="flex items-center justify-between px-2 py-1.5 gap-2 text-xs">
                  {bi('目录标题', 'Headings')}
                  <select data-mm-headings value={headingMode}
                    style={{ background: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
                    className="rounded p-1" onChange={event => {
                      setHeadingMode(event.target.value as typeof headingMode)
                      localStorage.setItem('pl_mindmap_headings', event.target.value)
                    }}>
                    <option value="auto">{bi('跟随界面', 'Interface')}</option>
                    <option value="original">{bi('论文原文', 'Original')}</option>
                    <option value="both">{bi('中英对照', 'Bilingual')}</option>
                  </select>
                </label>
                {/* Quick Search (ultra-compact split) & Follow PDF Toggle */}
                <div className="space-y-1">
                  {isCompact && (
                    <button
                      type="button"
                      onClick={() => {
                        const next = !searchOpen
                        setSearchOpen(next)
                        setMoreOpen(false)
                        if (next) window.requestAnimationFrame(() => searchInputRef.current?.focus())
                        else setSearchQuery('')
                      }}
                      className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between cursor-pointer hover:bg-[var(--bg-hover)]"
                      style={{ color: searchOpen ? 'var(--accent)' : 'var(--text-primary)' }}
                    >
                      <span className="flex items-center gap-1.5">
                        <Search className="w-3.5 h-3.5" />
                        {bi('搜索节点 (/)', 'Search nodes (/)')}
                      </span>
                      {searchOpen && <Check className="w-3.5 h-3.5" />}
                    </button>
                  )}

                  <button
                    type="button"
                    data-mm-follow-toggle="true"
                    onClick={() => setFollowCurrentPage((v) => !v)}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{ color: followCurrentPage ? 'var(--text-primary)' : 'var(--text-secondary)' }}
                  >
                    <span className="flex items-center gap-1.5 font-medium">
                      <Compass
                        className="w-3.5 h-3.5 shrink-0"
                        style={{ color: followCurrentPage ? 'var(--accent)' : 'var(--text-muted)' }}
                      />
                      <span>{bi('跟随当前 PDF 页', 'Follow PDF page')}</span>
                    </span>
                    <span
                      className="w-7 h-4 rounded-full p-0.5 flex items-center transition-colors"
                      style={{
                        backgroundColor: followCurrentPage ? 'var(--accent)' : 'var(--border-strong)',
                        justifyContent: followCurrentPage ? 'flex-end' : 'flex-start',
                      }}
                    >
                      <span className="w-3 h-3 rounded-full bg-white shadow-sm" />
                    </span>
                  </button>
                </div>

                {/* Filter 2x2 Pill Grid */}
                <div style={{ borderTop: '1px solid var(--border-soft)' }} className="pt-2">
                  <div
                    className="px-1 pb-1.5 flex items-center gap-1 text-[10.5px] font-medium"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Filter className="w-3 h-3" />
                    <span>{bi('节点筛选', 'Filter Nodes')}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {(
                      [
                        { id: 'all', zh: '显示全部', en: 'All' },
                        { id: 'notes', zh: '含挂载笔记', en: 'Notes' },
                        { id: 'formula', zh: '公式推导', en: 'Formulas' },
                        { id: 'unverified', zh: '待核验引文', en: 'Unverified' },
                      ] as { id: NodeFilterKind; zh: string; en: string }[]
                    ).map((opt) => {
                      const active = filterKind === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-mm-filter={opt.id}
                          onClick={() => {
                            setFilterKind(opt.id)
                            setMoreOpen(false)
                          }}
                          className="px-2 py-1 rounded-lg flex items-center justify-between text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                          style={{
                            backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                            border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-soft)'}`,
                            color: active ? 'var(--accent)' : 'var(--text-secondary)',
                          }}
                        >
                          <span className="truncate">{bi(opt.zh, opt.en)}</span>
                          {active && <Check className="w-3 h-3 shrink-0" />}
                        </button>
                      )
                    })}
                  </div>
                </div>

                {/* 6-Format Export / Download Grid */}
                <div style={{ borderTop: '1px solid var(--border-soft)' }} className="pt-2">
                  <div
                    className="px-1 pb-1.5 flex items-center gap-1 text-[10.5px] font-medium"
                    style={{ color: 'var(--text-muted)' }}
                  >
                    <Download className="w-3 h-3" />
                    <span>{bi('导出 / 下载', 'Export / Download')}</span>
                  </div>
                  <div className="grid grid-cols-2 gap-1">
                    {[
                      { id: 'md' as const, icon: FileText, zh: 'Markdown .md', en: 'Markdown' },
                      { id: 'mm' as const, icon: Network, zh: 'XMind .mm', en: 'XMind .mm' },
                      { id: 'opml' as const, icon: ListTree, zh: 'OPML 大纲', en: 'OPML' },
                      { id: 'json' as const, icon: FileJson, zh: 'JSON 数据', en: 'JSON' },
                      { id: 'svg' as const, icon: FileCode2, zh: '矢量 SVG', en: 'Vector SVG' },
                      { id: 'png' as const, icon: FileImage, zh: '高清 PNG', en: 'HiDPI PNG' },
                    ].map(({ id, icon: Icon, zh, en }) => (
                      <button
                        key={id}
                        type="button"
                        data-mm-export={id}
                        onClick={() => void handleExport(id)}
                        className="px-2 py-1.5 rounded-lg flex items-center gap-1.5 text-left text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border-soft)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        <Icon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                        <span className="truncate">{bi(zh, en)}</span>
                      </button>
                    ))}
                  </div>
                </div>

                {/* History Snapshots & Zero-AI Skeleton Reset */}
                <div style={{ borderTop: '1px solid var(--border-soft)' }} className="pt-1.5 space-y-1">
                  <button
                    type="button"
                    data-mm-snapshots-toggle="true"
                    onClick={() => setSnapshotsExpanded((v) => !v)}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <span className="flex items-center gap-1.5 font-medium">
                      <History className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-secondary)' }} />
                      <span>{bi('历史快照回滚', 'Version Snapshots')}</span>
                    </span>
                    <span className="flex items-center gap-1">
                      <span
                        className="px-1.5 py-0.2 rounded-full text-[10px] font-mono-code"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          color: 'var(--text-muted)',
                        }}
                      >
                        {versions.length}
                      </span>
                      {snapshotsExpanded ? (
                        <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                      ) : (
                        <ChevronRight className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                      )}
                    </span>
                  </button>

                  {snapshotsExpanded && (
                    <div
                      className="mx-1 p-1.5 rounded-lg space-y-1"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border-soft)',
                      }}
                    >
                      {versions.length === 0 ? (
                        <div className="px-1 py-1 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                          {bi('暂无快照（AI 重生成时自动备份）', 'No snapshots yet')}
                        </div>
                      ) : (
                        <div className="max-h-36 overflow-y-auto space-y-1">
                          {versions.map((v) => (
                            <button
                              key={v.id}
                              type="button"
                              onClick={() => {
                                setMoreOpen(false)
                                void restoreVersion(v.id)
                              }}
                              className="w-full px-1.5 py-1 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer hover:bg-[var(--bg-hover)]"
                            >
                              <div className="min-w-0">
                                <div className="truncate font-medium text-[11px]" style={{ color: 'var(--text-primary)' }}>
                                  v{v.revision} · {v.nodeCount} {bi('节点', 'nodes')}
                                </div>
                                <div className="text-[10px] truncate" style={{ color: 'var(--text-muted)' }}>
                                  {v.createdAt.slice(0, 16).replace('T', ' ')}
                                </div>
                              </div>
                              <span className="text-[10.5px] font-medium shrink-0" style={{ color: 'var(--accent)' }}>
                                {bi('恢复', 'Restore')}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <button
                    type="button"
                    data-mm-reset-skeleton="true"
                    onClick={() => {
                      setMoreOpen(false)
                      void rebuildSkeleton()
                    }}
                    className="w-full px-2 py-1.5 rounded-lg flex items-center gap-1.5 text-left font-medium cursor-pointer hover:bg-[var(--bg-hover)]"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <RefreshCw className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                    <span>{bi('重置为零 AI 骨架', 'Reset zero-AI skeleton')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Toggle Split <-> Full-Screen Modal */}
          <button
            type="button"
            data-mm-mode-toggle="true"
            onClick={() => void leaveAfterSave(() => onModeChange(mode === 'split' ? 'modal' : 'split'))}
            title={
              mode === 'split'
                ? bi('全屏导图工作台', 'Expand to full-screen workspace')
                : bi('切回左侧 PDF 分屏对照', 'Switch to PDF split-pane mode')
            }
            className={`${
              isNarrow ? 'w-6 h-6' : 'w-7 h-7'
            } rounded-lg flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]`}
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {mode === 'split' ? (
              <Maximize2 className="w-3.5 h-3.5" />
            ) : (
              <Columns2 className="w-3.5 h-3.5" />
            )}
          </button>

          <button
            type="button"
            data-mm-close="true"
            onClick={() => {
              void leaveAfterSave(onClose)
            }}
            title={bi('关闭思维导图', 'Close mind map')}
            className={`${
              isNarrow ? 'w-6 h-6' : 'w-7 h-7'
            } rounded-lg flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--bg-hover)]`}
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Slim Secondary Search Strip for split mode or narrow modal */}
      {(searchOpen || filterKind !== 'all') && (
        <div
          className="px-2.5 py-1.5 flex items-center gap-2 shrink-0"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderBottom: '1px solid var(--border-soft)',
          }}
        >
          <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return
              if (e.key === 'Escape') closeSearch()
              else if (e.key === 'Enter') moveResult(e.shiftKey ? -1 : 1)
              else return
              e.preventDefault()
              e.stopPropagation()
            }}
            placeholder={bi('节点、引文、笔记或第 3 页', 'Nodes, quotes, notes or P.3')}
            className="min-w-0 flex-1 bg-transparent text-xs outline-none"
          />
          {filterKind !== 'all' && <button className="text-[11px] text-[var(--accent)]" onClick={() => setFilterKind('all')}>
            {filterKind === 'notes' ? bi('笔记', 'Notes') : filterKind === 'formula' ? bi('公式', 'Math') : bi('待核验', 'Unverified')} ×
          </button>}
          {matchedFilterIds && <span role="status" className="text-[11px] tabular-nums text-[var(--text-muted)]">
            {results.length ? (position + 1) + ' / ' + results.length : bi('无结果', 'No matches')}
          </span>}
          <button disabled={!results.length} className="disabled:opacity-30" title={bi('上一项 (Shift+Enter)', 'Previous (Shift+Enter)')} onClick={() => moveResult(-1)}><ChevronUp size={15} /></button>
          <button disabled={!results.length} className="disabled:opacity-30" title={bi('下一项 (Enter)', 'Next (Enter)')} onClick={() => moveResult(1)}><ChevronDown size={15} /></button>
          <button
            type="button"
            onClick={() => {
              closeSearch()
            }}
            className="cursor-pointer"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Slim Status / Progress / Conflict Banners */}
      {progressInfo && (
        <div
          className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] shrink-0"
          style={{
            backgroundColor: 'var(--accent-soft)',
            borderBottom: '1px solid var(--accent-border)',
            color: 'var(--accent)',
          }}
        >
          <span className="flex items-center gap-1.5 truncate font-medium">
            <Loader2 className="w-3 h-3 animate-spin shrink-0" />
            <span className="truncate">{progressInfo.message}</span>
          </span>
          {progressInfo.totalChunks > 1 && (
            <span className="font-mono-code tabular-nums shrink-0">
              {progressInfo.doneChunks}/{progressInfo.totalChunks}
            </span>
          )}
        </div>
      )}

      {saveState === 'conflict' && conflictLatest && (
        <div
          className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11.5px] shrink-0"
          style={{
            backgroundColor: 'var(--bg-elevated)',
            borderBottom: '1px solid var(--status-warn)',
            color: 'var(--text-primary)',
          }}
        >
          <span className="flex items-center gap-1.5 truncate">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--status-warn)' }} />
            <span className="truncate">
              {bi('导图已在别处保存了新版本', 'Mind map was updated elsewhere')}
            </span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={acceptConflictLatest}
              className="px-2 py-0.5 rounded text-[11px] font-medium cursor-pointer"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
              }}
            >
              {bi('刷新最新', 'Reload')}
            </button>
            <button
              type="button"
              onClick={() => forceSaveCurrent()}
              className="px-2 py-0.5 rounded text-[11px] font-medium text-white cursor-pointer"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {bi('覆盖保存', 'Overwrite')}
            </button>
          </div>
        </div>
      )}

      {mindmap?.stale && !generating && (
        <div
          className="px-3 py-1 flex items-center justify-between gap-2 text-[11px] shrink-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderBottom: '1px solid var(--border-soft)',
            color: 'var(--status-warn)',
          }}
        >
          <span className="truncate">
            {bi('检测到 PDF 文件已变更，建议刷新骨架或重新 AI 溯源以校准页码', 'PDF file changed — regenerate to refresh page links')}
          </span>
        </div>
      )}

      {error && (
        <div
          className="px-3 py-1.5 flex items-center justify-between gap-2 text-[11px] shrink-0"
          style={{
            backgroundColor: 'var(--accent-soft)',
            borderBottom: '1px solid var(--accent-border)',
            color: 'var(--accent)',
          }}
        >
          <span className="truncate">{error}</span>
          <button
            type="button"
            onClick={() => void startAiGenerate()}
            className="px-2 py-0.5 rounded font-medium cursor-pointer shrink-0"
            style={{ backgroundColor: 'var(--bg-elevated)' }}
          >
            {bi('重试', 'Retry')}
          </button>
        </div>
      )}

      {/* Main Content Area + Optional Node Inspector Drawer */}
      <div className="flex-1 flex min-h-0 overflow-hidden relative">
        {loading && !tree ? (
          <div
            className="flex-1 flex flex-col items-center justify-center gap-2.5 text-xs"
            style={{ color: 'var(--text-muted)' }}
          >
            <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--accent)' }} />
            <span>{bi('正在构建零 AI 结构骨架…', 'Building zero-AI skeleton…')}</span>
          </div>
        ) : tree ? (
          viewType === 'canvas' ? (
            <MindmapCanvas
              tree={displayTree ?? tree}
              resultId={resultId}
              selectedNodeId={selectedNodeId}
              editingNodeId={editingNodeId}
              activePageMatchIds={activePageMatchIds}
              matchedFilterIds={matchedFilterIds}
              searchQuery={searchQuery}
              followCurrentPage={followCurrentPage && !resultId}
              focusTargetNodeId={focusTargetNodeId}
              generating={generating}
              canUndo={canUndo}
              canRedo={canRedo}
              drawerOpen={drawerOpen}
              onSelectNode={handleSelectNode}
              onStartEdit={(id) => setEditingNodeId(id)}
              onCommitEdit={(id, nextTitle) => {
                setEditingNodeId(null)
                if (tree.nodes[id] && nextTitle !== tree.nodes[id].title) {
                  handleUpdateNode(id, { title: nextTitle })
                }
              }}
              onCancelEdit={() => setEditingNodeId(null)}
              onAddChild={(pid) => handleAddChild(pid)}
              onAddSibling={(nid) => handleAddSibling(nid)}
              onDeleteNode={handleDeleteNode}
              onReparent={handleReparent}
              onToggleCollapse={handleToggleCollapse}
              onSetAllCollapsed={handleSetAllCollapsed}
              onCycleReadState={(nid, next) => handleUpdateNode(nid, { readState: next }, false)}
              onJumpToPage={onJumpToPage}
              onFocusExpandNode={(nid) => void startAiGenerate(nid)}
              onOpenDrawer={(nid) => {
                setSelectedNodeId(nid)
                setDrawerOpen((cur) => (selectedNodeId === nid ? !cur : true))
              }}
              onUndo={undo}
              onRedo={redo}
              onLayoutReady={(l) => {
                latestLayoutRef.current = l
              }}
            />
          ) : (
            <MindmapOutlineView
              tree={displayTree ?? tree}
              resultId={resultId}
              selectedNodeId={selectedNodeId}
              editingNodeId={editingNodeId}
              activePageMatchIds={activePageMatchIds}
              matchedFilterIds={matchedFilterIds}
              searchQuery={searchQuery}
              generating={generating}
              onSelectNode={handleSelectNode}
              onStartEdit={(id) => setEditingNodeId(id)}
              onCommitEdit={(id, nextTitle) => {
                setEditingNodeId(null)
                if (tree.nodes[id] && nextTitle !== tree.nodes[id].title) {
                  handleUpdateNode(id, { title: nextTitle })
                }
              }}
              onCancelEdit={() => setEditingNodeId(null)}
              onAddChild={(pid) => handleAddChild(pid)}
              onAddSibling={(nid) => handleAddSibling(nid)}
              onDeleteNode={handleDeleteNode}
              onReparent={handleReparent}
              onToggleCollapse={handleToggleCollapse}
              onJumpToPage={onJumpToPage}
              onFocusExpandNode={(nid) => void startAiGenerate(nid)}
              onOpenDrawer={(nid) => {
                setSelectedNodeId(nid)
                setDrawerOpen((cur) => (selectedNodeId === nid ? !cur : true))
              }}
            />
          )
        ) : null}

        {drawerOpen && selectedNode && tree && (
          <div
            className={
              mode === 'split' && effectivePaneWidth < 680
                ? 'absolute right-0 top-0 bottom-0 z-35 flex shadow-2xl'
                : 'flex shrink-0 h-full'
            }
          >
            <MindmapNodeDrawer
              paperId={paper.id}
              node={selectedNode}
              originalTitle={selectedNode.id.startsWith('n_toc_') ? sourceTree?.nodes[selectedNode.id]?.title : undefined}
              isRoot={selectedNode.id === tree.rootId}
              generating={generating}
              annotations={annotations}
              formulaNotes={formulaNotes}
              storedNotes={storedNotes}
              onClose={() => setDrawerOpen(false)}
              onUpdateNode={handleUpdateNode}
              onJumpToPage={onJumpToPage}
              onJumpToAnnotation={onJumpToAnnotation}
              onOpenNoteInPanel={onOpenNoteInPanel}
              onAttachRef={handleAttachRef}
              onDetachRef={handleDetachRef}
              onFocusExpandNode={(nid) => void startAiGenerate(nid)}
            />
          </div>
        )}
      </div>

      {/* Ultra-slim Footer Meta */}
      <div
        className="h-6 px-3 flex items-center justify-between text-[10.5px] shrink-0 select-none"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderTop: '1px solid var(--border-soft)',
          color: 'var(--text-muted)',
        }}
      >
        <span className="truncate">
          {mindmap?.modelUsed
            ? `${mindmap.modelUsed}`
            : bi('零 AI 确定性骨架（可直接编辑或点「AI 溯源」增强）', 'Zero-AI Skeleton')}
        </span>
        <span className="flex items-center gap-2 shrink-0 tabular-nums">
          {tree && <span>{Object.keys(tree.nodes).length} {bi('节点', 'nodes')}</span>}
          {saveState === 'failed' && (
            <button className="cursor-pointer text-[var(--accent)] underline" onClick={() => forceSaveCurrent(false)}>
              {bi('保存失败，重试', 'Save failed · Retry')}
            </button>
          )}
          {saveState === 'saving' && <span>{bi('保存中…', 'Saving…')}</span>}
          {saveState === 'saved' && (
            <span style={{ color: 'var(--status-ok)' }}>{bi('已保存', 'Saved')}</span>
          )}
        </span>
      </div>
    </div>
  )

  if (mode === 'modal') {
    return (
      <div
        className="fixed inset-0 z-[85] p-4 sm:p-6 flex items-center justify-center backdrop-blur-[2px]"
        style={{ backgroundColor: 'rgba(24, 21, 18, 0.42)' }}
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            void leaveAfterSave(onClose)
          }
        }}
      >
        {shellContent}
      </div>
    )
  }

  return shellContent
}
