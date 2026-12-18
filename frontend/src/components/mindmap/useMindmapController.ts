import { queueMindmapSave, waitForMindmapSave } from './mindmapSave'
import { useCallback, useEffect, useRef, useState } from 'react'
import { api, consumeSseJsonEvents } from '../../api/client'
import type {
  MindmapAttachedRef,
  MindmapNode,
  MindmapTemplateId,
  MindmapTree,
  MindmapVersionItem,
  PaperMindmap,
} from '../../types'
import {
  addChildNode,
  addSiblingNode,
  attachRefToNode,
  deleteNodeSubtree,
  detachRefFromNode,
  findNodesForPage,
  reparentNode,
  setAllCollapsed,
  toggleCollapseNode,
  updateNode,
} from './mindmapLayout'

export type MindmapSseEvent =
  | { type: 'stage'; message: string; progress?: number }
  | { type: 'skeleton'; mindmap: PaperMindmap }
  | {
      type: 'branch_ready'
      sectionTitle: string
      doneChunks: number
      totalChunks: number
      mindmap: PaperMindmap
    }
  | {
      type: 'done'
      mindmap: PaperMindmap
      warnings?: string[]
      stats?: {
        totalNodes: number
        verifiedNodes: number
        unverifiedNodes: number
        preservedUserNodes: number
      }
    }
  | { type: 'error'; message: string; retryable?: boolean }

export interface MindmapProgressState {
  message: string
  doneChunks: number
  totalChunks: number
}

interface UseMindmapControllerOptions {
  paperId: string
  paperTitle: string
  lang: 'zh-CN' | 'en'
  open: boolean
  currentPage: number
  templateId?: MindmapTemplateId
  onTemplateIdChange?: (tid: MindmapTemplateId) => void
  selectedNodeId?: string | null
  onSelectedNodeIdChange?: (nid: string | null) => void
  onToast: (msg: string) => void
}

const MAX_UNDO = 30

