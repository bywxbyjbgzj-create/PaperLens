import { compactMath, compactSummary } from './mindmapMath'
import { useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  Check,
  HelpCircle,
  Lock,
  Minus,
  Paperclip,
  Plus,
} from 'lucide-react'
import { useI18n } from '../../i18n'
import type { MindmapReadState } from '../../types'
import { InlineMathText } from '../MathText'
import { BRANCH_PALETTE, type PositionedMindmapNode } from './mindmapLayout'

interface MindmapNodeCardProps {
  item: PositionedMindmapNode
  isSelected: boolean
  isOnSelectedPath?: boolean
  isContextMuted?: boolean
  isSearchResult: boolean
  isActivePageMatch: boolean
  isEditing: boolean
  isDimmed: boolean
  isDropTarget: boolean
  hasChildren: boolean
  searchQuery: string
  onSelect: (nodeId: string) => void
  onStartEdit: (nodeId: string) => void
  onCommitEdit: (nodeId: string, newTitle: string) => void
  onCancelEdit: () => void
  onToggleCollapse: (nodeId: string) => void
  onJumpToPage: (pageNum: number, ny?: number | null) => void
  onCycleReadState: (nodeId: string, next: MindmapReadState) => void
  onOpenRefs: (nodeId: string) => void
  onMeasuredHeight: (nodeId: string, height: number) => void
  onDragStartNode: (nodeId: string) => void
  onDragOverNode: (nodeId: string) => void
  onDragLeaveNode: (nodeId: string) => void
  onDropOnNode: (targetParentId: string) => void
  onDragEndNode: () => void
}

const NEXT_READ_STATE: Record<MindmapReadState, MindmapReadState> = {
  unread: 'read',
  read: 'question',
  question: 'unread',
}

