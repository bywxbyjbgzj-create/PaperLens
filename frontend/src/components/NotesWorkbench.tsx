import { selectionSentence } from '../utils/readingSelection'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Filter,
  Highlighter,
  Languages,
  Loader2,
  MoreHorizontal,
  Network,
  Pencil,
  Search,
  Sigma,
  Trash2,
  X,
} from 'lucide-react'
import { useI18n } from '../i18n'
import type {
  AnnotationColor,
  FormulaNote,
  MindmapAttachedRef,
  NoteType,
  PaperAnnotation,
  StoredNote,
  UnifiedNoteItem,
} from '../types'
import { MathText, MathBlock, InlineFormula, InlineMathText } from './MathText'
import type { TextSelectionState } from './SelectionFloatMenu'

export interface NoteFocusRequest {
  seq: number
  paperId: string
  noteType?: NoteType
  noteId: string
}

interface NotesWorkbenchProps {
  formulasOnly: boolean
  width: number
  paperId: string
  snipShortcut: string
  /** Last-read page, used only as LLM context for right-panel selections (never as a note anchor). */
  lastReadPage?: number
  annotations: PaperAnnotation[]
  annotationsLoading?: boolean
  formulaNotes: FormulaNote[]
  storedNotes: StoredNote[]
  loading: boolean
  error: string | null
  onRetryLoad: () => void
  focusRequest?: NoteFocusRequest | null
  onFocusHandled?: () => void
  /** Right-panel text selection (guide-style float menu for translations / explanations / asks). */
  onTextSelection?: (sel: TextSelectionState | null) => void
  onJumpToPage: (pageNum: number, rectTop?: number | null) => void
  onJumpToAnnotation: (ann: PaperAnnotation) => void
  onUpdateAnnotation: (
    annId: string,
    patch: { color?: AnnotationColor; note?: string },
  ) => Promise<void>
  onDeleteAnnotation: (annId: string) => Promise<void>
  onDeleteFormulaNote: (noteId: string) => Promise<void>
  onUpdateStoredNote: (
    noteId: string,
    patch: { content?: string; sourceLabel?: string; question?: string },
  ) => Promise<void>
  onDeleteStoredNote: (noteId: string) => Promise<void>
  onAttachToMindmap?: (ref: MindmapAttachedRef) => void
  onToast: (msg: string) => void
}

const COLOR_HEX: Record<AnnotationColor, string> = {
  none: 'var(--text-secondary)',
  amber: '#E2C16E',
  sage: '#8CB390',
  rose: '#D49383',
}

const RENDER_TYPES: { value: 'all' | NoteType; zh: string; en: string }[] = [
  { value: 'all', zh: '全部', en: 'All' },
  { value: 'annotation', zh: '批注', en: 'Annotations' },
  { value: 'term', zh: '术语', en: 'Terms' },
  { value: 'translation', zh: '翻译', en: 'Translations' },
]

const GUIDE_SECTION_LABELS: Record<string, { zh: string; en: string }> = {
  oneLiner: { zh: '一句话贡献', en: 'Takeaway' },
  problem: { zh: '研究痛点', en: 'Problem' },
  method: { zh: '核心方法', en: 'Method' },
  results: { zh: '关键结论', en: 'Results' },
  limitations: { zh: '局限与启发', en: 'Limitations' },
  keyTerms: { zh: '术语速查', en: 'Key terms' },
  notations: { zh: '符号速查', en: 'Notations' },
}

function firstLine(text: string | undefined | null, max = 80): string {
  const line = String(text || '')
    .trim()
    .split(/\r?\n/)[0]
    ?.trim() || ''
  return line.length > max ? `${line.slice(0, max)}…` : line
}

function collapseWs(text: string | undefined | null): string {
  return String(text || '').replace(/\s+/g, ' ').trim()
}

function anchorRecord(anchor: unknown): Record<string, unknown> {
  return anchor && typeof anchor === 'object' ? (anchor as Record<string, unknown>) : {}
}

function anchorPage(anchor: unknown): number | null {
  const a = anchorRecord(anchor)
  // Guide sections and other notes have no PDF page anchor. Older versions stored the
  // "last read page" on them as a stand-in; never treat that as a real jump target.
  if (a.source === 'guide' || a.source === 'note') return null
  const p = Number(a.pageNum)
  return Number.isFinite(p) && p >= 1 ? Math.floor(p) : null
}

function anchorTop(anchor: unknown): number | undefined {
  const a = anchorRecord(anchor)
  const rects = a.rects
  if (Array.isArray(rects) && Array.isArray(rects[0]) && typeof rects[0][1] === 'number') {
    return rects[0][1] as number
  }
  const rect = a.rect
  if (Array.isArray(rect) && typeof rect[1] === 'number') return rect[1] as number
  if (rect && typeof rect === 'object') {
    const t = Number((rect as Record<string, unknown>).top)
    if (Number.isFinite(t)) return t
  }
  return undefined
}

interface InternalItem extends UnifiedNoteItem {
  renderKey: string
  pos: number | undefined
  question?: string
  latex?: string
  symbols?: { symbol: string; meaning?: string; definition?: string }[]
  raw: PaperAnnotation | FormulaNote | StoredNote
}

