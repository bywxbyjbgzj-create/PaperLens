import { useEffect, useState } from 'react'
import {
  AlertCircle,
  Bookmark,
  Check,
  ExternalLink,
  Highlighter,
  Languages,
  Lock,
  Paperclip,
  Plus,
  Sigma,
  Sparkles,
  Trash2,
  Unlock,
  X,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import { api } from '../../api/client'
import type {
  FormulaNote,
  MindmapAttachedRef,
  MindmapNode,
  MindmapNodeKind,
  MindmapReadState,
  NoteType,
  PaperAnnotation,
  StoredNote,
  TermEntry,
} from '../../types'
import { MathText } from '../MathText'
import { BRANCH_PALETTE } from './mindmapLayout'

interface MindmapNodeDrawerProps {
  paperId?: string
  node: MindmapNode
  originalTitle?: string
  isRoot: boolean
  generating: boolean
  annotations: PaperAnnotation[]
  formulaNotes: FormulaNote[]
  storedNotes: StoredNote[]
  onClose: () => void
  onUpdateNode: (nodeId: string, patch: Partial<MindmapNode>, markUserEdit?: boolean) => void
  onJumpToPage: (pageNum: number, ny?: number | null) => void
  onJumpToAnnotation: (ann: PaperAnnotation) => void
  onOpenNoteInPanel: (noteType: NoteType, noteId: string) => void
  onAttachRef: (nodeId: string, ref: MindmapAttachedRef) => void
  onDetachRef: (nodeId: string, refType: MindmapAttachedRef['type'], refId: string) => void
  onFocusExpandNode: (nodeId: string) => void
}

const KIND_OPTIONS: { value: MindmapNodeKind; zh: string; en: string }[] = [
  { value: 'problem', zh: '研究问题', en: 'Problem' },
  { value: 'method', zh: '核心方法', en: 'Method' },
  { value: 'formula', zh: '公式/机制', en: 'Formula' },
  { value: 'experiment', zh: '实验结果', en: 'Experiment' },
  { value: 'limitation', zh: '局限启发', en: 'Limitation' },
  { value: 'section', zh: '论文章节', en: 'Section' },
  { value: 'note', zh: '个人笔记', en: 'Note' },
]

export function MindmapNodeDrawer({
  paperId,
  node,
  originalTitle,
  isRoot,
  generating,
  annotations,
  formulaNotes,
  storedNotes,
  onClose,
  onUpdateNode,
  onJumpToPage,
  onJumpToAnnotation,
  onOpenNoteInPanel,
  onAttachRef,
  onDetachRef,
  onFocusExpandNode,
}: MindmapNodeDrawerProps) {
  const { bi } = useI18n()
  const [titleDraft, setTitleDraft] = useState(node.title)
  const [summaryDraft, setSummaryDraft] = useState(node.summary)
  const [previewMath, setPreviewMath] = useState(false)
  const [attachPickerOpen, setAttachPickerOpen] = useState(false)
  const [relatedTerms, setRelatedTerms] = useState<TermEntry[]>([])

  useEffect(() => {
    setTitleDraft(node.title)
    setSummaryDraft(node.summary)
    setAttachPickerOpen(false)
    const rawQ = (node.title || '').replace(/[\$\\{}()\[\]]+/g, ' ').trim().split(/\s+/).slice(0, 3).join(' ')
    if (!paperId || rawQ.length < 2) {
      setRelatedTerms([])
      return
    }
    const ctrl = new AbortController()
    api.searchTerms({ q: rawQ, paperId, limit: 6 }, ctrl.signal)
      .then((res) => { if (!ctrl.signal.aborted) setRelatedTerms(res.items) })
      .catch(() => { if (!ctrl.signal.aborted) setRelatedTerms([]) })
    return () => ctrl.abort()
  }, [paperId, node.id, node.title, node.summary])

  const pal = BRANCH_PALETTE[node.kind] ?? BRANCH_PALETTE.section
  const ev = node.evidence
  const jumpPage = ev?.pageNum ?? node.pageStart ?? null

  const availableRefs: MindmapAttachedRef[] = [
    ...annotations.map((a) => ({
      type: 'annotation' as const,
      id: a.id,
      label: (a.note || a.quote || bi('高亮', 'Highlight')).slice(0, 48),
      pageNum: a.pageNum,
    })),
    ...formulaNotes.map((f) => ({
      type: 'formula' as const,
      id: f.id,
      label: (f.latex || f.explanation || bi('公式', 'Formula')).slice(0, 48),
      pageNum: f.pageNum,
    })),
    ...storedNotes.map((s) => {
      const a = s.anchor as Record<string, unknown> | undefined
      const p = a?.source === 'pdf' && Number(a?.pageNum) >= 1 ? Number(a.pageNum) : null
      return {
        type: 'stored_note' as const,
        id: s.id,
        label: (s.sourceLabel || s.content).slice(0, 48),
        pageNum: p,
      }
    }),
  ]

  const refLabel = (ref: MindmapAttachedRef) => {
    if (!ref.pageNum) return ref.label
    const fallback = ref.type === 'annotation' ? bi('高亮', 'Highlight')
      : ref.type === 'formula' ? bi('公式', 'Formula')
      : ref.type === 'bookmark' ? bi('书签', 'Bookmark') : null
    return fallback && /^(高亮|公式|书签|Highlight|Formula|Bookmark) P\.\d+$/.test(ref.label)
      ? fallback : ref.label
  }

  const isAttached = (ref: MindmapAttachedRef) =>
    node.attachedRefs.some((r) => r.type === ref.type && r.id === ref.id)

  const handleOpenAttachedRef = (ref: MindmapAttachedRef) => {
    if (ref.type === 'annotation') {
      const ann = annotations.find((a) => a.id === ref.id)
      if (ann) {
        onJumpToAnnotation(ann)
        return
      }
      onOpenNoteInPanel('annotation', ref.id)
    } else if (ref.type === 'formula') {
      onOpenNoteInPanel('formula', ref.id)
      if (ref.pageNum) onJumpToPage(ref.pageNum, null)
    } else if (ref.type === 'stored_note') {
      const sn = storedNotes.find((s) => s.id === ref.id)
      onOpenNoteInPanel(sn?.kind === 'term' ? 'term' : 'translation', ref.id)
    } else if (ref.pageNum) {
      onJumpToPage(ref.pageNum, null)
    }
  }

  return (
    <aside
      data-mm-drawer="true"
      className="w-[292px] shrink-0 h-full flex flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderLeft: '1px solid var(--border)',
      }}
    >
      {/* Header */}
      <div
        className="px-3.5 py-2.5 flex items-center justify-between gap-2 shrink-0"
        style={{ borderBottom: '1px solid var(--border-soft)' }}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-2.5 h-2.5 rounded-full shrink-0"
            style={{ backgroundColor: pal.colorVar }}
          />
          <span className="text-xs font-semibold truncate" style={{ color: 'var(--text-primary)' }}>
            {bi('节点详情与溯源', 'Node Inspector')}
          </span>
        </div>
        <div className="flex items-center gap-1">
          {!isRoot && (
            <button
              type="button"
              onClick={() =>
                onUpdateNode(node.id, { userLocked: !node.userLocked }, false)
              }
              title={
                node.userLocked
                  ? bi('已锁定：AI 重生成时保留此节点', 'Locked: preserved during AI regen')
                  : bi('未锁定：点击锁定以防 AI 重生成覆盖', 'Unlocked: click to protect from AI regen')
              }
              className="h-6 px-1.5 rounded-md inline-flex items-center gap-1 text-[10.5px] cursor-pointer"
              style={{
                backgroundColor: node.userLocked ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                color: node.userLocked ? 'var(--accent)' : 'var(--text-muted)',
                border: `1px solid ${node.userLocked ? 'var(--accent-border)' : 'var(--border)'}`,
              }}
            >
              {node.userLocked ? <Lock className="w-3 h-3" /> : <Unlock className="w-3 h-3" />}
              <span>{node.userLocked ? bi('已锁', 'Locked') : bi('锁定', 'Lock')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)]"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {/* Scrollable Body */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-4">
        {/* Title */}
        <div className="space-y-1">
          <label className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
            {bi('节点标题（支持 $公式$）', 'Node Title (supports $LaTeX$)')}
          </label>
          <input
            type="text"
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={() => {
              const clean = titleDraft.trim()
              if (clean && clean !== node.title) {
                onUpdateNode(node.id, { title: clean })
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                const clean = titleDraft.trim()
                if (clean && clean !== node.title) onUpdateNode(node.id, { title: clean })
              }
            }}
            className="w-full px-2.5 py-1.5 rounded-lg text-xs font-medium outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-primary)',
            }}
          />
        </div>

        {originalTitle && originalTitle !== node.title && (
          <div className="text-xs break-words" style={{ color: 'var(--text-muted)' }}>
            {bi('目录原文：', 'Original heading: ')}{originalTitle}
          </div>
        )}

        {/* Summary with MathText preview */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between">
            <label className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
              {bi('要点摘要 / 推演备注', 'Summary / Note')}
            </label>
            <button
              type="button"
              onClick={() => setPreviewMath((v) => !v)}
              className="text-[10.5px] font-medium cursor-pointer hover:underline"
              style={{ color: 'var(--accent)' }}
            >
              {previewMath ? bi('返回编辑', 'Edit') : bi('预览公式', 'Preview KaTeX')}
            </button>
          </div>
          {previewMath ? (
            <div
              className="p-2.5 rounded-lg text-xs leading-relaxed min-h-[76px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border-soft)',
                color: 'var(--text-primary)',
              }}
            >
              {summaryDraft.trim() ? (
                <MathText text={summaryDraft} />
              ) : (
                <span style={{ color: 'var(--text-muted)' }}>
                  {bi('暂无摘要内容', 'No summary yet')}
                </span>
              )}
            </div>
          ) : (
            <textarea
              rows={3}
              value={summaryDraft}
              onChange={(e) => setSummaryDraft(e.target.value)}
              onBlur={() => {
                const clean = summaryDraft.trim()
                if (clean !== node.summary) onUpdateNode(node.id, { summary: clean })
              }}
              placeholder={bi('输入简明解释或行内公式 $...$', 'Enter summary or inline $LaTeX$...')}
              className="w-full px-2.5 py-1.5 rounded-lg text-xs leading-relaxed outline-none resize-y"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            />
          )}
        </div>

        {/* Kind & Reading Progress */}
        {!isRoot && (
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <label className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                {bi('分支类别', 'Branch Kind')}
              </label>
              <select
                value={node.kind}
                onChange={(e) =>
                  onUpdateNode(node.id, { kind: e.target.value as MindmapNodeKind })
                }
                className="w-full px-2 py-1.5 rounded-lg text-xs outline-none cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                {KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {bi(opt.zh, opt.en)}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
                {bi('精读进度', 'Progress')}
              </label>
              <div
                className="grid grid-cols-3 p-0.5 rounded-lg text-[10.5px]"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                }}
              >
                {(
                  [
                    { id: 'unread', zh: '未读', en: 'New' },
                    { id: 'read', zh: '已读', en: 'Done' },
                    { id: 'question', zh: '存疑', en: '?' },
                  ] as { id: MindmapReadState; zh: string; en: string }[]
                ).map((st) => {
                  const active = node.readState === st.id
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => onUpdateNode(node.id, { readState: st.id }, false)}
                      className="py-1 rounded-md font-medium cursor-pointer transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'transparent',
                        color: active ? 'var(--accent)' : 'var(--text-muted)',
                      }}
                    >
                      {bi(st.zh, st.en)}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}

        {/* Grounded Evidence Box */}
        <div
          className="p-2.5 rounded-xl space-y-2"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border-soft)',
          }}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
              {bi('原文溯源定位', 'Grounded Evidence')}
            </span>
            {ev && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                style={{
                  backgroundColor: ev.verified ? 'var(--badge-l2-bg)' : 'var(--bg-elevated)',
                  color: ev.verified ? 'var(--status-ok)' : 'var(--status-warn)',
                }}
              >
                {ev.verified ? (
                  <>
                    <Check className="w-2.5 h-2.5" />
                    {bi('原文核验', 'Verified')}
                  </>
                ) : (
                  <>
                    <AlertCircle className="w-2.5 h-2.5" />
                    {bi('待核验', 'Needs Check')}
                  </>
                )}
              </span>
            )}
          </div>

          {ev?.quote ? (
            <p
              className="text-[11.5px] leading-relaxed italic px-2 py-1.5 rounded-lg"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderLeft: '2.5px solid var(--accent-border)',
                color: 'var(--text-secondary)',
              }}
            >
              “{ev.quote}”
            </p>
          ) : (
            <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              {jumpPage
                ? bi(`关联页码：第 ${jumpPage} 页`, `Linked page: P.${jumpPage}`)
                : bi('尚未绑定原文页码引用', 'No page evidence attached yet')}
            </p>
          )}

          {jumpPage && (
            <button
              type="button"
              onClick={() => onJumpToPage(jumpPage, ev?.ny ?? null)}
              className="w-full py-1.5 px-2.5 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors hover:opacity-90"
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
            >
              <ExternalLink className="w-3.5 h-3.5" />
              <span>
                {bi(
                  `跳转到 PDF 第 ${jumpPage} 页${ev?.ny != null ? '（精准定位）' : ''}`,
                  `Jump to PDF P.${jumpPage}`,
                )}
              </span>
            </button>
          )}
        </div>

        {/* Attached Notes / Formulas / Highlights */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[11px] font-semibold" style={{ color: 'var(--text-secondary)' }}>
              {bi(`挂载资产 (${node.attachedRefs.length})`, `Attached Notes (${node.attachedRefs.length})`)}
            </span>
            <button
              type="button"
              onClick={() => setAttachPickerOpen((v) => !v)}
              className="px-2 py-0.5 rounded-md text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer"
              style={{
                backgroundColor: attachPickerOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                color: attachPickerOpen ? 'var(--accent)' : 'var(--text-secondary)',
                border: '1px solid var(--border)',
              }}
            >
              <Plus className="w-3 h-3" />
              <span>{bi('挂载笔记', 'Attach')}</span>
            </button>
          </div>

          {node.attachedRefs.length > 0 && (
            <div className="space-y-1.5">
              {node.attachedRefs.map((ref) => {
                const RefIcon =
                  ref.type === 'formula'
                    ? Sigma
                    : ref.type === 'annotation'
                      ? Highlighter
                      : ref.type === 'stored_note'
                        ? Languages
                        : Bookmark
                return (
                  <div
                    key={`${ref.type}:${ref.id}`}
                    className="p-2 rounded-lg flex items-center justify-between gap-2 text-xs"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border-soft)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => handleOpenAttachedRef(ref)}
                      className="flex-1 min-w-0 flex items-center gap-1.5 text-left cursor-pointer hover:underline"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <RefIcon className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                      <span className="truncate">{refLabel(ref)}</span>
                      {ref.pageNum && (
                        <span
                          className="font-mono-code text-[10px] shrink-0"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          {bi(`第 ${ref.pageNum} 页`, `P.${ref.pageNum}`)}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => onDetachRef(node.id, ref.type, ref.id)}
                      title={bi('取消挂载', 'Detach')}
                      className="w-5 h-5 rounded flex items-center justify-center cursor-pointer hover:bg-[var(--bg-hover)] shrink-0"
                      style={{ color: 'var(--text-muted)' }}
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>
                )
              })}
            </div>
          )}

          {attachPickerOpen && (
            <div
              className="p-2 rounded-xl space-y-1.5 max-h-[210px] overflow-y-auto"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
              }}
            >
              {availableRefs.length === 0 ? (
                <div className="text-[11px] py-2 text-center" style={{ color: 'var(--text-muted)' }}>
                  {bi(
                    '当前论文暂无批注、公式卡或保存的笔记',
                    'No highlights, formulas, or saved notes in this paper yet',
                  )}
                </div>
              ) : (
                availableRefs.map((ref) => {
                  const attached = isAttached(ref)
                  return (
                    <button
                      key={`pick:${ref.type}:${ref.id}`}
                      type="button"
                      onClick={() =>
                        attached
                          ? onDetachRef(node.id, ref.type, ref.id)
                          : onAttachRef(node.id, ref)
                      }
                      className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left text-[11.5px] cursor-pointer hover:bg-[var(--bg-hover)]"
                      style={{ color: 'var(--text-primary)' }}
                    >
                      <span className="flex items-center gap-1.5 min-w-0">
                        <Paperclip className="w-3 h-3 shrink-0" style={{ color: 'var(--text-muted)' }} />
                        <span className="truncate">{refLabel(ref)}</span>
                      </span>
                      <span className="flex items-center gap-1 shrink-0">
                        {ref.pageNum && (
                          <span className="font-mono-code text-[10px]" style={{ color: 'var(--text-muted)' }}>
                            {bi(`第 ${ref.pageNum} 页`, `P.${ref.pageNum}`)}
                          </span>
                        )}
                        {attached && <Check className="w-3.5 h-3.5" style={{ color: 'var(--status-ok)' }} />}
                      </span>
                    </button>
                  )
                })
              )}
            </div>
          )}
        </div>

        {/* Related Terms (dynamic local match, never writes back into node text) */}
        {relatedTerms.length > 0 && (
          <div className="space-y-1.5 pt-2" style={{ borderTop: '1px solid var(--border-soft)' }}>
            <div className="text-[11px] font-medium" style={{ color: 'var(--text-muted)' }}>
              {bi('相关术语（本地匹配）', 'Related Terms (Local)')}
            </div>
            <div className="space-y-1">
              {relatedTerms.map((rt) => (
                <div
                  key={rt.id}
                  className="px-2 py-1.5 rounded-lg text-[11.5px]"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border-soft)' }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <strong className="truncate">{rt.termEn}</strong>
                    <span className="text-[10.5px] shrink-0" style={{ color: 'var(--accent)' }}>
                      {rt.hasTranslation === false ? bi('暂无译名', 'No translation') : rt.termZh}
                    </span>
                  </div>
                  <div className="text-[10.5px] mt-0.5 line-clamp-2" style={{ color: 'var(--text-muted)' }}>
                    {rt.briefDef || bi('已有译名，暂无释义', 'Translation only, no definition yet')}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      {/* Footer AI branch deep-dive button */}
      <div
        className="p-3 shrink-0"
        style={{ borderTop: '1px solid var(--border-soft)' }}
      >
        <button
          type="button"
          disabled={generating}
          onClick={() => onFocusExpandNode(node.id)}
          className="w-full py-2 px-3 rounded-xl text-xs font-medium text-white flex items-center justify-center gap-1.5 cursor-pointer transition-opacity hover:opacity-90 disabled:opacity-50"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          <Sparkles className="w-3.5 h-3.5" />
          <span>{bi('AI 仅深挖展开此分支', 'AI Expand This Branch')}</span>
        </button>
      </div>
    </aside>
  )
}
