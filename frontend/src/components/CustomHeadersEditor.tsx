import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react'
import { ChevronRight, Plus, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { useI18n } from '../i18n'
import type { CustomHeader, ModelProvider } from '../types'

export interface CustomHeaderDraft {
  key: string
  value: string
}

const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const RESERVED_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'upgrade',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'expect',
])
const MAX_CUSTOM_HEADERS = 50

function toDrafts(headers: CustomHeader[] | undefined): CustomHeaderDraft[] {
  return (headers ?? []).map((h) => ({ key: h.key, value: '' }))
}

function headerSignature(headers: CustomHeader[] | undefined): string {
  return (headers ?? [])
    .map((h) => `${h.key}\u0000${h.masked ?? ''}\u0000${h.hasValue ? '1' : '0'}`)
    .join('\u0001')
}

/**
 * 把界面上的草稿行整理成提交给后端的 customHeaders。
 * 空行忽略；留空值且已有同名已保存头时用空 value 表示“保持不变”，
 * 否则要求填写新值（纯新增的请求头不能为空）。
 */
export function buildHeaderPayload(
  rows: CustomHeaderDraft[],
  savedHeaders: CustomHeader[],
  bi: (zh: string, en: string) => string,
): { headers: CustomHeader[] } | { error: string } {
  const headers: CustomHeader[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rows.length; i++) {
    const key = rows[i].key.trim()
    const value = rows[i].value.trim()
    if (!key && !value) continue
    const rowNo = i + 1
    if (!key) {
      return {
        error: bi(`第 ${rowNo} 行请求头缺少名称`, `Header #${rowNo} is missing a name`),
      }
    }
    if (!HEADER_NAME_RE.test(key)) {
      return {
        error: bi(
          `请求头名称「${key}」不合法，只能包含字母、数字和 - _ . 等符号`,
          `Invalid header name "${key}". Use letters, digits and symbols like - _ .`,
        ),
      }
    }
    const lower = key.toLowerCase()
    if (RESERVED_HEADERS.has(lower)) {
      return {
        error: bi(
          `请求头「${key}」由传输层保留，不能自定义`,
          `Header "${key}" is reserved for HTTP transport and cannot be customized`,
        ),
      }
    }
    if (seen.has(lower)) {
      return {
        error: bi(`请求头「${key}」重复了（名称不区分大小写）`, `Duplicate header "${key}" (names are case-insensitive)`),
      }
    }
    seen.add(lower)
    if (/[\r\n\0]/.test(value)) {
      return {
        error: bi(`请求头「${key}」的值不能包含换行或空字符`, `Header "${key}" value cannot contain line breaks or NUL`),
      }
    }
    if (!value) {
      const saved = savedHeaders.find((h) => h.key.toLowerCase() === lower && h.hasValue)
      if (!saved) {
        return {
          error: bi(`请填写请求头「${key}」的值`, `Enter a value for header "${key}"`),
        }
      }
    }
    headers.push({ key, value })
  }
  if (headers.length > MAX_CUSTOM_HEADERS) {
    return {
      error: bi(`自定义请求头最多 ${MAX_CUSTOM_HEADERS} 个`, `At most ${MAX_CUSTOM_HEADERS} custom headers`),
    }
  }
  return { headers }
}

interface CustomHeadersFieldsProps {
  rows: CustomHeaderDraft[]
  onChange: (rows: CustomHeaderDraft[]) => void
  savedHeaders?: CustomHeader[]
  idPrefix: string
  disabled?: boolean
}

