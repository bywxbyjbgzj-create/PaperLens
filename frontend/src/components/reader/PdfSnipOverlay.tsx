import { Crop, FileUp, X } from 'lucide-react'
import { useI18n } from '../../i18n'

export function PdfDragDropOverlay() {
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center backdrop-blur-[2px]"
      style={{ backgroundColor: 'rgba(34, 32, 30, 0.22)' }}
    >
      <div
        className="px-8 py-6 rounded-2xl flex flex-col items-center gap-2.5 text-center"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '2px dashed var(--accent)',
          boxShadow: 'var(--modal-shadow)',
        }}
      >
        <FileUp className="w-8 h-8" style={{ color: 'var(--accent)' }} />
        <div className="text-sm font-semibold">松开鼠标即可立即导入并渲染该 PDF</div>
        <div className="text-xs" style={{ color: 'var(--text-muted)' }}>
          自动匹配本地 AI/CS 术语库，直接支持光标悬停解释
        </div>
      </div>
    </div>
  )
}

interface PdfSnipModeBannerProps {
  onExitSnipMode: () => void
}

export function PdfSnipModeBanner({ onExitSnipMode }: PdfSnipModeBannerProps) {
  const { bi } = useI18n()
  return (
    <div
      className="animate-bubble fixed top-[62px] left-1/2 -translate-x-1/2 z-[45] px-3.5 py-1.5 rounded-full text-xs font-medium flex items-center gap-2"
      style={{
        backgroundColor: 'var(--bg-elevated)',
        border: '1px solid var(--accent-border)',
        color: 'var(--accent)',
        boxShadow: 'var(--popover-shadow)',
      }}
    >
      <Crop className="w-3.5 h-3.5" />
      <span>
        {bi(
          '拖动鼠标框选公式或图表，松手即识别讲解 · 按 Esc 退出',
          'Drag to snip an equation or chart · Release to analyze · Esc to exit',
        )}
      </span>
      <button
        onClick={onExitSnipMode}
        className="p-0.5 rounded-full cursor-pointer hover:opacity-75"
        style={{ color: 'var(--text-muted)' }}
      >
        <X className="w-3.5 h-3.5" />
      </button>
    </div>
  )
}

interface PdfSnipSelectionLayerProps {
  box: { left: number; top: number; width: number; height: number } | null
  rounded?: boolean
  onMouseDown: (e: React.MouseEvent<HTMLDivElement>) => void
  onMouseMove: (e: React.MouseEvent<HTMLDivElement>) => void
  onMouseUp: (e: React.MouseEvent<HTMLDivElement>) => void
}

export function PdfSnipSelectionLayer({
  box,
  rounded = false,
  onMouseDown,
  onMouseMove,
  onMouseUp,
}: PdfSnipSelectionLayerProps) {
  return (
    <div
      onMouseDown={onMouseDown}
      onMouseMove={onMouseMove}
      onMouseUp={onMouseUp}
      className={`absolute inset-0 z-30 cursor-crosshair select-none${rounded ? ' rounded-[5px]' : ''}`}
      style={{ backgroundColor: 'rgba(34, 32, 30, 0.08)' }}
    >
      {box && (
        <div
          className="absolute pointer-events-none"
          style={{
            left: box.left,
            top: box.top,
            width: box.width,
            height: box.height,
            border: '1.5px dashed var(--accent)',
            backgroundColor: 'var(--accent-soft)',
          }}
        />
      )}
    </div>
  )
}
