import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import {
  AlertCircle,
  Download,
  Globe,
  Languages,
  RefreshCw,
  Trash2,
} from 'lucide-react'
import { api } from '../../api/client'
import { useI18n } from '../../i18n'
import type {
  HoverTriggerMode,
  IngestPreferences,
  NetworkProxyConfig,
  SystemInfo,
  ThemeMode,
} from '../../types'
import { formatShortcutEvent } from '../../utils/shortcut'

type TranslationCacheStatsState =
  | { status: 'loading' }
  | { status: 'ready'; count: number }
  | { status: 'error'; message: string }

interface AppearanceTabProps {
  open: boolean
  theme: ThemeMode
  onSetTheme: (t: ThemeMode) => void
  showUnderlines: boolean
  onSetShowUnderlines: (v: boolean) => void
  triggerMode: HoverTriggerMode
  onSetTriggerMode: (m: HoverTriggerMode) => void
  snipShortcut: string
  onSetSnipShortcut: (shortcut: string) => void
  confirmBeforeDelete: boolean
  onSetConfirmBeforeDelete: (v: boolean) => void
  ingestPrefs: IngestPreferences
  onUpdateIngestPrefs: (patch: Partial<IngestPreferences>) => Promise<void> | void
  systemInfo: SystemInfo | null
  netConfig: NetworkProxyConfig
  setNetConfig: Dispatch<SetStateAction<NetworkProxyConfig>>
  onToast: (msg: string) => void
}