export function useMindmapController({
  paperId,
  paperTitle,
  lang,
  open,
  currentPage,
  templateId: controlledTemplateId,
  onTemplateIdChange,
  selectedNodeId: controlledSelectedNodeId,
  onSelectedNodeIdChange,
  onToast,
}: UseMindmapControllerOptions) {
  const [internalTemplateId, setInternalTemplateId] = useState<MindmapTemplateId>('logic')
  const templateId = controlledTemplateId ?? internalTemplateId
  const setTemplateId = useCallback(
    (tid: MindmapTemplateId) => {
      if (onTemplateIdChange) onTemplateIdChange(tid)
      else setInternalTemplateId(tid)
    },
    [onTemplateIdChange],
  )
  const [mindmap, setMindmap] = useState<PaperMindmap | null>(null)
  const [loading, setLoading] = useState(false)
  const [generating, setGenerating] = useState(false)
  const [progressInfo, setProgressInfo] = useState<MindmapProgressState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saveState, setSaveState] = useState<'idle' | 'saving' | 'saved' | 'failed' | 'conflict'>('idle')
  const [conflictLatest, setConflictLatest] = useState<PaperMindmap | null>(null)
  const [versions, setVersions] = useState<MindmapVersionItem[]>([])
  const [internalSelectedNodeId, setInternalSelectedNodeId] = useState<string | null>(null)
  const selectedNodeId =
    controlledSelectedNodeId !== undefined ? controlledSelectedNodeId : internalSelectedNodeId
  const setSelectedNodeId = useCallback(
    (updater: string | null | ((prev: string | null) => string | null)) => {
      if (onSelectedNodeIdChange) {
        const nextVal =
          typeof updater === 'function' ? updater(controlledSelectedNodeId ?? null) : updater
        onSelectedNodeIdChange(nextVal)
      } else {
        setInternalSelectedNodeId(updater)
      }
    },
    [controlledSelectedNodeId, onSelectedNodeIdChange],
  )
  const [editingNodeId, setEditingNodeId] = useState<string | null>(null)
  const [followCurrentPage, setFollowCurrentPage] = useState(true)
  const [undoStack, setUndoStack] = useState<MindmapTree[]>([])
  const [redoStack, setRedoStack] = useState<MindmapTree[]>([])

  const abortRef = useRef<AbortController | null>(null)
  const owner = useRef({})
  const failed = useRef(false)
  const saveTimerRef = useRef<number | null>(null)
  const localEditSeqRef = useRef(0)
  const activeKeyRef = useRef(`${paperId}::${templateId}`)
  const latestMapRef = useRef<PaperMindmap | null>(null)
  const dirtyTreeRef = useRef<{
    paperId: string
    templateId: MindmapTemplateId
    title: string
    tree: MindmapTree
    expectedRevision: number
  } | null>(null)

  latestMapRef.current = mindmap

  const clearSaveTimer = () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current)
      saveTimerRef.current = null
    }
  }

  const persistTreeNow = useCallback(
    async (
      targetPaperId: string,
      targetTemplateId: MindmapTemplateId,
      title: string,
      tree: MindmapTree,
      expectedRevision?: number,
      editSeqAtDispatch?: number,
    ) => {
      const requestKey = `${targetPaperId}::${targetTemplateId}`
      if (activeKeyRef.current === requestKey) {
        setSaveState('saving')
      }
      try {
        const saved = await queueMindmapSave(requestKey, owner.current, expectedRevision, async revision => {
          const res = await api.saveMindmap(targetPaperId, {
            templateId: targetTemplateId, title, tree, expectedRevision: revision,
          })
          return res.mindmap
        })
        if (activeKeyRef.current !== requestKey) return true
        const pending = dirtyTreeRef.current
        if (pending && pending.paperId === targetPaperId && pending.templateId === targetTemplateId) {
          pending.expectedRevision = saved.revision
        }
        const newer = localEditSeqRef.current !== editSeqAtDispatch
        const current = latestMapRef.current
        const next = newer && current
          ? { ...current, revision: saved.revision, updatedAt: saved.updatedAt, genStatus: saved.genStatus }
          : saved
        latestMapRef.current = next
        setMindmap(next)
        failed.current = false
        setSaveState(newer ? 'saving' : 'saved')
        setConflictLatest(null)
        return true
      } catch (err) {
        const e = err as Error & {
          status?: number
          mindmap?: PaperMindmap
        }
        if (activeKeyRef.current !== requestKey) return false
        failed.current = true
        if (e.status === 409) {
          setSaveState('conflict')
          setConflictLatest(e.mindmap ?? null)
          onToast(
            lang === 'en'
              ? 'Mind map changed in another session — choose Reload or Overwrite'
              : '导图版本已在后台更新，请选择刷新或覆盖保存',
          )
        } else {
          setSaveState('failed')
          onToast(e.message || (lang === 'en' ? 'Save failed' : '保存失败'))
        }
      }
    },
    [lang, onToast],
  )

  const flushPendingSave = useCallback(async () => {
    clearSaveTimer()
    const pending = dirtyTreeRef.current
    if (!pending) {
      try {
        await waitForMindmapSave(activeKeyRef.current)
        return !failed.current
      } catch { return false }
    }
    dirtyTreeRef.current = null
    return persistTreeNow(
      pending.paperId,
      pending.templateId,
      pending.title,
      pending.tree,
      pending.expectedRevision,
      localEditSeqRef.current,
    )
  }, [persistTreeNow])

  // Load or auto-create zero-AI skeleton when paper, template, or open state changes
  useEffect(() => {
    if (!open || !paperId) return
    flushPendingSave()
    abortRef.current?.abort()
    abortRef.current = null
    setGenerating(false)
    setProgressInfo(null)
    setError(null)
    setUndoStack([])
    setRedoStack([])
    setEditingNodeId(null)
    setSaveState('idle')
    setConflictLatest(null)

    const key = `${paperId}::${templateId}`
    activeKeyRef.current = key
    failed.current = false
    let cancelled = false

    const load = async () => {
      setLoading(true)
      try {
        await waitForMindmapSave(key)
        if (cancelled) return
        const res = await api.getMindmap(paperId, templateId, true, lang)
        if (cancelled || activeKeyRef.current !== key) return
        setMindmap(res.mindmap)
        if (res.mindmap?.tree) {
          setSelectedNodeId((prev) =>
            prev && res.mindmap?.tree.nodes[prev] ? prev : res.mindmap?.tree.rootId ?? null,
          )
        }
      } catch (err) {
        if (cancelled || activeKeyRef.current !== key) return
        setError(err instanceof Error ? err.message : '加载思维导图失败')
      } finally {
        if (!cancelled && activeKeyRef.current === key) {
          setLoading(false)
        }
      }
    }

    void load()
    return () => {
      cancelled = true
      void flushPendingSave()
      activeKeyRef.current = ''
    }
  }, [open, paperId, templateId, lang, flushPendingSave])

  useEffect(() => {
    return () => {
      clearSaveTimer()
      abortRef.current?.abort()
    }
  }, [])

  const applyTreeChange = useCallback(
    (nextTree: MindmapTree, options: { recordUndo?: boolean; immediateSave?: boolean } = {}) => {
      const cur = latestMapRef.current
      if (!cur) return
      const recordUndo = options.recordUndo ?? true
      if (recordUndo) {
        setUndoStack((prev) => [...prev.slice(-(MAX_UNDO - 1)), cur.tree])
        setRedoStack([])
      }
      localEditSeqRef.current += 1
      const seq = localEditSeqRef.current
      const nextMap: PaperMindmap = { ...cur, tree: nextTree }
      latestMapRef.current = nextMap
      setSaveState('saving')
      setMindmap(nextMap)

      const targetPaper = cur.paperId
      const targetTemplate = cur.templateId
      const targetTitle = cur.title || paperTitle
      const expectedRev = cur.revision

      clearSaveTimer()
      if (options.immediateSave) {
        dirtyTreeRef.current = null
        void persistTreeNow(targetPaper, targetTemplate, targetTitle, nextTree, expectedRev, seq)
      } else {
        dirtyTreeRef.current = {
          paperId: targetPaper,
          templateId: targetTemplate,
          title: targetTitle,
          tree: nextTree,
          expectedRevision: expectedRev,
        }
        saveTimerRef.current = window.setTimeout(() => {
          saveTimerRef.current = null
          const pending = dirtyTreeRef.current
          if (!pending) return
          dirtyTreeRef.current = null
          void persistTreeNow(
            pending.paperId,
            pending.templateId,
            pending.title,
            pending.tree,
            pending.expectedRevision,
            seq,
          )
        }, 480)
      }
    },
    [paperTitle, persistTreeNow],
  )

  const undo = useCallback(() => {
    const cur = latestMapRef.current
    if (!cur || undoStack.length === 0) return
    const previous = undoStack[undoStack.length - 1]
    setUndoStack((prev) => prev.slice(0, -1))
    setRedoStack((prev) => [...prev.slice(-(MAX_UNDO - 1)), cur.tree])
    applyTreeChange(previous, { recordUndo: false })
  }, [undoStack, applyTreeChange])

  const redo = useCallback(() => {
    const cur = latestMapRef.current
    if (!cur || redoStack.length === 0) return
    const next = redoStack[redoStack.length - 1]
    setRedoStack((prev) => prev.slice(0, -1))
    setUndoStack((prev) => [...prev.slice(-(MAX_UNDO - 1)), cur.tree])
    applyTreeChange(next, { recordUndo: false })
  }, [redoStack, applyTreeChange])

  const handleAddChild = useCallback(
    (parentId: string, partial: Partial<MindmapNode> = {}, startEdit = true) => {
      const cur = latestMapRef.current
      if (!cur) return ''
      const { tree, createdId } = addChildNode(cur.tree, parentId, {
        title: lang === 'en' ? 'New branch' : '新分支节点',
        ...partial,
      })
      if (!createdId) return ''
      applyTreeChange(tree)
      setSelectedNodeId(createdId)
      if (startEdit) setEditingNodeId(createdId)
      return createdId
    },
    [applyTreeChange, lang],
  )

  const handleAddSibling = useCallback(
    (nodeId: string, partial: Partial<MindmapNode> = {}, startEdit = true) => {
      const cur = latestMapRef.current
      if (!cur) return ''
      const { tree, createdId } = addSiblingNode(cur.tree, nodeId, {
        title: lang === 'en' ? 'New sibling' : '同级节点',
        ...partial,
      })
      if (!createdId) return ''
      applyTreeChange(tree)
      setSelectedNodeId(createdId)
      if (startEdit) setEditingNodeId(createdId)
      return createdId
    },
    [applyTreeChange, lang],
  )

  const handleUpdateNode = useCallback(
    (nodeId: string, patch: Partial<MindmapNode>, markUserEdit?: boolean) => {
      const cur = latestMapRef.current
      if (!cur) return
      const next = updateNode(cur.tree, nodeId, patch, { markUserEdit })
      applyTreeChange(next)
    },
    [applyTreeChange],
  )

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      const cur = latestMapRef.current
      if (!cur || nodeId === cur.tree.rootId) return
      const parentId = cur.tree.nodes[nodeId]?.parentId ?? cur.tree.rootId
      const next = deleteNodeSubtree(cur.tree, nodeId)
      applyTreeChange(next)
      setSelectedNodeId(next.nodes[parentId] ? parentId : next.rootId)
      if (editingNodeId === nodeId) setEditingNodeId(null)
    },
    [applyTreeChange, editingNodeId],
  )

  const handleReparent = useCallback(
    (dragId: string, targetParentId: string) => {
      const cur = latestMapRef.current
      if (!cur) return false
      const next = reparentNode(cur.tree, dragId, targetParentId)
      if (!next) {
        onToast(
          lang === 'en'
            ? 'Cannot move a node into its own descendant'
            : '不能将节点拖入其自身子节点中',
        )
        return false
      }
      applyTreeChange(next)
      setSelectedNodeId(dragId)
      return true
    },
    [applyTreeChange, lang, onToast],
  )

  const handleToggleCollapse = useCallback(
    (nodeId: string) => {
      const cur = latestMapRef.current
      if (!cur) return
      applyTreeChange(toggleCollapseNode(cur.tree, nodeId), { recordUndo: false })
    },
    [applyTreeChange],
  )

  const handleSetAllCollapsed = useCallback(
    (collapsed: boolean) => {
      const cur = latestMapRef.current
      if (!cur) return
      applyTreeChange(setAllCollapsed(cur.tree, collapsed), { recordUndo: false })
    },
    [applyTreeChange],
  )

  const handleAttachRef = useCallback(
    (nodeId: string, ref: MindmapAttachedRef) => {
      const cur = latestMapRef.current
      if (!cur) return
      const next = attachRefToNode(cur.tree, nodeId, ref)
      applyTreeChange(next, { immediateSave: true })
    },
    [applyTreeChange],
  )

  const handleDetachRef = useCallback(
    (nodeId: string, refType: MindmapAttachedRef['type'], refId: string) => {
      const cur = latestMapRef.current
      if (!cur) return
      const next = detachRefFromNode(cur.tree, nodeId, refType, refId)
      applyTreeChange(next, { immediateSave: true })
    },
    [applyTreeChange],
  )

  const attachRefToBestNode = useCallback(
    async (ref: MindmapAttachedRef) => {
      let cur = latestMapRef.current
      if (!cur || cur.paperId !== paperId) {
        const res = await api.getMindmap(paperId, templateId, true, lang)
        cur = res.mindmap
        if (cur) setMindmap(cur)
      }
      if (!cur) return
      let targetId = selectedNodeId && cur.tree.nodes[selectedNodeId] ? selectedNodeId : ''
      if (!targetId) {
        const page = ref.pageNum ?? currentPage
        const hits = findNodesForPage(cur.tree, page)
        targetId = hits[0]?.id || cur.tree.rootId
      }
      const next = attachRefToNode(cur.tree, targetId, ref)
      setSelectedNodeId(targetId)
      localEditSeqRef.current += 1
      clearSaveTimer()
      dirtyTreeRef.current = null
      latestMapRef.current = { ...cur, tree: next }
      setMindmap(latestMapRef.current)
      const saved = await persistTreeNow(
        cur.paperId,
        cur.templateId,
        cur.title || paperTitle,
        next,
        cur.revision,
        localEditSeqRef.current,
      )
      if (!saved) return
      const targetTitle = next.nodes[targetId]?.title ?? 'Mind Map'
      onToast(
        lang === 'en'
          ? `Attached to "${targetTitle}"`
          : `已挂载到节点「${targetTitle}」`,
      )
    },
    [currentPage, lang, onToast, paperId, paperTitle, persistTreeNow, selectedNodeId, templateId],
  )

  const rebuildSkeleton = useCallback(async () => {
    if (!await flushPendingSave()) return
    setLoading(true)
    setError(null)
    try {
      const res = await api.buildMindmapSkeleton(paperId, {
        templateId,
        lang,
        preserveLocked: true,
      })
      setMindmap(res.mindmap)
      setUndoStack([])
      setRedoStack([])
      setSelectedNodeId(res.mindmap.tree.rootId)
      onToast(lang === 'en' ? 'Rebuilt zero-AI skeleton' : '已基于目录/导读重建零 AI 骨架')
    } catch (err) {
      onToast(err instanceof Error ? err.message : '重建失败')
    } finally {
      setLoading(false)
    }
  }, [flushPendingSave, lang, onToast, paperId, templateId])

  const startAiGenerate = useCallback(
    async (focusNodeId?: string) => {
      if (!await flushPendingSave()) return
      abortRef.current?.abort()
      const ctrl = new AbortController()
      abortRef.current = ctrl
      const reqKey = `${paperId}::${templateId}`

      setGenerating(true)
      setError(null)
      setProgressInfo({
        message: lang === 'en' ? 'Preparing grounded context…' : '正在准备分页溯源上下文…',
        doneChunks: 0,
        totalChunks: 1,
      })

      await consumeSseJsonEvents<MindmapSseEvent>(
        api.getMindmapGenerateUrl(paperId),
        {
          templateId,
          lang,
          focusNodeId: focusNodeId ?? null,
          preserveLocked: true,
        },
        (evt) => {
          if (activeKeyRef.current !== reqKey) return
          if (evt.type === 'stage') {
            setProgressInfo((prev) => ({
              message: evt.message,
              doneChunks: prev?.doneChunks ?? 0,
              totalChunks: prev?.totalChunks ?? 1,
            }))
          } else if (evt.type === 'skeleton') {
            setMindmap(evt.mindmap)
          } else if (evt.type === 'branch_ready') {
            setMindmap(evt.mindmap)
            setProgressInfo({
              message:
                lang === 'en'
                  ? `Extracted ${evt.sectionTitle} (${evt.doneChunks}/${evt.totalChunks})`
                  : `已解析「${evt.sectionTitle}」(${evt.doneChunks}/${evt.totalChunks})`,
              doneChunks: evt.doneChunks,
              totalChunks: evt.totalChunks,
            })
          } else if (evt.type === 'done') {
            setMindmap(evt.mindmap)
            setGenerating(false)
            setProgressInfo(null)
            setSaveState('saved')
            setUndoStack([])
            setRedoStack([])
            if (evt.stats) {
              const { verifiedNodes, unverifiedNodes, preservedUserNodes } = evt.stats
              const parts: string[] = []
              parts.push(
                lang === 'en'
                  ? `Verified ${verifiedNodes} evidence links`
                  : `已核验 ${verifiedNodes} 条原文定位`,
              )
              if (unverifiedNodes > 0) {
                parts.push(
                  lang === 'en'
                    ? `${unverifiedNodes} pending check`
                    : `${unverifiedNodes} 条待核验`,
                )
              }
              if (preservedUserNodes > 0) {
                parts.push(
                  lang === 'en'
                    ? `${preservedUserNodes} user edits preserved`
                    : `保留 ${preservedUserNodes} 个手工/笔记节点`,
                )
              }
              onToast(parts.join(' · '))
            }
          } else if (evt.type === 'error') {
            setError(evt.message)
            setGenerating(false)
            setProgressInfo(null)
            onToast(evt.message)
          }
        },
        (errMsg) => {
          if (activeKeyRef.current !== reqKey) return
          setError(errMsg)
          setGenerating(false)
          setProgressInfo(null)
          onToast(errMsg)
        },
        ctrl.signal,
      )

      if (ctrl.signal.aborted && activeKeyRef.current === reqKey) {
        setGenerating(false)
        setProgressInfo(null)
      }
    },
    [flushPendingSave, lang, onToast, paperId, templateId],
  )

  const cancelGenerate = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setGenerating(false)
    setProgressInfo(null)
  }, [])

  const loadVersions = useCallback(async () => {
    try {
      const res = await api.listMindmapVersions(paperId, templateId)
      setVersions(res.versions)
    } catch {
      setVersions([])
    }
  }, [paperId, templateId])

  const restoreVersion = useCallback(
    async (versionId: string) => {
      if (!await flushPendingSave()) return
      try {
        const res = await api.restoreMindmapVersion(paperId, versionId, templateId)
        setMindmap(res.mindmap)
        setUndoStack([])
        setRedoStack([])
        setSaveState('saved')
        setConflictLatest(null)
        onToast(lang === 'en' ? 'Restored mind map snapshot' : '已回滚到所选历史快照')
      } catch (err) {
        onToast(err instanceof Error ? err.message : '回滚失败')
      }
    },
    [flushPendingSave, lang, onToast, paperId, templateId],
  )

  const acceptConflictLatest = useCallback(() => {
    if (!conflictLatest) return
    clearSaveTimer()
    dirtyTreeRef.current = null
    failed.current = false
    setMindmap(conflictLatest)
    setConflictLatest(null)
    setSaveState('idle')
  }, [conflictLatest])

  const forceSaveCurrent = useCallback((force = true) => {
    const cur = latestMapRef.current
    if (!cur) return
    clearSaveTimer()
    dirtyTreeRef.current = null
    void persistTreeNow(
      cur.paperId,
      cur.templateId,
      cur.title || paperTitle,
      cur.tree,
      force ? undefined : cur.revision,
      localEditSeqRef.current,
    )
  }, [paperTitle, persistTreeNow])

  return {
    templateId,
    setTemplateId,
    mindmap,
    loading,
    generating,
    progressInfo,
    error,
    saveState,
    conflictLatest,
    versions,
    selectedNodeId,
    setSelectedNodeId,
    editingNodeId,
    setEditingNodeId,
    followCurrentPage,
    setFollowCurrentPage,
    canUndo: undoStack.length > 0,
    canRedo: redoStack.length > 0,
    undo,
    redo,
    handleAddChild,
    handleAddSibling,
    handleUpdateNode,
    handleDeleteNode,
    handleReparent,
    handleToggleCollapse,
    handleSetAllCollapsed,
    handleAttachRef,
    handleDetachRef,
    attachRefToBestNode,
    rebuildSkeleton,
    startAiGenerate,
    cancelGenerate,
    loadVersions,
    restoreVersion,
    acceptConflictLatest,
    forceSaveCurrent,
    flushPendingSave,
  }
}
