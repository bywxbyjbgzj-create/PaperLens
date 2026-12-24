import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import {
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  EyeOff,
  Loader2,
  Pin,
  Send,
  Sparkles,
  X,
} from 'lucide-react'
import { api, consumeSseStream } from '../api/client'
import { useI18n } from '../i18n'
import type { ActiveTermHover, NoteTurn, StoredNote, TermOrigin } from '../types'
import {
  clearTermCardDraft,
  createEmptyTermCardDraft,
  loadTermCardDraft,
  saveTermCardDraft,
  termCardDraftKey,
  type TermCardDraftSnapshot,
} from '../utils/termCardDraftStore'
import { MathText } from './MathText'

interface TermBubbleCardProps {
  paperId: string
  hover: ActiveTermHover | null
  pinned: boolean
  onTogglePin: () => void
  onClose: () => void
  onMouseEnter: () => void
  onMouseLeave: () => void
  onSaveToGlossary: (hover: ActiveTermHover) => void
  onIgnoreTerm?: (termId: string) => void
  isSavedInL1: boolean
  l3ModelLabel: string
  /** 术语讲解/追问结果落库后通知父组件刷新笔记列表 */
  onNoteSaved?: (note: StoredNote) => void
  /** 在右侧「笔记」页签中定位某条已保存的笔记 */
  onViewNote?: (note: StoredNote) => void
}

const ORIGIN_META: Record<TermOrigin, { labelZh: string; labelEn: string; bg: string; fg: string }> = {
  l1: { labelZh: 'L1 本地', labelEn: 'L1 Local', bg: 'var(--badge-l1-bg)', fg: 'var(--badge-l1-fg)' },
  l2: { labelZh: 'L2 百科', labelEn: 'L2 Wiki', bg: 'var(--badge-l2-bg)', fg: 'var(--badge-l2-fg)' },
  l3: { labelZh: 'L3 语境', labelEn: 'L3 Context', bg: 'var(--badge-l3-bg)', fg: 'var(--badge-l3-fg)' },
}