function buildItems(
  annotations: PaperAnnotation[],
  formulaNotes: FormulaNote[],
  storedNotes: StoredNote[],
): InternalItem[] {
  const items: InternalItem[] = []

  for (const a of annotations) {
    const titleSource = collapseWs(a.note) || collapseWs(a.quote) || '批注'
    items.push({
      id: a.id,
      renderKey: `annotation:${a.id}`,
      paperId: a.paperId,
      noteType: 'annotation',
      pageNum: a.pageNum,
      pos: (a.anchorRects ?? a.rects)?.[0]?.[1],
      anchor: { source: 'pdf', pageNum: a.pageNum, rects: a.anchorRects ?? a.rects, quote: a.quote },
      title: titleSource.length > 80 ? `${titleSource.slice(0, 80)}…` : titleSource,
      quote: a.quote || '',
      content: a.note || '',
      createdAt: a.createdAt,
      updatedAt: a.updatedAt,
      raw: a,
    })
  }

  for (const f of formulaNotes) {
    const anchor = anchorRecord(f.anchor)
    const quote = typeof anchor.quote === 'string' ? anchor.quote : ''
    const fromRightPanel = anchor.source === 'guide' || anchor.source === 'note'
    const latexLine = collapseWs(f.latex)
    const title = latexLine ? (latexLine.length > 60 ? `${latexLine.slice(0, 60)}…` : latexLine) : quote ? firstLine(quote, 60) : '公式 / 图表'
    items.push({
      id: f.id,
      renderKey: `formula:${f.id}`,
      paperId: f.paperId,
      noteType: 'formula',
      pageNum: !fromRightPanel && typeof f.pageNum === 'number' && f.pageNum >= 1 ? f.pageNum : null,
      pos: fromRightPanel ? undefined : anchorTop(f.anchor),
      anchor: f.anchor ?? null,
      title,
      quote,
      content: f.explanation || '',
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
      latex: f.latex || '',
      symbols: Array.isArray(f.symbols) ? f.symbols : [],
      raw: f,
    })
  }

  for (const n of storedNotes) {
    const anchor = anchorRecord(n.anchor)
    const quote = typeof anchor.translatedSource === 'string'
      ? anchor.translatedSource : typeof anchor.quote === 'string' ? anchor.quote : ''
    const kind: NoteType = n.kind === 'translation' ? 'translation' : 'term'
    const pageNum = anchorPage(n.anchor)
    const title =
      kind === 'term'
        ? collapseWs(n.sourceLabel) || firstLine(n.question, 60) || '术语'
        : firstLine(quote || n.sourceLabel, 70) || '翻译'
    items.push({
      id: n.id,
      renderKey: `${kind}:${n.id}`,
      paperId: n.paperId,
      noteType: kind,
      pageNum,
      pos: pageNum != null ? anchorTop(n.anchor) : undefined,
      anchor: (n.anchor as UnifiedNoteItem['anchor']) ?? null,
      title,
      quote,
      content: n.content || '',
      createdAt: n.createdAt,
      updatedAt: n.updatedAt,
      question: n.question || '',
      symbols: Array.isArray(n.symbols) ? n.symbols : [],
      raw: n,
    })
  }

  items.sort((a, b) => {
    const aHas = a.pageNum != null
    const bHas = b.pageNum != null
    if (aHas && bHas) {
      if (a.pageNum !== b.pageNum) return (a.pageNum as number) - (b.pageNum as number)
      const pa = a.pos ?? Number.POSITIVE_INFINITY
      const pb = b.pos ?? Number.POSITIVE_INFINITY
      if (pa !== pb) return pa < pb ? -1 : 1
    } else if (aHas) {
      return -1
    } else if (bHas) {
      return 1
    }
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1
    return a.id.localeCompare(b.id)
  })
  return items
}

function itemHaystack(item: InternalItem): string {
  return [
    item.title,
    item.quote,
    item.content,
    item.question || '',
    item.latex || '',
    item.symbols?.map((s) => `${s.symbol} ${s.definition || s.meaning || ''}`).join(' ') || '',
  ]
    .join('\n')
    .toLowerCase()
}

