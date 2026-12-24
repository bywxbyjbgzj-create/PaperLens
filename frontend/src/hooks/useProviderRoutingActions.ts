import { useRef, type Dispatch, type SetStateAction } from 'react'
import { api } from '../api/client'
import { isLocalProvider } from '../i18n'
import type { CustomHeader, ModelProvider, TaskKey, TaskRouteConfig } from '../types'

interface UseProviderRoutingActionsParams {
  providers: ModelProvider[]
  setProviders: Dispatch<SetStateAction<ModelProvider[]>>
  taskRoutes: TaskRouteConfig[]
  setTaskRoutes: Dispatch<SetStateAction<TaskRouteConfig[]>>
  showToast: (msg: string) => void
}

export function useProviderRoutingActions({
  providers,
  setProviders,
  taskRoutes,
  setTaskRoutes,
  showToast,
}: UseProviderRoutingActionsParams) {
  const providerSaveTimers = useRef<Record<string, number>>({})

  const handleUpdateRoute = (taskKey: TaskKey, providerId: string, modelName: string) => {
    setTaskRoutes((prev) =>
      prev.map((r) => (r.taskKey === taskKey ? { ...r, providerId, modelName } : r)),
    )
    void api.updateRoute(taskKey, providerId, modelName).catch(() => {})
  }

  const handleUpdateProvider = (prov: ModelProvider) => {
    const isImmediateSecretChange = Boolean(
      prov.clearApiKey || (prov.apiKey && prov.apiKey.trim()),
    )
    const optimistic: ModelProvider = {
      ...prov,
      apiKey: '',
      clearApiKey: undefined,
      hasApiKey: prov.clearApiKey
        ? isLocalProvider(prov)
        : prov.apiKey && prov.apiKey.trim()
          ? true
          : prov.hasApiKey,
    }
    setProviders((prev) => prev.map((p) => (p.id === prov.id ? optimistic : p)))
    if (providerSaveTimers.current[prov.id]) {
      window.clearTimeout(providerSaveTimers.current[prov.id])
    }
    const commit = () => {
      void api
        .updateProvider(prov)
        .then((saved) => {
          setProviders((prev) => prev.map((p) => (p.id === saved.id ? saved : p)))
        })
        .catch(() => {})
    }
    if (isImmediateSecretChange) {
      commit()
    } else {
      providerSaveTimers.current[prov.id] = window.setTimeout(commit, 320)
    }
  }

  const handleAddProvider = async (prov: ModelProvider) => {
    setProviders((prev) => [...prev, prov])
    try {
      const saved = await api.createProvider(prov)
      setProviders((prev) => prev.map((p) => (p.id === prov.id ? saved : p)))
    } catch (err) {
      setProviders((prev) => prev.filter((p) => p.id !== prov.id))
      showToast(err instanceof Error ? err.message : '添加模型端点失败')
    }
  }

  const handleSaveProviderHeaders = async (
    prov: ModelProvider,
    customHeaders: CustomHeader[],
  ): Promise<ModelProvider | null> => {
    if (providerSaveTimers.current[prov.id]) {
      window.clearTimeout(providerSaveTimers.current[prov.id])
      delete providerSaveTimers.current[prov.id]
    }
    try {
      const saved = await api.updateProvider({
        ...prov,
        apiKey: '',
        clearApiKey: false,
        customHeaders,
      })
      setProviders((prev) => prev.map((p) => (p.id === saved.id ? saved : p)))
      return saved
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存自定义请求头失败')
      return null
    }
  }

  const handleDeleteProvider = async (providerId: string) => {
    try {
      const res = await api.deleteProvider(providerId)
      if (!res.deleted) return
      setProviders((prev) => prev.filter((p) => p.id !== providerId))
      if (res.reassignedRoutes.length > 0 && res.fallbackProviderId) {
        const fallbackProv = providers.find((p) => p.id === res.fallbackProviderId)
        const fallbackModel = fallbackProv?.models[0] ?? 'deepseek-flash'
        setTaskRoutes((prev) =>
          prev.map((r) =>
            r.providerId === providerId
              ? { ...r, providerId: res.fallbackProviderId!, modelName: fallbackModel }
              : r,
          ),
        )
      }
      showToast(
        res.reassignedRoutes.length > 0
          ? `已删除端点，并将 ${res.reassignedRoutes.length} 个关联路由切换至默认模型`
          : '已删除自定义模型端点',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除模型端点失败')
    }
  }

  const handleProbeProvider = async (
    prov: ModelProvider,
    apiKeyDraft?: string,
  ): Promise<boolean> => {
    try {
      const res = await api.probeProvider({
        providerId: prov.id,
        baseUrl: prov.baseUrl,
        apiKey: apiKeyDraft?.trim() || undefined,
        type: prov.type,
        persist: true,
      })
      if (res.models.length > 0) {
        setProviders((prev) =>
          prev.map((p) =>
            p.id === prov.id
              ? {
                  ...(res.provider ?? p),
                  models: res.models,
                  status: isLocalProvider(p) ? 'local-ready' : (res.provider?.status ?? p.status),
                }
              : p,
          ),
        )
        const preview = res.models.slice(0, 6).join('、')
        const extra = res.models.length > 6 ? ` 等 ${res.models.length} 个` : ''
        showToast(`已从 ${prov.name} 自动获取 ${res.models.length} 个模型：${preview}${extra}`)
        return true
      }
      showToast(`${prov.name} 服务在线，但暂未返回模型列表`)
      return false
    } catch (err) {
      showToast(err instanceof Error ? err.message : `自动获取 ${prov.name} 模型列表失败`)
      return false
    }
  }

  const getRouteLabel = (taskKey: TaskKey) => {
    const r = taskRoutes.find((item) => item.taskKey === taskKey)
    if (!r) return 'DeepSeek-V4.1-Flash'
    const p = providers.find((item) => item.id === r.providerId)
    return isLocalProvider(p) ? `本地 · ${r.modelName}` : `云端 · ${r.modelName}`
  }

  return {
    handleUpdateRoute,
    handleUpdateProvider,
    handleAddProvider,
    handleSaveProviderHeaders,
    handleDeleteProvider,
    handleProbeProvider,
    getRouteLabel,
  }
}
