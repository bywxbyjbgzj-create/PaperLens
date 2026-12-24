import type { RefObject } from 'react'
import { ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { useI18n } from '../../i18n'
import type { PaperFindHit } from '../../types'

interface PdfFindBarProps {
  findInputRef: RefObject<HTMLInputElement | null>
  findQuery: string
  onFindQueryChange: (q: string) => void
  findHits: PaperFindHit[]
  activeFindIdx: number
  activeFindHit: PaperFindHit | undefined
  hitsByPage: Map<number, PaperFindHit[]>
  findLoading: boolean
  findMore: boolean
  findFailed: boolean
  onFindRetry: () => void
  onFindPage: (page: number) => void
  onFindNext: () => void
  onFindPrev: () => void
  onCloseFind: () => void
}

export function PdfFindBar({
  findInputRef,
  findQuery,
  onFindQueryChange,
  findHits,
  activeFindIdx,
  activeFindHit,
  hitsByPage,
  findLoading,
  findMore,
  findFailed,
  onFindRetry,
  onFindPage,
  onFindNext,
  onFindPrev,
  onCloseFind,
}: PdfFindBarProps) {
  const { bi } = useI18n()

  return (
    <div
      data-find-bar="true"
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="animate-bubble sticky top-2 left-2 max-w-full self-end z-30 -mb-10 flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border)',
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
      <input
        ref={findInputRef}
        aria-label={bi('在本文内查找', 'Find in paper')}
        type="text"
        value={findQuery}
        onChange={(e) => onFindQueryChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Enter') {
            e.preventDefault()
            if (findFailed && !e.shiftKey) onFindRetry()
            else if (e.shiftKey) onFindPrev()
            else onFindNext()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCloseFind()
          }
        }}
        placeholder={bi('在本文内查找…', 'Find in paper…')}
        className="min-w-0 w-44 sm:w-52 text-xs bg-transparent outline-none"
        style={{ color: 'var(--text-primary)' }}
      />
      <span
        role="status"
        className="text-[11px] font-mono-code tabular-nums px-1 shrink-0"
        style={{ color: 'var(--text-muted)' }}
      >
        {findFailed ? (
          <button
            type="button"
            className="underline cursor-pointer"
            onClick={() => {
              findInputRef.current?.focus({ preventScroll: true })
              onFindRetry()
            }}
          >
            {bi('查找失败，重试', 'Search failed. Retry')}
          </button>
        ) : findLoading ? (
          bi('检索中…', 'Searching…')
        ) : findQuery.trim() ? (
          findHits.length > 0 ? (
            `${activeFindIdx + 1}/${findHits.length}${findMore ? '+' : ''}`
          ) : (
            bi('无匹配', 'No match')
          )
        ) : (
          ''
        )}
      </span>
      {activeFindHit && (hitsByPage.size > 1 || findMore) && (
        <select
          aria-label={bi('跳到匹配页', 'Jump to matching page')}
          title={bi(
            '跳到该页第一处匹配，括号内为已加载的匹配数',
            'Jump to first match on page (loaded match count)',
          )}
          className="text-[11px] rounded-md max-w-28 min-w-12 py-1 cursor-pointer"
          style={{ background: 'var(--bg-canvas)', color: 'var(--text-secondary)' }}
          disabled={findLoading}
          value={activeFindHit.pageNum}
          onChange={(e) => {
            if (e.target.value === 'more') onFindRetry()
            else onFindPage(Number(e.target.value))
            findInputRef.current?.focus({ preventScroll: true })
          }}
        >
          {Array.from(hitsByPage, ([page, hits]) => (
            <option key={page} value={page}>
              {bi(`第 ${page} 页`, `Page ${page}`)} ({hits.length})
            </option>
          ))}
          {findMore && <option value="more">{bi('加载下一批', 'Load next batch')}</option>}
        </select>
      )}
      <button
        type="button"
        onClick={onFindPrev}
        disabled={findLoading || findHits.length === 0}
        title={bi('上一处 (Shift+Enter)', 'Previous match (Shift+Enter)')}
        className="p-1 rounded hover:opacity-80 disabled:opacity-30 cursor-pointer"
        style={{ color: 'var(--text-secondary)' }}
      >
        <ChevronUp className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={onFindNext}
        disabled={findLoading || findHits.length === 0}
        title={bi('下一处 (Enter)', 'Next match (Enter)')}
        className="p-1 rounded hover:opacity-80 disabled:opacity-30 cursor-pointer"
        style={{ color: 'var(--text-secondary)' }}
      >
        <ChevronDown className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={onCloseFind}
        title={bi('关闭 (Esc)', 'Close (Esc)')}
        className="p-1 rounded hover:opacity-80 cursor-pointer"
        style={{ color: 'var(--text-muted)' }}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}