/** 纯输入区：已保存端点与新端点共用。 */
export function CustomHeadersFields({
  rows,
  onChange,
  savedHeaders = [],
  idPrefix,
  disabled = false,
}: CustomHeadersFieldsProps) {
  const { bi } = useI18n()
  const inputStyle: CSSProperties = {
    backgroundColor: 'var(--bg-canvas)',
    border: '1px solid var(--border)',
    color: 'var(--text-primary)',
  }
  return (
    <div className="space-y-2" data-custom-headers-fields={idPrefix}>
      {rows.length === 0 ? (
        <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {bi('暂未添加自定义请求头', 'No custom headers yet')}
        </div>
      ) : (
        <div className="space-y-1.5">
          {rows.map((row, idx) => {
            const saved = savedHeaders.find(
              (h) => h.key.toLowerCase() === row.key.trim().toLowerCase() && h.hasValue,
            )
            const valuePlaceholder = saved
              ? bi(`已保存 ${saved.masked ?? '••••••'}，留空保持不变`, `Saved ${saved.masked ?? '••••••'} — leave blank to keep`)
              : bi('值（保存后仅显示掩码）', 'Value (shown masked after save)')
            const missingSavedValue =
              Boolean(row.key.trim()) && !row.value.trim() && !saved && !RESERVED_HEADERS.has(row.key.trim().toLowerCase())
            return (
              <div key={idx} className="flex items-center gap-1.5" data-custom-header-row={idPrefix}>
                <input
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  data-custom-header-key={idPrefix}
                  aria-label={bi('请求头名称', 'Header name')}
                  placeholder={bi('名称，如 HTTP-Referer', 'Name, e.g. HTTP-Referer')}
                  value={row.key}
                  onChange={(e) =>
                    onChange(rows.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                  }
                  className="w-[36%] min-w-0 px-2 py-1 rounded-md text-[11px] font-mono-code outline-none disabled:opacity-60"
                  style={inputStyle}
                />
                <input
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  disabled={disabled}
                  data-custom-header-value={idPrefix}
                  aria-label={bi('请求头值', 'Header value')}
                  placeholder={valuePlaceholder}
                  value={row.value}
                  onChange={(e) =>
                    onChange(rows.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))
                  }
                  className="flex-1 min-w-0 px-2 py-1 rounded-md text-[11px] font-mono-code outline-none disabled:opacity-60"
                  style={{
                    ...inputStyle,
                    borderColor: missingSavedValue ? 'var(--status-warn, var(--border))' : 'var(--border)',
                  }}
                />
                <button
                  type="button"
                  disabled={disabled}
                  data-remove-custom-header={idPrefix}
                  title={bi('移除该请求头（保存后生效）', 'Remove header (takes effect on save)')}
                  aria-label={bi('移除该请求头', 'Remove header')}
                  onClick={() => onChange(rows.filter((_, i) => i !== idx))}
                  className="p-1 rounded-md cursor-pointer shrink-0 disabled:opacity-50"
                  style={{
                    color: 'var(--text-muted)',
                    border: '1px solid var(--border)',
                    backgroundColor: 'var(--bg-canvas)',
                  }}
                >
                  <Trash2 className="w-3 h-3" />
                </button>
              </div>
            )
          })}
        </div>
      )}
      <button
        type="button"
        disabled={disabled || rows.length >= MAX_CUSTOM_HEADERS}
        data-add-custom-header={idPrefix}
        onClick={() => onChange([...rows, { key: '', value: '' }])}
        className="px-2 py-1 rounded-md text-[11px] inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          border: '1px dashed var(--border)',
          color: 'var(--text-secondary)',
        }}
      >
        <Plus className="w-3 h-3" />
        <span>{bi('添加请求头', 'Add header')}</span>
      </button>
    </div>
  )
}

interface CustomHeadersEditorProps {
  providerId: string
  headers: CustomHeader[]
  onSave: (headers: CustomHeader[]) => Promise<ModelProvider | null>
  onToast: (msg: string) => void
}

