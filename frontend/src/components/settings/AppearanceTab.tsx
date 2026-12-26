import { useState, type Dispatch, type SetStateAction } from 'react'
import {
  Globe,
  Languages,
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

interface AppearanceTabProps {
  open: boolean
  theme: ThemeMode
  onSetTheme: (t: ThemeMode) => void
  showUnderlines: boolean
  onSetShowUnderlines: (v: boolean) => void
  triggerMode: HoverTriggerMode
  onSetTriggerMode: (m: HoverTriggerMode) => void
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
  theme,
  onSetTheme,
  showUnderlines,
  onSetShowUnderlines,
  triggerMode,
  onSetTriggerMode,
  confirmBeforeDelete,
  onSetConfirmBeforeDelete,
  ingestPrefs,
  onUpdateIngestPrefs,
  netConfig,
  setNetConfig,
  onToast,
}: AppearanceTabProps) {
  const { lang, setLang, bi } = useI18n()
  const [savingNet, setSavingNet] = useState(false)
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