export function TermBubbleCard({
  paperId,
  hover,
  pinned,
  onTogglePin,
  onClose,
  onMouseEnter,
  onMouseLeave,
  onSaveToGlossary,
  onIgnoreTerm,
  isSavedInL1,
  l3ModelLabel,
  onNoteSaved,
  onViewNote,
}: TermBubbleCardProps) {
  const { bi } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [selectedSenseIdx, setSelectedSenseIdx] = useState(0)
  const [turns, setTurns] = useState<NoteTurn[]>([])
  const [draft, setDraft] = useState('')
  const [aiError, setAiError] = useState<string | null>(null)
  const [aiLoading, setAiLoading] = useState(false)
  const [autoNote, setAutoNote] = useState<StoredNote | null>(null)
  const [savedNote, setSavedNote] = useState<StoredNote | null>(null)
  const [savedDirty, setSavedDirty] = useState(false)
  const [saveBusy, setSaveBusy] = useState(false)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [favLocal, setFavLocal] = useState<boolean | null>(null)
  const [masteredLocal, setMasteredLocal] = useState<boolean | null>(null)
  const [copiedLabel, setCopiedLabel] = useState(false)
  const abortRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef(0)
  const pinnedRef = useRef(pinned)
  pinnedRef.current = pinned
  /** 当前卡片对应的会话草稿 key（论文 + 原文位置）；null 表示卡片当前没显示 */
  const draftKeyRef = useRef<string | null>(null)
  /** 与各 state 同步的最新草稿快照，持久化时以此为准，避免闭包里拿到旧值 */
  const draftSnapshotRef = useRef<TermCardDraftSnapshot>(createEmptyTermCardDraft())

  /** 把变更写入内存草稿（关闭卡片再打开可继续；刷新页面即清空） */
  const persistDraft = (patch: Partial<TermCardDraftSnapshot>) => {
    const key = draftKeyRef.current
    if (!key) return
    const next = { ...draftSnapshotRef.current, ...patch }
    draftSnapshotRef.current = next
    saveTermCardDraft(key, next)
  }

  const draftKey = hover ? termCardDraftKey(paperId, hover) : null

  useEffect(() => {
    requestSeqRef.current += 1
    abortRef.current?.abort()
    setAiError(null)
    setAiLoading(false)
    setSaveBusy(false)
    setSaveError(null)
    if (!draftKey) {
      // 卡片关闭：只清空内存状态，已写入的会话草稿保留，重新打开同一位置时恢复。
      draftKeyRef.current = null
      draftSnapshotRef.current = createEmptyTermCardDraft()
      setExpanded(false)
      setTurns([])
      setDraft('')
      setAutoNote(null)
      setSavedNote(null)
      setSavedDirty(false)
      return
    }
    const restored = loadTermCardDraft(draftKey) ?? createEmptyTermCardDraft()
    draftKeyRef.current = draftKey
    draftSnapshotRef.current = restored
    setSelectedSenseIdx(0)
    setExpanded(restored.expanded)
    setTurns(restored.turns)
    setDraft(restored.draft)
    setAutoNote(restored.autoNote)
    setSavedNote(restored.savedNote)
    setSavedDirty(restored.savedDirty)
    setFavLocal(null)
    setMasteredLocal(null)
    setCopiedLabel(false)
  }, [draftKey])

  useEffect(() => {
    return () => abortRef.current?.abort()
  }, [])

  if (!hover) return null

  const senses = hover.senses && hover.senses.length > 0 ? hover.senses : [hover.term]
  const term = senses[selectedSenseIdx] ?? hover.term
  const { contextNote, anchorRect } = hover
  const badge = ORIGIN_META[term.origin]

  const cardWidth = expanded ? 344 : 268
  const gap = 6
  const compactEstHeight = 140

  let left = anchorRect.left
  if (left + cardWidth > window.innerWidth - 16) {
    left = window.innerWidth - cardWidth - 16
  }
  if (left < 16) left = 16

  const placeAbove =
    anchorRect.bottom + gap + compactEstHeight > window.innerHeight - 16 && anchorRect.top > 200
  const top = Math.max(56, anchorRect.bottom + gap)
  const bottom = Math.max(16, window.innerHeight - anchorRect.top + gap)
  const detailMaxHeight = placeAbove
    ? Math.max(120, Math.min(320, anchorRect.top - 185))
    : Math.max(120, Math.min(320, window.innerHeight - top - 125))

  const quickPrompts = [
    bi('在本文中的具体作用？', 'Role in this paper?'),
    bi('举个直观例子', 'A concrete example'),
    bi('和相近概念的区别？', 'Vs. similar concepts'),
  ]

  /** 发起一轮「继续解释 / 追问」。首次无问题时后端生成结合语境的深入讲解。 */
  const ask = (rawQuestion?: string) => {
    const question = (rawQuestion ?? '').trim()
    if (aiLoading) return
    if (!question && turns.length > 0) return
    // 追问时自动钉住卡片，避免鼠标移开导致对话丢失（已钉住时不要反向取消）。
    if (!pinnedRef.current) onTogglePin()

    abortRef.current?.abort()
    const ctrl = new AbortController()
    abortRef.current = ctrl
    const seq = ++requestSeqRef.current

    setExpanded(true)
    setAiLoading(true)
    setAiError(null)
    const prevTurns = draftSnapshotRef.current.turns
    const history = prevTurns
      .filter((t) => t.content.trim())
      .map((t) => ({ role: t.role, content: t.content }))
    const nextTurns: NoteTurn[] = [
      ...prevTurns,
      ...(question ? [{ role: 'user' as const, content: question }] : []),
      { role: 'assistant' as const, content: '' },
    ]
    setTurns(nextTurns)
    persistDraft({ turns: nextTurns, expanded: true, streaming: true })

    void consumeSseStream(
      '/api/ai/term-followup',
      {
        termEn: term.termEn,
        termZh: term.termZh,
        paperId,
        contextNote: contextNote ?? null,
        question: question || null,
        history,
        pageNum: hover.pageNum ?? null,
        anchor: {
          termEn: term.termEn,
          termZh: term.termZh,
          source: 'term-card',
          contextNote: contextNote ?? '',
          quote: hover.surfaceText ?? '',
          ...(hover.pageNum ? { pageNum: hover.pageNum } : {}),
        },
      },
      (delta) => {
        if (seq !== requestSeqRef.current) return
        setAiLoading(false)
        const cur = draftSnapshotRef.current.turns
        if (!cur.length) return
        const last = cur[cur.length - 1]
        if (last.role !== 'assistant') return
        const nextTurns = cur.slice()
        nextTurns[nextTurns.length - 1] = { ...last, content: last.content + delta }
        setTurns(nextTurns)
        persistDraft({ turns: nextTurns })
      },
      () => {
        if (seq !== requestSeqRef.current) return
        setAiLoading(false)
        setSavedDirty(true)
        persistDraft({ streaming: false, savedDirty: true })
      },
      (err) => {
        if (seq !== requestSeqRef.current) return
        setAiLoading(false)
        setAiError(err)
        const cur = draftSnapshotRef.current.turns
        const nextTurns = cur.slice()
        const last = nextTurns[nextTurns.length - 1]
        if (last && last.role === 'assistant' && !last.content) nextTurns.pop()
        setTurns(nextTurns)
        persistDraft({ turns: nextTurns, streaming: false })
      },
      ctrl.signal,
      (evt) => {
        if (seq !== requestSeqRef.current) return
        const note = evt.note as StoredNote | undefined
        if (note && note.id) {
          setAutoNote(note)
          onNoteSaved?.(note)
          // 后端在整段回答生成完毕后才会发出 note 事件：此时回答已是完整内容。
          persistDraft({ autoNote: note, streaming: false })
        }
      },
    )
  }

  const handleDraftKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || e.shiftKey) return
    if (e.nativeEvent.isComposing) return
    e.preventDefault()
    const q = draft.trim()
    if (!q || aiLoading) return
    setDraft('')
    persistDraft({ draft: '' })
    ask(q)
  }

  /** 手动把术语卡片（释义 + 本文语境 + 全部问答）保存为统一笔记；后续再改动时变为「更新笔记」。 */
  const handleSaveToNotes = async () => {
    if (saveBusy) return
    setSaveBusy(true)
    setSaveError(null)
    try {
      const transcript = turns
        .filter((t) => t.content.trim())
        .map((t) => (t.role === 'user' ? `**问：** ${t.content}` : `**答：** ${t.content}`))
        .join('\n\n')
      const parts: string[] = []
      const heading = [term.termEn, term.termZh].filter(Boolean).join(' · ')
      if (heading) parts.push(`**${heading}**`)
      if (term.briefDef) parts.push(term.briefDef)
      if (term.detailDef) parts.push(`**详细释义：** ${term.detailDef}`)
      if (contextNote) parts.push(`**本文语境：** ${contextNote}`)
      if (transcript) parts.push(`**继续解释记录：**\n\n${transcript}`)
      const content = parts.join('\n\n').trim()
      if (!content) {
        setSaveError(bi('暂无可保存的内容', 'Nothing to save yet'))
        return
      }
      const sourceLabel = heading || hover.surfaceText
      const anchor: Record<string, unknown> = {
        termEn: term.termEn,
        termZh: term.termZh,
        source: 'term-card',
        contextNote: contextNote ?? '',
        quote: hover.surfaceText ?? '',
        ...(hover.pageNum ? { pageNum: hover.pageNum } : {}),
      }
      const saved = savedNote
        ? await api.updatePaperNote(paperId, savedNote.id, { content, anchor, sourceLabel })
        : await api.createPaperNote(paperId, {
            kind: 'term',
            sourceKey: `term-card:${(term.termEn || term.termZh || 'term').toLowerCase()}`,
            sourceLabel,
            anchor,
            question: '',
            content,
            modelUsed: '',
            force: true,
          })
      setSavedNote(saved)
      setSavedDirty(false)
      persistDraft({ savedNote: saved, savedDirty: false })
      onNoteSaved?.(saved)
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : bi('保存笔记失败', 'Failed to save note'))
    } finally {
      setSaveBusy(false)
    }
  }

  return (
    <div
      data-term-bubble="true"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={(e) => e.stopPropagation()}
      className="animate-bubble fixed z-50 rounded-xl transition-[width] duration-150"
      style={{
        left,
        ...(placeAbove ? { bottom } : { top }),
        width: cardWidth,
        backgroundColor: 'var(--bg-elevated)',
        border: `1px solid ${pinned ? 'var(--accent-border)' : 'var(--border)'}`,
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      <div
        aria-hidden="true"
        className={`absolute left-0 right-0 h-3 ${placeAbove ? '-bottom-3' : '-top-3'}`}
      />
      {/* Compact Primary View */}
      <div className="px-3 py-2.5 space-y-1.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 leading-tight">
            <div className="flex items-baseline gap-1.5 flex-wrap">
              <span className="text-[13px] font-semibold tracking-tight">{term.termEn}</span>
              <span className="text-xs font-medium" style={{ color: 'var(--accent)' }}>
                {term.hasTranslation === false ? bi('暂无译名', 'No translation') : term.termZh}
              </span>
              {term.entryLevel === 'basic' && (
                <span className="px-1 py-0.5 rounded text-[9.5px] leading-none" style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-muted)' }}>
                  {bi('基础双语', 'Basic')}
                </span>
              )}
              {term.hasPersonalOverride && (
                <span
                  className="px-1 py-0.5 rounded text-[9.5px] leading-none"
                  style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-muted)' }}
                >
                  {bi('已编辑', 'Edited')}
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <span
              className="px-1.5 py-0.5 text-[10px] font-medium rounded-full leading-none"
              style={{ backgroundColor: badge.bg, color: badge.fg }}
            >
              {bi(badge.labelZh, badge.labelEn)}
            </span>
            {pinned && (
              <button
                onClick={onClose}
                className="p-0.5 rounded hover:opacity-70 cursor-pointer"
                style={{ color: 'var(--text-muted)' }}
                title={bi('关闭卡片', 'Close card')}
                aria-label={bi('关闭卡片', 'Close card')}
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        </div>

        {senses.length > 1 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {senses.map((s, idx) => {
              const active = idx === selectedSenseIdx
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSelectedSenseIdx(idx)}
                  className="px-1.5 py-0.5 rounded text-[10.5px] cursor-pointer transition-colors"
                  style={{
                    backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                    border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border-soft)'}`,
                    color: active ? 'var(--accent)' : 'var(--text-secondary)',
                  }}
                >
                  {s.domain} · {s.termZh}
                </button>
              )
            })}
          </div>
        )}

        <div
          className={`text-[12.5px] leading-[1.58] font-editorial ${expanded ? '' : 'line-clamp-2'}`}
          style={{ color: term.briefDef ? 'var(--text-primary)' : 'var(--text-muted)' }}
        >
          {term.briefDef ? (
            <MathText text={term.briefDef} compactBlocks />
          ) : (
            <div className="flex items-center gap-2 flex-wrap">
              <span>{bi('已有译名，暂无释义', 'Translation available, no definition yet')}</span>
              {!aiLoading && turns.length === 0 && (
                <button
                  type="button"
                  onClick={() => ask(bi(`请简明解释学术术语「${term.termEn}」（${term.termZh}）的核心含义。`, `Briefly explain the academic term "${term.termEn}" (${term.termZh}).`))}
                  className="px-1.5 py-0.5 rounded text-[10.5px] font-ui font-medium cursor-pointer"
                  style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)', border: '1px solid var(--accent-border)' }}
                  title={bi('仅在你点击时发送术语与当前上下文给已配置模型，不会覆盖权威词条', 'Sent only on click to your configured model; does not overwrite authoritative data')}
                >
                  {bi('生成解释', 'Generate explanation')}
                </button>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between pt-0.5 gap-1">
          <span className="text-[10.5px] truncate" style={{ color: 'var(--text-muted)' }}>
            {term.domain}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => {
                const text = term.hasTranslation === false ? term.termEn : `${term.termEn} (${term.termZh})`
                void navigator.clipboard?.writeText(text).then(() => {
                  setCopiedLabel(true)
                  window.setTimeout(() => setCopiedLabel(false), 1200)
                })
              }}
              className="text-[10.5px] cursor-pointer hover:opacity-80"
              style={{ color: copiedLabel ? 'var(--status-ok)' : 'var(--text-muted)' }}
              title={bi('复制中英文', 'Copy EN/ZH')}
            >
              {copiedLabel ? bi('已复制', 'Copied') : bi('复制', 'Copy')}
            </button>
            <button
              type="button"
              onClick={() => {
                const next = !(favLocal ?? Boolean(term.favorited))
                setFavLocal(next)
                void api.patchTermLearning(term.id, { favorited: next }).catch(() => setFavLocal(null))
              }}
              className="text-[10.5px] cursor-pointer hover:opacity-80"
              style={{ color: (favLocal ?? term.favorited) ? 'var(--accent)' : 'var(--text-muted)' }}
              title={bi('收藏术语', 'Favorite term')}
            >
              {(favLocal ?? term.favorited) ? bi('已收藏', 'Saved') : bi('收藏', 'Star')}
            </button>
            <button
              type="button"
              onClick={() => {
                const next = !(masteredLocal ?? Boolean(term.mastered))
                setMasteredLocal(next)
                void api.patchTermLearning(term.id, { mastered: next }).catch(() => setMasteredLocal(null))
              }}
              className="text-[10.5px] cursor-pointer hover:opacity-80"
              style={{ color: (masteredLocal ?? term.mastered) ? 'var(--status-ok)' : 'var(--text-muted)' }}
              title={bi('标记已掌握', 'Mark mastered')}
            >
              {(masteredLocal ?? term.mastered) ? bi('已掌握', 'Mastered') : bi('掌握', 'Know')}
            </button>
            <button
              onClick={() => {
                const next = !draftSnapshotRef.current.expanded
                setExpanded(next)
                persistDraft({ expanded: next })
              }}
              className="text-[11px] font-medium flex items-center gap-0.5 cursor-pointer hover:opacity-80"
              style={{ color: 'var(--accent)' }}
            >
              <span>{expanded ? bi('收起', 'Collapse') : bi('展开详情', 'Details')}</span>
              {expanded ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
            </button>
          </div>
        </div>
      </div>

      {/* Expanded Details */}
      {expanded && (
        <div
          className="px-3 pb-2.5 pt-2 space-y-2.5 overflow-y-auto"
          style={{ borderTop: '1px solid var(--border-soft)', maxHeight: detailMaxHeight }}
        >
          {contextNote && (
            <div
              className="p-2 rounded-lg text-xs leading-relaxed font-editorial"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                color: 'var(--text-secondary)',
              }}
            >
              <span
                className="font-ui font-semibold text-[11px] mr-1"
                style={{ color: 'var(--text-primary)' }}
              >
                {bi('本文语境：', 'In this paper: ')}
              </span>
              <MathText text={contextNote} compactBlocks className="inline" />
            </div>
          )}

          {term.detailDef && (
            <div className="text-xs leading-relaxed font-editorial" style={{ color: 'var(--text-secondary)' }}>
              <MathText text={term.detailDef} compactBlocks />
            </div>
          )}

          {term.formula && (
            <div
              className="px-2 py-1.5 rounded-lg text-xs font-mono-code"
              style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-primary)' }}
            >
              <MathText text={term.formula.includes('$') ? term.formula : `$${term.formula}$`} compactBlocks />
            </div>
          )}

          {term.relatedTerms && term.relatedTerms.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                {bi('关联:', 'Related:')}
              </span>
              {term.relatedTerms.slice(0, 5).map((rt) => (
                <span
                  key={rt}
                  className="px-1.5 py-0.5 rounded text-[10.5px]"
                  style={{ backgroundColor: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
                >
                  {rt}
                </span>
              ))}
            </div>
          )}

          {term.aliases.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
                {bi('别名:', 'Aliases:')}
              </span>
              {term.aliases.slice(0, 4).map((a) => (
                <span
                  key={a}
                  className="px-1.5 py-0.5 rounded text-[10.5px] font-mono-code"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  {a}
                </span>
              ))}
            </div>
          )}

          {/* Multi-turn contextual follow-up */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2 text-[11px]">
              <span className="font-medium flex items-center gap-1" style={{ color: 'var(--accent)' }}>
                <Sparkles className="w-3 h-3" /> {bi('语境深入解析', 'Contextual Deep Dive')}
                <span className="font-mono-code text-[10px] font-normal opacity-80">{l3ModelLabel}</span>
              </span>
              {autoNote && !aiLoading && (
                <button
                  onClick={() => onViewNote?.(autoNote)}
                  className="text-[10.5px] font-medium shrink-0 cursor-pointer hover:underline"
                  style={{ color: 'var(--status-ok)' }}
                >
                  {bi('已保存到笔记 · 查看', 'Saved to notes · View')}
                </button>
              )}
            </div>

            {turns.map((turn, i) =>
              turn.role === 'user' ? (
                <div
                  key={i}
                  className="ml-5 rounded-lg px-2 py-1.5 text-xs leading-relaxed font-editorial whitespace-pre-wrap break-words"
                  style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--text-primary)' }}
                >
                  {turn.content}
                </div>
              ) : (
                <div
                  key={i}
                  className="rounded-lg p-2 text-xs leading-relaxed font-editorial"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-soft)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {turn.content ? (
                    <MathText text={turn.content} compactBlocks />
                  ) : aiLoading ? (
                    <p className="m-0" style={{ color: 'var(--text-secondary)' }}>
                      {bi('正在结合当前论文上下文生成解释…', 'Generating contextual explanation…')}
                    </p>
                  ) : null}
                </div>
              ),
            )}

            {aiError && (
              <p className="text-xs m-0" style={{ color: 'var(--accent)' }}>
                {aiError}
              </p>
            )}

            {turns.length === 0 && !aiLoading && (
              <p className="text-[11px] leading-relaxed m-0" style={{ color: 'var(--text-muted)' }}>
                {bi(
                  '点击底部「继续解释」或直接输入问题，AI 会结合本文语境多轮解答，回答将自动存入右侧「笔记」页签。',
                  'Click "Explain more" below or ask a question — answers are saved to the Notes tab automatically.',
                )}
              </p>
            )}

            {!aiLoading && (
              <div className="flex flex-wrap gap-1">
                {quickPrompts.map((q) => (
                  <button
                    key={q}
                    onClick={() => ask(q)}
                    className="px-1.5 py-0.5 rounded-full text-[10.5px] cursor-pointer hover:opacity-80"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      color: 'var(--text-secondary)',
                      border: '1px solid var(--border-soft)',
                    }}
                  >
                    {q}
                  </button>
                ))}
              </div>
            )}

            <div className="flex items-center gap-1">
              <input
                value={draft}
                onChange={(e) => {
                  setDraft(e.target.value)
                  persistDraft({ draft: e.target.value })
                }}
                onKeyDown={handleDraftKeyDown}
                placeholder={bi('针对该术语继续追问…', 'Ask a follow-up…')}
                disabled={aiLoading}
                className="flex-1 min-w-0 text-xs rounded-lg px-2 py-1.5 outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border-soft)',
                  color: 'var(--text-primary)',
                }}
                aria-label={bi('追问术语', 'Ask about this term')}
              />
              <button
                onClick={() => {
                  const q = draft.trim()
                  if (!q || aiLoading) return
                  setDraft('')
                  persistDraft({ draft: '' })
                  ask(q)
                }}
                disabled={aiLoading || !draft.trim()}
                title={bi('发送', 'Send')}
                aria-label={bi('发送', 'Send')}
                className="p-1.5 rounded-lg cursor-pointer disabled:opacity-40 shrink-0"
                style={{ backgroundColor: 'var(--accent-soft)', color: 'var(--accent)' }}
              >
                {aiLoading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>

          {(term.sourceName || term.sourceUrl || term.verified === false) && (
            <div className="flex items-center justify-between gap-2 text-[10.5px]" style={{ color: 'var(--text-muted)' }}>
              <span className="truncate">
                {bi('来源：', 'Source: ')}
                {term.sourceName || (term.isAiGenerated ? bi('AI 辅助草稿', 'AI Draft') : bi('未提供名称', 'Not specified'))}
                {term.verified === false ? bi('（待核验）', ' (unverified)') : ''}
              </span>
              {term.sourceUrl && /^https?:\/\//i.test(term.sourceUrl) && (
                <a
                  href={term.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 shrink-0 hover:underline"
                  style={{ color: 'var(--accent)' }}
                >
                  <span>{bi('原文', 'Link')}</span>
                  <ExternalLink className="w-2.5 h-2.5" />
                </a>
              )}
            </div>
          )}

          <div
            className="pt-2 flex flex-wrap items-center gap-1.5 text-[11px]"
            style={{ borderTop: '1px solid var(--border-soft)' }}
          >
            <button
              onClick={onTogglePin}
              className="px-2 py-1 rounded-md flex items-center gap-1 cursor-pointer transition-colors"
              style={{
                backgroundColor: pinned ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                color: pinned ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <Pin className="w-3 h-3" />
              <span>{pinned ? bi('已钉住', 'Pinned') : bi('钉住', 'Pin')}</span>
            </button>

            <button
              onClick={() => void handleSaveToNotes()}
              disabled={saveBusy}
              title={bi('把术语释义、本文语境与全部追问记录保存到「笔记」页签', 'Save term, context and Q&A to the Notes tab')}
              className="px-2 py-1 rounded-md flex items-center gap-1 cursor-pointer transition-colors disabled:opacity-60"
              style={{
                backgroundColor: savedNote && !savedDirty ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                color: savedNote && !savedDirty ? 'var(--status-ok)' : 'var(--text-secondary)',
              }}
            >
              {savedNote && !savedDirty ? (
                <Check className="w-3 h-3" />
              ) : (
                <BookmarkPlus className="w-3 h-3" />
              )}
              <span>
                {saveBusy
                  ? bi('保存中…', 'Saving…')
                  : savedNote && !savedDirty
                    ? bi('已保存到笔记', 'Saved to notes')
                    : savedNote && savedDirty
                      ? bi('更新笔记', 'Update note')
                      : bi('存到笔记', 'Save to notes')}
              </span>
            </button>

            <button
              onClick={() => onSaveToGlossary({ ...hover, term })}
              className="px-2 py-1 rounded-md flex items-center gap-1 cursor-pointer transition-colors"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                color: isSavedInL1 ? 'var(--status-ok)' : 'var(--text-secondary)',
              }}
            >
              {isSavedInL1 ? <Check className="w-3 h-3" /> : <BookmarkPlus className="w-3 h-3" />}
              <span>{isSavedInL1 ? bi('已在 L1 库', 'In L1') : bi('沉淀入库', 'Save to L1')}</span>
            </button>

            {onIgnoreTerm && (
              <button
                onClick={() => {
                  if (draftKeyRef.current) clearTermCardDraft(draftKeyRef.current)
                  onIgnoreTerm(term.id)
                  onClose()
                }}
                title={bi(
                  '在阅读器中屏蔽该术语高亮（可在术语库恢复）',
                  'Mute highlight for this term (restorable in Glossary)',
                )}
                className="px-2 py-1 rounded-md flex items-center gap-1 cursor-pointer transition-colors"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  color: 'var(--text-muted)',
                }}
              >
                <EyeOff className="w-3 h-3" />
                <span>{bi('忽略', 'Mute')}</span>
              </button>
            )}

            {turns.length === 0 && (
              <button
                onClick={() => ask()}
                disabled={aiLoading}
                className="ml-auto px-2 py-1 rounded-md font-medium flex items-center gap-1 cursor-pointer hover:opacity-80 disabled:opacity-50"
                style={{ color: 'var(--accent)', backgroundColor: 'var(--accent-soft)' }}
              >
                <Sparkles className="w-3 h-3" />
                <span>{aiLoading ? bi('思考中…', 'Thinking…') : bi('继续解释', 'Explain more')}</span>
              </button>
            )}
          </div>

          {savedNote && !savedDirty && onViewNote && (
            <button
              onClick={() => onViewNote(savedNote)}
              className="text-[10.5px] font-medium cursor-pointer hover:underline"
              style={{ color: 'var(--status-ok)' }}
            >
              {bi('已保存到笔记 · 查看', 'Saved to notes · View')}
            </button>
          )}
          {saveError && (
            <p className="text-[11px] m-0" style={{ color: 'var(--accent)' }}>
              {saveError}
            </p>
          )}
        </div>
      )}
    </div>
  )
}