export function NotesWorkbench({
  width,
  formulasOnly,
  paperId,
  snipShortcut,
  lastReadPage = 1,
  annotations,
  annotationsLoading = false,
  formulaNotes,
  storedNotes,
  loading,
  error,
  onRetryLoad,
  focusRequest,
  onFocusHandled,
  onTextSelection,
  onJumpToPage,
  onJumpToAnnotation,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onDeleteFormulaNote,
  onUpdateStoredNote,
  onDeleteStoredNote,
  onAttachToMindmap,
  onToast,
}: NotesWorkbenchProps) {
  const { bi } = useI18n()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const rowRefs = useRef<Map<string, HTMLDivElement>>(new Map())
  const handledFocusSeqRef = useRef<number | null>(null)
  const focusTimerRef = useRef<number | null>(null)
  const focusTokenRef = useRef(0)

  const [query, setQuery] = useState('')
  const [typeFilter, setTypeFilter] = useState<'all' | NoteType>('all')
  const [colorFilter, setColorFilter] = useState<'all' | AnnotationColor>('all')
  const [expandedKeys, setExpandedKeys] = useState<Set<string>>(() => new Set())
  const [filterOpen, setFilterOpen] = useState(false)
  const [menuId, setMenuId] = useState<string | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [savingEdit, setSavingEdit] = useState(false)
  const [busyDeleteId, setBusyDeleteId] = useState<string | null>(null)

  const items = useMemo(
    () => buildItems(annotations, formulaNotes, storedNotes),
    [annotations, formulaNotes, storedNotes],
  )
  // Stored notes may finish before the annotations of the newly opened paper arrive;
  // treat either source as "still loading" so focus/empty states do not fire prematurely.
  const busyLoading = loading || annotationsLoading

  // Switching paper clears transient view state (does not touch persisted notes).
  useEffect(() => {
    setQuery('')
    setTypeFilter('all')
    setColorFilter('all')
    setExpandedKeys(new Set())
    setFilterOpen(false)
    setMenuId(null)
    setEditingId(null)
    setEditDraft('')
    handledFocusSeqRef.current = null
    focusTokenRef.current += 1
    if (focusTimerRef.current != null) {
      window.clearTimeout(focusTimerRef.current)
      focusTimerRef.current = null
    }
  }, [paperId])

  useEffect(() => {
    return () => {
      focusTokenRef.current += 1
      if (focusTimerRef.current != null) {
        window.clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
    }
  }, [])

  // Close popovers on outside pointer down.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null
      if (!t) return
      if (!t.closest('[data-nwb-filter]')) setFilterOpen(false)
      if (!t.closest('[data-nwb-itemmenu]')) setMenuId(null)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [])

  // Escape closes the filter popover / row menu without touching any edit draft.
  useEffect(() => {
    if (!filterOpen && !menuId) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setFilterOpen(false)
        setMenuId(null)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [filterOpen, menuId])

  const q = query.trim().toLowerCase()
  const colorActive = colorFilter !== 'all' && (typeFilter === 'all' || typeFilter === 'annotation')
  const activeFilterCount = (typeFilter !== 'all' ? 1 : 0) + (colorActive ? 1 : 0)

  const filtered = useMemo(() => {
    return items.filter((it) => {
      if (typeFilter !== 'all' && it.noteType !== typeFilter) return false
      if (colorActive) {
        // 选定颜色时只显示对应颜色的批注（术语/翻译/公式不属于任何批注颜色，一并排除）。
        if (it.noteType !== 'annotation') return false
        const ann = it.raw as PaperAnnotation
        if (ann.color !== colorFilter) return false
      }
      if (q && !itemHaystack(it).includes(q)) return false
      return true
    })
  }, [items, typeFilter, colorActive, colorFilter, q])

  const hasAnyFilter = q.length > 0 || activeFilterCount > 0
  const allVisibleExpanded = filtered.length > 0 && filtered.every((it) => expandedKeys.has(it.renderKey))

  const toggleCollapsed = (key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleAllVisible = () => {
    setExpandedKeys((prev) => {
      const next = new Set(prev)
      if (allVisibleExpanded) {
        for (const it of filtered) next.delete(it.renderKey)
      } else {
        for (const it of filtered) next.add(it.renderKey)
      }
      return next
    })
  }

  const clearFilters = () => {
    setQuery('')
    setTypeFilter('all')
    setColorFilter('all')
  }

  const startEdit = (item: InternalItem) => {
    setMenuId(null)
    setExpandedKeys(prev => new Set(prev).add(item.renderKey))
    setEditingId(item.renderKey)
    setEditDraft(item.noteType === 'annotation' ? (item.raw as PaperAnnotation).note || '' : (item.raw as StoredNote).content || '')
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditDraft('')
  }

  const saveEdit = async (item: InternalItem) => {
    if (savingEdit) return
    setSavingEdit(true)
    try {
      if (item.noteType === 'annotation') {
        await onUpdateAnnotation(item.id, { note: editDraft })
      } else {
        await onUpdateStoredNote(item.id, { content: editDraft })
      }
      setEditingId(null)
      setEditDraft('')
    } catch {
      // Parent already reported the error; keep the draft for retry.
    } finally {
      setSavingEdit(false)
    }
  }

  const handleDelete = async (item: InternalItem) => {
    if (busyDeleteId) return
    setBusyDeleteId(item.renderKey)
    setMenuId(null)
    try {
      if (item.noteType === 'annotation') await onDeleteAnnotation(item.id)
      else if (item.noteType === 'formula') await onDeleteFormulaNote(item.id)
      else await onDeleteStoredNote(item.id)
      if (editingId === item.renderKey) cancelEdit()
    } catch {
      // Parent already reported the error and keeps the row.
    } finally {
      setBusyDeleteId(null)
    }
  }

  const jumpToItem = (item: InternalItem) => {
    if (item.noteType === 'annotation') {
      onJumpToAnnotation(item.raw as PaperAnnotation)
      return
    }
    if (item.pageNum != null) {
      onJumpToPage(item.pageNum, item.pos ?? null)
      return
    }
    const anchor = anchorRecord(item.anchor)
    const src = typeof anchor.source === 'string' ? anchor.source : ''
    if (src === 'guide') {
      onToast(bi('该笔记来自导读段落，没有 PDF 页码可跳转', 'This note came from a guide section — no PDF page to jump to'))
      return
    }
    if (src === 'note') {
      onToast(bi('该笔记来自右栏笔记，没有 PDF 页码可跳转', 'This note came from the notes panel — no PDF page to jump to'))
      return
    }
    const termId = typeof anchor.termId === 'string' ? anchor.termId : ''
    if (termId) {
      onToast(bi('该笔记来自全局词库术语，无页内位置', 'This note comes from the glossary and has no page position'))
    } else {
      onToast(bi('该条笔记没有页码定位（来自导读或来源笔记）', 'No page position for this note (guide / source note)'))
    }
  }

  // Right-panel selection → reuse the floating menu (translate / explain / ask / save note).
  const handleListMouseDown = () => {
    onTextSelection?.(null)
  }

  const handleListMouseUp = () => {
    if (!onTextSelection) return
    const sel = window.getSelection()
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return
    const text = sel.toString().trim()
    if (text.length < 4) return
    const root = rootRef.current
    const { anchorNode, focusNode } = sel
    if (!root || !anchorNode || !focusNode) return
    if (!root.contains(anchorNode) || !root.contains(focusNode)) return
    const startEl = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement
    if (!startEl || startEl.closest('input, textarea, select, [contenteditable="true"]')) return
    const range = sel.getRangeAt(0)
    const rect = range.getBoundingClientRect()
    if (rect.width <= 2 && rect.height <= 2) return
    const rowEl = startEl.closest('[data-note-id]') as HTMLElement | null
    const sourceNoteId = rowEl?.getAttribute('data-note-id') || undefined
    const sourceNoteType = (rowEl?.getAttribute('data-note-type') as NoteType | null) || undefined
    onTextSelection({
      text,
      sentence: selectionSentence(range, text),
      pageNum: lastReadPage || 1,
      rects: [],
      rect: { left: rect.left, top: rect.top, bottom: rect.bottom },
      source: 'note',
      sourceNoteId,
      sourceNoteType,
    })
  }

  // Cross-paper note search target: unhide, expand, scroll once, then locate.
  useEffect(() => {
    if (!focusRequest || focusRequest.paperId !== paperId) return
    if (busyLoading) return
    if (handledFocusSeqRef.current === focusRequest.seq) return
    const seq = focusRequest.seq

    const item = items.find(
      (it) => it.id === focusRequest.noteId && (!focusRequest.noteType || it.noteType === focusRequest.noteType),
    )
    if (!item) {
      // Keep the request pending while a load error is showing: a successful retry can still find it.
      if (error) return
      handledFocusSeqRef.current = seq
      onToast(bi('未找到目标笔记（可能已被删除或筛选条件已变化）', 'Target note was not found'))
      onFocusHandled?.()
      return
    }
    // Only unhide when the target is actually hidden by current filters.
    if (q && !itemHaystack(item).includes(q)) setQuery('')
    if (typeFilter !== 'all' && typeFilter !== item.noteType) {
      setTypeFilter('all')
      setColorFilter('all')
    } else if (colorActive && item.noteType === 'annotation' && (item.raw as PaperAnnotation).color !== colorFilter) {
      setColorFilter('all')
    }
    setExpandedKeys((prev) => {
      if (prev.has(item.renderKey)) return prev
      const next = new Set(prev)
      next.add(item.renderKey)
      return next
    })
    handledFocusSeqRef.current = seq
    const token = ++focusTokenRef.current
    if (focusTimerRef.current != null) window.clearTimeout(focusTimerRef.current)
    focusTimerRef.current = window.setTimeout(() => {
      focusTimerRef.current = null
      // A newer focus request, a paper switch or unmount invalidates this pending jump.
      if (token !== focusTokenRef.current || handledFocusSeqRef.current !== seq) return
      const el = rowRefs.current.get(item.renderKey)
      if (el && typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ block: 'nearest' })
      }
      jumpToItem(item)
      onFocusHandled?.()
    }, 80)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest, paperId, busyLoading, error, items])

  const padX = width < 320 ? 'px-2.5' : 'px-3'

  return (
    <div ref={rootRef} className="flex-1 min-h-0 flex flex-col" data-notes-workbench="true">
      {/* Row 2: search / filter / collapse-all */}
      <div
        className={`${padX} py-1.5 flex items-center gap-1 shrink-0`}
        style={{ borderBottom: '1px solid var(--border-soft)' }}
      >
        <div className="relative flex-1 min-w-0">
          <Search
            className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 pointer-events-none"
            style={{ color: 'var(--text-muted)' }}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={formulasOnly ? bi('搜索本篇公式/图表…', 'Search formulas or figures…') : bi('搜索本篇笔记…', 'Search notes…')}
            aria-label={formulasOnly ? bi('搜索本篇公式/图表', 'Search formulas or figures in this paper') : bi('搜索本篇笔记', 'Search notes in this paper')}
            className="w-full text-xs rounded-lg pl-7 pr-8 outline-none"
            style={{
              height: 28,
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-primary)',
            }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              title={bi('清除搜索', 'Clear search')}
              aria-label={bi('清除搜索', 'Clear search')}
              className="absolute right-0.5 top-1/2 -translate-y-1/2 w-7 h-7 rounded flex items-center justify-center cursor-pointer"
              style={{ color: 'var(--text-muted)' }}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        {!formulasOnly && <div className="relative shrink-0" data-nwb-filter="true">
          <button
            type="button"
            onClick={() => setFilterOpen((v) => !v)}
            title={bi('筛选笔记', 'Filter notes')}
            aria-label={bi('筛选笔记', 'Filter notes')}
            aria-expanded={filterOpen}
            className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer relative"
            style={{
              backgroundColor: activeFilterCount > 0 || filterOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              border: `1px solid ${activeFilterCount > 0 || filterOpen ? 'var(--accent-border)' : 'var(--border)'}`,
              color: activeFilterCount > 0 || filterOpen ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            <Filter className="w-3.5 h-3.5" />
            {activeFilterCount > 0 && (
              <span
                className="absolute -top-1 -right-1 min-w-[14px] h-[14px] px-0.5 rounded-full text-[9px] font-mono-code flex items-center justify-center"
                style={{ backgroundColor: 'var(--accent)', color: '#fff' }}
              >
                {activeFilterCount}
              </span>
            )}
          </button>
          {filterOpen && (
            <div
              role="dialog"
              aria-label={bi('筛选笔记', 'Filter notes')}
              className="absolute right-0 top-full mt-1 z-40 rounded-xl p-2 text-xs"
              style={{
                width: 200,
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                boxShadow: 'var(--popover-shadow)',
              }}
            >
              <div className="text-[11px] font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>
                {bi('笔记类型', 'Note type')}
              </div>
              <div className="space-y-0.5">
                {RENDER_TYPES.map((t) => {
                  const active = typeFilter === t.value
                  return (
                    <button
                      key={t.value}
                      type="button"
                      onClick={() => {
                        setTypeFilter(t.value)
                        if (t.value !== 'all' && t.value !== 'annotation') setColorFilter('all')
                      }}
                      aria-pressed={active}
                      className="w-full min-h-7 flex items-center justify-between px-2 py-1 rounded-lg cursor-pointer text-left"
                      style={{
                        backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                        color: active ? 'var(--accent)' : 'var(--text-primary)',
                      }}
                    >
                      <span>{bi(t.zh, t.en)}</span>
                      {active && <Check className="w-3 h-3" />}
                    </button>
                  )
                })}
              </div>

              {(typeFilter === 'all' || typeFilter === 'annotation') && (
                <div className="mt-2 pt-2" style={{ borderTop: '1px solid var(--border-soft)' }}>
                  <div className="text-[11px] font-semibold mb-1" style={{ color: 'var(--text-muted)' }}>
                    {bi('批注颜色', 'Highlight colour')}
                  </div>
                  <div className="flex items-center gap-1.5">
                    {(['amber', 'sage', 'rose'] as AnnotationColor[]).map((c) => {
                      const active = colorFilter === c
                      const hex = COLOR_HEX[c]
                      const label = c === 'amber' ? bi('淡麦黄', 'Amber') : c === 'sage' ? bi('鼠尾草绿', 'Sage') : bi('浅陶红', 'Rose')
                      return (
                        <button
                          key={c}
                          type="button"
                          title={label}
                          aria-label={label}
                          aria-pressed={active}
                          onClick={() => setColorFilter(active ? 'all' : c)}
                          className="w-7 h-7 rounded-full flex items-center justify-center cursor-pointer"
                          style={{
                            backgroundColor: hex,
                            border: active ? '2px solid var(--accent)' : '2px solid transparent',
                            outline: '1px solid var(--border)',
                          }}
                        >
                          {active && <Check className="w-3 h-3" style={{ color: '#3a2f1b' }} />}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {hasAnyFilter && (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="mt-2 w-full min-h-7 px-2 py-1 rounded-lg cursor-pointer text-left"
                  style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--accent)' }}
                >
                  {bi('重置全部条件', 'Reset all filters')}
                </button>
              )}
            </div>
          )}
        </div>}

        <button
          type="button"
          onClick={toggleAllVisible}
          disabled={filtered.length === 0}
          title={allVisibleExpanded ? bi('全部折叠', 'Collapse all') : bi('全部展开', 'Expand all')}
          aria-label={allVisibleExpanded ? bi('全部折叠', 'Collapse all') : bi('全部展开', 'Expand all')}
          className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer disabled:opacity-40 shrink-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          {allVisibleExpanded ? <ChevronsDownUp className="w-3.5 h-3.5" /> : <ChevronsUpDown className="w-3.5 h-3.5" />}
        </button>
      </div>

      {/* List */}
      <div
        className={`flex-1 min-h-0 overflow-y-auto overflow-x-hidden ${padX} select-text`}
        data-summary-body="notes"
        onMouseDown={handleListMouseDown}
        onMouseUp={handleListMouseUp}
      >
        {busyLoading && items.length === 0 ? (
          <div className="py-10 flex flex-col items-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{bi('正在加载笔记…', 'Loading notes…')}</span>
          </div>
        ) : error && items.length === 0 ? (
          <div
            className="mt-4 p-4 rounded-xl text-center space-y-2"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px dashed var(--border-strong)' }}
          >
            <p className="text-xs m-0" style={{ color: 'var(--text-primary)' }}>
              {bi('加载本篇笔记失败', 'Failed to load notes')}
            </p>
            <p className="text-[11px] m-0 break-words" style={{ color: 'var(--text-muted)' }}>
              {error}
            </p>
            <button
              type="button"
              onClick={onRetryLoad}
              className="px-3 min-h-7 rounded-lg text-xs cursor-pointer"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-border)' }}
            >
              {bi('重试', 'Retry')}
            </button>
          </div>
        ) : items.length === 0 ? (
          <div
            className="mt-4 p-5 rounded-xl text-center space-y-2"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px dashed var(--border-strong)' }}
          >
            <div className="text-xs font-semibold">{formulasOnly ? bi('还没有公式/图表', 'No formulas or figures yet') : bi('还没有笔记', 'No notes yet')}</div>
            <p className="text-[11.5px] leading-relaxed m-0" style={{ color: 'var(--text-muted)' }}>
              {formulasOnly
                ? bi(`按 ${snipShortcut} 框选公式或图表，识别后点「存到公式/图表」。`, `Use ${snipShortcut} to capture and save formulas or figures.`)
                : bi('在 PDF 中高亮、添加批注，或从术语卡和翻译卡保存笔记。', 'Highlight, annotate, or save notes from term and translation cards.')}
            </p>
          </div>
        ) : filtered.length === 0 ? (
          <div
            className="mt-4 p-5 rounded-xl text-center space-y-2"
            style={{ backgroundColor: 'var(--bg-canvas)', border: '1px dashed var(--border-strong)' }}
          >
            <div className="text-xs font-semibold">{formulasOnly ? bi('没有匹配的公式/图表', 'No matching formulas or figures') : bi('没有匹配的笔记', 'No matching notes')}</div>
            <p className="text-[11.5px] m-0" style={{ color: 'var(--text-muted)' }}>
              {bi('试试其他关键词，或清除当前筛选条件。', 'Try another keyword or clear the current filters.')}
            </p>
            <button
              type="button"
              onClick={clearFilters}
              className="px-3 min-h-7 rounded-lg text-xs cursor-pointer"
              style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-border)' }}
            >
              {bi('清除搜索和筛选', 'Clear search & filters')}
            </button>
          </div>
        ) : (
          <>
            {error && (
              <div
                className="mt-2 px-2.5 py-1.5 rounded-lg text-[11px] flex items-center justify-between gap-2"
                style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
              >
                <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                  {bi('部分笔记加载失败：', 'Some notes failed to load: ')}
                  {error}
                </span>
                <button type="button" onClick={onRetryLoad} className="shrink-0 min-h-7 px-1 cursor-pointer underline" style={{ color: 'var(--accent)' }}>
                  {bi('重试', 'Retry')}
                </button>
              </div>
            )}
            {filtered.map((item) => {
              const expanded = expandedKeys.has(item.renderKey)
              const isEditing = editingId === item.renderKey
              const menuOpen = menuId === item.renderKey
              const isDeleting = busyDeleteId === item.renderKey
              const ann = item.noteType === 'annotation' ? (item.raw as PaperAnnotation) : null
              const stored = item.noteType === 'term' || item.noteType === 'translation' ? (item.raw as StoredNote) : null
              const colorHex = ann ? COLOR_HEX[ann.color] ?? COLOR_HEX.amber : 'var(--accent)'
              const colorLabel = ann
                ? ann.color === 'sage'
                  ? bi('鼠尾草绿', 'Sage')
                  : ann.color === 'rose'
                    ? bi('浅陶红', 'Rose')
                    : ann.color === 'none' ? bi('无高亮', 'No highlight') : bi('淡麦黄', 'Amber')
                : ''
              const typeLabel =
                item.noteType === 'annotation'
                  ? bi('批注', 'Annotation')
                  : item.noteType === 'term'
                    ? bi('术语', 'Term')
                    : item.noteType === 'translation'
                      ? bi('翻译', 'Translation')
                      : bi('公式', 'Formula')
              const TypeIcon =
                item.noteType === 'annotation'
                  ? Highlighter
                  : item.noteType === 'term'
                    ? Sigma
                    : item.noteType === 'translation'
                      ? Languages
                      : Sigma
              const pageLabel =
                item.pageNum != null
                  ? item.noteType === 'annotation' || item.noteType === 'formula'
                    ? `P.${item.pageNum}`
                    : `${bi('第', 'p.')} ${item.pageNum} ${bi('页', '')}`.trim()
                  : (() => {
                      const anchorMeta = anchorRecord(item.anchor)
                      const src = anchorMeta.source
                      if (src === 'guide') {
                        const sec = typeof anchorMeta.guideSection === 'string' ? GUIDE_SECTION_LABELS[anchorMeta.guideSection] : undefined
                        return sec ? `${bi('导读', 'Guide')} · ${bi(sec.zh, sec.en)}` : bi('导读', 'Guide')
                      }
                      if (src === 'note') return bi('来源笔记', 'Source note')
                      return bi('无页码', 'No page')
                    })()
              const canEdit = Boolean(ann || stored)
              const formulaHit =
                item.noteType === 'formula' && q.length > 0 && itemHaystack(item).includes(q)

              return (
                <div
                  key={item.renderKey}
                  ref={(el) => {
                    if (el) rowRefs.current.set(item.renderKey, el)
                    else rowRefs.current.delete(item.renderKey)
                  }}
                  data-note-id={item.id}
                  data-note-type={item.noteType}
                  className="py-3"
                  style={{ borderBottom: '1px solid var(--border-soft)' }}
                >
                  <div className="flex items-start gap-0.5">
                    <button
                      type="button"
                      onClick={() => toggleCollapsed(item.renderKey)}
                      aria-expanded={expanded}
                      aria-label={expanded ? bi('折叠笔记', 'Collapse note') : bi('展开笔记', 'Expand note')}
                      title={expanded ? bi('折叠', 'Collapse') : bi('展开', 'Expand')}
                      className="w-7 h-7 -ml-1 rounded-lg flex items-center justify-center shrink-0 cursor-pointer"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleCollapsed(item.renderKey)}
                      className="flex-1 min-w-0 text-left cursor-pointer py-1"
                      title={item.title}
                    >
                      <span className="flex items-start gap-1.5 min-w-0">
                        <TypeIcon
                          className="w-3.5 h-3.5 shrink-0 mt-[3px]"
                          style={{ color: colorHex }}
                        />
                        <span
                          className="min-w-0 truncate text-[13px] font-medium leading-[1.45]"
                          style={{ color: 'var(--text-primary)' }}
                        >
                          {item.latex
                            ? <InlineFormula latex={item.latex} />
                            : <InlineMathText text={item.title} query={query} />}
                        </span>
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => jumpToItem(item)}
                      title={
                        item.pageNum != null
                          ? bi(`跳到第 ${item.pageNum} 页`, `Jump to page ${item.pageNum}`)
                          : bi('无页内位置', 'No page position')
                      }
                      className="shrink-0 inline-flex items-center min-h-7 text-[12px] font-mono-code px-1.5 py-1 rounded-md cursor-pointer whitespace-nowrap"
                      style={{ color: item.pageNum != null ? 'var(--accent)' : 'var(--text-muted)' }}
                    >
                      {pageLabel}
                    </button>

                    <div className="relative shrink-0" data-nwb-itemmenu="true">
                      <button
                        type="button"
                        onClick={() => setMenuId(menuOpen ? null : item.renderKey)}
                        title={bi('笔记操作', 'Note actions')}
                        aria-label={bi('笔记操作', 'Note actions')}
                        aria-expanded={menuOpen}
                        aria-haspopup="menu"
                        className="w-7 h-7 rounded-lg flex items-center justify-center cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        <MoreHorizontal className="w-3.5 h-3.5" />
                      </button>
                      {menuOpen && (
                        <div
                          role="menu"
                          aria-label={bi('笔记操作', 'Note actions')}
                          className="absolute right-0 top-full mt-0.5 z-40 rounded-xl p-1 text-xs"
                          style={{
                            minWidth: 108,
                            backgroundColor: 'var(--bg-elevated)',
                            border: '1px solid var(--border)',
                            boxShadow: 'var(--popover-shadow)',
                          }}
                        >
                          {canEdit && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => startEdit(item)}
                              className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              <Pencil className="w-3.5 h-3.5" />
                              {bi('编辑', 'Edit')}
                            </button>
                          )}
                          {onAttachToMindmap && (
                            <button
                              type="button"
                              role="menuitem"
                              onClick={() => {
                                setMenuId(null)
                                const refType: MindmapAttachedRef['type'] =
                                  item.noteType === 'annotation'
                                    ? 'annotation'
                                    : item.noteType === 'formula'
                                      ? 'formula'
                                      : 'stored_note'
                                onAttachToMindmap({
                                  type: refType,
                                  id: item.id,
                                  label: item.title.slice(0, 48),
                                  pageNum: item.pageNum ?? null,
                                })
                              }}
                              className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left whitespace-nowrap"
                              style={{ color: 'var(--text-primary)' }}
                            >
                              <Network className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                              {bi('挂入导图', 'Pin to Map')}
                            </button>
                          )}
                          <button
                            type="button"
                            role="menuitem"
                            disabled={isDeleting}
                            onClick={() => void handleDelete(item)}
                            className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left disabled:opacity-50"
                            style={{ color: 'var(--status-danger, #c0503f)' }}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            {isDeleting ? bi('删除中…', 'Deleting…') : bi('删除', 'Delete')}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {expanded && (
                    <div className="mt-1 pl-6 pr-0.5">
                      <div
                        className="min-w-0"
                        style={
                          ann
                            ? { borderLeft: `2px solid ${colorHex}`, paddingLeft: 10 }
                            : undefined
                        }
                      >
                        <div
                          className="flex flex-wrap items-center gap-x-2 gap-y-0.5 mb-1 text-[11px]"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <span className="font-medium" style={{ color: colorHex }}>
                            {typeLabel}
                          </span>
                          {ann && (
                            <span>
                              {colorLabel}
                              {ann.quote ? ` · ${bi('引用', 'Quote')}` : ''}
                            </span>
                          )}
                          {item.noteType === 'formula' && (item.raw as FormulaNote).modelUsed && (
                            <span className="font-mono-code truncate">{(item.raw as FormulaNote).modelUsed}</span>
                          )}
                          {stored && stored.modelUsed && (
                            <span className="font-mono-code truncate">{stored.modelUsed}</span>
                          )}
                        </div>

                        {isEditing ? (
                          <div className="space-y-1.5">
                            {ann && ann.quote && (
                              <div
                                className="text-[12px] leading-[1.6] whitespace-pre-wrap break-words"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                “{ann.quote}”
                              </div>
                            )}
                            {stored && item.noteType === 'translation' && item.quote && (
                              <div
                                className="text-[12px] leading-[1.6] whitespace-pre-wrap break-words"
                                style={{ color: 'var(--text-secondary)' }}
                              >
                                “{item.quote}”
                              </div>
                            )}
                            <textarea
                              value={editDraft}
                              onChange={(e) => setEditDraft(e.target.value)}
                              rows={Math.min(10, Math.max(3, editDraft.split('\n').length + 1))}
                              className="w-full text-[13px] leading-[1.65] rounded-lg p-2 outline-none resize-y"
                              style={{
                                backgroundColor: 'var(--bg-canvas)',
                                border: '1px solid var(--accent-border)',
                                color: 'var(--text-primary)',
                              }}
                              placeholder={bi('写下你的想法…', 'Write your note…')}
                              aria-label={bi('编辑笔记内容', 'Edit note content')}
                              autoFocus
                            />
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                disabled={savingEdit}
                                onClick={() => void saveEdit(item)}
                                className="px-2.5 min-h-7 rounded-lg text-xs cursor-pointer disabled:opacity-50"
                                style={{ backgroundColor: 'var(--accent)', color: '#fff' }}
                              >
                                {savingEdit ? bi('保存中…', 'Saving…') : bi('保存', 'Save')}
                              </button>
                              <button
                                type="button"
                                disabled={savingEdit}
                                onClick={cancelEdit}
                                className="px-2.5 min-h-7 rounded-lg text-xs cursor-pointer disabled:opacity-50"
                                style={{
                                  backgroundColor: 'var(--bg-canvas)',
                                  border: '1px solid var(--border)',
                                  color: 'var(--text-secondary)',
                                }}
                              >
                                {bi('取消', 'Cancel')}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            {ann && ann.quote && (
                              <blockquote
                                className="m-0 text-[13px] leading-[1.65] whitespace-pre-wrap break-words select-text"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <InlineMathText text={ann.quote} query={query} />
                              </blockquote>
                            )}
                            {(ann || stored) && (ann ? ann.note : item.content) && (
                              <div
                                className="mt-1 text-[13px] leading-[1.65] break-words select-text"
                                style={{ color: 'var(--text-primary)' }}
                              >
                                <MathText
                                  text={ann ? ann.note : item.content}
                                  compactBlocks
                                  highlightQuery={query}
                                  className="text-[13px] leading-[1.65] font-editorial"
                                />
                              </div>
                            )}

                            {item.noteType === 'formula' && (
                              <div className="space-y-2">
                                {item.quote && (
                                  <blockquote
                                    className="m-0 text-[12px] leading-[1.6] whitespace-pre-wrap break-words"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    <InlineMathText text={item.quote} query={query} />
                                  </blockquote>
                                )}
                                {(item.raw as FormulaNote).imageDataUrl && (
                                  <div
                                    className="rounded-lg p-1.5 overflow-x-auto max-w-full"
                                    style={{
                                      backgroundColor: 'var(--bg-paper)',
                                      border: '1px solid var(--border-soft)',
                                    }}
                                  >
                                    <img
                                      src={(item.raw as FormulaNote).imageDataUrl ?? ''}
                                      alt={bi('公式截图', 'Formula screenshot')}
                                      className="block max-w-full h-auto max-h-60 object-contain mx-auto"
                                    />
                                  </div>
                                )}
                                <div
                                  className="rounded-lg"
                                  style={
                                    formulaHit
                                      ? {
                                          backgroundColor: 'var(--accent-soft)',
                                          boxShadow: 'inset 3px 0 0 var(--accent)',
                                          padding: '4px 6px',
                                        }
                                      : undefined
                                  }
                                >
                                  {item.latex && (
                                    <MathBlock latex={item.latex} compact />
                                  )}
                                  {item.content ? (
                                    <MathText
                                      text={item.content}
                                      compactBlocks
                                      highlightQuery={query}
                                      className="text-[13px] leading-[1.65] font-editorial"
                                    />
                                  ) : (
                                    !item.latex && (
                                      <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>
                                        {bi('（没有文字讲解）', '(No explanation text)')}
                                      </div>
                                    )
                                  )}
                                </div>
                                {item.symbols && item.symbols.length > 0 && (
                                  <div
                                    className="rounded-lg p-2 space-y-1 text-[12px] leading-[1.6]"
                                    style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border-soft)' }}
                                  >
                                    {item.symbols.map((s, i) => (
                                      <div key={`${s.symbol}-${i}`} className="flex items-start gap-1.5">
                                        <span
                                          className="font-mono-code shrink-0 px-1 rounded"
                                          style={{ backgroundColor: 'var(--bg-surface)', color: 'var(--accent)' }}
                                        >
                                          <InlineFormula latex={s.symbol} />
                                        </span>
                                        <MathText text={s.definition || s.meaning || ''} compactBlocks highlightQuery={query} className="min-w-0 break-words" />
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )}

                            {stored && (
                              <>
                                {stored.question && (
                                  <div
                                    className="mt-1 text-[12px] leading-[1.6] break-words"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    <span className="font-medium" style={{ color: 'var(--accent)' }}>
                                      {bi('问：', 'Q: ')}
                                    </span>
                                    <InlineMathText text={stored.question} query={query} />
                                  </div>
                                )}
                                {item.noteType === 'translation' && item.quote && (
                                  <blockquote
                                    className="m-0 mb-1 text-[12px] leading-[1.6] whitespace-pre-wrap break-words"
                                    style={{ color: 'var(--text-secondary)' }}
                                  >
                                    <InlineMathText text={item.quote} query={query} />
                                  </blockquote>
                                )}
                              </>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )
            })}
            <div className="h-4" />
          </>
        )}
      </div>
    </div>
  )
}

export default NotesWorkbench
