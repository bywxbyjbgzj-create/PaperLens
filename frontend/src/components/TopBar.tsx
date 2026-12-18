import { useEffect, useRef, useState } from 'react'
import {
  BookOpen,
  ChevronDown,
  Cpu,
  FolderKanban,
  Library,
  Moon,
  PanelLeft,
  PanelRight,
  Settings2,
  Sun,
  Upload,
} from 'lucide-react'
import { isLocalProvider, isProviderKeyReady, useI18n } from '../i18n'
import type {
  IndexQueueStatus,
  ModelProvider,
  NavTab,
  TaskKey,
  TaskRouteConfig,
  ThemeMode,
} from '../types'

interface TopBarProps {
  activeTab: NavTab
  onTabChange: (tab: NavTab) => void
  theme: ThemeMode
  onToggleTheme: () => void
  indexStatus?: IndexQueueStatus | null
  leftOpen: boolean
  onToggleLeft: () => void
  rightOpen: boolean
  onToggleRight: () => void
  onOpenImport: () => void
  onOpenSettings: () => void
  providers: ModelProvider[]
  taskRoutes: TaskRouteConfig[]
  onUpdateRoute: (taskKey: TaskKey, providerId: string, modelName: string) => void
}

export function TopBar({
  activeTab,
  onTabChange,
  theme,
  onToggleTheme,
  indexStatus,
  leftOpen,
  onToggleLeft,
  rightOpen,
  onToggleRight,
  onOpenImport,
  onOpenSettings,
  providers,
  taskRoutes,
  onUpdateRoute,
}: TopBarProps) {
  const { bi, routeLabel, providerName } = useI18n()
  const [routeOpen, setRouteOpen] = useState(false)
  const routeRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (routeRef.current && !routeRef.current.contains(e.target as Node)) {
        setRouteOpen(false)
      }
    }
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setRouteOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClick)
    window.addEventListener('keydown', handleEsc)
    return () => {
      document.removeEventListener('mousedown', handleClick)
      window.removeEventListener('keydown', handleEsc)
    }
  }, [])

  const summaryRoute = taskRoutes.find((r) => r.taskKey === 'summary') ?? taskRoutes[0]
  const summaryProvider = providers.find((p) => p.id === summaryRoute?.providerId)
  const isAllLocal = taskRoutes.every((r) =>
    isLocalProvider(providers.find((p) => p.id === r.providerId)),
  )
  const isAllCloud = taskRoutes.every(
    (r) => providers.find((p) => p.id === r.providerId)?.type === 'cloud',
  )

  const badgeLabel = isAllLocal
    ? bi('全本地推理', 'All Local')
    : isAllCloud
      ? `${summaryRoute?.modelName ?? 'Cloud'} · ${bi('云端', 'Cloud')}`
      : `${bi('混合路由', 'Hybrid')} · ${
          isLocalProvider(summaryProvider) ? bi('本地导读', 'Local Guide') : bi('云端主力', 'Cloud Main')
        }`
  const cloudKeyReady = providers.some((p) => p.type === 'cloud' && isProviderKeyReady(p))
  const localModelsCount = providers
    .filter((p) => isLocalProvider(p))
    .reduce((acc, p) => acc + p.models.length, 0)

  return (
    <header
      className="h-[52px] shrink-0 px-3.5 grid grid-cols-[auto_auto_minmax(0,1fr)] lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 select-none relative z-50 whitespace-nowrap"
      style={{
        backgroundColor: 'var(--bg-surface)',
        borderBottom: '1px solid var(--border)',
      }}
    >
      {/* Left: Brand */}
      <div className="justify-self-start flex items-center gap-2 min-w-0">
        <button
          type="button"
          onClick={() => onTabChange('reader')}
          className="flex items-center gap-2 shrink-0 cursor-pointer group whitespace-nowrap"
        >
          <div
            className="w-7 h-7 rounded-lg flex items-center justify-center text-white font-editorial font-semibold text-sm tracking-tight transition-transform group-hover:scale-[1.03] shrink-0"
            style={{ backgroundColor: 'var(--accent)' }}
          >
            P
          </div>
          <span className="font-editorial font-semibold text-[15px] tracking-tight hidden md:inline shrink-0">
            PaperLens
          </span>
        </button>
      </div>

      {/* Center: Equal-width Top Navigation */}
      <nav
        data-top-nav="true"
        className="justify-self-center grid grid-cols-3 items-center gap-0.5 p-0.5 rounded-xl text-[13px] font-medium shrink-0 whitespace-nowrap"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          border: '1px solid var(--border)',
        }}
      >
        {[
          { id: 'library' as NavTab, label: bi('文献库', 'Library'), icon: FolderKanban },
          { id: 'reader' as NavTab, label: bi('阅读器', 'Reader'), icon: BookOpen },
          { id: 'glossary' as NavTab, label: bi('术语库', 'Glossary'), icon: Library },
        ].map(({ id, label, icon: Icon }) => {
          const active = activeTab === id
          return (
            <button
              key={id}
              type="button"
              data-nav-tab={id}
              onClick={() => onTabChange(id)}
              className="w-[66px] sm:w-[88px] h-8 rounded-lg flex items-center justify-center gap-1.5 transition-colors cursor-pointer shrink-0 whitespace-nowrap"
              style={{
                backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                color: active ? 'var(--accent)' : 'var(--text-secondary)',
              }}
            >
              <Icon className="hidden sm:block w-3.5 h-3.5 shrink-0" />
              <span>{label}</span>
            </button>
          )
        })}
      </nav>

      {/* Right: Import + Model Route + Theme + Settings + Panel Toggles */}
      <div
        className="justify-self-end flex items-center gap-1.5 min-w-0 shrink-0 relative whitespace-nowrap"
        ref={routeRef}
      >
        {indexStatus && (indexStatus.running || indexStatus.pending > 0) && (
          <div
            title={bi(
              `后台静默构建原文索引中（剩余 ${
                indexStatus.pending + (indexStatus.running ? 1 : 0)
              } 篇），不影响阅读`,
              `Indexing papers in background (${
                indexStatus.pending + (indexStatus.running ? 1 : 0)
              } remaining)`,
            )}
            className="hidden xl:flex items-center gap-1.5 h-8 px-2 rounded-lg text-[11px] shrink-0 whitespace-nowrap"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-muted)',
            }}
          >
            <span
              className="w-1.5 h-1.5 rounded-full animate-pulse shrink-0"
              style={{ backgroundColor: 'var(--accent)' }}
            />
            <span className="tabular-nums">
              {bi('索引', 'Indexing')} {indexStatus.pending + (indexStatus.running ? 1 : 0)}
            </span>
          </div>
        )}

        <button
          type="button"
          aria-label={bi('导入', 'Import')}
          onClick={onOpenImport}
          className="h-8 px-2.5 rounded-lg text-xs font-medium text-white flex items-center justify-center gap-1.5 cursor-pointer transition-opacity hover:opacity-90 shrink-0 whitespace-nowrap"
          style={{ backgroundColor: 'var(--accent)' }}
        >
          <Upload className="w-3.5 h-3.5 shrink-0" />
          <span className="hidden lg:inline">{bi('导入 / arXiv', 'Import')}</span>
          <span className="hidden sm:inline lg:hidden">{bi('导入', 'Import')}</span>
        </button>

        <button
          type="button"
          onClick={() => setRouteOpen((v) => !v)}
          className="h-8 px-2 rounded-lg text-xs font-medium flex items-center justify-center gap-1.5 cursor-pointer transition-colors shrink-0 whitespace-nowrap"
          style={{
            backgroundColor: routeOpen ? 'var(--accent-soft)' : 'var(--bg-canvas)',
            border: `1px solid ${routeOpen ? 'var(--accent-border)' : 'var(--border)'}`,
            color: 'var(--text-primary)',
          }}
          title={bi(
            '点击快速调整各环节使用云端 API 或本机模型',
            'Quickly configure cloud API vs. local model routing per task',
          )}
        >
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            style={{ backgroundColor: 'var(--status-ok)' }}
          />
          <span className="hidden xl:inline w-[124px] truncate text-left">{badgeLabel}</span>
          <Cpu className="w-3.5 h-3.5 xl:hidden shrink-0" />
          <ChevronDown className="w-3 h-3 opacity-60 shrink-0" />
        </button>

        {/* Quick Model Route Popover */}
        {routeOpen && (
          <div
            className="animate-bubble absolute right-0 top-11 w-[352px] p-3.5 rounded-xl z-50 space-y-3 whitespace-normal"
            style={{
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--popover-shadow)',
            }}
          >
            <div
              className="flex items-center justify-between pb-2"
              style={{ borderBottom: '1px solid var(--border-soft)' }}
            >
              <div>
                <div className="text-xs font-semibold">
                  {bi('分环节模型路由', 'Per-Task Model Routing')}
                </div>
                <div className="text-[11px] mt-0.5" style={{ color: 'var(--text-muted)' }}>
                  {bi(
                    `${taskRoutes.length} 个 AI 环节可随时独立切换云端或本机推理`,
                    `Switch each of the ${taskRoutes.length} AI tasks between cloud & local`,
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setRouteOpen(false)
                  onOpenSettings()
                }}
                className="text-[11px] font-medium cursor-pointer hover:underline shrink-0"
                style={{ color: 'var(--accent)' }}
              >
                {bi('详细配置', 'Full Settings')}
              </button>
            </div>

            <div className="space-y-2.5">
              {taskRoutes.map((route) => {
                const value = `${route.providerId}::${route.modelName}`
                return (
                  <div key={route.taskKey} className="space-y-1">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="truncate" style={{ color: 'var(--text-secondary)' }}>
                        {routeLabel(route.taskKey, route.label)}
                      </span>
                      <select
                        value={value}
                        onChange={(e) => {
                          const [pid, mname] = e.target.value.split('::')
                          onUpdateRoute(route.taskKey, pid, mname)
                        }}
                        className="text-[11px] px-2 py-1 rounded-md outline-none cursor-pointer max-w-[165px] truncate font-mono-code"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          border: '1px solid var(--border)',
                          color: 'var(--text-primary)',
                        }}
                      >
                        {providers.map((p) => {
                          const hasCurrentMissing =
                            route.providerId === p.id &&
                            Boolean(route.modelName) &&
                            !p.models.includes(route.modelName)
                          const models = hasCurrentMissing
                            ? [route.modelName, ...p.models]
                            : p.models
                          return (
                            <optgroup key={p.id} label={providerName(p)}>
                              {models.map((m) => (
                                <option key={`${p.id}::${m}`} value={`${p.id}::${m}`}>
                                  {isLocalProvider(p)
                                    ? `${bi('本地', 'Local')} · ${m}`
                                    : `${bi('云端', 'Cloud')} · ${m}`}
                                </option>
                              ))}
                            </optgroup>
                          )
                        })}
                      </select>
                    </div>
                  </div>
                )
              })}
            </div>

            <div
              className="pt-2 flex items-center justify-between text-[11px]"
              style={{
                borderTop: '1px solid var(--border-soft)',
                color: 'var(--text-muted)',
              }}
            >
              <span>
                {bi('本机推理', 'Local Models')} ({localModelsCount} {bi('个模型', 'models')})
              </span>
              <span style={{ color: cloudKeyReady ? 'var(--status-ok)' : 'var(--text-muted)' }}>
                {cloudKeyReady
                  ? bi('云端密钥已加密配置', 'Cloud key encrypted')
                  : bi('云端密钥待填写', 'Cloud key not set')}
              </span>
            </div>
          </div>
        )}

        <button
          type="button"
          onClick={onToggleTheme}
          title={
            theme === 'light'
              ? bi('切换暖深色护眼模式', 'Switch to warm dark theme')
              : bi('切换暖米白纸感浅色', 'Switch to warm light theme')
          }
          className="w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0"
          style={{
            backgroundColor: 'transparent',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          {theme === 'light' ? <Moon className="w-3.5 h-3.5" /> : <Sun className="w-3.5 h-3.5" />}
        </button>

        <button
          type="button"
          data-open-settings-btn="true"
          onClick={onOpenSettings}
          title={bi('打开模型与阅读偏好设置', 'Settings & preferences')}
          className="w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0"
          style={{
            backgroundColor: 'transparent',
            border: '1px solid var(--border)',
            color: 'var(--text-secondary)',
          }}
        >
          <Settings2 className="w-3.5 h-3.5" />
        </button>

        {activeTab === 'reader' && (
          <>
            <button
              type="button"
              onClick={onToggleLeft}
              title={
                leftOpen
                  ? bi('收起左侧文献栏', 'Collapse left sidebar')
                  : bi('展开左侧文献栏', 'Expand left sidebar')
              }
              className="w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0"
              style={{
                backgroundColor: leftOpen ? 'var(--bg-canvas)' : 'transparent',
                border: '1px solid var(--border)',
                color: leftOpen ? 'var(--text-primary)' : 'var(--text-muted)',
              }}
            >
              <PanelLeft className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onToggleRight}
              title={
                rightOpen
                  ? bi('收起右侧导读栏', 'Collapse right panel')
                  : bi('展开右侧导读栏', 'Expand right panel')
              }
              className="w-8 h-8 rounded-lg flex items-center justify-center cursor-pointer transition-colors shrink-0"
              style={{
                backgroundColor: rightOpen ? 'var(--bg-canvas)' : 'transparent',
                border: '1px solid var(--border)',
                color: rightOpen ? 'var(--text-primary)' : 'var(--text-muted)',
              }}
            >
              <PanelRight className="w-3.5 h-3.5" />
            </button>
          </>
        )}
      </div>
    </header>
  )
}
