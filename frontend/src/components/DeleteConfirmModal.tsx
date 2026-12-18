import { useEffect, useState } from 'react'
import { AlertTriangle, Trash2, X } from 'lucide-react'
import { useI18n } from '../i18n'

interface DeleteConfirmModalProps {
  open: boolean
  title: string
  description: string
  warningNote?: string
  confirmLabel: string
  isPermanent?: boolean
  onCancel: () => void
  onConfirm: (dontAskAgain: boolean) => void
}

export function DeleteConfirmModal({
  open,
  title,
  description,
  warningNote,
  confirmLabel,
  isPermanent = false,
  onCancel,
  onConfirm,
}: DeleteConfirmModalProps) {
  const { bi } = useI18n()
  const [dontAskAgain, setDontAskAgain] = useState(false)

  useEffect(() => {
    if (!open) return
    setDontAskAgain(false)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onCancel()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onCancel])

  if (!open) return null

  return (
    <div
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={onCancel}
    >
      <div
        data-delete-confirm-modal="true"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
        className="animate-bubble w-full max-w-md overflow-hidden rounded-2xl border shadow-2xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
      >
        <div
          className="flex items-center justify-between px-5 py-3.5"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <div className="flex items-center gap-2">
            {isPermanent ? (
              <AlertTriangle className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
            ) : (
              <Trash2 className="h-4 w-4 shrink-0" style={{ color: 'var(--accent)' }} />
            )}
            <h3 className="text-[14px] font-semibold">{title}</h3>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="rounded-lg p-1 cursor-pointer transition-opacity hover:opacity-75"
            style={{ color: 'var(--text-muted)' }}
            aria-label={bi('关闭', 'Close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-2.5 px-5 py-4 text-[13px] leading-relaxed">
          <p style={{ color: 'var(--text-primary)' }}>{description}</p>
          {warningNote && (
            <div
              className="rounded-xl px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              {warningNote}
            </div>
          )}
        </div>

        <div
          className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            borderTop: '1px solid var(--border-soft)',
          }}
        >
          <label
            className="flex cursor-pointer items-center gap-1.5 text-[12px] select-none"
            style={{ color: 'var(--text-secondary)' }}
          >
            <input
              type="checkbox"
              data-delete-dont-ask="true"
              checked={dontAskAgain}
              onChange={(e) => setDontAskAgain(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            <span>{bi('下次不再询问', "Don't ask again")}</span>
          </label>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-delete-cancel="true"
              onClick={onCancel}
              className="rounded-lg px-3.5 py-1.5 text-[12.5px] font-medium cursor-pointer transition-colors"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              {bi('取消', 'Cancel')}
            </button>
            <button
              type="button"
              data-delete-confirm="true"
              onClick={() => onConfirm(dontAskAgain)}
              className="rounded-lg px-4 py-1.5 text-[12.5px] font-medium text-white cursor-pointer transition-opacity hover:opacity-90"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {confirmLabel}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
