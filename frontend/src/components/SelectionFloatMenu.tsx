import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowRightFromLine,
  Check,
  Languages,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Save,
  Send,
  Sigma,
  Sparkles,
  StickyNote,
  X,
} from 'lucide-react'
import { api, consumeSseStream } from '../api/client'
import { useI18n } from '../i18n'
import type {
  AnnotationColor,
  FormulaAnalyzeResult,
  FormulaNote,
  NoteType,
  PaperNotation,
  StoredNote,
} from '../types'
import { MathText } from './MathText'

export interface TextSelectionState {
  sentence?: string
  nextColumn?: string
  highlightColor?: AnnotationColor
  text: string
  pageNum: number
  rects: [number, number, number, number][]
  rect: { left: number; top: number; bottom: number }
  /** Where the selection was made: PDF canvas, guide (summary) tab, or the notes workbench. */
  source?: 'pdf' | 'guide' | 'note'
  /** Which guide section the selection came from (only for source === 'guide'). */
  guideSection?: string
  /** The note row whose text was selected (only for source === 'note'). */
  sourceNoteId?: string
  sourceNoteType?: NoteType
}

/**
 * Build the anchor stored on a note created from the current selection.
 * Guide / note selections are located by section / source note id — they must NOT
 * carry the "last read page" as a fake PDF position (that would jump to an unrelated page).
 */
function buildSelectionAnchor(selection: TextSelectionState, sourceOverride?: string) {
  const source = sourceOverride ?? selection.source ?? 'pdf'
  const anchor: Record<string, unknown> = {
    source,
    quote: selection.text.slice(0, 2000),
    pageNum: selection.pageNum,
  }
  if (source === 'guide' && selection.guideSection) anchor.guideSection = selection.guideSection
  if (source === 'note') {
    if (selection.sourceNoteId) anchor.sourceNoteId = selection.sourceNoteId
    if (selection.sourceNoteType) anchor.sourceNoteType = selection.sourceNoteType
  }
  return anchor
}

const HIGHLIGHT_DOTS: { color: AnnotationColor; hex: string; labelZh: string; labelEn: string }[] = [
  { color: 'amber', hex: '#E2C16E', labelZh: '淡麦黄高亮', labelEn: 'Amber highlight' },
  { color: 'sage', hex: '#8CB390', labelZh: '鼠尾草绿高亮', labelEn: 'Sage highlight' },
  { color: 'rose', hex: '#D49383', labelZh: '浅陶红高亮', labelEn: 'Rose highlight' },
]

