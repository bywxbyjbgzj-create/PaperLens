import { useEffect, useRef, useState } from 'react'
import { BookmarkPlus, Check, Eye, Loader2, Pin, RefreshCw, Sigma, Sparkles, X } from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import type { FormulaAnalyzeResult, FormulaNote, PaperNotation } from '../types'
import { MathText, extractPrimaryLatex } from './MathText'

export interface FormulaSnipState {
  id: string
  pageNum: number
  imageDataUrl?: string | null
  fallbackText?: string
  anchorRect: {
    left: number
    top: number
    bottom: number
    right: number
  }
  loading: boolean
  streaming?: boolean
  output: string
  error?: string | null
}

interface FormulaSnipPopoverProps {
  paperId: string
  snip: FormulaSnipState | null
  pinned: boolean
  visionModelLabel: string
  existingNotations?: PaperNotation[]
  onTogglePin: () => void
  onClose: () => void
  onFormulaNoteSaved?: (note: FormulaNote) => void
  onViewFormulaNote?: (note: FormulaNote) => void
  onNotationCreated?: (notation: PaperNotation) => void
}

function quickHash(input: string): string {
  let h = 2166136261
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0).toString(36)
}

function stripSymbolDelimiters(raw: string): string {
  return raw.trim().replace(/^\$+/, '').replace(/\$+$/, '').trim()
}

function notationKey(symbol: string, definition: string): string {
  return `${stripSymbolDelimiters(symbol)}||${definition.trim()}`
}

type FormulaSymbolPayload = { symbol: string; definition: string; sourceSentence?: string }

interface FormulaSaveDraft {
  latex: string
  explanation: string
  modelUsed: string
  symbols: FormulaSymbolPayload[]
}

function resolveSymbolDefinition(s: { definition?: string; meaning?: string }): string {
  return (s.definition ?? s.meaning ?? '').trim()
}

function toSymbolPayload(s: {
  symbol: string
  meaning?: string
  definition?: string
  sourceSentence?: string
}): FormulaSymbolPayload {
  const symbol = stripSymbolDelimiters(s.symbol || '')
  const definition = resolveSymbolDefinition(s)
  const sourceSentence = (s.sourceSentence ?? '').trim()
  return { symbol, definition, ...(sourceSentence ? { sourceSentence } : {}) }
}

function extractImageBase64(dataUrl?: string | null): string | undefined {
  if (!dataUrl) return undefined
  const trimmed = dataUrl.trim()
  if (!trimmed) return undefined
  const raw = trimmed.startsWith('data:') && trimmed.includes(',')
    ? trimmed.slice(trimmed.indexOf(',') + 1)
    : trimmed
  const cleaned = raw.replace(/\s+/g, '')
  return cleaned || undefined
}

