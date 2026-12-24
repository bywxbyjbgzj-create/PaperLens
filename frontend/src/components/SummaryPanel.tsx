import { selectionSentence } from '../utils/readingSelection'
import { useEffect, useRef, useState, type MouseEvent } from 'react'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  FileDown,
  Highlighter,
  MoreHorizontal,
  Network,
  Pencil,
  Plus,
  PanelRightClose,
  RefreshCw,
  Sparkles,
  Trash2,
  UploadCloud,
} from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import type {
  AnnotationColor,
  MindmapAttachedRef,
  Paper,
  PaperAnnotation,
  PaperNotation,
  StoredNote,
  TermEntry,
} from '../types'
import { buildPaperSummaryMarkdown, downloadTextFile } from '../utils/termMatcher'
import { MathText } from './MathText'
import { NotesWorkbench, type NoteFocusRequest } from './NotesWorkbench'
import { PaperGlossarySection } from './PaperGlossarySection'
import type { TextSelectionState } from './SelectionFloatMenu'

interface SummaryPanelProps {
  width: number
  onCollapse: () => void
  paper: Paper
  terms: TermEntry[]
  summaryModelLabel: string
  isSummarizing: boolean
  activeTab: 'summary' | 'notes' | 'formula'
  onTabChange: (tab: 'summary' | 'notes' | 'formula') => void
  snipShortcut: string
  onDeleteFormulaNote: (noteId: string) => Promise<void> | void
  onRegenerateSummary: () => void
  onPushNoteToZotero?: (paperId: string) => void
  pushingZoteroNote?: boolean
  onJumpToTerm: (termId: string) => void
  onJumpToPage: (pageNum: number, rectTop?: number | null) => void
  annotations: PaperAnnotation[]
  annotationsLoading?: boolean
  onUpdateAnnotation: (
    annId: string,
    patch: { color?: AnnotationColor; note?: string },
  ) => Promise<void> | void
  onDeleteAnnotation: (annId: string) => Promise<void> | void
  onJumpToAnnotation: (ann: PaperAnnotation) => void
  notations: PaperNotation[]
  notationsLoading?: boolean
  onRefreshNotations: () => Promise<void> | void
  onCreateNotation: (payload: {
    symbol: string
    definition: string
    pageNum: number
    sourceSentence?: string
  }) => Promise<void> | void
  onUpdateNotation: (
    notId: string,
    patch: Partial<Pick<PaperNotation, 'symbol' | 'definition' | 'pageNum' | 'sourceSentence'>>,
  ) => Promise<void> | void
  onDeleteNotation: (notId: string) => Promise<void> | void
  onTextSelection?: (sel: TextSelectionState | null) => void
  onToast: (msg: string) => void
  // Unified notes workbench (term / translation notes stored in paper_notes)
  storedNotes: StoredNote[]
  notesLoading: boolean
  notesError: string | null
  onRetryNotes: () => void
  noteFocusRequest?: NoteFocusRequest | null
  onNoteFocusHandled?: () => void
  onUpdateStoredNote: (
    noteId: string,
    patch: { content?: string; sourceLabel?: string; question?: string },
  ) => Promise<void>
  onDeleteStoredNote: (noteId: string) => Promise<void>
  onOpenMindmap?: () => void
  onAttachToMindmap?: (ref: MindmapAttachedRef) => void
}

