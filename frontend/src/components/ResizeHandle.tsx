import { useState } from 'react'

interface ResizeHandleProps {
  side: 'left' | 'right'
  onResize: (deltaPx: number) => void
  onReset: () => void
}

export function ResizeHandle({ side, onResize, onReset }: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false)

  const handleMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault()
    let lastX = e.clientX
    setDragging(true)

    const prevCursor = document.body.style.cursor
    const prevUserSelect = document.body.style.userSelect
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'

    const handleMouseMove = (ev: MouseEvent) => {
      const dx = ev.clientX - lastX
      lastX = ev.clientX
      if (dx !== 0) {
        onResize(side === 'left' ? dx : -dx)
      }
    }

    const handleMouseUp = () => {
      window.removeEventListener('mousemove', handleMouseMove)
      window.removeEventListener('mouseup', handleMouseUp)
      document.body.style.cursor = prevCursor
      document.body.style.userSelect = prevUserSelect
      setDragging(false)
    }

    window.addEventListener('mousemove', handleMouseMove)
    window.addEventListener('mouseup', handleMouseUp)
  }

  return (
    <div
      role="separator"
      aria-orientation="vertical"
      onMouseDown={handleMouseDown}
      onDoubleClick={onReset}
      title="拖动调整宽度，双击恢复默认"
      className="w-[7px] -mx-[3px] shrink-0 cursor-col-resize relative z-20 group select-none flex items-center justify-center"
    >
      <div
        className={`w-[2px] h-full transition-colors duration-150 ${
          dragging ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
        }`}
        style={{ backgroundColor: dragging ? 'var(--resize-active)' : 'var(--resize-hover)' }}
      />
    </div>
  )
}
