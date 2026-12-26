import { useEffect, useState } from 'react'
import { ArrowUpRight, BookOpenCheck, CornerDownRight, Loader2, X } from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import { altKeyLabel, isMacPlatform } from '../utils/platform'
import type { ActiveXrefHover, XrefKind } from '../types'

interface XrefPreviewCardProps {
  paperId: string
  hover: ActiveXrefHover | null
  onMouseEnter: () => void
  onMouseLeave: () => void
  onClose: () => void
  onJumpTo: (targetPage: number, targetNy?: number) => void
  onOpenMatchedPaper?: (matchedPaperId: string) => void
}

const KIND_LABEL: Record<XrefKind, { zh: string; en: string }> = {
  fig: { zh: '图表', en: 'Figure' },
  table: { zh: '表格', en: 'Table' },
  eq: { zh: '公式', en: 'Eq.' },
  sec: { zh: '章节', en: 'Sec.' },
  ref: { zh: '引文', en: 'Ref' },
  thm: { zh: '定理', en: 'Thm.' },
  other: { zh: '引用', en: 'Link' },
}

export function XrefPreviewCard({
  paperId,
  hover,
  onMouseEnter,
  onMouseLeave,
  onClose,
  onJumpTo,
  onOpenMatchedPaper,
}: XrefPreviewCardProps) {
  const { bi, isEn } = useI18n()
  const backHint = isMacPlatform() ? `${altKeyLabel(true)}←` : `${altKeyLabel(false)}+←`
  const [imgLoaded, setImgLoaded] = useState(false)
  const [imgError, setImgError] = useState(false)

  const cropUrl = hover
    ? api.getPaperCropUrl(
        paperId,
        hover.xref.targetPage,
        hover.xref.targetNy,
        hover.xref.kind,
      )
    : ''

  useEffect(() => {
    setImgLoaded(false)
    setImgError(false)
  }, [cropUrl])

  if (!hover) return null

  const { xref, anchorRect } = hover
  const cardWidth = 368
  const gap = 6
  const estHeight = 220

  let left = anchorRect.left
  if (left + cardWidth > window.innerWidth - 16) {
    left = window.innerWidth - cardWidth - 16
  }
  if (left < 16) left = 16

  const placeAbove =
    anchorRect.bottom + gap + estHeight > window.innerHeight - 16 && anchorRect.top > 240
  const top = Math.max(56, anchorRect.bottom + gap)
  const bottom = Math.max(16, window.innerHeight - anchorRect.top + gap)

  return (
    <div
      data-xref-preview="true"
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      onClick={(e) => e.stopPropagation()}
      className="animate-bubble fixed z-50 rounded-xl"
      style={{
        left,
        ...(placeAbove ? { bottom } : { top }),
        width: cardWidth,
        maxWidth: 'calc(100vw - 32px)',
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--border)',
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      {/* Invisible 12px bridge facing the link so mouse movement into card stays uninterrupted */}
      <div
        aria-hidden="true"
        className={`absolute left-0 right-0 h-3 ${placeAbove ? '-bottom-3' : '-top-3'}`}
      />

      <div className="px-3 py-2.5 space-y-2">
        {/* Compact Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span
              className="px-1.5 py-0.5 rounded-full text-[10px] font-medium shrink-0"
              style={{
                backgroundColor: 'var(--badge-l1-bg)',
                color: 'var(--badge-l1-fg)',
              }}
            >
              {isEn ? KIND_LABEL[xref.kind]?.en ?? 'Link' : KIND_LABEL[xref.kind]?.zh ?? '引用'}
            </span>
            <span className="text-xs font-semibold truncate">{xref.label}</span>
            <span className="text-[11px] font-mono-code shrink-0" style={{ color: 'var(--text-muted)' }}>
              · P.{xref.targetPage}
            </span>
          </div>

          <div className="flex items-center gap-1 shrink-0">
            <button
              onClick={() => {
                onJumpTo(xref.targetPage, xref.targetNy)
                onClose()
              }}
              className="px-2 py-0.5 rounded-md text-[11px] font-medium flex items-center gap-1 cursor-pointer transition-colors"
              style={{
                backgroundColor: 'var(--accent-soft)',
                border: '1px solid var(--accent-border)',
                color: 'var(--accent)',
              }}
              title={bi(
                `跳转到第 ${xref.targetPage} 页对应位置（可用 ${backHint} 返回）`,
                `Jump to page ${xref.targetPage} (press ${backHint} to return)`,
              )}
            >
              <CornerDownRight className="w-3 h-3" />
              <span>{bi('跳转', 'Jump')}</span>
            </button>
            <button
              onClick={onClose}
              className="p-0.5 rounded cursor-pointer hover:opacity-75"
              style={{ color: 'var(--text-muted)' }}
              title={bi('关闭预览', 'Close preview')}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>

        {/* Original PDF Cropped Region (High DPI) */}
        <div
          className="relative rounded-lg overflow-hidden min-h-[72px] max-h-[260px] overflow-y-auto flex items-center justify-center"
          style={{
            backgroundColor: 'var(--bg-paper)',
            border: '1px solid var(--border-soft)',
          }}
        >
          {!imgLoaded && !imgError && (
            <div className="py-6 flex items-center gap-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              <span>
                {bi(`正在截取第 ${xref.targetPage} 页原位区域…`, `Cropping region from page ${xref.targetPage}…`)}
              </span>
            </div>
          )}
          {!imgError && (
            <img
              src={cropUrl}
              alt={`${xref.label} 原位预览`}
              onLoad={() => setImgLoaded(true)}
              onError={() => setImgError(true)}
              className={`w-full h-auto block pdf-canvas-adaptive ${imgLoaded ? '' : 'hidden'}`}
            />
          )}
          {imgError && (
            <div className="p-3 text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
              {xref.refSnippet ||
                bi(
                  `暂无法截取预览图像，可点击上方「跳转」查看第 ${xref.targetPage} 页原文。`,
                  `Preview unavailable. Click "Jump" above to view page ${xref.targetPage}.`,
                )}
            </div>
          )}
        </div>

        {/* If bibliography citation matches an existing paper in user's local library */}
        {xref.kind === 'ref' && xref.matchedPaperId && onOpenMatchedPaper && (
          <button
            onClick={() => {
              onOpenMatchedPaper(xref.matchedPaperId!)
              onClose()
            }}
            className="w-full px-2.5 py-1.5 rounded-lg text-[11.5px] font-medium flex items-center justify-between gap-2 cursor-pointer transition-colors"
            style={{
              backgroundColor: 'var(--badge-l2-bg)',
              color: 'var(--badge-l2-fg)',
            }}
          >
            <span className="flex items-center gap-1.5 min-w-0 truncate">
              <BookOpenCheck className="w-3.5 h-3.5 shrink-0" />
              <span className="truncate">
                {bi('打开库内文献：', 'Open library paper: ')}
                {xref.matchedPaperTitle || bi('对应论文', 'Matched paper')}
              </span>
            </span>
            <ArrowUpRight className="w-3.5 h-3.5 shrink-0" />
          </button>
        )}
      </div>
    </div>
  )
}