export function MindmapNodeCard({
  item,
  isSelected,
  isOnSelectedPath = false,
  isContextMuted = false,
  isSearchResult,
  isActivePageMatch,
  isEditing,
  isDimmed,
  isDropTarget,
  hasChildren,
  searchQuery,
  onSelect,
  onStartEdit,
  onCommitEdit,
  onCancelEdit,
  onToggleCollapse,
  onJumpToPage,
  onCycleReadState,
  onOpenRefs,
  onMeasuredHeight,
  onDragStartNode,
  onDragOverNode,
  onDragLeaveNode,
  onDropOnNode,
  onDragEndNode,
}: MindmapNodeCardProps) {
  const { bi } = useI18n()
  const { node, x, y, width, height, depth, branchKind, hiddenChildCount } = item
  const cardRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [draftTitle, setDraftTitle] = useState(node.title)
  const [quoteHovered, setQuoteHovered] = useState(false)

  useEffect(() => {
    setDraftTitle(node.title)
  }, [node.title, isEditing])

  useEffect(() => {
    if (isEditing) {
      inputRef.current?.focus()
      inputRef.current?.select()
    }
  }, [isEditing])

  useEffect(() => {
    const el = cardRef.current
    if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.borderBoxSize?.[0]?.blockSize ?? el.getBoundingClientRect().height
      if (h > 20) onMeasuredHeight(node.id, h)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [node.id, onMeasuredHeight])

  const pal = BRANCH_PALETTE[branchKind] ?? BRANCH_PALETTE.section
  const ev = node.evidence
  const jumpPage = ev?.pageNum ?? node.pageStart ?? null
  const pageSpanLabel =
    node.pageStart && node.pageEnd && node.pageEnd > node.pageStart
      ? bi(`第 ${node.pageStart}–${node.pageEnd} 页`, `P.${node.pageStart}–${node.pageEnd}`)
      : jumpPage
        ? bi(`第 ${jumpPage} 页`, `P.${jumpPage}`)
        : null

  const summary = compactSummary(node.title, node.summary)
  const isUnverifiedAi = Boolean(ev && !ev.verified && node.provenance === 'ai')
  const showFooter =
    Boolean(pageSpanLabel) ||
    node.attachedRefs.length > 0 ||
    node.userLocked ||
    node.readState !== 'unread'

  const cardBackground = isSelected
    ? 'linear-gradient(135deg, color-mix(in srgb, var(--accent) 10%, var(--bg-elevated)) 0%, var(--bg-elevated) 74%)'
    : depth === 1
      ? `linear-gradient(135deg, ${pal.softVar} 0%, var(--bg-elevated) 62%)`
      : 'var(--bg-elevated)'

  const boxShadow = isSelected
    ? 'inset 0 0 0 0.5px var(--accent), 0 0 0 3.5px color-mix(in srgb, var(--accent) 18%, transparent), 0 10px 24px -8px color-mix(in srgb, var(--accent) 30%, rgba(28, 25, 22, 0.26)), 0 2px 6px rgba(28, 25, 22, 0.08)'
    : isDropTarget
      ? '0 0 0 2.5px var(--accent), var(--popover-shadow)'
      : isActivePageMatch
        ? '0 0 0 2px var(--accent-soft), 0 0 0 1px var(--accent-border), var(--paper-shadow)'
        : isOnSelectedPath
          ? `0 0 0 1.5px color-mix(in srgb, ${pal.colorVar} 26%, transparent), var(--paper-shadow)`
          : 'var(--paper-shadow)'

  return (
    <div
      ref={cardRef}
      data-mm-node-id={node.id}
      data-mm-selected={isSelected ? 'true' : undefined}
      draggable={depth > 0 && !isEditing}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation()
        onSelect(node.id)
      }}
      onDoubleClick={(e) => {
        e.stopPropagation()
        onStartEdit(node.id)
      }}
      onDragStart={(e) => {
        if (depth === 0 || isEditing) {
          e.preventDefault()
          return
        }
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData('text/plain', node.id)
        onDragStartNode(node.id)
      }}
      onDragOver={(e) => {
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        onDragOverNode(node.id)
      }}
      onDragLeave={() => onDragLeaveNode(node.id)}
      onDrop={(e) => {
        e.preventDefault()
        e.stopPropagation()
        onDropOnNode(node.id)
      }}
      onDragEnd={onDragEndNode}
      className={`group absolute select-none transition-[box-shadow,opacity,transform,border-color] duration-150 ${
        depth === 0 ? 'rounded-xl' : depth === 1 ? 'rounded-xl' : 'rounded-[10px]'
      } ${
        isDimmed
          ? 'opacity-30'
          : isContextMuted
            ? 'opacity-[0.72] hover:opacity-100'
            : 'opacity-100'
      } ${isDropTarget ? 'scale-[1.02]' : isSelected ? 'mm-node-selected' : ''}`}
      style={{
        left: `${x}px`,
        top: `${y}px`,
        width: `${width}px`,
        minHeight: `${height}px`,
        background: cardBackground,
        border: `1px solid ${
          isSelected
            ? 'var(--accent)'
            : isActivePageMatch
              ? 'var(--accent-border)'
              : isOnSelectedPath
                ? `color-mix(in srgb, ${pal.colorVar} 55%, var(--border))`
                : 'var(--border)'
        }`,
        boxShadow,
        outline: isSearchResult ? '2px solid var(--accent)' : undefined,
        outlineOffset: 3,
        cursor: depth > 0 && !isEditing ? 'pointer' : 'default',
        zIndex: isSelected ? 28 : quoteHovered ? 26 : isActivePageMatch ? 14 : isOnSelectedPath ? 10 : 5,
      }}
    >
      {/* Semantic ink accent bar on left edge */}
      <span
        aria-hidden="true"
        className={`absolute left-0 rounded-r-full transition-all duration-150 ${
          isSelected ? 'top-1 bottom-1' : 'top-1.5 bottom-1.5'
        }`}
        style={{
          width: isSelected ? (depth === 0 ? '5px' : '4.5px') : depth === 0 ? '4px' : depth === 1 ? '3.5px' : '2.5px',
          backgroundColor: isSelected ? 'var(--accent)' : pal.colorVar,
          boxShadow: isSelected
            ? '0 0 8px color-mix(in srgb, var(--accent) 45%, transparent)'
            : 'none',
        }}
      />

      {/* Active PDF Page "You Are Here" Beacon */}
      {isActivePageMatch && (
        <span
          title={bi('当前阅读页位置', 'Matches current PDF page')}
          className="mm-active-beacon absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full"
          style={{
            backgroundColor: 'var(--accent)',
            border: '2px solid var(--bg-elevated)',
          }}
        />
      )}

      <div className={depth === 0 ? 'px-3.5 py-2.5 pl-4' : 'px-3 py-2 pl-3.5'}>
        {isEditing ? (
          <input
            ref={inputRef}
            type="text"
            value={draftTitle}
            onChange={(e) => setDraftTitle(e.target.value)}
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (e.key === 'Enter') {
                onCommitEdit(node.id, draftTitle.trim() || node.title)
              } else if (e.key === 'Escape') {
                setDraftTitle(node.title)
                onCancelEdit()
              }
            }}
            onBlur={() => onCommitEdit(node.id, draftTitle.trim() || node.title)}
            className="w-full px-1.5 py-0.5 rounded text-[12.5px] font-medium outline-none"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--accent-border)',
              color: 'var(--text-primary)',
            }}
          />
        ) : (
          <div
            className={`${
              depth === 0
                ? 'font-editorial text-[13.5px] font-semibold leading-[1.35]'
                : depth === 1
                  ? 'font-editorial text-[13px] font-semibold leading-[1.35]'
                  : 'font-ui text-[12.5px] font-medium leading-[1.38]'
            } ${/\$|\\[([]/.test(node.title) || node.title.includes(' · ') ? '' : depth === 0 ? 'line-clamp-3' : 'line-clamp-2'}`}
            style={{ color: 'var(--text-primary)' }}
          >
            <span className="mm-formula-text"><InlineMathText text={compactMath(node.title)} query={searchQuery} /></span>
          </div>
        )}

        {summary && !isEditing && (
          <div
            className={/\\[([]|\$/.test(summary) ? 'mt-1 text-[11.5px] leading-[1.42]' : 'mt-1 text-[11.5px] leading-[1.42] line-clamp-2'}
            style={{ color: 'var(--text-secondary)' }}
          >
            <span className="mm-formula-text"><InlineMathText text={summary} query={searchQuery} /></span>
          </div>
        )}

        {showFooter && (
          <div className="mt-1.5 flex items-center flex-wrap gap-1">
            {pageSpanLabel && jumpPage && (
              <div
                className="relative inline-flex"
                onMouseEnter={() => {
                  if (ev?.quote) setQuoteHovered(true)
                }}
                onMouseLeave={() => setQuoteHovered(false)}
              >
                <button
                  type="button"
                  data-mm-jump-page={jumpPage}
                  onClick={(e) => {
                    e.stopPropagation()
                    onJumpToPage(jumpPage, ev?.ny ?? null)
                  }}
                  title={
                    isUnverifiedAi
                      ? bi(
                          `跳至第 ${jumpPage} 页（原文引文未完全匹配，建议人工核验）`,
                          `Jump to page ${jumpPage} (quote needs check)`,
                        )
                      : bi(`点击跳转至 PDF 第 ${jumpPage} 页`, `Jump to PDF page ${jumpPage}`)
                  }
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-mono-code font-medium cursor-pointer transition-opacity hover:opacity-85"
                  style={{
                    backgroundColor: isUnverifiedAi
                      ? 'var(--bg-canvas)'
                      : ev?.verified
                        ? 'var(--badge-l2-bg)'
                        : 'var(--bg-subtle)',
                    color: isUnverifiedAi
                      ? 'var(--status-warn)'
                      : ev?.verified
                        ? 'var(--badge-l2-fg)'
                        : 'var(--text-secondary)',
                    border: isUnverifiedAi ? '1px dashed var(--status-warn)' : 'none',
                  }}
                >
                  {isUnverifiedAi && <AlertCircle className="w-2.5 h-2.5 shrink-0" />}
                  <span>{pageSpanLabel}</span>
                </button>

                {quoteHovered && ev?.quote && (
                  <div
                    onMouseDown={(e) => e.stopPropagation()}
                    onClick={(e) => e.stopPropagation()}
                    className="animate-bubble absolute left-0 bottom-full mb-1.5 w-[268px] p-2.5 rounded-xl text-[11px] leading-relaxed z-50 pointer-events-none"
                    style={{
                      backgroundColor: 'var(--bg-elevated)',
                      border: '1px solid var(--border)',
                      boxShadow: 'var(--popover-shadow)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    <div
                      className="flex items-center justify-between text-[10px] font-medium mb-1"
                      style={{ color: ev.verified ? 'var(--status-ok)' : 'var(--status-warn)' }}
                    >
                      <span>
                        {ev.verified
                          ? bi(`原文核验 · 第 ${ev.pageNum} 页`, `Verified · Page ${ev.pageNum}`)
                          : bi(`待核验 · 第 ${ev.pageNum} 页`, `Unverified · Page ${ev.pageNum}`)}
                      </span>
                    </div>
                    <p
                      className="italic line-clamp-4"
                      style={{ color: 'var(--text-secondary)' }}
                    >
                      “{ev.quote}”
                    </p>
                  </div>
                )}
              </div>
            )}

            {node.attachedRefs.length > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onOpenRefs(node.id)
                }}
                title={bi('查看已挂载的批注 / 公式 / 笔记', 'View attached notes & formulas')}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-medium cursor-pointer transition-colors hover:opacity-85"
                style={{
                  backgroundColor: 'var(--accent-soft)',
                  color: 'var(--accent)',
                }}
              >
                <Paperclip className="w-2.5 h-2.5 shrink-0" />
                <span>{node.attachedRefs.length}</span>
              </button>
            )}

            {node.userLocked && depth > 0 && (
              <span
                title={bi('已锁定：AI 重新生成时自动保留', 'Locked: preserved on AI regeneration')}
                className="inline-flex items-center px-1 py-0.5 rounded"
                style={{ color: 'var(--text-muted)' }}
              >
                <Lock className="w-2.5 h-2.5" />
              </span>
            )}

            {depth > 0 && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation()
                  onCycleReadState(node.id, NEXT_READ_STATE[node.readState])
                }}
                title={
                  node.readState === 'read'
                    ? bi('已吃透（点击切换状态）', 'Understood (click to cycle)')
                    : node.readState === 'question'
                      ? bi('存疑待复看（点击切换状态）', 'Needs review (click to cycle)')
                      : bi('标记精读进度（已读 / 存疑）', 'Mark reading state (read / question)')
                }
                className={`ml-auto w-4 h-4 rounded-full inline-flex items-center justify-center cursor-pointer transition-opacity ${
                  node.readState === 'unread'
                    ? isSelected
                      ? 'opacity-80'
                      : 'opacity-0 group-hover:opacity-70'
                    : 'opacity-100'
                }`}
                style={{
                  backgroundColor:
                    node.readState === 'read'
                      ? 'var(--badge-l2-bg)'
                      : node.readState === 'question'
                        ? 'var(--accent-soft)'
                        : 'var(--bg-canvas)',
                  color:
                    node.readState === 'read'
                      ? 'var(--status-ok)'
                      : node.readState === 'question'
                        ? 'var(--status-warn)'
                        : 'var(--text-muted)',
                  border:
                    node.readState === 'unread' ? '1px solid var(--border-strong)' : 'none',
                }}
              >
                {node.readState === 'read' ? (
                  <Check className="w-2.5 h-2.5" />
                ) : node.readState === 'question' ? (
                  <HelpCircle className="w-2.5 h-2.5" />
                ) : null}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Right-edge Collapse / Expand pill */}
      {hasChildren && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation()
            onToggleCollapse(node.id)
          }}
          title={
            node.collapsed
              ? bi(`展开 ${hiddenChildCount} 个子节点`, `Expand ${hiddenChildCount} nodes`)
              : bi('折叠子分支', 'Collapse branch')
          }
          className={`absolute -right-2.5 top-1/2 -translate-y-1/2 h-[18px] ${
            node.collapsed ? 'px-1.5 min-w-[22px]' : 'w-[18px]'
          } rounded-full flex items-center justify-center text-[10px] font-mono-code font-semibold cursor-pointer transition-all ${
            node.collapsed || isSelected ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
          }`}
          style={{
            backgroundColor: node.collapsed ? 'var(--accent)' : 'var(--bg-elevated)',
            color: node.collapsed ? '#fff' : 'var(--text-secondary)',
            border: `1px solid ${node.collapsed ? 'var(--accent)' : 'var(--border-strong)'}`,
            boxShadow: '0 1px 4px rgba(0,0,0,0.12)',
          }}
        >
          {node.collapsed ? (
            <span className="inline-flex items-center gap-0.5">
              <Plus className="w-2.5 h-2.5" />
              {hiddenChildCount}
            </span>
          ) : (
            <Minus className="w-2.5 h-2.5" />
          )}
        </button>
      )}
    </div>
  )
}