const MATH_HINT_RE = /[\\^_=<>≤≥×÷·∑∏∫√∂∇∀∃∈∉⊂⊆∪∩→←↔≈≠∼±∓]|\\[a-zA-Z]+|\$[^$]+\$|\b[a-zA-Z]\s*[_^]\s*\{?/

function quickHash(text: string): string {
  let h = 5381
  for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0
  return h.toString(36)
}

function stripSymbolDelimiters(raw?: string | null): string {
  return (raw || '').replace(/^\$+|\$+$/g, '').trim()
}

function resolveSymbolDefinition(s: { definition?: string; meaning?: string }): string {
  return (s.definition ?? s.meaning ?? '').trim()
}

function toSymbolPayload(s: {
  symbol: string
  meaning?: string
  definition?: string
  sourceSentence?: string
}) {
  const symbol = stripSymbolDelimiters(s.symbol)
  const definition = resolveSymbolDefinition(s)
  const sourceSentence = (s.sourceSentence ?? '').trim()
  return { symbol, definition, ...(sourceSentence ? { sourceSentence } : {}) }
}

interface TranslateMeta {
  model?: string
  provider?: string
  isLocal?: boolean
  cached?: boolean
  cacheHit?: boolean
  cacheScope?: string | null
  targetLang?: string
  route?: string
}

interface SymbolState {
  loading: boolean
  result: FormulaAnalyzeResult | null
  error: string | null
}

interface SelectionFloatMenuProps {
  paperId: string
  selection: TextSelectionState | null
  translateModelLabel: string
  explainModelLabel: string
  onClose: () => void
  onCreateAnnotation?: (payload: {
    pageNum: number
    color: AnnotationColor
    quote: string
    note: string
    rects: [number, number, number, number][]
  }) => Promise<void> | void
  onNoteSaved?: (note: StoredNote) => void
  onViewNote?: (note: StoredNote) => void
  onFormulaNoteSaved?: (note: FormulaNote) => void
  onViewFormulaNote?: (note: FormulaNote) => void
  onNotationCreated?: (notation: PaperNotation) => void
}

export function SelectionFloatMenu({
  paperId,
  selection,
  translateModelLabel,
  explainModelLabel,
  onClose,
  onCreateAnnotation,
  onNoteSaved,
  onViewNote,
  onFormulaNoteSaved,
  onViewFormulaNote,
  onNotationCreated,
}: SelectionFloatMenuProps) {
  const { bi, isEn } = useI18n()
  const menuRef = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<'idle' | 'translate' | 'explain' | 'ask' | 'note'>('idle')
  const [loading, setLoading] = useState(false)
  const [streaming, setStreaming] = useState(false)
  const [output, setOutput] = useState('')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [noteColor, setNoteColor] = useState<AnnotationColor>('amber')
  const [noteDraft, setNoteDraft] = useState('')
  const [savingNote, setSavingNote] = useState(false)
  const [questionDraft, setQuestionDraft] = useState('')
  const [submittedQuestion, setSubmittedQuestion] = useState('')
  const [translationSource, setTranslationSource] = useState('')
  const [translateMeta, setTranslateMeta] = useState<TranslateMeta | null>(null)
  const [turns, setTurns] = useState<{ question: string; answer: string }[]>([])
  const [followOpen, setFollowOpen] = useState(false)
  const [pending, setPending] = useState<{ question: string; answer: string } | null>(null)
  const [followError, setFollowError] = useState('')
  const followInput = useRef<HTMLInputElement>(null)
  const conversation = useRef<HTMLDivElement>(null)
  const [savedNote, setSavedNote] = useState<StoredNote | null>(null)
  const [noteSavingBusy, setNoteSavingBusy] = useState(false)
  const [noteSaveError, setNoteSaveError] = useState<string | null>(null)
  const [symbolState, setSymbolState] = useState<SymbolState | null>(null)
  const [notationPick, setNotationPick] = useState<Record<number, boolean>>({})
  const [notationSyncing, setNotationSyncing] = useState(false)
  const [notationSynced, setNotationSynced] = useState<Record<number, boolean>>({})
  const [notationError, setNotationError] = useState<string | null>(null)
  const [symbolSavingBusy, setSymbolSavingBusy] = useState(false)
  const [symbolSavedNote, setSymbolSavedNote] = useState<FormulaNote | null>(null)
  const [symbolSaveError, setSymbolSaveError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const seqRef = useRef(0)
  // 保存/同步各自的运行代次：旧请求迟到时不得清掉新请求的 busy 状态。
  const savingNoteRunRef = useRef(0)
  const saveNoteRunRef = useRef(0)
  const saveSymbolRunRef = useRef(0)
  const syncRunRef = useRef(0)

  useEffect(() => {
    abortRef.current?.abort()
    seqRef.current += 1
    savingNoteRunRef.current += 1
    saveNoteRunRef.current += 1
    saveSymbolRunRef.current += 1
    syncRunRef.current += 1
    setMode('idle')
    setLoading(false)
    setStreaming(false)
    setOutput('')
    setErrorMsg(null)
    setNoteColor(selection?.highlightColor ?? 'amber')
    setNoteDraft('')
    setSavingNote(false)
    setSubmittedQuestion('')
    setTranslationSource('')
    setTranslateMeta(null)
    setSavedNote(null)
    setTurns([])
    setFollowOpen(false)
    setPending(null)
    setFollowError('')
    setQuestionDraft('')
    setNoteSavingBusy(false)
    setNoteSaveError(null)
    setSymbolState(null)
    setNotationPick({})
    setNotationSyncing(false)
    setNotationSynced({})
    setNotationError(null)
    setSymbolSavingBusy(false)
    setSymbolSavedNote(null)
    setSymbolSaveError(null)
  }, [selection, paperId])

  useEffect(() => {
    const el = conversation.current
    if (el && (pending || turns.length)) el.scrollTop = el.scrollHeight
  }, [pending, turns])

  useEffect(() => () => abortRef.current?.abort(), [])

  useLayoutEffect(() => {
    const menu = menuRef.current
    if (!menu || !selection) return
    const place = () => {
      const { left, top, bottom } = selection.rect
      const h = menu.offsetHeight
      const above = top - h - 8
      const below = bottom + 8
      const roomBelow = window.innerHeight - below
      const useBelow = above < 12 && (roomBelow >= h + 12 || roomBelow > top)
      const preferred = useBelow ? below : above
      menu.style.top = Math.max(12, Math.min(preferred, window.innerHeight - h - 12)) + 'px'
      menu.style.left = Math.max(12, Math.min(left, window.innerWidth - menu.offsetWidth - 12)) + 'px'
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(menu)
    window.addEventListener('resize', place)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', place)
    }
  }, [selection])

  if (!selection) return null

  const defaultSource = localStorage.getItem('pl_translate_complete') !== 'false'
    ? selection.sentence || selection.text : selection.text
  const canHighlight = Boolean(onCreateAnnotation && selection.rects && selection.rects.length > 0)
  const isChineseGuide = selection.source === 'guide' && /[\u4e00-\u9fff]/.test(selection.text)
  const looksMath = MATH_HINT_RE.test(selection.text)
  const handleQuickHighlight = async (color: AnnotationColor) => {
    if (!canHighlight || !onCreateAnnotation || savingNote) return
    const seq = seqRef.current
    const run = ++savingNoteRunRef.current
    const isCurrent = () => seqRef.current === seq && savingNoteRunRef.current === run
    setSavingNote(true)
    try {
      await onCreateAnnotation({
        pageNum: selection.pageNum,
        color: selection.highlightColor === color ? 'none' : color,
        quote: selection.text,
        note: '',
        rects: selection.rects,
      })
      if (!isCurrent()) return
      onClose()
    } catch {
      // App displays the error. Keep the selection available for retry.
    } finally {
      if (savingNoteRunRef.current === run) setSavingNote(false)
    }
  }

  const handleSubmitNote = async () => {
    if (!canHighlight || !onCreateAnnotation || savingNote) return
    const seq = seqRef.current
    const run = ++savingNoteRunRef.current
    const isCurrent = () => seqRef.current === seq && savingNoteRunRef.current === run
    setSavingNote(true)
    try {
      await onCreateAnnotation({
        pageNum: selection.pageNum,
        color: noteColor,
        quote: selection.text,
        note: noteDraft.trim(),
        rects: selection.rects,
      })
      if (!isCurrent()) return
      onClose()
    } catch {
      // App displays the error. Keep the selection available for retry.
    } finally {
      if (savingNoteRunRef.current === run) setSavingNote(false)
    }
  }

  const triggerAction = (target: 'translate' | 'explain', forceRefresh = false, source = defaultSource) => {
    setTranslationSource(target === 'translate' ? source : '')
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++seqRef.current
    setMode(target)
    setNoteSaveError(null)
    setSubmittedQuestion('')
    setNoteSavingBusy(false)
    setLoading(true)
    setStreaming(true)
    setOutput('')
    setErrorMsg(null)
    setTranslateMeta(null)
    setSavedNote(null)
    setTurns([])
    setFollowOpen(false)
    setPending(null)
    setFollowError('')
    setQuestionDraft('')
    setSymbolState(null)

    const endpoint = target === 'translate' ? '/api/ai/translate' : '/api/ai/explain'
    const anchor = buildSelectionAnchor(selection)
    const body: Record<string, unknown> =
      target === 'translate'
        ? {
            text: source,
            paperId,
            targetLang: 'zh-CN',
            pageNum: selection.pageNum,
            anchor,
            ...(forceRefresh ? { forceRefresh: true } : {}),
          }
        : {
            text: selection.text,
            paperId,
            source: selection.source ?? 'pdf',
            pageNum: selection.pageNum,
            anchor,
          }
    void consumeSseStream(
      endpoint,
      body,
      (delta) => {
        if (seqRef.current !== seq) return
        setLoading(false)
        setOutput((prev) => prev + delta)
      },
      () => {
        if (seqRef.current !== seq) return
        setLoading(false)
        setStreaming(false)
      },
      (err) => {
        if (seqRef.current !== seq) return
        setLoading(false)
        setStreaming(false)
        setErrorMsg(err)
      },
      ctrl.signal,
      (evt) => {
        if (seqRef.current !== seq) return
        if (evt.meta) setTranslateMeta(evt.meta as TranslateMeta)
      },
    )
  }

  const askTranslation = () => {
    const question = questionDraft.trim()
    if (!question || pending || streaming || !output.trim() || noteSavingBusy) return
    const ctrl = new AbortController()
    abortRef.current?.abort()
    abortRef.current = ctrl
    const seq = ++seqRef.current
    let answer = ''
    setPending({ question, answer })
    setFollowError('')
    const fail = (message: string) => {
      if (seq !== seqRef.current) return
      setPending(null)
      setFollowError(message)
    }
    void consumeSseStream('/api/ai/explain', {
      paperId, text: translationSource, translation: output,
      question, history: turns.slice(-3), source: selection.source ?? 'pdf',
    }, delta => {
      if (seq !== seqRef.current) return
      answer += delta
      setPending({ question, answer })
    }, () => {
      if (seq !== seqRef.current) return
      if (!answer.trim()) return fail(bi('没有收到回答，请重试', 'Empty response, please retry'))
      setTurns(prev => [...prev, { question, answer }])
      setPending(null)
      setQuestionDraft('')
      setSavedNote(null)
      requestAnimationFrame(() => followInput.current?.focus())
    }, fail, ctrl.signal)
  }

  const triggerAsk = (rawQuestion: string) => {
    const q = rawQuestion.trim()
    if (!q) return
    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++seqRef.current

    setMode('ask')
    setSubmittedQuestion(q)
    setQuestionDraft('')
    setLoading(true)
    setStreaming(true)
    setOutput('')
    setErrorMsg(null)
    setSymbolState(null)

    void consumeSseStream(
      '/api/ai/explain',
      {
        text: selection.text,
        paperId,
        question: q,
        source: selection.source ?? 'pdf',
        pageNum: selection.pageNum,
        anchor: buildSelectionAnchor(selection),
      },
      (delta) => {
        if (seqRef.current !== seq) return
        setLoading(false)
        setOutput((prev) => prev + delta)
      },
      () => {
        if (seqRef.current !== seq) return
        setLoading(false)
        setStreaming(false)
      },
      (err) => {
        if (seqRef.current !== seq) return
        setLoading(false)
        setStreaming(false)
        setErrorMsg(err)
      },
      ctrl.signal,
    )
  }

  const triggerSymbols = async () => {
    abortRef.current?.abort()
    const seq = seqRef.current + 1
    seqRef.current = seq
    saveSymbolRunRef.current += 1
    syncRunRef.current += 1
    setMode('ask')
    setSubmittedQuestion('')
    setQuestionDraft('')
    setLoading(false)
    setStreaming(false)
    setOutput('')
    setErrorMsg(null)
    setSymbolState({ loading: true, result: null, error: null })
    setNotationPick({})
    setNotationSyncing(false)
    setSymbolSavingBusy(false)
    setNotationSynced({})
    setNotationError(null)
    setSymbolSavedNote(null)
    setSymbolSaveError(null)
    try {
      const result = await api.explainFormulaSymbols({
        paperId,
        pageNum: selection.pageNum,
        fallbackText: selection.text,
      })
      if (seqRef.current !== seq) return
      const resultSymbols = result.parseFailed ? [] : result.symbols || []
      setSymbolState({ loading: false, result, error: null })
      const picks: Record<number, boolean> = {}
      resultSymbols.forEach((_s, i) => {
        picks[i] = true
      })
      setNotationPick(picks)
    } catch (err) {
      if (seqRef.current !== seq) return
      setSymbolState({
        loading: false,
        result: null,
        error: err instanceof Error ? err.message : bi('符号解释失败，请重试', 'Symbol explanation failed'),
      })
    }
  }

  const handleSaveTranslationNote = async () => {
    const content = [output.trim(), ...turns.map(t => `**${t.question}**\n\n${t.answer}`)].join('\n\n')
    if (!content || noteSavingBusy || pending || streaming || errorMsg) return
    const seq = seqRef.current
    const run = ++saveNoteRunRef.current
    const isCurrent = () => seqRef.current === seq && saveNoteRunRef.current === run
    setNoteSavingBusy(true)
    setNoteSaveError(null)
    try {
      const anchor = buildSelectionAnchor(selection)
      if (selection.rects.length) anchor.rects = selection.rects
      if (translationSource !== selection.text) anchor.translatedSource = translationSource
      const key = JSON.stringify([selection.source || 'pdf', selection.guideSection, selection.sourceNoteId,
        selection.rects.length ? selection.pageNum : null, selection.rects[0]?.slice(0, 2).map(v => v.toFixed(3)), selection.text])
      const label = selection.text.replace(/\s+/g, ' ').slice(0, 90)
      const note = await api.createPaperNote(paperId, {
        kind: 'translation',
        sourceKey: `translation:zh-CN:${quickHash(key)}`,
        sourceLabel: label,
        anchor,
        question: '',
        content,
        modelUsed: translateMeta?.model || translateModelLabel,
        force: true,
      })
      if (!isCurrent()) return
      setSavedNote(note)
      onNoteSaved?.(note)
    } catch (err) {
      if (!isCurrent()) return
      setNoteSaveError(err instanceof Error ? err.message : bi('保存失败，请重试', 'Save failed'))
    } finally {
      if (saveNoteRunRef.current === run) setNoteSavingBusy(false)
    }
  }

  const handleSaveSymbolNote = async () => {
    const res = symbolState?.result
    if (!res || symbolSavingBusy) return
    const seq = seqRef.current
    const run = ++saveSymbolRunRef.current
    const isCurrent = () => seqRef.current === seq && saveSymbolRunRef.current === run
    const saveSymbols = res.parseFailed
      ? []
      : (res.symbols || [])
          .map(toSymbolPayload)
          .filter((s) => Boolean(s.symbol))
    setSymbolSavingBusy(true)
    setSymbolSaveError(null)
    try {
      const saved = await api.createFormulaNote(paperId, {
        pageNum: selection.pageNum,
        imageDataUrl: null,
        latex: res.latex || '',
        explanation: res.explanation || '',
        modelUsed: res.modelUsed || explainModelLabel,
        symbols: saveSymbols,
        sourceKey: `symbols:${quickHash(selection.text)}`,
        anchor: buildSelectionAnchor(selection, selection.source && selection.source !== 'pdf' ? selection.source : 'formula-selection'),
        force: true,
      })
      if (!isCurrent()) return
      setSymbolSavedNote(saved)
      onFormulaNoteSaved?.(saved)
    } catch (err) {
      if (!isCurrent()) return
      setSymbolSaveError(err instanceof Error ? err.message : bi('保存失败，请重试', 'Save failed'))
    } finally {
      if (saveSymbolRunRef.current === run) setSymbolSavingBusy(false)
    }
  }

  const handleSyncNotations = async () => {
    const res = symbolState?.result
    if (!res || res.parseFailed || !res.symbols?.length || notationSyncing) return
    const seq = seqRef.current
    const run = ++syncRunRef.current
    const isCurrent = () => seqRef.current === seq && syncRunRef.current === run
    const symbols = res.symbols
    setNotationSyncing(true)
    setNotationError(null)
    let okCount = 0
    let failedCount = 0
    let lastError = ''
    try {
      for (let i = 0; i < symbols.length; i++) {
        if (!isCurrent()) return
        if (notationPick[i] === false || notationSynced[i]) continue
        const s = symbols[i]
        const symbol = stripSymbolDelimiters(s.symbol)
        const definition = resolveSymbolDefinition(s) || symbol
        if (!symbol) continue
        try {
          const created = await api.createPaperNotation(paperId, {
            symbol,
            definition,
            pageNum: selection.pageNum,
            sourceSentence:
              (s.sourceSentence ?? '').trim().slice(0, 320) || selection.text.slice(0, 320),
          })
          if (!isCurrent()) return
          onNotationCreated?.(created)
          setNotationSynced((prev) => ({ ...prev, [i]: true }))
          okCount += 1
        } catch (err) {
          if (!isCurrent()) return
          failedCount += 1
          lastError = err instanceof Error ? err.message : bi('同步失败，请重试', 'Sync failed')
          setNotationError(lastError)
        }
      }
      if (!isCurrent()) return
      if (failedCount > 0) {
        if (okCount > 0) {
          setNotationError(
            bi(
              `已同步 ${okCount} 个，${failedCount} 个失败${lastError ? `：${lastError}` : ''}`,
              `Synced ${okCount}, ${failedCount} failed${lastError ? `: ${lastError}` : ''}`,
            ),
          )
        } else {
          setNotationError(lastError || bi('同步失败，请重试', 'Sync failed'))
        }
      } else if (okCount > 0) {
        // keep the notice short; the per-row check marks indicate synced items
        setNotationError(null)
      }
    } finally {
      if (syncRunRef.current === run) setNotationSyncing(false)
    }
  }

  const quickQuestions = [
    bi('通俗举例', 'Give an intuitive example'),
    bi('数学含义', 'Explain the math meaning'),
    bi('与相关方法对比', 'Compare with related methods'),
  ]

  const cacheHit = Boolean(translateMeta?.cacheHit || translateMeta?.cached)
  const symResult = symbolState?.result || null
  const symParseFailed = Boolean(symResult?.parseFailed)
  const symSymbols = symResult && !symParseFailed ? symResult.symbols || [] : []
  const symTotal = symSymbols.length
  const symSyncedCount = Object.values(notationSynced).filter(Boolean).length
  const symPickedAll = symTotal > 0 && symTotal === symSyncedCount

  return (
    <div
      ref={menuRef}
      data-selection-float-menu="true"
      data-selection-source={selection.source ?? 'pdf'}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="selection-popover animate-bubble fixed z-[55] flex flex-col gap-1.5"
    >
      <div className="selection-actions flex items-center gap-0.5 p-1 rounded-xl">
        {!isChineseGuide && (
          <button
            type="button"
            aria-label={bi('即时中文翻译', 'Translate')}
            title={bi('即时中文翻译', 'Translate')}
            disabled={mode === 'translate' && (streaming || Boolean(pending))}
            onClick={() => triggerAction('translate')}
            style={{
              backgroundColor: mode === 'translate' ? 'var(--accent)' : 'var(--accent-soft)',
              color: mode === 'translate' ? '#fff' : 'var(--accent)',
            }}
          >
            <Languages className="w-3.5 h-3.5" />
            <span>{bi('翻译', 'Translate')}</span>
          </button>
        )}

        {selection.nextColumn && translationSource !== selection.nextColumn && (
          <button
            type="button"
            data-continue-column="true"
            aria-label={bi('接读下一栏', 'Continue in next column')}
            title={bi('接读下一栏', 'Continue in next column') + '\n' + selection.nextColumn}
            disabled={streaming || !!pending || noteSavingBusy}
            onClick={() => triggerAction('translate', false, selection.nextColumn)}
            style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
          >
            <ArrowRightFromLine className="w-3.5 h-3.5" />
            <span>{bi('接读', 'Continue')}</span>
          </button>
        )}

        <button
          type="button"
          aria-label={bi('结合本文解释', 'Explain')}
          title={bi('结合本文解释', 'Explain')}
          onClick={() => triggerAction('explain')}
          style={{
            backgroundColor: mode === 'explain' ? 'var(--accent)' : 'var(--bg-canvas)',
            color: mode === 'explain' ? '#fff' : 'var(--text-primary)',
          }}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{bi('解释', 'Explain')}</span>
        </button>

        <button
          type="button"
          data-selection-ask-btn="true"
          aria-label={bi('自定义追问', 'Ask AI')}
          disabled={mode === 'translate' && streaming}
          onClick={() => {
            if (mode === 'translate' && output && !errorMsg) {
              setFollowOpen(true)
              requestAnimationFrame(() => followInput.current?.focus())
              return
            }
            setMode(m => m === 'ask' ? 'idle' : 'ask')
          }}
          style={{
            backgroundColor: mode === 'ask' ? 'var(--accent)' : 'var(--bg-canvas)',
            color: mode === 'ask' ? '#fff' : 'var(--text-primary)',
          }}
          title={bi('针对选中内容自定义提问', 'Ask a custom question about the selected snippet')}
        >
          <MessageSquareText className="w-3.5 h-3.5" />
          <span>{bi('追问', 'Ask AI')}</span>
        </button>

        {looksMath && (
          <button
            type="button"
            data-symbol-trigger="true"
            aria-label={bi('解释符号', 'Explain symbols')}
            aria-busy={symbolState?.loading}
            onClick={() => void triggerSymbols()}
            style={{
              backgroundColor: symbolState ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              color: symbolState ? 'var(--accent)' : 'var(--text-primary)',
            }}
            title={bi('按需拆解该片段中上下标、字母与符号的含义和维度', 'Explain the meaning and dimensions of symbols in this snippet')}
          >
            {symbolState?.loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Sigma className="w-3.5 h-3.5" />
            )}
            <span>{bi('符号', 'Symbols')}</span>
          </button>
        )}

        {canHighlight && (
          <>
            <div className="flex items-center shrink-0 pl-1 border-l border-[var(--border)]">
              {HIGHLIGHT_DOTS.map((d) => (
                <button
                  key={d.color}
                  type="button"
                  onClick={() => void handleQuickHighlight(d.color)}
                  disabled={savingNote}
                  aria-pressed={selection.highlightColor === d.color}
                  aria-label={selection.highlightColor === d.color ? bi('取消高亮', 'Remove highlight') : isEn ? d.labelEn : d.labelZh}
                  title={selection.highlightColor === d.color ? bi('再次点击取消高亮', 'Click again to remove highlight') : isEn ? d.labelEn : d.labelZh}
                  className="w-7 h-7 min-w-7 min-h-7 inline-flex items-center justify-center rounded-full cursor-pointer transition-transform hover:scale-110 disabled:opacity-50"
                >
                  <span
                    className="block w-4 h-4 rounded-full"
                    style={{
                      outline: selection.highlightColor === d.color ? '2px solid var(--accent)' : undefined,
                      outlineOffset: 2,
                      backgroundColor: d.hex,
                      border: '1px solid rgba(34, 32, 30, 0.16)',
                    }}
                  />
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={() => setMode((m) => (m === 'note' ? 'idle' : 'note'))}
              aria-label={bi('批注', 'Note')}
              title={bi('添加带文字的批注', 'Add text note')}
              style={{
                backgroundColor: mode === 'note' ? 'var(--accent-soft)' : 'transparent',
                color: mode === 'note' ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <StickyNote className="w-3.5 h-3.5" />
              <span>{bi('批注', 'Note')}</span>
            </button>
          </>
        )}

        <button
          type="button"
          onClick={() => {
            abortRef.current?.abort()
            onClose()
          }}
          aria-label={bi('关闭', 'Close')}
          title={bi('关闭', 'Close')}
          style={{ color: 'var(--text-muted)' }}
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Inline Compact 1-Line Note Bar */}
      {mode === 'note' && canHighlight && (
        <div
          className="selection-panel animate-bubble p-2 rounded-xl flex items-center gap-2"
        >
          <div className="flex items-center gap-1 shrink-0">
            {HIGHLIGHT_DOTS.map((d) => (
              <button
                key={d.color}
                type="button"
                onClick={() => setNoteColor(d.color)}
                aria-label={isEn ? d.labelEn : d.labelZh}
                title={isEn ? d.labelEn : d.labelZh}
                aria-pressed={noteColor === d.color}
                className="w-7 h-7 min-w-7 min-h-7 inline-flex items-center justify-center rounded-full cursor-pointer transition-transform"
              >
                <span
                  className="block w-4 h-4 rounded-full"
                  style={{
                    backgroundColor: d.hex,
                    outline: noteColor === d.color ? '2px solid var(--accent)' : 'none',
                    outlineOffset: '1px',
                  }}
                />
              </button>
            ))}
          </div>
          <input
            type="text"
            autoFocus
            value={noteDraft}
            onChange={(e) => setNoteDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void handleSubmitNote()
              if (e.key === 'Escape') setMode('idle')
            }}
            placeholder={bi('输入批注想法（回车保存）…', 'Write note (press Enter to save)…')}
            className="flex-1 min-w-0 px-2 py-1 rounded-md text-xs outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-primary)',
            }}
          />
          <button
            type="button"
            disabled={savingNote}
            onClick={() => void handleSubmitNote()}
            className="px-2.5 py-1 min-h-7 rounded-md text-xs font-medium text-white flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            <Check className="w-3 h-3" />
            <span>{bi('保存', 'Save')}</span>
          </button>
        </div>
      )}

      {/* Custom Ask Panel */}
      {mode === 'ask' && (
        <div
          data-selection-ask-panel="true"
          className="selection-panel animate-bubble p-3 rounded-xl space-y-2 max-h-[360px] overflow-y-auto"
        >
          <div
            className="px-2 py-1.5 rounded-lg text-[11px] leading-relaxed line-clamp-2 italic"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              color: 'var(--text-muted)',
              borderLeft: '2px solid var(--accent-border)',
            }}
          >
            {selection.text}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            {looksMath && (
              <button
                type="button"
                data-symbol-panel-trigger="true"
                onClick={() => void triggerSymbols()}
                title={bi('按需拆解该片段中上下标、字母与符号的含义和维度', 'Explain the meaning and dimensions of symbols in this snippet')}
                className="px-2 py-0.5 min-h-7 rounded-full text-[11px] cursor-pointer transition-colors hover:opacity-85 flex items-center gap-1"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                {symbolState?.loading ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Sigma className="w-3 h-3" />
                )}
                <span>
                  {symbolState?.loading
                    ? bi('正在解释符号…', 'Explaining symbols…')
                    : bi('解释符号', 'Explain symbols')}
                </span>
              </button>
            )}
            {quickQuestions.map((q) => (
              <button
                key={q}
                type="button"
                onClick={() => triggerAsk(q)}
                className="px-2 py-0.5 min-h-7 rounded-full text-[11px] cursor-pointer transition-colors hover:opacity-85"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                {q}
              </button>
            ))}
          </div>

          <div className="flex items-center gap-1.5">
            <input
              type="text"
              data-selection-ask-input="true"
              autoFocus
              value={questionDraft}
              onChange={(e) => setQuestionDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') triggerAsk(questionDraft)
                if (e.key === 'Escape') setMode('idle')
              }}
              placeholder={bi('输入针对这段内容的问题（回车发送）…', 'Ask about this snippet (Enter)…')}
              className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg text-xs outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="button"
              data-selection-ask-submit="true"
              disabled={!questionDraft.trim() || loading}
              onClick={() => triggerAsk(questionDraft)}
              className="px-2.5 py-1.5 min-h-7 rounded-lg text-xs font-medium text-white flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              <Send className="w-3 h-3" />
              <span>{bi('提问', 'Send')}</span>
            </button>
          </div>

          {symbolState && (
            <div
              className="pt-2 space-y-2"
              style={{ borderTop: '1px solid var(--border-soft)' }}
              data-symbol-panel="true"
            >
              <div
                className="flex items-center justify-between gap-2 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="font-medium" style={{ color: 'var(--accent)' }}>
                  {bi('公式 / 符号含义', 'Symbol breakdown')}
                </span>
                <span className="font-mono-code shrink-0">
                  {symResult?.modelUsed || explainModelLabel}
                </span>
              </div>

              {symbolState.error ? (
                <p className="text-xs leading-relaxed m-0" style={{ color: 'var(--accent)' }}>
                  {symbolState.error}
                </p>
              ) : symbolState.loading ? (
                <p
                  className="text-[13px] leading-[1.68] font-editorial m-0"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {bi('正在解释符号…', 'Explaining symbols…')}
                </p>
              ) : symResult ? (
                <>
                  {symResult.explanation && (
                    <div
                      className="text-[13px] leading-[1.68] font-editorial"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <MathText text={symResult.explanation} compactBlocks />
                    </div>
                  )}
                  {symResult.latex && (
                    <div
                      className="px-2 py-1.5 rounded-lg text-[13px] overflow-x-auto"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        border: '1px solid var(--border-soft)',
                        color: 'var(--text-primary)',
                      }}
                    >
                      <MathText text={`$$${symResult.latex}$$`} compactBlocks />
                    </div>
                  )}
                  {symParseFailed ? (
                    <p
                      data-symbol-parse-failed="true"
                      className="text-[11.5px] leading-relaxed m-0 px-2 py-1.5 rounded-lg"
                      style={{
                        backgroundColor: 'var(--accent-soft)',
                        border: '1px solid var(--accent-border)',
                        color: 'var(--accent)',
                      }}
                    >
                      {bi(
                        '符号未能结构化解析，以上为公式讲解文本（并非「没有可拆解的符号」）。本次无法同步到「符号速查」，仍可将讲解保存到公式/图表，或重新解释符号。',
                        'Symbols could not be parsed into a structured list (this is not a "no symbols" result). Syncing to the glossary is unavailable; you can still save the explanation to Formulas/Figures, or try explaining symbols again.',
                      )}
                    </p>
                  ) : symTotal > 0 ? (
                    <div className="space-y-1">
                      {symSymbols.map((s, i) => {
                        const bare = stripSymbolDelimiters(s.symbol)
                        const definition = resolveSymbolDefinition(s)
                        const synced = Boolean(notationSynced[i])
                        return (
                          <label
                            key={`${bare}-${i}`}
                            className="flex items-start gap-1.5 min-h-7 text-xs leading-relaxed cursor-pointer"
                            title={synced ? bi('已同步到符号速查', 'Synced to notation glossary') : undefined}
                          >
                            <input
                              type="checkbox"
                              className="mt-0.5 shrink-0"
                              checked={notationPick[i] !== false}
                              disabled={synced || notationSyncing}
                              onChange={(e) =>
                                setNotationPick((prev) => ({ ...prev, [i]: e.target.checked }))
                              }
                            />
                            <span
                              className="shrink-0 font-mono-code"
                              style={{ color: synced ? 'var(--text-muted)' : 'var(--accent)' }}
                            >
                              <MathText text={`$${bare}$`} />
                            </span>
                            <span style={{ color: 'var(--text-secondary)' }}>
                              {definition || bi('（模型未给出释义）', '(no meaning provided)')}
                              {synced ? ` · ${bi('已同步', 'synced')}` : ''}
                            </span>
                          </label>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="text-xs m-0" style={{ color: 'var(--text-muted)' }}>
                      {bi('该片段没有需要拆解的非平凡符号', 'No non-trivial symbols to break down here')}
                    </p>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                    {symbolSavedNote ? (
                      <button
                        type="button"
                        data-symbol-saved-view="true"
                        onClick={() => onViewFormulaNote?.(symbolSavedNote)}
                        className="px-2.5 py-1 min-h-7 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer"
                        style={{
                          backgroundColor: 'var(--accent-soft)',
                          color: 'var(--accent)',
                          border: '1px solid var(--accent-border)',
                        }}
                      >
                        <Check className="w-3 h-3" />
                        <span>{bi('已保存到公式/图表 · 查看', 'Saved · View')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        data-symbol-save-btn="true"
                        onClick={() => void handleSaveSymbolNote()}
                        disabled={symbolSavingBusy}
                        className="px-2.5 py-1 min-h-7 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50"
                        style={{
                          backgroundColor: 'var(--accent)',
                          color: '#fff',
                        }}
                      >
                        <Save className="w-3 h-3" />
                        <span>
                          {symbolSavingBusy
                            ? bi('保存中…', 'Saving…')
                            : bi('存到公式/图表', 'Save formula/figure')}
                        </span>
                      </button>
                    )}

                    <button
                      type="button"
                      data-symbol-sync-btn="true"
                      onClick={() => void handleSyncNotations()}
                      disabled={notationSyncing || symParseFailed || symTotal === 0 || symPickedAll}
                      title={
                        symParseFailed
                          ? bi('符号未能结构化解析，无法同步到符号速查', 'Symbols could not be parsed; syncing to the glossary is unavailable')
                          : undefined
                      }
                      className="px-2.5 py-1 min-h-7 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        color: 'var(--text-primary)',
                        border: '1px solid var(--border)',
                      }}
                    >
                      <Sigma className="w-3 h-3" />
                      <span>
                        {notationSyncing
                          ? bi('同步中…', 'Syncing…')
                          : symSyncedCount > 0
                            ? bi(`同步到符号速查（已同步 ${symSyncedCount}/${symTotal}）`, `Sync to glossary (${symSyncedCount}/${symTotal})`)
                            : bi('同步到符号速查', 'Sync to glossary')}
                      </span>
                    </button>
                  </div>

                  {notationError && (
                    <p className="text-[11px] m-0" style={{ color: 'var(--accent)' }}>
                      {notationError}
                    </p>
                  )}
                  {symbolSaveError && (
                    <p className="text-[11px] m-0" style={{ color: 'var(--accent)' }}>
                      {symbolSaveError}
                    </p>
                  )}
                </>
              ) : null}
            </div>
          )}

          {(submittedQuestion || loading || output || errorMsg) && (
            <div
              className="pt-2 space-y-1.5 max-h-[210px] overflow-y-auto"
              style={{ borderTop: '1px solid var(--border-soft)' }}
            >
              <div
                className="flex items-center justify-between gap-2 text-[11px]"
                style={{ color: 'var(--text-muted)' }}
              >
                <span className="font-medium truncate" style={{ color: 'var(--accent)' }}>
                  {submittedQuestion || bi('AI 追问解答', 'AI Answer')}
                </span>
                <span className="font-mono-code shrink-0">{explainModelLabel}</span>
              </div>
              {errorMsg ? (
                <p className="text-xs leading-relaxed" style={{ color: 'var(--accent)' }}>
                  {errorMsg}
                </p>
              ) : output ? (
                <div
                  className="text-[13px] leading-[1.68] font-editorial"
                  style={{ color: 'var(--text-primary)' }}
                >
                  <MathText text={output} compactBlocks streaming={streaming} />
                </div>
              ) : (
                <p
                  className="text-[13px] leading-[1.68] font-editorial m-0"
                  style={{ color: 'var(--text-primary)' }}
                >
                  {loading ? bi('正在流式生成中…', 'Streaming response…') : ''}
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {(mode === 'translate' || mode === 'explain') && (
        <div className="selection-panel animate-bubble p-3.5 rounded-xl space-y-2">
          <div className="flex items-center justify-between gap-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            <span className="font-medium shrink-0" style={{ color: 'var(--accent)' }}>
              {mode === 'translate' ? bi('划句即时中文翻译', 'Instant Translation') : bi('结合全文上下文解释', 'Contextual Explanation')}
            </span>
            {mode === 'translate' && cacheHit && <span data-translate-cache-badge="true" className="shrink-0">{bi('本地缓存', 'Cached')}</span>}
            <span className="font-mono-code truncate">{mode === 'translate' ? translateMeta?.model || translateModelLabel : explainModelLabel}</span>
          </div>
          <div ref={conversation} className="max-h-[210px] overflow-y-auto space-y-2 text-[13px] leading-[1.68] font-editorial break-words"
            style={{ color: 'var(--text-primary)' }}>
            {mode === 'translate' && translationSource !== selection.text && (
              <details className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                <summary className="cursor-pointer">{translationSource === selection.nextColumn
                  ? bi('已接读下一栏', 'Continued in next column')
                  : bi('已补齐原句', 'Full sentence used')}</summary>
                {translationSource}
              </details>
            )}
            {errorMsg ? <div role="alert">{errorMsg}</div> : output
              ? <MathText text={output} compactBlocks streaming={streaming} />
              : loading && bi('正在流式生成中…', 'Streaming response…')}
            {mode === 'translate' && [...turns, ...(pending ? [pending] : [])].map((turn, index) => (
              <div key={index} className="space-y-1">
                <div className="font-medium font-ui text-xs" style={{ color: 'var(--accent)' }}>{turn.question}</div>
                {turn.answer ? <MathText text={turn.answer} compactBlocks streaming={turn === pending} /> : '…'}
              </div>
            ))}
          </div>
          {mode === 'translate' && output.trim() && !streaming && !errorMsg && (
            <>
              <div className="flex items-center gap-3 text-[11px]" style={{ color: 'var(--accent)' }}>
                <button type="button" className="cursor-pointer flex items-center gap-1" onClick={() => {
                  setFollowOpen(true)
                  requestAnimationFrame(() => followInput.current?.focus())
                }}>
                  <MessageSquareText className="w-3 h-3" />{bi('追问', 'Ask')}
                </button>
                {savedNote ? (
                  <button data-translate-note-view="true" className="cursor-pointer" onClick={() => onViewNote?.(savedNote)}>
                    {bi('已保存 · 查看', 'Saved · View')}
                  </button>
                ) : (
                  <button data-translate-note-save="true" className="cursor-pointer flex items-center gap-1 disabled:opacity-50"
                    disabled={noteSavingBusy || !!pending} onClick={() => void handleSaveTranslationNote()}>
                    <Save className="w-3 h-3" />
                    {noteSavingBusy ? bi('保存中…', 'Saving…') : bi('保存到笔记', 'Save to notes')}
                  </button>
                )}
                <button data-translate-retranslate="true" disabled={!!pending || noteSavingBusy}
                  className="ml-auto cursor-pointer flex items-center gap-1 disabled:opacity-50"
                  style={{ color: 'var(--text-muted)' }} onClick={() => triggerAction('translate', true, translationSource)}>
                  <RefreshCw className="w-3 h-3" />{bi('重新翻译', 'Retranslate')}
                </button>
              </div>
              {followOpen && (
                <form className="flex items-center gap-1.5" onSubmit={e => { e.preventDefault(); askTranslation() }}>
                  <input ref={followInput} data-translation-followup="true" autoFocus className="flex-1 min-w-0 rounded-lg px-2 py-1.5 text-xs"
                    style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)' }}
                    value={questionDraft} maxLength={500} disabled={!!pending} onChange={e => setQuestionDraft(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault() }}
                    placeholder={bi('针对这段译文继续提问…', 'Ask about this translation…')} />
                  <button type="submit" aria-label={bi('发送追问', 'Send question')} disabled={!questionDraft.trim() || !!pending || noteSavingBusy}
                    className="p-1.5 cursor-pointer disabled:opacity-50" style={{ color: 'var(--accent)' }}>
                    {pending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                  </button>
                </form>
              )}
              {(noteSaveError || followError) && <div role="alert" className="text-xs">{noteSaveError || followError}</div>}
            </>
          )}
        </div>
      )}
    </div>
  )
}
