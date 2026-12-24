import { isLocalProvider, useI18n } from '../../i18n'
import type { ModelProvider, TaskKey, TaskRouteConfig } from '../../types'

interface RoutingTabProps {
  providers: ModelProvider[]
  taskRoutes: TaskRouteConfig[]
  onUpdateRoute: (taskKey: TaskKey, providerId: string, modelName: string) => void
  onToast: (msg: string) => void
}

export function RoutingTab({
  providers,
  taskRoutes,
  onUpdateRoute,
  onToast,
}: RoutingTabProps) {
  const { bi, routeLabel, routeDesc, providerName } = useI18n()

  const applyPreset = (mode: 'hybrid' | 'cloud' | 'local') => {
    const cloudProv = providers.find((p) => p.type === 'cloud') ?? providers[0]
    const localProviders = providers.filter((p) => isLocalProvider(p))
    const llamacppProv = localProviders.find(
      (p) => p.id === 'prov-llamacpp' || p.type === 'local',
    )
    const ollamaProv = localProviders.find((p) => p.type === 'ollama')
    const preferredTextLocal = llamacppProv ?? ollamaProv ?? providers[0]
    if (!cloudProv || !preferredTextLocal) return

    const findVisionLocal = () => {
      const ordered = [ollamaProv, ...localProviders].filter(
        (p, idx, arr): p is ModelProvider => Boolean(p) && arr.indexOf(p) === idx,
      )
      for (const p of ordered) {
        const vm = p.models.find((m) => /vl|vision|qwen3\.5|minicpm-v|llava/i.test(m))
        if (vm) return { providerId: p.id, modelName: vm }
      }
      const fallbackProv = ollamaProv ?? preferredTextLocal
      return { providerId: fallbackProv.id, modelName: fallbackProv.models[0] ?? 'qwen3.5:9b' }
    }

    if (mode === 'cloud') {
      taskRoutes.forEach((r) => onUpdateRoute(r.taskKey, cloudProv.id, cloudProv.models[0]))
      onToast(
        bi(
          '已一键切换全部环节为云端模型（前缀缓存优化）',
          'Switched all routes to cloud provider (prefix-cache friendly)',
        ),
      )
    } else if (mode === 'local') {
      const visionLocal = findVisionLocal()
      taskRoutes.forEach((r) => {
        if (r.taskKey === 'vision_formula') {
          onUpdateRoute(r.taskKey, visionLocal.providerId, visionLocal.modelName)
        } else {
          onUpdateRoute(
            r.taskKey,
            preferredTextLocal.id,
            r.taskKey === 'explain' && preferredTextLocal.models[1]
              ? preferredTextLocal.models[1]
              : preferredTextLocal.models[0],
          )
        }
      })
      onToast(
        bi(
          '已一键切换全部环节为本机推理（100% 离线隐私模式）',
          'Switched all routes to local models (100% offline privacy)',
        ),
      )
    } else {
      onUpdateRoute('summary', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('term_l3', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('translate', preferredTextLocal.id, preferredTextLocal.models[0])
      onUpdateRoute('explain', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('vision_formula', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('classify', cloudProv.id, cloudProv.models[0])
      onUpdateRoute('mindmap', cloudProv.id, cloudProv.models[0])
      onToast(
        bi(
          '已应用推荐混合路由（导读/精解/分类走云端，划句翻译走本机推理）',
          'Applied recommended hybrid routing (cloud for guide/explain/classify, local model for translation)',
        ),
      )
    }
  }

  return (
    <>
      {/* One-click Presets */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium" style={{ color: 'var(--text-secondary)' }}>
          {bi('一键场景预设：', 'Quick Presets:')}
        </span>
        <div className="flex flex-wrap gap-1.5 text-xs">
          <button
            onClick={() => applyPreset('hybrid')}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{
              backgroundColor: 'var(--accent-soft)',
              border: '1px solid var(--accent-border)',
              color: 'var(--accent)',
            }}
          >
            {bi('推荐混合模式', 'Recommended Hybrid')}
          </button>
          <button
            onClick={() => applyPreset('cloud')}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {bi('全云端（省本机显存）', 'All Cloud (Zero VRAM)')}
          </button>
          <button
            onClick={() => applyPreset('local')}
            className="px-2.5 py-1 rounded-lg font-medium cursor-pointer"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            {bi('全本地推理（隐私离线）', 'All Local Models')}
          </button>
        </div>
      </div>

      {/* Independent Task Routes */}
      <div className="space-y-2.5">
        {taskRoutes.map((route) => {
          const provider = providers.find((p) => p.id === route.providerId)
          const isLocal = isLocalProvider(provider)
          return (
            <div
              key={route.taskKey}
              className="p-3.5 rounded-xl flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              style={{
                backgroundColor: 'var(--bg-surface)',
                border: '1px solid var(--border)',
              }}
            >
              <div className="space-y-0.5 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="text-[13px] font-semibold">
                    {routeLabel(route.taskKey, route.label)}
                  </span>
                  <span
                    className="px-1.5 py-0.5 rounded-full text-[10px] font-medium"
                    style={{
                      backgroundColor: isLocal ? 'var(--badge-l2-bg)' : 'var(--accent-soft)',
                      color: isLocal ? 'var(--badge-l2-fg)' : 'var(--accent)',
                    }}
                  >
                    {isLocal ? bi('本机显存', 'Local VRAM') : bi('云端缓存', 'Cloud Cache')}
                  </span>
                </div>
                <p className="text-[11.5px] leading-relaxed" style={{ color: 'var(--text-muted)' }}>
                  {routeDesc(route.taskKey, route.description)}
                </p>
              </div>

              <select
                value={`${route.providerId}::${route.modelName}`}
                onChange={(e) => {
                  const [pid, m] = e.target.value.split('::')
                  onUpdateRoute(route.taskKey, pid, m)
                }}
                className="px-2.5 py-1.5 rounded-lg text-xs font-mono-code outline-none shrink-0 cursor-pointer"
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
          )
        })}
      </div>

      <div
        className="p-3 rounded-xl text-[11.5px] leading-relaxed"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          color: 'var(--text-secondary)',
        }}
      >
        <strong style={{ color: 'var(--text-primary)' }}>
          {bi('成本与显存提示：', 'Cost & VRAM Tip: ')}
        </strong>
        {bi(
          '支持前缀缓存的云端模型可在同一篇论文的多轮问答与精读中显著降本，且不占用本机 GPU 显存；切至本机 Ollama / llama.cpp 时，导读会自动启用章节切分保护本地显存。',
          'Cloud models with prompt prefix caching significantly lower cost across multi-turn reading without consuming local GPU VRAM. Local Ollama / llama.cpp automatically chunks long papers to stay within VRAM limits.',
        )}
      </div>
    </>
  )
}
