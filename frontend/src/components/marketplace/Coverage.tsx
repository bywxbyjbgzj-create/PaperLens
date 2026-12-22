import { useEffect, useState } from 'react'
import { api } from '../../api/client'
import { useI18n } from '../../i18n'
import type { CatalogPackItem, Paper } from '../../types'

type Result = Awaited<ReturnType<typeof api.paperCoverage>>

export function Coverage({ papers, id, select, items, loading, installed, preview }: {
  papers: Paper[]; id: string; select: (id: string) => void; items: CatalogPackItem[]
  loading: boolean; installed: () => void; preview: (item: CatalogPackItem) => void
}) {
  const { bi } = useI18n()
  const [data, setData] = useState<Result>()
  const [error, setError] = useState(false)
  const [retry, setRetry] = useState(0)
  const [limit, setLimit] = useState(50)
  useEffect(() => {
    setData(undefined)
    setLimit(50)
    setError(false)
    if (!id || loading) return
    const controller = new AbortController()
    api.paperCoverage(id, controller.signal).then(result => {
      if (!controller.signal.aborted) setData(result)
    }).catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => controller.abort()
  }, [id, loading, retry])
  const pct = data?.total ? Math.round(100 * data.covered / data.total) : null
  return <section className="space-y-4">
    <h2 className="text-lg font-semibold">{bi('论文术语覆盖率', 'Paper terminology coverage')}</h2>
    <select className="w-full p-2 rounded-lg border text-sm" style={{ background: 'var(--bg-surface)', borderColor: 'var(--border)' }}
      value={id} onChange={e => select(e.target.value)} aria-label={bi('选择论文', 'Select paper')}>
      {papers.map(p => <option key={p.id} value={p.id}>{p.title || p.shortTitle}</option>)}
    </select>
    {!id ? bi('请先导入论文', 'Import a paper first') : error ?
      <button className="mk-btn" onClick={() => setRetry(n => n + 1)}>{bi('分析失败，点击重试', 'Analysis failed. Retry')}</button>
      : !data ? bi('正在本地分析…', 'Analyzing locally…') : <>
      <div className="rounded-xl p-4 space-y-2" style={{ background: 'var(--accent-soft)' }}>
        <div className="flex items-center gap-3">
          <strong className="text-3xl tabular-nums" style={{ color: 'var(--accent)' }}>{pct == null ? '—' : pct + '%'}</strong>
          <span>{bi(`已覆盖 ${data.covered} / ${data.total} 个可识别术语`, `${data.covered} of ${data.total} recognized terms covered`)}</span>
        </div>
        {pct != null && <div className="h-1.5 rounded-full" style={{ background: 'var(--border)' }}>
          <div className="h-full rounded-full" style={{ width: pct + '%', background: 'var(--accent)' }} />
        </div>}
        <p className="text-xs leading-5">{bi(
          `本地分析 · ${data.fullText ? '含已提取正文' : '仅标题和摘要'} · 对照个人词条和 ${data.scanned} 个本地可读包。按英文主词去重，比例仅反映可识别词汇的覆盖情况。`,
          `Local estimate · ${data.fullText ? 'includes extracted text' : 'title and abstract only'} · Personal terms and ${data.scanned} readable packs. Counts unique recognized headwords only.`)}</p>
      </div>
      {data.total > 0 && <details>
        <summary className="cursor-pointer text-sm">{bi(`匹配明细 · ${data.total - data.covered} 个未覆盖`, `Matches · ${data.total - data.covered} uncovered`)}</summary>
        <div className="mt-2 max-h-56 overflow-y-auto">
          {data.details.slice(0, limit).map(t => <div key={t.name} className="flex items-center gap-3 py-1 text-sm">
            <span className="flex-1 break-words min-w-0">{t.name}</span>
            <span className="mk-muted">× {t.hits}</span>
            <span style={{ color: t.covered ? 'var(--text-muted)' : 'var(--accent)' }}>
              {t.covered ? bi('已覆盖', 'Covered') : bi('待补充', 'Missing')}
            </span>
          </div>)}
          {limit < data.total && <button className="mk-btn" onClick={() => setLimit(n => n + 50)}>{bi('加载更多', 'Load more')}</button>}
        </div>
      </details>}
      <h3 className="font-semibold">{bi('推荐补充', 'Recommended additions')}</h3>
      <p className="mk-muted">{bi('根据未覆盖术语的出现次数和位置排序，标题和摘要权重更高。不同包可能重叠。', 'Ranked by missing terms and frequency, prioritizing titles and abstracts. Packs may overlap.')}</p>
      {!data.recommendations.length && <p>{data.total ? bi('当前可比对的词包没有更多建议。', 'No more suggestions from available packs.') :
        bi('未识别到术语，请检查 PDF 是否含文本或刷新目录。', 'No recognized terms. Check the PDF text or refresh the catalog.')}</p>}
      {data.recommendations.map(row => {
        const item = items.find(x => x.id === row.id && x.sourceType !== 'remote_url')
        if (!item && !row.installed) return null
        return <div key={row.id} className="flex flex-wrap gap-3 items-center rounded-xl p-3 border" style={{ borderColor: 'var(--border)' }}>
          <div className="flex-1 min-w-40">
            <strong>{item?.name || row.id}</strong>
            <span className="ml-2 text-xs" style={{ color: 'var(--accent)' }}>{bi(`可补充 ${row.gain} 词`, `+${row.gain} terms`)}</span>
            <p className="mk-muted mt-1">{row.examples.join(' · ')}</p>
          </div>
          {row.installed ? <button className="mk-btn" onClick={installed}>{bi('检查启用与绑定', 'Check scope')}</button>
            : item && <button className="mk-btn mk-primary" onClick={() => preview(item)}>{bi('预览术语包', 'Preview pack')}</button>}
        </div>
      })}
    </>}
  </section>
}