export function FormulaSnipPopover({
  paperId,
  snip,
  pinned,
  visionModelLabel,
  existingNotations,
  onTogglePin,
  onClose,
  onFormulaNoteSaved,
  onViewFormulaNote,
  onNotationCreated,
}: FormulaSnipPopoverProps) {
  const { bi } = useI18n()
  const [savedNote, setSavedNote] = useState<FormulaNote | null>(null)
  const [savedSignature, setSavedSignature] = useState<string | null>(null)
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  const [symbolBusy, setSymbolBusy] = useState(false)
  const [symbolError, setSymbolError] = useState<string | null>(null)
  const [symbolResult, setSymbolResult] = useState<FormulaAnalyzeResult | null>(null)
  const [picked, setPicked] = useState<Record<number, boolean>>({})
  const [syncingNotation, setSyncingNotation] = useState(false)
  const [syncedKeys, setSyncedKeys] = useState<Record<string, boolean>>({})
  const [notationError, setNotationError] = useState<string | null>(null)
  // seqRef：当前 snip 的代次，切 snip 时递增，旧 snip 的保存/同步/解释响应一律丢弃。
  const seqRef = useRef(0)
  // explainSeqRef：符号解释请求代次，重复解释时只采纳最后一次结果。
  const explainSeqRef = useRef(0)

  useEffect(() => {
    seqRef.current += 1
    explainSeqRef.current += 1
    setSavedNote(null)
    setSavedSignature(null)
    setSaveBusy(false)
    setSaveError(null)
    setSymbolBusy(false)
    setSymbolError(null)
    setSymbolResult(null)
    setPicked({})
    setSyncingNotation(false)
    setSyncedKeys({})
    setNotationError(null)
  }, [snip?.id, paperId])

  if (!snip) return null

  const cardWidth = 430
  let left = snip.anchorRect.left
  if (left + cardWidth > window.innerWidth - 16) {
    left = window.innerWidth - cardWidth - 16
  }
  if (left < 16) left = 16

  let top = snip.anchorRect.bottom + 10
  if (top + 360 > window.innerHeight - 16) {
    top = Math.max(64, snip.anchorRect.top - 370)
  }

  const busyOutput = snip.loading || Boolean(snip.streaming)
  const hasOutput = Boolean(snip.output && snip.output.trim())
  const symbolSourceText = (
    snip.fallbackText?.trim() ||
    extractPrimaryLatex(snip.output) ||
    snip.output ||
    ''
  ).trim()

  const symbolParseFailed = Boolean(symbolResult?.parseFailed)
  const cleanSymbols: FormulaSymbolPayload[] = (
    symbolResult && !symbolParseFailed ? symbolResult.symbols ?? [] : []
  )
    .map(toSymbolPayload)
    .filter((s) => Boolean(s.symbol))

  // 保存回执与「当前将要保存的内容」逐字段比较：任何一项（含符号）变化后都不再显示「已保存」。
  const currentDraft: FormulaSaveDraft = {
    latex: (symbolResult?.latex?.trim() || extractPrimaryLatex(snip.output) || '').trim(),
    explanation: (symbolResult?.explanation?.trim() || snip.output || '').trim(),
    modelUsed: symbolResult?.modelUsed || visionModelLabel,
    symbols: cleanSymbols,
  }
  const currentSignature = JSON.stringify(currentDraft)
  const savedIsCurrent =
    Boolean(savedNote) && savedSignature !== null && savedSignature === currentSignature

  const isInExistingNotations = (symbol: string, definition: string): boolean => {
    if (!existingNotations || existingNotations.length === 0) return false
    const targetKey = notationKey(symbol, definition)
    return existingNotations.some(
      (n) => notationKey(n.symbol, n.definition || '') === targetKey,
    )
  }

  const isItemDone = (index: number): boolean => {
    const s = cleanSymbols[index]
    if (!s) return false
    return (
      Boolean(syncedKeys[notationKey(s.symbol, s.definition)]) ||
      isInExistingNotations(s.symbol, s.definition)
    )
  }

  const pendingIndices = cleanSymbols
    .map((_, i) => i)
    .filter((i) => picked[i] && !isItemDone(i))

  const handleExplainSymbols = async () => {
    if (!snip || symbolBusy) return
    if (!symbolSourceText) {
      setSymbolError(bi('当前片段没有可解析的公式文本，请重试框选。', 'No equation text available to explain.'))
      return
    }
    const seq = seqRef.current
    const explainSeq = ++explainSeqRef.current
    const isCurrent = () => seq === seqRef.current && explainSeq === explainSeqRef.current
    setSymbolBusy(true)
    setSymbolError(null)
    setNotationError(null)
    setSyncingNotation(false)
    try {
      const imageBase64 = extractImageBase64(snip.imageDataUrl)
      const res = await api.explainFormulaSymbols({
        paperId,
        pageNum: snip.pageNum,
        ...(imageBase64 ? { imageBase64 } : {}),
        latex: extractPrimaryLatex(snip.output),
        fallbackText: symbolSourceText,
      })
      if (!isCurrent()) return
      setSymbolResult(res)
      const init: Record<number, boolean> = {}
      ;(res.symbols || []).forEach((_, i) => {
        init[i] = true
      })
      setPicked(init)
      setSyncedKeys({})
    } catch (err) {
      if (!isCurrent()) return
      setSymbolResult(null)
      setSymbolError(err instanceof Error ? err.message : bi('符号解释失败，请重试', 'Failed to explain symbols'))
    } finally {
      if (isCurrent()) setSymbolBusy(false)
    }
  }

  const handleSyncNotations = async () => {
    if (!snip || !symbolResult || symbolParseFailed || syncingNotation || symbolBusy) return
    const seq = seqRef.current
    const explainSeq = explainSeqRef.current
    const isCurrent = () => seq === seqRef.current && explainSeq === explainSeqRef.current
    const done = new Set(Object.keys(syncedKeys))
    const seen = new Set<string>()
    const targets: number[] = []
    for (const i of pendingIndices) {
      const s = cleanSymbols[i]
      if (!s || !s.symbol) continue
      const key = notationKey(s.symbol, s.definition)
      if (done.has(key) || seen.has(key)) continue
      seen.add(key)
      targets.push(i)
    }
    if (targets.length === 0) return
    setSyncingNotation(true)
    setNotationError(null)
    let ok = 0
    let failed = 0
    let lastError: string | null = null
    try {
      for (const i of targets) {
        if (!isCurrent()) return
        const s = cleanSymbols[i]
        if (!s) continue
        const key = notationKey(s.symbol, s.definition)
        try {
          const created = await api.createPaperNotation(paperId, {
            symbol: s.symbol,
            definition: s.definition || s.symbol,
            pageNum: snip.pageNum,
            sourceSentence: s.sourceSentence
              ? s.sourceSentence.slice(0, 320)
              : symbolSourceText.slice(0, 320),
          })
          if (!isCurrent()) return
          done.add(key)
          ok += 1
          setSyncedKeys((prev) => ({ ...prev, [key]: true }))
          if (created?.id) onNotationCreated?.(created)
        } catch (err) {
          if (!isCurrent()) return
          failed += 1
          lastError = err instanceof Error ? err.message : String(err)
        }
      }
      if (!isCurrent()) return
      if (failed > 0) {
        setNotationError(
          bi(
            `已同步 ${ok} 个，${failed} 个失败${lastError ? `：${lastError}` : ''}`,
            `Synced ${ok}, ${failed} failed${lastError ? `: ${lastError}` : ''}`,
          ),
        )
      }
    } finally {
      // 切 snip 时重置 effect 已清理；重新解释符号时 handleExplainSymbols 已清理。
      if (isCurrent()) setSyncingNotation(false)
    }
  }

  const handleSaveNote = async () => {
    if (!snip || saveBusy) return
    const seq = seqRef.current
    // 以发起保存时的快照为准；保存期间即使重新解释符号，回执也只对应这份快照。
    const draft: FormulaSaveDraft = {
      latex: currentDraft.latex,
      explanation: currentDraft.explanation,
      modelUsed: currentDraft.modelUsed,
      symbols: currentDraft.symbols.map((s) => ({ ...s })),
    }
    const signature = JSON.stringify(draft)
    if (!draft.latex && !draft.explanation) {
      setSaveError(bi('暂无可保存的讲解内容。', 'Nothing to save yet.'))
      return
    }
    setSaveBusy(true)
    setSaveError(null)
    try {
      const saved = await api.createFormulaNote(paperId, {
        pageNum: snip.pageNum,
        imageDataUrl: snip.imageDataUrl ?? null,
        latex: draft.latex,
        explanation: draft.explanation,
        modelUsed: draft.modelUsed,
        symbols: draft.symbols,
        sourceKey: `vision:${snip.pageNum}:${quickHash(snip.fallbackText || snip.output.slice(0, 400))}`,
        anchor: {
          source: 'formula-snip',
          quote: (snip.fallbackText || snip.output).slice(0, 500),
          pageNum: snip.pageNum,
        },
        force: true,
      })
      if (seq !== seqRef.current) return
      setSavedNote(saved)
      setSavedSignature(signature)
      onFormulaNoteSaved?.(saved)
    } catch (err) {
      if (seq !== seqRef.current) return
      setSaveError(err instanceof Error ? err.message : bi('保存公式笔记失败', 'Failed to save formula note'))
    } finally {
      if (seq === seqRef.current) setSaveBusy(false)
    }
  }

  return (
    <div
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      data-formula-snip-popover
      className="animate-bubble fixed z-50 rounded-2xl flex flex-col overflow-hidden"
      style={{
        left,
        top,
        width: cardWidth,
        maxHeight: 'min(560px, calc(100vh - 88px))',
        backgroundColor: 'var(--bg-elevated)',
        border: `1px solid ${pinned ? 'var(--accent-border)' : 'var(--border)'}`,
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      {/* Header */}
      <div
        className="px-3.5 py-2.5 flex items-center justify-between gap-2 shrink-0"
        style={{ borderBottom: '1px solid var(--border-soft)' }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <span className="text-xs font-semibold truncate">
            {bi('解释符号', 'Explain Symbols')}
          </span>
          <span className="text-[10.5px] font-mono-code truncate" style={{ color: 'var(--text-muted)' }}>
            · {symbolResult?.modelUsed || visionModelLabel}
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={onTogglePin}
            data-formula-snip-pin
            aria-label={pinned ? bi('取消钉住', 'Unpin popover') : bi('钉住浮窗', 'Pin popover')}
            title={pinned ? bi('取消钉住', 'Unpin popover') : bi('钉住浮窗', 'Pin popover')}
            className="p-1 h-7 w-7 min-h-7 min-w-7 inline-flex items-center justify-center rounded-md cursor-pointer"
            style={{
              backgroundColor: pinned ? 'var(--bg-canvas)' : 'transparent',
              color: pinned ? 'var(--accent)' : 'var(--text-muted)',
            }}
          >
            <Pin className="w-3.5 h-3.5" />
          </button>

          <button
            type="button"
            onClick={onClose}
            data-formula-snip-close
            aria-label={bi('关闭', 'Close')}
            title={bi('关闭', 'Close')}
            className="p-1 h-7 w-7 min-h-7 min-w-7 inline-flex items-center justify-center rounded-md cursor-pointer hover:opacity-75"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="p-3.5 overflow-y-auto space-y-3">
        {snip.imageDataUrl && (
          <div
            className="p-2 rounded-xl flex justify-center overflow-hidden"
            style={{
              backgroundColor: 'var(--bg-paper)',
              border: '1px solid var(--border-soft)',
            }}
          >
            <img
              src={snip.imageDataUrl}
              alt={bi('公式截图', 'Equation snapshot')}
              className="max-h-24 object-contain pdf-canvas-adaptive"
            />
          </div>
        )}

        {snip.error ? (
          <div
            className="p-3 rounded-xl text-xs leading-relaxed space-y-1.5"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            <div className="font-semibold">{bi('识图调用失败', 'Vision Request Failed')}</div>
            <p className="m-0">{snip.error}</p>
          </div>
        ) : hasOutput ? (
          <MathText
            text={snip.output}
            compactBlocks
            streaming={Boolean(snip.streaming)}
            className="text-[12.5px] leading-[1.68] font-editorial"
          />
        ) : (
          <div className="py-6 flex items-center justify-center gap-2 text-xs" style={{ color: 'var(--text-muted)' }}>
            <Loader2 className="w-4 h-4 animate-spin" style={{ color: 'var(--accent)' }} />
            <span>{bi('正在识别公式并生成简要讲解…', 'Recognizing equation & summarizing…')}</span>
          </div>
        )}

        {/* 按需深入：拆解符号 */}
        {!busyOutput && hasOutput && (
          <div className="space-y-2">
            <div
              className="pt-2 flex items-center justify-between gap-2 flex-wrap text-[11px]"
              style={{ borderTop: '1px solid var(--border-soft)', color: 'var(--text-muted)' }}
            >
              <span>
                P. {snip.pageNum} · {bi('悬停公式块可复制 LaTeX', 'Hover equation to copy LaTeX')}
              </span>
              <button
                type="button"
                data-formula-symbols-btn
                onClick={() => void handleExplainSymbols()}
                disabled={symbolBusy}
                className="px-2 py-1 min-h-7 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-55 transition-colors"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)',
                }}
              >
                {symbolBusy ? <Loader2 className="w-3 h-3 animate-spin" /> : <Sigma className="w-3 h-3" />}
                <span>
                  {symbolBusy
                    ? bi('正在解释符号…', 'Explaining symbols…')
                    : symbolResult
                      ? bi('重新解释符号', 'Explain symbols again')
                      : bi('解释符号', 'Explain symbols')}
                </span>
              </button>
            </div>

            {symbolError && (
              <div
                className="p-2.5 rounded-xl text-[11.5px] leading-relaxed flex items-start justify-between gap-2"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                }}
              >
                <span>{symbolError}</span>
                <button
                  type="button"
                  onClick={() => void handleExplainSymbols()}
                  disabled={symbolBusy}
                  className="shrink-0 min-h-7 min-w-7 px-1.5 inline-flex items-center justify-center underline cursor-pointer disabled:opacity-55"
                >
                  {bi('重试', 'Retry')}
                </button>
              </div>
            )}

            {symbolResult && (
              <div
                data-formula-symbols-panel
                className="p-2.5 rounded-xl space-y-2"
                style={{
                  backgroundColor: 'var(--bg-paper)',
                  border: '1px solid var(--border-soft)',
                }}
              >
                {symbolResult.explanation && (
                  <MathText
                    text={symbolResult.explanation}
                    compactBlocks
                    className="text-[12px] leading-[1.65] font-editorial"
                  />
                )}

                {symbolParseFailed ? (
                  <div
                    data-formula-symbols-parse-failed="true"
                    className="p-2.5 rounded-lg text-[11.5px] leading-relaxed"
                    style={{
                      backgroundColor: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                    }}
                  >
                    {bi(
                      '符号未能结构化解析，以上为公式讲解文本（并非「没有符号」）。本次无法同步到「符号速查」；你可以只保存公式讲解，或重新解释符号。',
                      'Symbols could not be parsed into a structured list (this is not a "no symbols" result). Syncing to the glossary is unavailable; you can still save the explanation only, or try explaining symbols again.',
                    )}
                  </div>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-semibold" style={{ color: 'var(--text)' }}>
                        {bi('勾选要同步到「符号速查」的符号', 'Pick symbols to sync to the glossary')}
                      </span>
                      <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                        {bi(`共 ${cleanSymbols.length} 个`, `${cleanSymbols.length} total`)}
                      </span>
                    </div>

                    {cleanSymbols.length === 0 ? (
                      <div className="text-[11.5px]" style={{ color: 'var(--text-muted)' }}>
                        {bi('该片段没有可拆解的独立符号，可直接保存上方讲解。', 'No standalone symbols found in this snippet.')}
                      </div>
                    ) : (
                      <div className="space-y-1">
                        {cleanSymbols.map((s, i) => {
                          const done = isItemDone(i)
                          return (
                            <label
                              key={`${s.symbol}-${i}`}
                              data-notation-row={s.symbol}
                              className="flex items-start gap-2 px-1.5 py-1 min-h-7 rounded-lg text-[11.5px] leading-relaxed cursor-pointer"
                              style={{ color: 'var(--text)' }}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5 shrink-0"
                                checked={done ? true : Boolean(picked[i])}
                                disabled={done || syncingNotation || symbolBusy}
                                onChange={(e) => setPicked((prev) => ({ ...prev, [i]: e.target.checked }))}
                              />
                              <span className="min-w-0 flex-1">
                                <span className="font-mono-code font-semibold mr-1.5" style={{ color: 'var(--accent)' }}>
                                  {s.symbol}
                                </span>
                                <span style={{ color: 'var(--text-secondary)' }}>
                                  {s.definition || bi('（模型未给出释义）', '(no meaning provided)')}
                                </span>
                              </span>
                              {done && (
                                <span
                                  className="shrink-0 text-[10px] px-1.5 py-0.5 rounded-full flex items-center gap-0.5"
                                  style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
                                >
                                  <Check className="w-2.5 h-2.5" />
                                  {bi('已同步', 'Synced')}
                                </span>
                              )}
                            </label>
                          )
                        })}
                      </div>
                    )}
                  </>
                )}

                {notationError && (
                  <div className="text-[11px]" style={{ color: 'var(--accent)' }}>
                    {notationError}
                  </div>
                )}

                {(symbolParseFailed || cleanSymbols.length > 0) && (
                  <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                    <button
                      type="button"
                      data-formula-notation-sync-btn
                      onClick={() => void handleSyncNotations()}
                      disabled={symbolParseFailed || symbolBusy || syncingNotation || pendingIndices.length === 0}
                      title={
                        symbolParseFailed
                          ? bi('符号未能结构化解析，无法同步到符号速查', 'Symbols could not be parsed; syncing to the glossary is unavailable')
                          : undefined
                      }
                      className="px-2 py-1 min-h-7 rounded-lg text-[11px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                      style={{
                        backgroundColor: 'var(--accent)',
                        color: 'var(--accent-contrast, #fff)',
                      }}
                    >
                      {syncingNotation ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <RefreshCw className="w-3 h-3" />
                      )}
                      <span>
                        {symbolParseFailed
                          ? bi('同步到符号速查（解析失败，已禁用）', 'Sync to glossary (parse failed, disabled)')
                          : pendingIndices.length === 0
                            ? bi('已全部在符号速查中', 'All in glossary')
                            : syncingNotation
                              ? bi('正在同步…', 'Syncing…')
                              : bi(`同步到符号速查（${pendingIndices.length}）`, `Sync to glossary (${pendingIndices.length})`)}
                      </span>
                    </button>
                    <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                      {symbolParseFailed
                        ? bi('本次讲解仍可保存到公式/图表', 'The explanation can still be saved to Formulas/Figures')
                        : bi('写入为本篇手动符号项', 'Saved as manual glossary entries')}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Footer：唯一的保存入口 */}
      {!busyOutput && hasOutput && (
        <div
          className="px-3.5 py-2.5 flex items-center justify-between gap-2 shrink-0 flex-wrap"
          style={{ borderTop: '1px solid var(--border-soft)', backgroundColor: 'var(--bg-elevated)' }}
        >
          {savedIsCurrent && savedNote ? (
            <button
              type="button"
              data-formula-note-view
              onClick={() => onViewFormulaNote?.(savedNote)}
              className="text-[11.5px] min-h-7 px-1 flex items-center gap-1 cursor-pointer hover:underline"
              style={{ color: 'var(--accent)' }}
            >
              <Check className="w-3.5 h-3.5" />
              <span>{bi('已保存到公式/图表 · 查看', 'Saved · View')}</span>
              <Eye className="w-3 h-3" />
            </button>
          ) : (
            <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {bi('可随时保存到右侧「公式/图表」', 'Save to Formulas/Figures anytime')}
            </span>
          )}

          <div className="flex items-center gap-2">
            {saveError && (
              <span className="text-[11px]" style={{ color: 'var(--accent)' }}>
                {saveError}
              </span>
            )}
            {!savedIsCurrent && (
              <button
                type="button"
                data-formula-note-save
                onClick={() => void handleSaveNote()}
                disabled={saveBusy}
                className="px-2.5 py-1.5 min-h-7 rounded-lg text-[11.5px] font-medium flex items-center gap-1 cursor-pointer disabled:opacity-55 transition-colors"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  border: '1px solid var(--accent-border)',
                }}
              >
                {saveBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <BookmarkPlus className="w-3.5 h-3.5" />}
                <span>
                  {saveBusy
                    ? bi('保存中…', 'Saving…')
                    : savedNote
                      ? bi('更新公式/图表', 'Update formula/figure')
                      : bi('存到公式/图表', 'Save formula/figure')}
                </span>
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