/** 已保存端点卡片内的自定义请求头区块：独立保存，失败不影响端点其他字段。 */
export function CustomHeadersEditor({
  providerId,
  headers,
  onSave,
  onToast,
}: CustomHeadersEditorProps) {
  const { bi } = useI18n()
  const [rows, setRows] = useState<CustomHeaderDraft[]>(() => toDrafts(headers))
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState(false)
  const bodyId = useId()
  const signature = useMemo(() => headerSignature(headers), [headers])

  // 仅当服务端返回的请求头列表（名称 / 掩码 / 是否有值）变化时同步，
  // 避免同一端点的其他字段更新冲掉用户正在输入的草稿。
  useEffect(() => {
    setRows(toDrafts(headers))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, signature])

  const savedCount = (headers ?? []).filter((h) => h.hasValue).length

  const handleSave = async () => {
    const result = buildHeaderPayload(rows, headers ?? [], bi)
    if ('error' in result) {
      onToast(result.error)
      return
    }
    setSaving(true)
    try {
      const saved = await onSave(result.headers)
      if (saved) {
        setRows(toDrafts(saved.customHeaders))
        onToast(
          result.headers.length > 0
            ? bi('自定义请求头已保存（值已加密存储）', 'Custom headers saved (values stored encrypted)')
            : bi('自定义请求头已清空', 'Custom headers cleared'),
        )
      }
    } finally {
      setSaving(false)
    }
  }

  return (
    <div
      className="rounded-lg p-3 space-y-2"
      data-custom-headers-editor={providerId}
      data-custom-headers-open={open ? 'true' : 'false'}
      style={{
        backgroundColor: 'var(--bg-canvas)',
        border: '1px solid var(--border)',
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          data-custom-headers-toggle={providerId}
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen((v) => !v)}
          className="flex flex-wrap items-center gap-1.5 text-xs font-medium cursor-pointer text-left min-w-0"
          style={{ color: 'var(--text-primary)' }}
        >
          <ChevronRight
            className={`w-3.5 h-3.5 shrink-0 transition-transform ${open ? 'rotate-90' : ''}`}
            style={{ color: 'var(--text-muted)' }}
          />
          <ShieldCheck className="w-3.5 h-3.5" style={{ color: 'var(--status-ok)' }} />
          <span>{bi('自定义请求头', 'Custom Headers')}</span>
          <span
            className="text-[10px] px-1.5 py-0.5 rounded"
            style={{
              backgroundColor: 'var(--bg-surface)',
              border: '1px solid var(--border)',
              color: 'var(--text-muted)',
            }}
          >
            Custom Headers / 额外 Header
          </span>
          <span className="text-[10px] font-normal" style={{ color: 'var(--text-muted)' }}>
            {savedCount > 0
              ? bi(`已保存 ${savedCount} 项`, `${savedCount} saved`)
              : bi('未配置', 'Not configured')}
          </span>
        </button>
        {open && (
          <button
            type="button"
            data-save-custom-headers={providerId}
            disabled={saving}
            onClick={() => void handleSave()}
            className="px-2.5 py-1 rounded-lg text-[11px] font-medium inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
            style={{
              backgroundColor: 'var(--accent)',
              color: '#fff',
            }}
          >
            <RefreshCw className={`w-3 h-3 ${saving ? 'animate-spin' : ''}`} />
            <span>{saving ? bi('保存中…', 'Saving…') : bi('保存请求头', 'Save Headers')}</span>
          </button>
        )}
      </div>
      <div
        id={bodyId}
        hidden={!open}
        className="space-y-2"
        data-custom-headers-body={providerId}
      >
        <p className="text-[11px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
          {bi(
            '随模型请求一并发送（如 OpenRouter 的 HTTP-Referer、X-Title，或自定义鉴权头）。值使用本机加密后存储，界面仅显示掩码；留空并保存可保持原值，移除行后需点击保存。',
            'Sent with every model request (e.g. OpenRouter HTTP-Referer, X-Title, or custom auth headers). Values are stored encrypted locally and only shown masked; leave a value blank to keep it, and save after removing rows.',
          )}
        </p>
        <CustomHeadersFields
          rows={rows}
          onChange={setRows}
          savedHeaders={headers ?? []}
          idPrefix={providerId}
          disabled={saving}
        />
      </div>
    </div>
  )
}
