import { useMemo } from 'react'
import { useI18n } from '../i18n'
import { formatBibtex, normalizeBibtexEntry, parseBibtexEntry } from '../utils/bibtex'

interface BibtexBlockProps {
  raw: string
  arxivId?: string | null
  wrap: boolean
  viewMode?: 'card' | 'source'
}

export function BibtexBlock({
  raw,
  arxivId,
  wrap,
  viewMode = 'card',
}: BibtexBlockProps) {
  const { bi } = useI18n()

  const normalized = useMemo(() => {
    const trimmed = (raw || '').trim()
    if (!trimmed) return null
    const parsed = parseBibtexEntry(trimmed)
    return parsed ? normalizeBibtexEntry(parsed, { arxivId }) : null
  }, [raw, arxivId])

  const fallbackText = useMemo(
    () => (normalized ? '' : formatBibtex(raw, { arxivId })),
    [normalized, raw, arxivId],
  )

  const preClass = `p-3 rounded-xl text-[11px] font-mono-code leading-[1.6] m-0 select-text ${
    wrap
      ? 'whitespace-pre-wrap break-words [overflow-wrap:anywhere] overflow-x-hidden'
      : 'whitespace-pre overflow-x-auto'
  }`

  const entryTypeBadge = (entryType: string) => {
    const low = entryType.toLowerCase()
    if (low === 'article') return bi('期刊论文', 'Article')
    if (low === 'inproceedings' || low === 'conference') return bi('会议论文', 'Conference')
    if (low === 'misc') return bi('预印本 / 文献', 'Preprint / Misc')
    if (low === 'book') return bi('专著', 'Book')
    if (low === 'phdthesis' || low === 'mastersthesis') return bi('学位论文', 'Thesis')
    return `@${entryType}`
  }

  const fieldLabel = (key: string) => {
    const map: Record<string, string> = {
      title: bi('标题', 'Title'),
      author: bi('作者', 'Authors'),
      journal: bi('期刊/来源', 'Journal'),
      booktitle: bi('会议', 'Venue'),
      howpublished: bi('发布来源', 'Source'),
      year: bi('年份', 'Year'),
      eprint: 'arXiv',
      archiveprefix: bi('归档库', 'Archive'),
      primaryclass: bi('学科类目', 'Category'),
      doi: 'DOI',
      url: bi('链接', 'URL'),
      pages: bi('页码', 'Pages'),
      volume: bi('卷', 'Vol'),
      number: bi('期', 'No'),
      publisher: bi('出版社', 'Publisher'),
    }
    return map[key.toLowerCase()] ?? key
  }

  const formatFieldDisplayValue = (key: string, val: string) => {
    if (key.toLowerCase() === 'author') {
      return val.replace(/\s+and\s+/g, ', ')
    }
    return val
  }

  if (viewMode === 'card') {
    if (!raw || !raw.trim()) {
      return (
        <div
          data-bibtex-block="true"
          data-bibtex-mode="card"
          data-bibtex-wrap={wrap ? 'true' : 'false'}
          className="p-3 rounded-xl text-xs"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
            color: 'var(--text-muted)',
          }}
        >
          {bi('暂无引用信息', 'No citation available')}
        </div>
      )
    }

    if (!normalized) {
      return (
        <pre
          data-bibtex-block="true"
          data-bibtex-mode="card"
          data-bibtex-wrap={wrap ? 'true' : 'false'}
          className={preClass}
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          {fallbackText}
        </pre>
      )
    }

    return (
      <div
        data-bibtex-block="true"
        data-bibtex-mode="card"
        data-bibtex-wrap={wrap ? 'true' : 'false'}
        className="p-3 rounded-xl space-y-2 select-text"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          border: '1px solid var(--border)',
        }}
      >
        <div
          className="flex items-center justify-between gap-2 pb-1.5"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <span
            className="px-2 py-0.5 rounded-md text-[10.5px] font-medium"
            style={{
              backgroundColor: 'var(--accent-soft)',
              color: 'var(--accent)',
            }}
          >
            {entryTypeBadge(normalized.entryType)}
          </span>
          <span
            className="px-1.5 py-0.5 rounded text-[10.5px] font-mono-code truncate max-w-[170px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border-soft)',
              color: 'var(--text-muted)',
            }}
            title={normalized.citeKey}
          >
            {normalized.citeKey}
          </span>
        </div>

        <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-x-2.5 gap-y-1.5 text-[11.5px] leading-[1.5]">
          {normalized.fields.map((f, idx) => {
            const lowKey = f.key.toLowerCase()
            const displayVal = formatFieldDisplayValue(f.key, f.value)
            const isMono =
              lowKey === 'eprint' ||
              lowKey === 'doi' ||
              lowKey === 'year' ||
              lowKey === 'primaryclass' ||
              lowKey === 'url'
            return (
              <div key={`${f.key}-${idx}`} className="contents">
                <span className="truncate select-none" style={{ color: 'var(--text-muted)' }}>
                  {fieldLabel(f.key)}
                </span>
                <span
                  className={`break-words [overflow-wrap:anywhere] ${isMono ? 'font-mono-code text-[11px]' : ''}`}
                  style={{
                    color: lowKey === 'title' ? 'var(--text-primary)' : 'var(--text-secondary)',
                    fontWeight: lowKey === 'title' ? 500 : 400,
                  }}
                >
                  {displayVal}
                </span>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  return (
    <pre
      data-bibtex-block="true"
      data-bibtex-mode="source"
      data-bibtex-wrap={wrap ? 'true' : 'false'}
      className={preClass}
      style={{
        backgroundColor: 'var(--bg-canvas)',
        border: '1px solid var(--border)',
        color: 'var(--text-secondary)',
      }}
    >
      {!raw || !raw.trim() ? (
        <span style={{ color: 'var(--text-muted)' }}>
          {bi('暂无 BibTeX 引用', 'No BibTeX available')}
        </span>
      ) : normalized ? (
        <>
          <div data-bibtex-line="header">
            <span style={{ color: 'var(--accent)', fontWeight: 600 }}>
              @{normalized.entryType}
            </span>
            <span style={{ color: 'var(--text-muted)' }}>{'{'}</span>
            <span style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
              {normalized.citeKey}
            </span>
            <span style={{ color: 'var(--text-muted)' }}>,</span>
          </div>
          {normalized.fields.map((f, idx) => {
            const isLast = idx === normalized.fields.length - 1
            const openDelim = f.delimiter === 'bare' ? '' : f.delimiter === 'quotes' ? '"' : '{'
            const closeDelim = f.delimiter === 'bare' ? '' : f.delimiter === 'quotes' ? '"' : '}'
            const lowKey = f.key.toLowerCase()
            const valColor =
              lowKey === 'title' || lowKey === 'year'
                ? 'var(--text-primary)'
                : 'var(--text-secondary)'
            return (
              <div
                key={`${f.key}-${idx}`}
                data-bibtex-line="field"
                style={wrap ? { paddingLeft: '2.2em', textIndent: '-2.2em' } : undefined}
              >
                <span style={{ color: 'var(--accent)', fontWeight: 500 }}>{`  ${f.key}`}</span>
                <span style={{ color: 'var(--text-muted)' }}>{` = ${openDelim}`}</span>
                <span style={{ color: valColor }}>{f.value}</span>
                <span style={{ color: 'var(--text-muted)' }}>
                  {`${closeDelim}${isLast ? '' : ','}`}
                </span>
              </div>
            )
          })}
          <div data-bibtex-line="footer" style={{ color: 'var(--text-muted)' }}>
            {'}'}
          </div>
        </>
      ) : (
        fallbackText
      )}
    </pre>
  )
}
