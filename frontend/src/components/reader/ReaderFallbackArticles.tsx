import type { ReactNode, RefObject } from 'react'
import { FileUp } from 'lucide-react'
import type { Paper } from '../../types'
import { MathBlock } from '../MathText'
import { PdfSnipSelectionLayer } from './PdfSnipOverlay'

interface DemoPaperArticleProps {
  demoArticleRef: RefObject<HTMLElement | null>
  paper: Paper
  currentPage: number
  zoom: number
  activeDemoPage: NonNullable<Paper['demoPages']>[number]
  renderInteractiveText: (text: string, keyPrefix: string) => ReactNode
  snipMode: boolean
  snipBox: { left: number; top: number; width: number; height: number } | null
  onSnipMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void
  onSnipMouseMove: (e: React.MouseEvent<HTMLDivElement>) => void
  onSnipMouseUp: (e: React.MouseEvent<HTMLDivElement>) => void
}

export function DemoPaperArticle({
  demoArticleRef,
  paper,
  currentPage,
  zoom,
  activeDemoPage,
  renderInteractiveText,
  snipMode,
  snipBox,
  onSnipMouseDown,
  onSnipMouseMove,
  onSnipMouseUp,
}: DemoPaperArticleProps) {
  return (
    <article
      ref={demoArticleRef}
      data-pdf-page={currentPage}
      data-demo-article="true"
      className="w-[780px] max-w-none mx-auto shrink-0 rounded-[5px] px-9 sm:px-12 py-10 sm:py-12 select-text relative mb-6"
      style={{
        backgroundColor: 'var(--bg-paper)',
        boxShadow: 'var(--paper-shadow)',
        color: 'var(--text-primary)',
        zoom: zoom / 100,
      }}
    >
      {currentPage === 1 && (
        <header
          className="text-center pb-6 mb-7 space-y-2.5"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <h1 className="font-editorial text-[21px] sm:text-[23px] font-semibold leading-[1.3] tracking-[-0.01em]">
            {paper.title}
          </h1>
          <div
            className="font-editorial text-[13px] leading-relaxed"
            style={{ color: 'var(--text-secondary)' }}
          >
            {paper.authors.join('  ·  ')}
          </div>
          <div className="text-[11.5px] font-mono-code" style={{ color: 'var(--text-muted)' }}>
            {paper.venue} · {paper.year}
            {paper.arxivId ? ` · arXiv:${paper.arxivId}` : ''}
          </div>
        </header>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 gap-8 text-[13.5px] leading-[1.74] font-editorial">
        <div className="space-y-5">
          {activeDemoPage.leftCol.map((sec, sIdx) => (
            <section key={sIdx} className="space-y-2.5">
              <h2 className="font-ui text-[12.5px] font-semibold tracking-wide uppercase">
                {sec.heading}
              </h2>
              {sec.paragraphs.map((p, pIdx) => (
                <p key={pIdx} className="text-justify">
                  {renderInteractiveText(p, `l-${sIdx}-${pIdx}`)}
                </p>
              ))}
              {sec.formula && <MathBlock latex={sec.formula} className="my-2" />}
            </section>
          ))}
        </div>

        <div className="space-y-5">
          {activeDemoPage.rightCol.map((sec, sIdx) => (
            <section key={sIdx} className="space-y-2.5">
              <h2 className="font-ui text-[12.5px] font-semibold tracking-wide uppercase">
                {sec.heading}
              </h2>
              {sec.paragraphs.map((p, pIdx) => (
                <p key={pIdx} className="text-justify">
                  {renderInteractiveText(p, `r-${sIdx}-${pIdx}`)}
                </p>
              ))}
              {sec.formula && <MathBlock latex={sec.formula} className="my-2" />}
            </section>
          ))}
        </div>
      </div>

      <footer
        className="mt-10 pt-3.5 flex items-center justify-between text-[11px]"
        style={{
          borderTop: '1px solid var(--border-soft)',
          color: 'var(--text-muted)',
        }}
      >
        <span>{activeDemoPage.footerLeft ?? paper.venue}</span>
        <span className="font-mono-code">
          {currentPage} / {paper.pageCount}
        </span>
      </footer>

      {snipMode && (
        <PdfSnipSelectionLayer
          box={snipBox}
          rounded
          onMouseDown={onSnipMouseDown}
          onMouseMove={onSnipMouseMove}
          onMouseUp={onSnipMouseUp}
        />
      )}
    </article>
  )
}

interface ZoteroMetadataArticleProps {
  paper: Paper
  renderInteractiveText: (text: string, keyPrefix: string) => ReactNode
  onAttachPdfToPaper?: (paperId: string, file: File) => void
}

export function ZoteroMetadataArticle({
  paper,
  renderInteractiveText,
  onAttachPdfToPaper,
}: ZoteroMetadataArticleProps) {
  return (
    <article
      className="w-full max-w-[780px] rounded-[5px] px-9 sm:px-12 py-10 sm:py-12 select-text space-y-6"
      style={{
        backgroundColor: 'var(--bg-paper)',
        boxShadow: 'var(--paper-shadow)',
        color: 'var(--text-primary)',
      }}
    >
      <header className="space-y-2.5 pb-5" style={{ borderBottom: '1px solid var(--border-soft)' }}>
        <div className="flex items-center gap-2 text-[11px] font-mono-code" style={{ color: 'var(--accent)' }}>
          <span>ZOTERO ENTRY</span>
          {paper.arxivId && <span>· arXiv:{paper.arxivId}</span>}
          {paper.doi && <span>· DOI:{paper.doi}</span>}
        </div>
        <h1 className="font-editorial text-[21px] sm:text-[23px] font-semibold leading-[1.3]">
          {paper.title}
        </h1>
        <div className="font-editorial text-[13px]" style={{ color: 'var(--text-secondary)' }}>
          {paper.authors.length > 0 ? paper.authors.join(' · ') : '未知作者'}
        </div>
        <div className="text-[11.5px] font-mono-code" style={{ color: 'var(--text-muted)' }}>
          {paper.venue} · {paper.year}
        </div>
      </header>

      {paper.abstractText && (
        <section className="space-y-2">
          <h2 className="font-ui text-xs font-semibold tracking-wider uppercase" style={{ color: 'var(--text-muted)' }}>
            摘要（支持术语悬停与划词翻译）
          </h2>
          <p className="font-editorial text-[14px] leading-[1.78] text-justify">
            {renderInteractiveText(paper.abstractText, 'zot-abs')}
          </p>
        </section>
      )}

      <div
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault()
          e.stopPropagation()
          const file = e.dataTransfer.files?.[0]
          if (file && file.type === 'application/pdf' && onAttachPdfToPaper) {
            onAttachPdfToPaper(paper.id, file)
          }
        }}
        className="p-6 rounded-xl text-center space-y-2"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          border: '1.5px dashed var(--border-strong)',
        }}
      >
        <FileUp className="w-7 h-7 mx-auto opacity-75" style={{ color: 'var(--accent)' }} />
        <div className="text-sm font-medium">该 Zotero 条目暂未关联本地 PDF 附件</div>
        <p className="text-xs m-0 leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          可将对应 PDF 文件直接拖到此卡片上绑定阅读；或者在 Zotero 中下载附件后点击左侧刷新按钮重新同步。
        </p>
        {onAttachPdfToPaper && (
          <label
            className="inline-flex items-center gap-1.5 mt-2 px-3.5 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            <FileUp className="w-3.5 h-3.5" />
            <span>选择本地 PDF 绑定到本条目</span>
            <input
              type="file"
              accept="application/pdf,.pdf"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) onAttachPdfToPaper(paper.id, f)
              }}
            />
          </label>
        )}
      </div>
    </article>
  )
}
