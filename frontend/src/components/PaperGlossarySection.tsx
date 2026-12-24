import { useEffect, useState } from 'react'
import { ChevronDown, ChevronRight } from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import type { PaperGlossaryItem } from '../types'

interface PaperGlossarySectionProps {
  paperId: string
  onJumpToPage: (pageNum: number, rectTop?: number | null) => void
  onJumpToTerm: (termId: string) => void
}

export function PaperGlossarySection({ paperId, onJumpToPage, onJumpToTerm }: PaperGlossarySectionProps) {
  const { bi } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [sort, setSort] = useState<'freq' | 'first' | 'alpha'>('freq')
  const [status, setStatus] = useState<'all' | 'favorited' | 'unmastered' | 'mastered'>('all')
  const [items, setItems] = useState<PaperGlossaryItem[]>([])
  const [total, setTotal] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    if (!expanded || !paperId) return
    const ctrl = new AbortController()
    setLoading(true)
    api.getPaperGlossary(paperId, { sort, status, limit: 25 }, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return
        setItems(res.items)
        setTotal(res.total)
        setNextCursor(res.nextCursor)
      })
      .catch(() => {})
      .finally(() => { if (!ctrl.signal.aborted) setLoading(false) })
    return () => ctrl.abort()
  }, [expanded, paperId, sort, status])

  const loadMore = () => {
    if (!nextCursor || loading) return
    setLoading(true)
    api.getPaperGlossary(paperId, { sort, status, cursor: nextCursor, limit: 25 })
      .then((res) => {
        setItems((prev) => [...prev, ...res.items])
        setNextCursor(res.nextCursor)
      })
      .catch(() => {})
      .finally(() => setLoading(false))
  }

  return (
    <section className="pt-3 space-y-2" style={{ borderTop: '1px solid var(--border-soft)' }}>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="w-full flex items-center gap-1.5 text-left text-xs font-semibold cursor-pointer"
        style={{ color: 'var(--text-primary)' }}
      >
        {expanded ? <ChevronDown className="w-3.5 h-3.5" /> : <ChevronRight className="w-3.5 h-3.5" />}
        <span>{bi('本篇术语清单', 'Paper Glossary')}</span>
        {expanded && total > 0 && <span className="font-mono-code text-[10.5px]" style={{ color: 'var(--text-muted)' }}>({total})</span>}
      </button>
      {expanded && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5 text-[11px]">
            <select
              value={sort}
              onChange={(e) => setSort(e.target.value as 'freq' | 'first' | 'alpha')}
              className="px-2 py-1 rounded-md outline-none"
              style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}
            >
              <option value="freq">{bi('按频率', 'By frequency')}</option>
              <option value="first">{bi('按首次出现', 'By first appearance')}</option>
              <option value="alpha">{bi('按字母', 'Alphabetical')}</option>
            </select>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as 'all' | 'favorited' | 'unmastered' | 'mastered')}
              className="px-2 py-1 rounded-md outline-none"
              style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}
            >
              <option value="all">{bi('全部', 'All')}</option>
              <option value="favorited">{bi('已收藏', 'Favorited')}</option>
              <option value="unmastered">{bi('未掌握', 'Unmastered')}</option>
              <option value="mastered">{bi('已掌握', 'Mastered')}</option>
            </select>
          </div>
          {loading && !items.length ? (
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{bi('加载中…', 'Loading…')}</div>
          ) : !items.length ? (
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{bi('当前筛选下暂无命中术语', 'No terms match this filter')}</div>
          ) : (
            <div className="space-y-1 max-h-60 overflow-y-auto">
              {items.map((it) => (
                <div
                  key={it.termId}
                  className="px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 text-[11.5px]"
                  style={{ backgroundColor: 'var(--bg-canvas)', border: '1px solid var(--border-soft)' }}
                >
                  <button
                    type="button"
                    onClick={() => onJumpToTerm(it.termId)}
                    className="min-w-0 flex-1 text-left cursor-pointer hover:underline truncate"
                    style={{ color: 'var(--text-primary)' }}
                  >
                    <strong>{it.term.termEn}</strong>{' '}
                    <span style={{ color: 'var(--accent)' }}>{it.term.hasTranslation === false ? bi('暂无译名', 'No zh') : it.term.termZh}</span>
                  </button>
                  <span className="font-mono-code text-[10px] shrink-0" style={{ color: 'var(--text-muted)' }}>×{it.frequency}</span>
                  <button
                    type="button"
                    disabled={!it.hasCoords}
                    onClick={() => onJumpToPage(it.firstPage, null)}
                    className="px-1.5 py-0.5 rounded font-mono-code text-[10px] shrink-0 cursor-pointer disabled:opacity-40"
                    style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}
                    title={it.hasCoords ? bi(`跳转到第 ${it.firstPage} 页`, `Jump to page ${it.firstPage}`) : bi('无 PDF 坐标', 'No PDF coordinates')}
                  >
                    P.{it.firstPage}
                  </button>
                </div>
              ))}
              {nextCursor && (
                <button
                  type="button"
                  onClick={loadMore}
                  className="w-full py-1 rounded-md text-[11px] cursor-pointer"
                  style={{ backgroundColor: 'var(--bg-surface)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}
                >
                  {bi('加载更多', 'Load more')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  )
}