export function SummaryPanel({
  width,
  onCollapse,
  paper,
  terms,
  summaryModelLabel,
  isSummarizing,
  activeTab,
  onTabChange,
  snipShortcut,
  onDeleteFormulaNote,
  onRegenerateSummary,
  onPushNoteToZotero,
  pushingZoteroNote = false,
  onJumpToTerm,
  onJumpToPage,
  annotations,
  annotationsLoading = false,
  onUpdateAnnotation,
  onDeleteAnnotation,
  onJumpToAnnotation,
  notations,
  notationsLoading = false,
  onRefreshNotations,
  onCreateNotation,
  onUpdateNotation,
  onDeleteNotation,
  onTextSelection,
  onToast,
  storedNotes,
  notesLoading,
  notesError,
  onRetryNotes,
  noteFocusRequest,
  onNoteFocusHandled,
  onUpdateStoredNote,
  onDeleteStoredNote,
  onOpenMindmap,
  onAttachToMindmap,
}: SummaryPanelProps) {
  const { bi, isEn } = useI18n()
  const [copied, setCopied] = useState(false)
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const [moreOpen, setMoreOpen] = useState(false)

  useEffect(() => {
    if (!moreOpen) return
    const onDown = (e: Event) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [moreOpen])

  const handleBodyMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement | null
    if (target?.closest('button, input, textarea, select, a, [contenteditable="true"]')) return
    onTextSelection?.(null)
  }

  const handleBodyMouseUp = (e: MouseEvent<HTMLDivElement>) => {
    if (!onTextSelection) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, input, textarea, select, a, [contenteditable="true"]')) return
    const sel = window.getSelection()
    const text = sel && !sel.isCollapsed ? sel.toString().trim() : ''
    if (text.length < 4 || !sel || sel.rangeCount === 0) return
    const container = bodyRef.current
    if (
      container &&
      ((sel.anchorNode && !container.contains(sel.anchorNode)) ||
        (sel.focusNode && !container.contains(sel.focusNode)))
    ) {
      return
    }
    const range = sel.getRangeAt(0)
    const rect = range.getBoundingClientRect()
    if (rect.width <= 2 && rect.height <= 2) return
    const startEl =
      sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement ?? null
    const guideSection = startEl?.closest('[data-guide-section]')?.getAttribute('data-guide-section') || undefined
    onTextSelection({
      text,
      sentence: selectionSentence(range, text),
      pageNum: paper.lastReadPage || 1,
      rects: [],
      rect: { left: rect.left, top: rect.top, bottom: rect.bottom },
      source: 'guide',
      guideSection,
    })
  }

  // Folded Notation Tracker inside 导读 tab
  const [notationExpanded, setNotationExpanded] = useState(false)
  const [addingNotation, setAddingNotation] = useState(false)
  const [editingNotId, setEditingNotId] = useState<string | null>(null)
  const [notSym, setNotSym] = useState('')
  const [notDef, setNotDef] = useState('')
  const [notPage, setNotPage] = useState('1')
  const [notSent, setNotSent] = useState('')
  const [refreshingNotations, setRefreshingNotations] = useState(false)

  const termMap = new Map(terms.map((t) => [t.id, t]))
  const keyTerms = paper.summary.keyTermIds
    .map((id) => termMap.get(id))
    .filter((t): t is TermEntry => Boolean(t))
  const formulaNotes = paper.formulaNotes ?? []

  const handleCopyMd = async () => {
    const md = buildPaperSummaryMarkdown(paper, terms, annotations, notations, storedNotes, formulaNotes)
    try {
      await navigator.clipboard.writeText(md)
      setCopied(true)
      onToast(bi('已复制结构化导读 Markdown 到剪贴板', 'Copied structured guide Markdown'))
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      onToast(bi('剪贴板写入受限，请直接点击「导出 MD」', 'Clipboard blocked — use Export MD'))
    }
  }

  const handleExportMd = () => {
    const md = buildPaperSummaryMarkdown(paper, terms, annotations, notations, storedNotes, formulaNotes)
    const safeName = paper.shortTitle.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').slice(0, 48)
    const fname = `${safeName}${isEn ? '_guide.md' : '_中文导读.md'}`
    downloadTextFile(fname, md, 'text/markdown;charset=utf-8')
    onToast(bi(`已导出 ${fname}`, `Exported ${fname}`))
  }

  const handleExportAnnotatedPdf = () => {
    if (!paper.pdfUrl && !paper.localPdfUrl && !paper.externalKey) {
      onToast(
        bi(
          '仅真实 PDF 论文支持导出带高亮 PDF 副本',
          'Annotated PDF export is only available for real PDF files',
        ),
      )
      return
    }
    const url = api.getAnnotatedPdfDownloadUrl(paper.id)
    const a = document.createElement('a')
    a.href = url
    a.download = `${paper.shortTitle.slice(0, 48)}_annotated.pdf`
    document.body.appendChild(a)
    a.click()
    a.remove()
    onToast(
      bi(
        '正在下载带高亮与批注的 PDF 临时副本（原文件保持只读）',
        'Downloading annotated PDF copy (original file remains untouched)',
      ),
    )
  }

  const handleRegenerate = () => {
    if (isSummarizing) return
    onRegenerateSummary()
  }

  const startEditNotation = (item: PaperNotation) => {
    setEditingNotId(item.id)
    setAddingNotation(false)
    setNotationExpanded(true)
    setNotSym(item.symbol)
    setNotDef(item.definition)
    setNotPage(String(item.pageNum))
    setNotSent(item.sourceSentence || '')
  }

  const resetNotationForm = () => {
    setAddingNotation(false)
    setEditingNotId(null)
    setNotSym('')
    setNotDef('')
    setNotPage('1')
    setNotSent('')
  }

  const submitNotationForm = async () => {
    const symbol = notSym.trim()
    const definition = notDef.trim()
    if (!symbol || !definition) {
      onToast(bi('请填写符号与含义', 'Please enter both symbol and definition'))
      return
    }
    const pageNum = Math.max(1, parseInt(notPage.trim(), 10) || 1)
    if (editingNotId) {
      await onUpdateNotation(editingNotId, {
        symbol,
        definition,
        pageNum,
        sourceSentence: notSent.trim(),
      })
    } else {
      await onCreateNotation({
        symbol,
        definition,
        pageNum,
        sourceSentence: notSent.trim(),
      })
    }
    resetNotationForm()
  }

  const hasZoteroBtn = Boolean(paper.source === 'zotero' && onPushNoteToZotero)
  const totalNotes = annotations.length + storedNotes.length
  const formulasOnly = activeTab === 'formula'
  const tabBtnPad = width < 320 ? 'px-1 min-h-7' : width < 360 ? 'px-1.5 min-h-7 gap-0.5' : 'px-2 min-h-7 gap-1'
  const actionBtnSize = 'w-7 h-7'

  return (
    <aside
      className="shrink-0 flex flex-col overflow-hidden"
      style={{
        width: `${width}px`,
        backgroundColor: 'var(--bg-surface)',
        borderLeft: '1px solid var(--border)',
      }}
    >
      {/* Header: 导读 | 笔记 + 更多操作 + 收起 */}
      <div
        data-summary-header="true"
        className={`${width < 320 ? 'px-2.5' : 'px-3'} py-2 flex items-center gap-1 shrink-0`}
        style={{ borderBottom: '1px solid var(--border-soft)' }}
      >
        <div
          className="inline-flex items-center p-0.5 rounded-lg text-xs font-medium shrink-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            data-right-tab="summary"
            onClick={() => onTabChange('summary')}
            className={`${tabBtnPad} rounded-[6px] flex items-center cursor-pointer transition-all`}
            style={{
              backgroundColor: activeTab === 'summary' ? 'var(--bg-surface)' : 'transparent',
              color: activeTab === 'summary' ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: activeTab === 'summary' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            {width >= 340 && <Sparkles className="w-3 h-3 shrink-0" />}
            <span>{bi('导读', 'Guide')}</span>
          </button>
          <button
            type="button"
            data-right-tab="notes"
            onClick={() => onTabChange('notes')}
            className={`${tabBtnPad} rounded-[6px] flex items-center cursor-pointer transition-all`}
            style={{
              backgroundColor: activeTab === 'notes' ? 'var(--bg-surface)' : 'transparent',
              color: activeTab === 'notes' ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: activeTab === 'notes' ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            {width >= 340 && <Highlighter className="w-3 h-3 shrink-0" />}
            <span>{bi('笔记', 'Notes')}</span>
            {width >= 360 && totalNotes > 0 && (
              <span
                className="px-1 rounded-full text-[10px] font-mono-code"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                }}
              >
                {totalNotes > 99 ? '99+' : totalNotes}
              </span>
            )}
          </button>
          <button
            type="button"
            data-right-tab="formula"
            onClick={() => onTabChange('formula')}
            className={`${tabBtnPad} rounded-[6px] flex items-center cursor-pointer transition-all`}
            title={bi('公式与图表', 'Formulas and figures')}
            style={{
              backgroundColor: formulasOnly ? 'var(--bg-surface)' : 'transparent',
              color: formulasOnly ? 'var(--accent)' : 'var(--text-secondary)',
              boxShadow: formulasOnly ? '0 1px 2px rgba(0,0,0,0.06)' : 'none',
            }}
          >
            {bi('公式/图表', width < 320 ? 'Math/Fig.' : 'Formulas/Figures')}
          </button>
        </div>

        <div className="relative ml-auto shrink-0" data-summary-more="true" ref={moreRef}>
          <button
            type="button"
            onClick={() => setMoreOpen((v) => !v)}
            title={bi('更多操作：刷新导读 / 复制与导出 / 回写 Zotero', 'More: refresh guide, copy & export, push to Zotero')}
            aria-label={bi('更多操作', 'More actions')}
            aria-expanded={moreOpen}
            className={`${actionBtnSize} rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0`}
            style={{
              backgroundColor: moreOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              border: `1px solid ${moreOpen ? 'var(--accent-border)' : 'var(--border)'}`,
              color: moreOpen ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            <MoreHorizontal className="w-4 h-4" />
          </button>
          {moreOpen && (
            <div
              className="absolute right-0 top-full mt-1 z-50 rounded-xl p-1 text-xs"
              style={{
                width: 238,
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                boxShadow: 'var(--popover-shadow)',
              }}
            >
              {activeTab === 'summary' && (
                <button
                  type="button"
                  disabled={isSummarizing}
                  onClick={() => {
                    setMoreOpen(false)
                    handleRegenerate()
                  }}
                  title={bi(
                    `用当前路由模型（${summaryModelLabel}）生成/刷新导读与术语表`,
                    `Generate/refresh guide with ${summaryModelLabel}`,
                  )}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left disabled:opacity-50"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <RefreshCw className={`w-3.5 h-3.5 shrink-0 ${isSummarizing ? 'animate-spin' : ''}`} />
                  <span>{isSummarizing ? bi('正在生成导读…', 'Generating guide…') : bi('重新生成导读', 'Regenerate guide')}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false)
                  void handleCopyMd()
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left"
                style={{ color: copied ? 'var(--status-ok)' : 'var(--text-primary)' }}
              >
                {copied ? <Check className="w-3.5 h-3.5 shrink-0" /> : <Copy className="w-3.5 h-3.5 shrink-0" />}
                <span>{copied ? bi('已复制 Markdown', 'Copied Markdown') : bi('复制 Markdown', 'Copy Markdown')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false)
                  handleExportMd()
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left"
                style={{ color: 'var(--text-primary)' }}
              >
                <Download className="w-3.5 h-3.5 shrink-0" />
                <span>{bi('导出 Markdown (.md)', 'Export Markdown (.md)')}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen(false)
                  handleExportAnnotatedPdf()
                }}
                className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left"
                style={{ color: 'var(--text-primary)' }}
              >
                <FileDown className="w-3.5 h-3.5 shrink-0" />
                <span>{bi('导出带批注 PDF 副本', 'Export annotated PDF copy')}</span>
              </button>
              {onOpenMindmap && (
                <button
                  type="button"
                  onClick={() => {
                    setMoreOpen(false)
                    onOpenMindmap()
                  }}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <Network className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                  <span>{bi('打开论文思维导图', 'Open Paper Mind Map')}</span>
                </button>
              )}
              {hasZoteroBtn && onPushNoteToZotero && (
                <button
                  type="button"
                  disabled={pushingZoteroNote}
                  onClick={() => {
                    setMoreOpen(false)
                    onPushNoteToZotero(paper.id)
                  }}
                  title={bi(
                    '手动将最新导读、高亮批注、术语/翻译/公式笔记写入或更新到 Zotero 子笔记（绝不自动同步）',
                    'Manually push guide, highlights and term/translation/formula notes to the Zotero child note (never auto-synced)',
                  )}
                  className="w-full flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer text-left disabled:opacity-50"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <UploadCloud className={`w-3.5 h-3.5 shrink-0 ${pushingZoteroNote ? 'animate-pulse' : ''}`} />
                  <span>
                    {pushingZoteroNote
                      ? bi('正在写入 Zotero…', 'Pushing to Zotero…')
                      : paper.zoteroNoteKey
                        ? bi('更新 Zotero 子笔记', 'Update Zotero child note')
                        : bi('回写 Zotero 子笔记', 'Push to Zotero child note')}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>

        <button
          onClick={onCollapse}
          title={bi('收起右侧栏', 'Collapse right panel')}
          aria-label={bi('收起右侧栏', 'Collapse right panel')}
          className={`${actionBtnSize} rounded-lg flex items-center justify-center cursor-pointer transition-colors hover:opacity-80 shrink-0`}
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <PanelRightClose className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Body: Summary (guide) tab | Notes workbench */}
      {activeTab === 'summary' ? (
        <div
          ref={bodyRef}
          data-summary-body="summary"
          onMouseDown={handleBodyMouseDown}
          onMouseUp={handleBodyMouseUp}
          className="flex-1 overflow-y-auto px-4 py-3.5 space-y-4 select-text"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="text-[11px] font-mono-code truncate" style={{ color: 'var(--text-muted)' }}>
              {paper.summary.modelUsed}
            </div>
            {onOpenMindmap && (
              <button
                type="button"
                data-open-mindmap-guide="true"
                onClick={onOpenMindmap}
                title={bi('打开可溯源思维导图分屏对照', 'Open grounded mind map split view')}
                className="px-2 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 transition-colors hover:opacity-90"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <Network className="w-3 h-3 shrink-0" />
                <span>{bi('思维导图', 'Mind Map')}</span>
              </button>
            )}
          </div>

          {/* Highlighted One-Sentence Core Contribution */}
          <section
            data-guide-section="oneLiner"
            className="p-3.5 rounded-xl space-y-1.5"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
            }}
          >
            <div
              className="text-[11px] font-semibold tracking-wider uppercase"
              style={{ color: 'var(--accent)' }}
            >
              {bi('一句话核心贡献', 'One-Line Takeaway')}
            </div>
            <div className="font-editorial text-[13px] leading-[1.7]">
              <MathText text={paper.summary.oneLiner} compactBlocks />
            </div>
          </section>

          {/* Structured Sections */}
          <div className="space-y-4">
            {[
              { id: 'problem', title: bi('研究痛点', 'Problem & Motivation'), body: paper.summary.problem },
              { id: 'method', title: bi('核心方法', 'Core Method'), body: paper.summary.method },
              { id: 'results', title: bi('关键实验结论', 'Key Results'), body: paper.summary.results },
              { id: 'limitations', title: bi('局限与启发', 'Limitations & Takeaways'), body: paper.summary.limitations },
            ].map((item) => (
              <section key={item.title} data-guide-section={item.id} className="space-y-1.5">
                <h3 className="text-xs font-semibold flex items-center gap-2 tracking-wide">
                  <span
                    className="w-1.5 h-1.5 rounded-full shrink-0"
                    style={{ backgroundColor: 'var(--accent)' }}
                  />
                  <span>{item.title}</span>
                </h3>
                <div
                  className="font-editorial text-[13px] leading-[1.72] pl-3.5"
                  style={{ color: 'var(--text-secondary)' }}
                >
                  <MathText text={item.body} compactBlocks />
                </div>
              </section>
            ))}
          </div>

          {/* Paper Key Terms Quick Lookup */}
          <section
            data-guide-section="keyTerms"
            className="pt-4 space-y-2.5"
            style={{ borderTop: '1px solid var(--border-soft)' }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-xs font-semibold">{bi('本篇高频术语速查', 'Key Terms in Paper')}</h3>
              <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                {bi('点击定位原文', 'Click to jump')}
              </span>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {keyTerms.map((term) => (
                <button
                  key={term.id}
                  onClick={() => onJumpToTerm(term.id)}
                  className="px-2.5 py-1 rounded-lg text-[11.5px] font-medium cursor-pointer transition-all hover:opacity-90 flex items-center gap-1"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                  title={`${term.termZh}：${term.briefDef}`}
                >
                  <span>{term.termEn}</span>
                  <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                    {term.termZh.split('/')[0].trim()}
                  </span>
                </button>
              ))}
            </div>
          </section>

          {/* Collapsible Notation Tracker Folded Inside 导读 */}
          <section
            data-notation-section="true"
            data-guide-section="notations"
            className="pt-4 space-y-2"
            style={{ borderTop: '1px solid var(--border-soft)' }}
          >
            <div className="flex items-center justify-between gap-2">
              <button
                onClick={() => setNotationExpanded((v) => !v)}
                className="flex items-center gap-1.5 text-xs font-semibold cursor-pointer hover:opacity-80"
                style={{ color: 'var(--text-primary)' }}
              >
                {notationExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" style={{ color: 'var(--text-muted)' }} />
                )}
                <span>{bi('本篇数学符号速查', 'Notation Tracker')} ({notations.length})</span>
              </button>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => {
                    setNotationExpanded(true)
                    setRefreshingNotations(true)
                    Promise.resolve(onRefreshNotations()).finally(() => setRefreshingNotations(false))
                  }}
                  disabled={refreshingNotations || notationsLoading}
                  title={bi(
                    '重新从原文定义句提取（保留手动补充条目，不使用 AI）',
                    'Re-extract from source sentences (keeps manual entries, zero AI)',
                  )}
                  className="p-1 rounded hover:opacity-80 cursor-pointer disabled:opacity-40"
                  style={{ color: 'var(--text-muted)' }}
                >
                  <RefreshCw
                    className={`w-3 h-3 ${refreshingNotations || notationsLoading ? 'animate-spin' : ''}`}
                  />
                </button>
                <button
                  onClick={() => {
                    setNotationExpanded(true)
                    setEditingNotId(null)
                    setAddingNotation((v) => !v)
                  }}
                  title={bi('手动添加符号定义', 'Add notation manually')}
                  className="p-1 rounded hover:opacity-80 cursor-pointer"
                  style={{ color: 'var(--accent)' }}
                >
                  <Plus className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            {notationExpanded && (
              <div className="space-y-2 pt-1">
                <div className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                  {bi(
                    '仅规则摘录作者原文定义句（零 AI 臆测），点击页码定位原文',
                    'Rule-extracted directly from author definitions (zero AI); click page to jump',
                  )}
                </div>

                {(addingNotation || editingNotId) && (
                  <div
                    className="p-2.5 rounded-xl space-y-2 text-xs"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div className="grid grid-cols-3 gap-1.5">
                      <input
                        type="text"
                        value={notSym}
                        onChange={(e) => setNotSym(e.target.value)}
                        placeholder={bi('符号如 L_rec', 'Symbol e.g. L_rec')}
                        className="col-span-2 px-2 py-1 rounded-md font-mono-code outline-none"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      />
                      <input
                        type="text"
                        value={notPage}
                        onChange={(e) => setNotPage(e.target.value)}
                        placeholder={bi('页码', 'Page')}
                        className="px-2 py-1 rounded-md font-mono-code outline-none"
                        style={{
                          backgroundColor: 'var(--bg-surface)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      />
                    </div>
                    <input
                      type="text"
                      value={notDef}
                      onChange={(e) => setNotDef(e.target.value)}
                      placeholder={bi('符号含义…', 'Definition…')}
                      className="w-full px-2 py-1 rounded-md outline-none"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-primary)',
                      }}
                    />
                    <input
                      type="text"
                      value={notSent}
                      onChange={(e) => setNotSent(e.target.value)}
                      placeholder={bi('原文依据句（可选）', 'Source sentence (optional)')}
                      className="w-full px-2 py-1 rounded-md outline-none text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-surface)',
                        border: '1px solid var(--border)',
                        color: 'var(--text-secondary)',
                      }}
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={resetNotationForm}
                        className="px-2 py-1 rounded-md text-[11px] cursor-pointer"
                        style={{ color: 'var(--text-muted)' }}
                      >
                        {bi('取消', 'Cancel')}
                      </button>
                      <button
                        type="button"
                        onClick={() => void submitNotationForm()}
                        className="px-2.5 py-1 rounded-md text-[11px] font-medium text-white cursor-pointer"
                        style={{ backgroundColor: 'var(--accent)' }}
                      >
                        {bi('保存', 'Save')}
                      </button>
                    </div>
                  </div>
                )}

                {notations.length === 0 ? (
                  <div
                    className="p-3 rounded-xl text-[11.5px] text-center"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-soft)',
                      color: 'var(--text-muted)',
                    }}
                  >
                    {bi(
                      '暂未自动检测到典型符号定义句，可点击右上角「+」手动补充',
                      'No notation definitions auto-detected. Click "+" to add manually.',
                    )}
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {notations.map((item) => (
                      <div
                        key={item.id}
                        className="p-2.5 rounded-xl space-y-1 group"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border-soft)',
                        }}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0 flex items-baseline gap-2">
                            <span
                              className="px-1.5 py-0.5 rounded font-mono-code text-[11.5px] font-semibold shrink-0"
                              style={{
                                backgroundColor: 'var(--accent-soft)',
                                color: 'var(--accent)',
                              }}
                            >
                              {item.symbol}
                            </span>
                            <span className="text-xs leading-snug" style={{ color: 'var(--text-primary)' }}>
                              {item.definition}
                            </span>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              onClick={() => onJumpToPage(item.pageNum)}
                              className="px-1.5 py-0.5 rounded text-[10px] font-mono-code cursor-pointer hover:opacity-80"
                              style={{
                                backgroundColor: 'var(--bg-surface)',
                                border: '1px solid var(--border)',
                                color: 'var(--text-secondary)',
                              }}
                              title={bi(`跳转到第 ${item.pageNum} 页`, `Jump to page ${item.pageNum}`)}
                            >
                              P.{item.pageNum}
                            </button>
                            <button
                              onClick={() => startEditNotation(item)}
                              title={bi('编辑符号', 'Edit notation')}
                              className="p-0.5 rounded opacity-50 group-hover:opacity-100 cursor-pointer"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <Pencil className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() => void onDeleteNotation(item.id)}
                              title={bi('删除符号', 'Delete notation')}
                              className="p-0.5 rounded opacity-50 group-hover:opacity-100 cursor-pointer"
                              style={{ color: 'var(--text-secondary)' }}
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        </div>
                        {item.sourceSentence && (
                          <div
                            className="text-[11px] leading-snug line-clamp-2 italic"
                            style={{ color: 'var(--text-muted)' }}
                            title={item.sourceSentence}
                          >
                            “{item.sourceSentence}”
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </section>

          <PaperGlossarySection
            paperId={paper.id}
            onJumpToPage={onJumpToPage}
            onJumpToTerm={onJumpToTerm}
          />
        </div>
      ) : (
        <NotesWorkbench
          key={activeTab}
          formulasOnly={formulasOnly}
          width={width}
          paperId={paper.id}
          snipShortcut={snipShortcut}
          lastReadPage={paper.lastReadPage || 1}
          annotations={formulasOnly ? [] : annotations}
          formulaNotes={formulasOnly ? formulaNotes : []}
          storedNotes={formulasOnly ? [] : storedNotes}
          annotationsLoading={!formulasOnly && annotationsLoading}
          loading={!formulasOnly && notesLoading}
          error={formulasOnly ? null : notesError}
          onRetryLoad={onRetryNotes}
          focusRequest={noteFocusRequest}
          onFocusHandled={onNoteFocusHandled}
          onTextSelection={onTextSelection}
          onJumpToPage={(pageNum, rectTop) => onJumpToPage(pageNum, rectTop ?? null)}
          onJumpToAnnotation={onJumpToAnnotation}
          onUpdateAnnotation={async (annId, patch) => {
            await onUpdateAnnotation(annId, patch)
          }}
          onDeleteAnnotation={async (annId) => {
            await onDeleteAnnotation(annId)
          }}
          onDeleteFormulaNote={async (noteId) => {
            await onDeleteFormulaNote(noteId)
          }}
          onUpdateStoredNote={onUpdateStoredNote}
          onDeleteStoredNote={onDeleteStoredNote}
          onAttachToMindmap={onAttachToMindmap}
          onToast={onToast}
        />
      )}
    </aside>
  )
}