export function AppearanceTab({
  open,
  theme,
  onSetTheme,
  showUnderlines,
  onSetShowUnderlines,
  triggerMode,
  onSetTriggerMode,
  snipShortcut,
  onSetSnipShortcut,
  confirmBeforeDelete,
  onSetConfirmBeforeDelete,
  ingestPrefs,
  onUpdateIngestPrefs,
  systemInfo,
  netConfig,
  setNetConfig,
  onToast,
}: AppearanceTabProps) {
  const { lang, setLang, bi } = useI18n()
  const [recordingShortcut, setRecordingShortcut] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [stripKeysOnBackup, setStripKeysOnBackup] = useState(false)
  const [savingNet, setSavingNet] = useState(false)
  const [resettingOverride, setResettingOverride] = useState(false)
  const [translationCache, setTranslationCache] = useState<TranslationCacheStatsState>({
    status: 'loading',
  })
  const [clearingTranslationCache, setClearingTranslationCache] = useState(false)
  const [translationCacheClearError, setTranslationCacheClearError] = useState<string | null>(null)
  const cacheStatsReqId = useRef(0)

  const loadTranslationCacheStats = async () => {
    const reqId = ++cacheStatsReqId.current
    setTranslationCache({ status: 'loading' })
    setTranslationCacheClearError(null)
    try {
      const stats = await api.getTranslationCacheStats()
      if (cacheStatsReqId.current !== reqId) return
      setTranslationCache({ status: 'ready', count: stats.count })
    } catch (err) {
      if (cacheStatsReqId.current !== reqId) return
      setTranslationCache({
        status: 'error',
        message:
          err instanceof Error && err.message
            ? err.message
            : bi('读取翻译缓存条数失败', 'Failed to read translation cache'),
      })
    }
  }

  useEffect(() => {
    if (!open) return
    void loadTranslationCacheStats()
  }, [open])

  useEffect(() => {
    if (!recordingShortcut) return
    const handleKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()
      if (e.key === 'Escape') {
        setRecordingShortcut(false)
        return
      }
      const formatted = formatShortcutEvent(e)
      if (!formatted) return
      onSetSnipShortcut(formatted)
      setRecordingShortcut(false)
      onToast(
        bi(
          `已将公式/图表框选快捷键设为 ${formatted}`,
          `Formula/chart snip shortcut set to ${formatted}`,
        ),
      )
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [recordingShortcut, onSetSnipShortcut, onToast, bi])

  const handleDownloadBackup = async () => {
    setBackingUp(true)
    try {
      const resp = await fetch(`/api/system/backup${stripKeysOnBackup ? '?stripKeys=true' : ''}`)
      if (!resp.ok) throw new Error(bi('生成备份失败', 'Backup failed'))
      const blob = await resp.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      const suffix = stripKeysOnBackup ? '-nokeys' : ''
      a.download = `PaperLens-backup-${new Date().toISOString().slice(0, 10)}${suffix}.zip`
      document.body.appendChild(a)
      a.click()
      a.remove()
      URL.revokeObjectURL(url)
      onToast(
        stripKeysOnBackup
          ? bi('已导出脱敏备份包（已剔除 API Key）', 'Sanitized backup ZIP exported (API keys stripped)')
          : bi('文献库快照备份包（ZIP）已开始下载', 'Library backup ZIP download started'),
      )
    } catch (err) {
      onToast(err instanceof Error ? err.message : bi('备份导出失败', 'Backup export failed'))
    } finally {
      setBackingUp(false)
    }
  }

  const handleClearTranslationCache = async () => {
    if (clearingTranslationCache) return
    const confirmed = window.confirm(
      bi(
        '确定清空全部翻译缓存吗？只清空翻译缓存，不会删除已保存的翻译笔记。',
        'Clear all translation cache entries? This only clears cached translations and will not delete saved translation notes.',
      ),
    )
    if (!confirmed) return
    setClearingTranslationCache(true)
    setTranslationCacheClearError(null)
    let deleted = 0
    try {
      const res = await api.clearTranslationCache()
      deleted = res.deleted
    } catch (err) {
      const message =
        err instanceof Error && err.message
          ? err.message
          : bi('清空翻译缓存失败', 'Failed to clear translation cache')
      setTranslationCacheClearError(message)
      onToast(bi(`清空翻译缓存失败：${message}`, `Failed to clear translation cache: ${message}`))
      setClearingTranslationCache(false)
      return
    }
    onToast(
      bi(
        `已清空 ${deleted} 条翻译缓存，已保存的翻译笔记不受影响`,
        `Cleared ${deleted} translation cache ${deleted === 1 ? 'entry' : 'entries'}; saved translation notes are untouched`,
      ),
    )
    try {
      await loadTranslationCacheStats()
    } finally {
      setClearingTranslationCache(false)
    }
  }

  return (
    <div className="space-y-4 text-xs">
      {/* Interface Language Switcher */}
      <div
        className="p-4 rounded-xl flex flex-wrap items-center justify-between gap-4"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="flex items-start gap-2.5">
          <Languages className="w-4 h-4 mt-0.5 shrink-0" style={{ color: 'var(--accent)' }} />
          <div>
            <div className="text-[13px] font-semibold">
              {bi('界面语言 · Interface Language', 'Interface Language · 界面语言')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '即时切换中英文界面文案（不影响你的论文原文、笔记与自定义文件夹名）',
                'Instantly switch UI language without altering papers, notes, or custom folders',
              )}
            </div>
          </div>
        </div>
        <div
          className="inline-flex p-1 rounded-lg shrink-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            type="button"
            data-lang-zh="true"
            onClick={() => {
              setLang('zh-CN')
              onToast('界面语言已切换为简体中文')
            }}
            className="px-3 py-1 rounded-md font-medium cursor-pointer transition-colors"
            style={{
              backgroundColor: lang === 'zh-CN' ? 'var(--bg-surface)' : 'transparent',
              color: lang === 'zh-CN' ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            简体中文
          </button>
          <button
            type="button"
            data-lang-en="true"
            onClick={() => {
              setLang('en')
              onToast('Interface language switched to English')
            }}
            className="px-3 py-1 rounded-md font-medium cursor-pointer transition-colors"
            style={{
              backgroundColor: lang === 'en' ? 'var(--bg-surface)' : 'transparent',
              color: lang === 'en' ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            English
          </button>
        </div>
      </div>

      {/* Theme */}
      <div
        className="p-4 rounded-xl flex flex-wrap items-center justify-between gap-4"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div>
          <div className="text-[13px] font-semibold">
            {bi('界面主题（温润人文纸感）', 'Appearance Theme (Warm Editorial)')}
          </div>
          <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
            {bi(
              '暖米白纸感与暖深色护眼模式一键切换（深色下 PDF 自动柔和反色）',
              'Warm cream paper light mode & charcoal eye-care dark mode (auto soft PDF invert)',
            )}
          </div>
        </div>
        <div
          className="inline-flex p-1 rounded-lg shrink-0"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border)',
          }}
        >
          <button
            onClick={() => onSetTheme('light')}
            className="px-3 py-1 rounded-md font-medium cursor-pointer"
            style={{
              backgroundColor: theme === 'light' ? 'var(--bg-surface)' : 'transparent',
              color: theme === 'light' ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            {bi('暖米白浅色', 'Warm Light')}
          </button>
          <button
            onClick={() => onSetTheme('dark')}
            className="px-3 py-1 rounded-md font-medium cursor-pointer"
            style={{
              backgroundColor: theme === 'dark' ? 'var(--bg-surface)' : 'transparent',
              color: theme === 'dark' ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            {bi('暖深色护眼', 'Warm Dark')}
          </button>
        </div>
      </div>

      {/* Reading interaction prefs */}
      <div
        className="p-4 rounded-xl space-y-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[13px] font-semibold">
              {bi('术语极淡虚线下划线', 'Subtle Term Underlines')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '关闭后进入纯无痕原貌模式，但光标移到术语上依然正常触发解释',
                'Hide dashed underlines for distraction-free reading; hovering still triggers definitions',
              )}
            </div>
          </div>
          <button
            onClick={() => onSetShowUnderlines(!showUnderlines)}
            className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
            style={{
              backgroundColor: showUnderlines ? 'var(--accent-soft)' : 'var(--bg-canvas)',
              border: `1px solid ${showUnderlines ? 'var(--accent-border)' : 'var(--border)'}`,
              color: showUnderlines ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            {showUnderlines ? bi('已开启', 'On') : bi('已关闭', 'Off')}
          </button>
        </div>

        <label
          className="pt-3 flex items-center justify-between gap-3 cursor-pointer"
          style={{ borderTop: '1px solid var(--border-soft)' }}
        >
          <span>
            <span className="block text-[13px] font-semibold">
              {bi('翻译时补齐残句', 'Complete partial sentences')}
            </span>
            <span className="block mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '只补到当前句边界。关闭后仅翻译划选文字。',
                'Extend incomplete selections to sentence boundaries. Turn off to translate only selected text.',
              )}
            </span>
          </span>
          <input
            type="checkbox"
            data-translate-complete="true"
            style={{ accentColor: 'var(--accent)' }}
            defaultChecked={localStorage.getItem('pl_translate_complete') !== 'false'}
            onChange={(e) =>
              localStorage.setItem('pl_translate_complete', String(e.target.checked))
            }
          />
        </label>

        <div
          className="pt-3 flex flex-wrap items-center justify-between gap-2"
          style={{ borderTop: '1px solid var(--border-soft)' }}
        >
          <div>
            <div className="text-[13px] font-semibold">
              {bi('默认悬停触发方式', 'Term Hover Trigger')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '也可随时在阅读器顶栏一键切换',
                'Also switchable anytime in the reader top bar',
              )}
            </div>
          </div>
          <div
            className="inline-flex p-1 rounded-lg shrink-0"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
            }}
          >
            {(
              [
                { id: 'auto', label: bi('自动 (~280ms)', 'Auto (~280ms)') },
                { id: 'alt', label: bi('Alt + 悬停', 'Alt + Hover') },
                { id: 'click', label: bi('单击触发', 'Click') },
              ] as const
            ).map((m) => (
              <button
                key={m.id}
                onClick={() => onSetTriggerMode(m.id)}
                className="px-2.5 py-1 rounded-md font-medium cursor-pointer"
                style={{
                  backgroundColor: triggerMode === m.id ? 'var(--bg-surface)' : 'transparent',
                  color: triggerMode === m.id ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                {m.label}
              </button>
            ))}
          </div>
        </div>

        <div
          className="pt-3 flex flex-wrap items-center justify-between gap-3"
          style={{ borderTop: '1px solid var(--border-soft)' }}
        >
          <div>
            <div className="text-[13px] font-semibold">
              {bi('框选公式 / 图表快捷键', 'Formula / Chart Snip Shortcut')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '阅读时按下快捷键即可拉框截取公式或图表（需包含 Ctrl / Alt / Shift 或功能键）',
                'Press during reading to capture an equation or chart (include Ctrl / Alt / Shift or F-key)',
              )}
            </div>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              onClick={() => setRecordingShortcut((v) => !v)}
              className="px-3 py-1.5 rounded-lg font-mono-code font-medium cursor-pointer transition-colors"
              style={{
                backgroundColor: recordingShortcut ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                border: `1px solid ${recordingShortcut ? 'var(--accent-border)' : 'var(--border)'}`,
                color: recordingShortcut ? 'var(--accent)' : 'var(--text-primary)',
              }}
            >
              {recordingShortcut
                ? bi('请按下组合键 (Esc 取消)…', 'Press shortcut (Esc to cancel)…')
                : snipShortcut}
            </button>
            {snipShortcut !== 'Alt+Q' && (
              <button
                onClick={() => {
                  onSetSnipShortcut('Alt+Q')
                  setRecordingShortcut(false)
                  onToast(bi('已恢复默认快捷键 Alt+Q', 'Reset shortcut to Alt+Q'))
                }}
                className="px-2 py-1.5 rounded-lg cursor-pointer"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  border: '1px solid var(--border)',
                  color: 'var(--text-secondary)',
                }}
              >
                {bi('恢复默认', 'Reset')}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Library & Import Preferences */}
      <div
        className="p-4 rounded-xl space-y-3"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="text-[13px] font-semibold">
          {bi('文献库与导入自动化', 'Library & Import Preferences')}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[12.5px] font-medium">
              {bi('删除论文前弹窗确认', 'Confirm Before Deleting Papers')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '如果在删除弹窗中勾选了「下次不再询问」，可随时在此处重新开启',
                'Re-enable here anytime if you previously checked "Don\'t ask again"',
              )}
            </div>
          </div>
          <button
            type="button"
            data-toggle-confirm-delete="true"
            onClick={() => {
              const next = !confirmBeforeDelete
              onSetConfirmBeforeDelete(next)
              onToast(
                next
                  ? bi('已开启删除论文前确认弹窗', 'Delete confirmation enabled')
                  : bi('已关闭删除论文前确认弹窗', 'Delete confirmation disabled'),
              )
            }}
            className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
            style={{
              backgroundColor: confirmBeforeDelete
                ? 'var(--accent-soft)'
                : 'var(--bg-canvas)',
              border: `1px solid ${confirmBeforeDelete ? 'var(--accent-border)' : 'var(--border)'}`,
              color: confirmBeforeDelete ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            {confirmBeforeDelete ? bi('已开启', 'On') : bi('已关闭', 'Off')}
          </button>
        </div>

        <div
          className="pt-3 flex flex-wrap items-center justify-between gap-2"
          style={{ borderTop: '1px solid var(--border-soft)' }}
        >
          <div>
            <div className="text-[12.5px] font-medium">
              {bi('文档加入后默认生成全文导读', 'Auto-Generate Full-Text Summary on Import')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '上传 PDF、文件夹导入、arXiv 导入或 Zotero 新同步带 PDF 论文时，在后台排队生成中文导读',
                'Queue background AI summary generation for newly imported or synced PDFs (off by default)',
              )}
            </div>
          </div>
          <button
            type="button"
            data-toggle-auto-summary="true"
            onClick={() =>
              void onUpdateIngestPrefs({
                autoSummaryOnImport: !ingestPrefs.autoSummaryOnImport,
              })
            }
            className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
            style={{
              backgroundColor: ingestPrefs.autoSummaryOnImport
                ? 'var(--accent-soft)'
                : 'var(--bg-canvas)',
              border: `1px solid ${ingestPrefs.autoSummaryOnImport ? 'var(--accent-border)' : 'var(--border)'}`,
              color: ingestPrefs.autoSummaryOnImport
                ? 'var(--accent)'
                : 'var(--text-secondary)',
            }}
          >
            {ingestPrefs.autoSummaryOnImport ? bi('已开启', 'On') : bi('已关闭', 'Off')}
          </button>
        </div>

        <div
          className="pt-3 flex flex-wrap items-center justify-between gap-2"
          style={{ borderTop: '1px solid var(--border-soft)' }}
        >
          <div>
            <div className="text-[12.5px] font-medium">
              {bi(
                '文档加入后默认建立关键词 / 术语检索索引',
                'Auto-Build Keyword & Term Index on Import',
              )}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '关闭后导入速度更快，仅在首次打开阅读该 PDF 时按需建立全文检索与术语定位索引',
                'When off, imports skip full-text/term indexing until the PDF is first opened',
              )}
            </div>
          </div>
          <button
            type="button"
            data-toggle-auto-index="true"
            onClick={() =>
              void onUpdateIngestPrefs({
                autoIndexOnImport: !ingestPrefs.autoIndexOnImport,
              })
            }
            className="px-3 py-1.5 rounded-lg font-medium cursor-pointer shrink-0"
            style={{
              backgroundColor: ingestPrefs.autoIndexOnImport
                ? 'var(--accent-soft)'
                : 'var(--bg-canvas)',
              border: `1px solid ${ingestPrefs.autoIndexOnImport ? 'var(--accent-border)' : 'var(--border)'}`,
              color: ingestPrefs.autoIndexOnImport
                ? 'var(--accent)'
                : 'var(--text-secondary)',
            }}
          >
            {ingestPrefs.autoIndexOnImport ? bi('已开启', 'On') : bi('已关闭', 'Off')}
          </button>
        </div>
      </div>

      {/* Font Stack */}
      <div
        className="p-4 rounded-xl space-y-1.5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="text-[13px] font-semibold">
          {bi('当前字体栈（已离线打包）', 'Bundled Offline Typography')}
        </div>
        <div className="font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {bi('界面控件：Inter + Noto Sans SC', 'UI Controls: Inter + Noto Sans SC')}
        </div>
        <div className="font-editorial text-[13px]" style={{ color: 'var(--text-secondary)' }}>
          {bi(
            '导读与术语释义：Source Serif 4 + 思源宋体 — 温润清晰、久读舒缓。',
            'Editorial & Glossary: Source Serif 4 — calm, crisp typography built for deep reading.',
          )}
        </div>
        <div className="font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {bi('公式与编号：JetBrains Mono', 'Code & IDs: JetBrains Mono')}
        </div>
      </div>

      {/* Data Dir & Backup */}
      <div
        className="p-4 rounded-xl space-y-2.5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="text-[13px] font-semibold">
            {bi('数据目录、备份与安全', 'Data Directory, Backup & Security')}
          </div>
          {systemInfo && (
            <span className="font-mono-code text-[11px]" style={{ color: 'var(--text-muted)' }}>
              v{systemInfo.version}
            </span>
          )}
        </div>
        <div
          className="px-2.5 py-1.5 rounded-lg font-mono-code text-[11px] break-all"
          style={{
            backgroundColor: 'var(--bg-canvas)',
            border: '1px solid var(--border-soft)',
            color: 'var(--text-secondary)',
          }}
        >
          {bi('当前数据目录：', 'Data directory: ')}
          {systemInfo?.dataDir ?? bi('加载中…', 'Loading…')}
        </div>
        <label className="flex items-center gap-2 text-[11.5px] cursor-pointer select-none">
          <input
            type="checkbox"
            checked={stripKeysOnBackup}
            onChange={(e) => setStripKeysOnBackup(e.target.checked)}
            className="accent-[var(--accent)]"
          />
          <span style={{ color: 'var(--text-secondary)' }}>
            {bi(
              '导出备份时剔除 API Key（适合跨机迁移或分享文献库）',
              'Strip API keys from backup snapshot (recommended for sharing or migration)',
            )}
          </span>
        </label>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {bi(
              '升级或重装不会覆盖此处数据；密钥默认受本机 DPAPI 加密保护',
              'Upgrades preserve this folder; keys are protected at rest via Windows DPAPI',
            )}
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              onClick={() => void handleDownloadBackup()}
              disabled={backingUp}
              className="px-2.5 py-1 rounded-lg font-medium flex items-center gap-1 cursor-pointer disabled:opacity-60"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Download className="w-3.5 h-3.5" />
              <span>
                {backingUp
                  ? bi('正在打包…', 'Exporting…')
                  : bi('一键备份 (.zip)', 'Backup (.zip)')}
              </span>
            </button>
            {window.paperlensDesktop?.isDesktop && (
              <>
                {systemInfo?.dataDir && (
                  <button
                    onClick={() => void window.paperlensDesktop?.openPath(systemInfo.dataDir)}
                    className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      border: '1px solid var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  >
                    {bi('打开数据目录', 'Open Folder')}
                  </button>
                )}
                <button
                  onClick={() => void window.paperlensDesktop?.openDocs()}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{
                    backgroundColor: 'var(--accent-soft)',
                    border: '1px solid var(--accent-border)',
                    color: 'var(--accent)',
                  }}
                >
                  {bi('查看使用说明书', 'Open Guide')}
                </button>
                <button
                  onClick={() => void window.paperlensDesktop?.openLicenses?.()}
                  className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {bi('许可与源码', 'Licenses & Source')}
                </button>
              </>
            )}
          </div>
        </div>
        {systemInfo?.staticSource === 'override' && window.paperlensDesktop?.isDesktop && (
          <div
            className="pt-2.5 mt-1 flex flex-wrap items-center justify-between gap-2 text-[11.5px]"
            style={{ borderTop: '1px solid var(--border-soft)' }}
          >
            <span style={{ color: 'var(--text-secondary)' }}>
              {bi('当前启用本机前端热更版', 'Active local frontend override')}
              {systemInfo.overrideBuiltAt ? ` (${systemInfo.overrideBuiltAt})` : ''}
            </span>
            <button
              onClick={() => {
                if (
                  !window.confirm(
                    bi(
                      '确定移除本机 frontend_override 热更目录并重启恢复安装包内置前端？',
                      'Remove local frontend_override and restart with the built-in bundle?',
                    ),
                  )
                ) {
                  return
                }
                setResettingOverride(true)
                void window.paperlensDesktop
                  ?.resetFrontendOverride()
                  .catch(() => setResettingOverride(false))
              }}
              disabled={resettingOverride}
              className="px-2.5 py-1 rounded-lg font-medium cursor-pointer disabled:opacity-50"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              {resettingOverride
                ? bi('正在重启恢复…', 'Restarting…')
                : bi('恢复内置前端', 'Restore Built-in UI')}
            </button>
          </div>
        )}
      </div>

      {/* Translation Cache */}
      <div
        data-translation-cache-card="true"
        className="p-4 rounded-xl space-y-2.5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-[13px] font-semibold">
              {bi('翻译缓存', 'Translation Cache')}
            </div>
            <div className="mt-0.5" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '只清空翻译缓存，不会删除已保存的翻译笔记',
                'Only clears cached translations — saved translation notes are never deleted',
              )}
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5 shrink-0">
            <span
              data-translation-cache-stats="true"
              aria-live="polite"
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11.5px] font-medium"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color:
                  translationCache.status === 'error'
                    ? 'var(--status-warn)'
                    : 'var(--text-secondary)',
              }}
            >
              {(translationCache.status === 'loading' || clearingTranslationCache) && (
                <RefreshCw className="w-3 h-3 animate-spin" />
              )}
              <span>
                {translationCache.status === 'loading'
                  ? bi('翻译缓存加载中…', 'Loading translation cache…')
                  : translationCache.status === 'ready'
                    ? bi(
                        `翻译缓存 ${translationCache.count} 条`,
                        `Translation cache: ${translationCache.count} ${translationCache.count === 1 ? 'entry' : 'entries'}`,
                      )
                    : bi('翻译缓存读取失败', 'Failed to load translation cache')}
              </span>
            </span>
            <button
              type="button"
              data-clear-translation-cache="true"
              disabled={clearingTranslationCache}
              onClick={() => void handleClearTranslationCache()}
              title={bi(
                '清空全部翻译缓存（不会删除已保存的翻译笔记）',
                'Clear all cached translations (saved translation notes are kept)',
              )}
              className="px-3 py-1.5 rounded-lg font-medium inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>
                {clearingTranslationCache
                  ? bi('清空中…', 'Clearing…')
                  : bi('清空缓存', 'Clear Cache')}
              </span>
            </button>
          </div>
        </div>

        {translationCache.status === 'error' && (
          <div
            role="alert"
            data-translation-cache-load-error="true"
            className="flex flex-wrap items-center justify-between gap-2 px-2.5 py-2 rounded-lg text-[11.5px]"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border-soft)',
              color: 'var(--status-warn)',
            }}
          >
            <span className="inline-flex items-start gap-1.5 min-w-0">
              <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
              <span className="break-all">
                {bi('读取翻译缓存条数失败：', 'Failed to read translation cache: ')}
                {translationCache.message}
              </span>
            </span>
            <button
              type="button"
              data-retry-translation-cache="true"
              disabled={clearingTranslationCache}
              onClick={() => void loadTranslationCacheStats()}
              className="px-2.5 py-1 rounded-lg font-medium inline-flex items-center gap-1 cursor-pointer shrink-0 disabled:opacity-55 disabled:cursor-not-allowed"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              <RefreshCw className="w-3 h-3" />
              <span>{bi('重试', 'Retry')}</span>
            </button>
          </div>
        )}

        {translationCacheClearError && (
          <div
            role="alert"
            data-translation-cache-clear-error="true"
            className="flex items-start gap-1.5 text-[11.5px]"
            style={{ color: 'var(--status-warn)' }}
          >
            <AlertCircle className="w-3.5 h-3.5 mt-px shrink-0" />
            <span className="break-all">
              {bi('清空翻译缓存失败：', 'Failed to clear translation cache: ')}
              {translationCacheClearError}
            </span>
          </div>
        )}
      </div>

      {/* Network Proxy */}
      <div
        className="p-4 rounded-xl space-y-2.5"
        style={{
          backgroundColor: 'var(--bg-surface)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 text-[13px] font-semibold">
            <Globe className="w-4 h-4" style={{ color: 'var(--accent)' }} />
            <span>
              {bi(
                '网络与代理（权威词典 / 术语包社区源）',
                'Network & Proxy (Wikipedia / Term Pack Feeds)',
              )}
            </span>
          </div>
          <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {netConfig.detectedSystemProxy
              ? `${bi('系统代理：', 'System proxy: ')}${netConfig.detectedSystemProxy}`
              : bi('未检测到系统代理', 'No system proxy detected')}
          </span>
        </div>

        <div className="flex flex-wrap gap-2 text-xs">
          {(
            [
              { id: 'auto', label: bi('自动跟随系统代理（推荐）', 'Follow System Proxy (Recommended)') },
              { id: 'direct', label: bi('直连（不使用代理）', 'Direct Connection') },
              { id: 'custom', label: bi('自定义代理地址', 'Custom Proxy URL') },
            ] as const
          ).map((opt) => {
            const active = netConfig.mode === opt.id
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setNetConfig((prev) => ({ ...prev, mode: opt.id }))
                  if (opt.id !== 'custom') {
                    void api
                      .saveNetworkConfig({ mode: opt.id })
                      .then((saved) => {
                        setNetConfig(saved)
                        onToast(bi('网络代理策略已更新', 'Proxy policy updated'))
                      })
                      .catch(() => {})
                  }
                }}
                className="px-2.5 py-1.5 rounded-lg font-medium cursor-pointer"
                style={{
                  backgroundColor: active ? 'var(--accent-soft)' : 'var(--bg-canvas)',
                  border: `1px solid ${active ? 'var(--accent-border)' : 'var(--border)'}`,
                  color: active ? 'var(--accent)' : 'var(--text-secondary)',
                }}
              >
                {opt.label}
              </button>
            )
          })}
        </div>

        {netConfig.mode === 'custom' && (
          <div className="flex items-center gap-2 pt-1">
            <input
              type="text"
              value={netConfig.proxyUrl}
              onChange={(e) =>
                setNetConfig((prev) => ({ ...prev, proxyUrl: e.target.value }))
              }
              placeholder={bi('例如 http://127.0.0.1:7890', 'e.g. http://127.0.0.1:7890')}
              className="flex-1 px-2.5 py-1.5 rounded-lg font-mono-code text-xs outline-none"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                border: '1px solid var(--border)',
                color: 'var(--text-primary)',
              }}
            />
            <button
              type="button"
              disabled={savingNet}
              onClick={() => {
                setSavingNet(true)
                void api
                  .saveNetworkConfig({ mode: 'custom', proxyUrl: netConfig.proxyUrl })
                  .then((saved) => {
                    setNetConfig(saved)
                    onToast(bi('已保存自定义代理地址', 'Custom proxy URL saved'))
                  })
                  .catch((err) =>
                    onToast(err instanceof Error ? err.message : bi('保存失败', 'Save failed')),
                  )
                  .finally(() => setSavingNet(false))
              }}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-white cursor-pointer disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {savingNet ? bi('保存中…', 'Saving…') : bi('保存', 'Save')}
            </button>
          </div>
        )}

        <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
          {bi(
            '开代理时自动通过代理加速访问 Wikipedia / Wikidata / GitHub 社区源；未开代理连续超时会自动降级为离线模式并保留历史缓存。',
            'Automatically routes Wikipedia, Wikidata, and term pack feeds through your proxy when active; gracefully falls back to local cache if offline.',
          )}
        </p>
      </div>
    </div>
  )
}
