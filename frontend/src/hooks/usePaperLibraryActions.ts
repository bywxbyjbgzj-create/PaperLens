import { useCallback, type Dispatch, type SetStateAction } from 'react'
import { api, type BootstrapResponse } from '../api/client'
import type {
  Collection,
  IngestPreferences,
  NavTab,
  PageBookmark,
  Paper,
  PaperUndoSnapshot,
  ReadStatus,
  SavedFilter,
  TermEntry,
  ZoteroConfig,
  ZoteroProbeResult,
} from '../types'
import { formatBibtex } from '../utils/bibtex'
import { getPaperCollectionIds } from '../utils/collections'

export interface PendingDeleteDialogState {
  title: string
  description: string
  warningNote?: string
  confirmLabel: string
  isPermanent: boolean
  execute: () => Promise<void>
}

interface UsePaperLibraryActionsParams {
  activePaper: Paper | undefined
  papers: Paper[]
  setPapers: Dispatch<SetStateAction<Paper[]>>
  trashPapers: Paper[]
  setTrashPapers: Dispatch<SetStateAction<Paper[]>>
  collections: Collection[]
  setCollections: Dispatch<SetStateAction<Collection[]>>
  activeCollectionId: string
  setActiveCollectionId: Dispatch<SetStateAction<string>>
  setActivePaperId: Dispatch<SetStateAction<string>>
  setActiveTab: Dispatch<SetStateAction<NavTab>>
  setSavedFilters: Dispatch<SetStateAction<SavedFilter[]>>
  pageBookmarks: PageBookmark[]
  setPageBookmarks: Dispatch<SetStateAction<PageBookmark[]>>
  setTerms: Dispatch<SetStateAction<TermEntry[]>>
  setTermsCount: Dispatch<SetStateAction<number>>
  setTermsVersion: Dispatch<SetStateAction<number>>
  ingestPrefs: IngestPreferences
  confirmBeforeDelete: boolean
  setPendingDelete: Dispatch<SetStateAction<PendingDeleteDialogState | null>>
  syncingZotero: boolean
  setSyncingZotero: Dispatch<SetStateAction<boolean>>
  pushingZoteroPaperId: string | null
  setPushingZoteroPaperId: Dispatch<SetStateAction<string | null>>
  setZoteroProbe: Dispatch<SetStateAction<ZoteroProbeResult | null>>
  setZoteroConfig: Dispatch<SetStateAction<ZoteroConfig | null>>
  setSettingsInitialTab: Dispatch<
    SetStateAction<'routing' | 'providers' | 'appearance' | 'zotero' | 'usage' | 'data' | 'shortcuts'>
  >
  setSettingsOpen: Dispatch<SetStateAction<boolean>>
  setSummarizingPaperId: Dispatch<SetStateAction<string | null>>
  applyBootstrap: (
    data: BootstrapResponse,
    toastMsg?: string,
    action?: { actionLabel: string; onAction: () => void },
  ) => void
  showToast: (msg: string, action?: { actionLabel: string; onAction: () => void }) => void
}

export function usePaperLibraryActions({
  activePaper,
  papers,
  setPapers,
  trashPapers,
  setTrashPapers,
  collections,
  setCollections,
  activeCollectionId,
  setActiveCollectionId,
  setActivePaperId,
  setActiveTab,
  setSavedFilters,
  pageBookmarks,
  setPageBookmarks,
  setTerms,
  setTermsCount,
  setTermsVersion,
  ingestPrefs,
  confirmBeforeDelete,
  setPendingDelete,
  syncingZotero,
  setSyncingZotero,
  pushingZoteroPaperId,
  setPushingZoteroPaperId,
  setZoteroProbe,
  setZoteroConfig,
  setSettingsInitialTab,
  setSettingsOpen,
  setSummarizingPaperId,
  applyBootstrap,
  showToast,
}: UsePaperLibraryActionsParams) {
  const handleTotalPagesDetected = useCallback(
    (paperId: string, pageCount: number) => {
      setPapers((prev) =>
        prev.map((p) => (p.id === paperId && p.pageCount !== pageCount ? { ...p, pageCount } : p)),
      )
    },
    [setPapers],
  )

  const applyZoteroBootstrap = useCallback(
    (data: BootstrapResponse, summaryText: string) => {
      applyBootstrap(data, summaryText)
    },
    [applyBootstrap],
  )

  const triggerUndoSnapshots = useCallback(
    async (snapshots: PaperUndoSnapshot[]) => {
      if (snapshots.length === 0) return
      try {
        const res = await api.batchPapers({
          paperIds: snapshots.map((s) => s.paperId),
          action: 'restore_snapshots',
          snapshots,
        })
        applyBootstrap(res.bootstrap, '已撤销刚才的操作')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '撤销失败')
      }
    },
    [applyBootstrap, showToast],
  )

  const handleSyncZotero = useCallback(async () => {
    if (syncingZotero) return
    setSyncingZotero(true)
    try {
      const res = await api.syncZotero('auto')
      applyZoteroBootstrap(res.bootstrap, res.summaryText)
      setZoteroConfig(res.config)
      const fresh = await api.getZoteroConfig().catch(() => null)
      if (fresh) {
        setZoteroProbe(fresh.probe)
        setZoteroConfig(fresh.config)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '同步 Zotero 失败，已打开设置')
      setSettingsInitialTab('zotero')
      setSettingsOpen(true)
    } finally {
      setSyncingZotero(false)
    }
  }, [
    applyZoteroBootstrap,
    setSettingsInitialTab,
    setSettingsOpen,
    setSyncingZotero,
    setZoteroConfig,
    setZoteroProbe,
    showToast,
    syncingZotero,
  ])

  const handlePaperIndexed = useCallback(
    (_paperId: string) => {
      void api
        .bootstrap()
        .then((boot) => {
          setPapers(boot.papers)
          showToast('已按需完成该文献的 L1 术语坐标索引')
        })
        .catch(() => {})
    },
    [setPapers, showToast],
  )

  const handleAttachPdfToPaper = async (paperId: string, file: File) => {
    showToast(`正在绑定并索引 ${file.name}…`)
    try {
      const updated = await api.attachPdfToPaper(paperId, file)
      setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      showToast(`已绑定 PDF 并完成术语索引（共 ${updated.pageCount} 页）`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '绑定 PDF 失败')
    }
  }

  const handlePushNoteToZotero = async (paperId: string) => {
    if (pushingZoteroPaperId) return
    setPushingZoteroPaperId(paperId)
    try {
      const res = await api.pushNoteToZotero(paperId)
      if (res.paper) {
        setPapers((prev) => prev.map((p) => (p.id === paperId ? res.paper! : p)))
      }
      showToast(
        res.updated
          ? `已手动更新 Zotero 子笔记（${res.noteKey}）`
          : `已手动回写到 Zotero 子笔记（${res.noteKey}）`,
      )
    } catch (err) {
      const msg = err instanceof Error ? err.message : '回写 Zotero 失败'
      showToast(msg)
      if (msg.includes('User ID') || msg.includes('API Key') || msg.includes('权限')) {
        setSettingsInitialTab('zotero')
        setSettingsOpen(true)
      }
    } finally {
      setPushingZoteroPaperId(null)
    }
  }

  const handleCreateCollection = async (
    name: string,
    parentId: string | null,
  ): Promise<Collection | null> => {
    try {
      const created = await api.createCollection(name, parentId)
      setCollections((prev) => [...prev, created])
      showToast(`已新建文件夹「${created.name}」`)
      return created
    } catch {
      const fallback: Collection = { id: `col-${Date.now()}`, parentId, name, source: 'local' }
      setCollections((prev) => [...prev, fallback])
      showToast(`已新建文件夹「${name}」`)
      return fallback
    }
  }

  const handleRenameCollection = async (colId: string, name: string) => {
    try {
      const updated = await api.updateCollection(colId, { name })
      setCollections((prev) => prev.map((c) => (c.id === colId ? updated : c)))
      showToast(`已重命名为「${updated.name}」`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '重命名文件夹失败')
    }
  }

  const handleMoveCollectionParent = async (colId: string, newParentId: string | null) => {
    try {
      const updated = await api.updateCollection(colId, { parentId: newParentId })
      setCollections((prev) => prev.map((c) => (c.id === colId ? updated : c)))
      showToast('已更新文件夹层级位置')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移动文件夹失败')
    }
  }

  const handleDeleteCollection = async (colId: string) => {
    try {
      const res = await api.deleteCollection(colId)
      if (activeCollectionId === colId) {
        setActiveCollectionId('col-all')
      }
      applyBootstrap(res.bootstrap, '已安全删除文件夹（内部论文已保留）')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除文件夹失败')
    }
  }

  const handleCopyBibtex = async (paper: Paper) => {
    try {
      const formatted = formatBibtex(paper.bibtex, { arxivId: paper.arxivId }) || paper.bibtex
      await navigator.clipboard.writeText(formatted)
      showToast(`已复制「${paper.shortTitle}」的 BibTeX 引用`)
    } catch {
      showToast('剪贴板访问受限，请在文献详情中手动复制')
    }
  }

  const runSummaryGeneration = useCallback(
    async (paperId: string, silentOnMissingKey = false) => {
      setSummarizingPaperId(paperId)
      try {
        const updated = await api.generateSummary(paperId)
        setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
        const freshBoot = await api.bootstrap('summary')
        if (typeof freshBoot.termsCount === 'number') setTermsCount(freshBoot.termsCount)
        if (freshBoot.terms.length > 0) setTerms(freshBoot.terms)
        setTermsVersion((v) => v + 1)
        showToast('中文导读与本篇新术语表已生成')
      } catch (err) {
        const msg = err instanceof Error ? err.message : '生成中文导读失败'
        if (!silentOnMissingKey) {
          showToast(msg)
        }
      } finally {
        setSummarizingPaperId((curr) => (curr === paperId ? null : curr))
      }
    },
    [setPapers, setSummarizingPaperId, setTerms, setTermsCount, setTermsVersion, showToast],
  )

  const handleImportLocalPdf = async (file: File, collectionId = 'col-attn') => {
    const targetCol = collectionId === 'col-all' ? 'col-attn' : collectionId
    showToast(`正在上传并解析 ${file.name}…`)
    try {
      const created = await api.uploadPdf(file, targetCol)
      setPapers((prev) => [created, ...prev])
      setActivePaperId(created.id)
      setActiveTab('reader')
      const sumHint =
        created.autoSummaryQueued || ingestPrefs.autoSummaryOnImport
          ? '，后台正在排队生成中文导读'
          : ''
      const idxHint = ingestPrefs.autoIndexOnImport
        ? 'L1 术语坐标已索引'
        : '将在首次打开 PDF 时按需索引'
      showToast(`已导入「${created.shortTitle}」，${idxHint}${sumHint}`)
    } catch {
      const url = URL.createObjectURL(file)
      const cleanTitle = file.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ')
      const localPaper: Paper = {
        id: `paper-local-${Date.now()}`,
        title: cleanTitle,
        shortTitle: cleanTitle.slice(0, 56),
        authors: ['本地导入 PDF'],
        year: new Date().getFullYear(),
        venue: 'Local PDF',
        bibtex: `@misc{local_${Date.now()},\n  title={${cleanTitle}},\n  year={${new Date().getFullYear()}}\n}`,
        collectionId: targetCol,
        tags: ['本地PDF'],
        readStatus: 'reading',
        pageCount: 1,
        lastReadPage: 1,
        addedAt: new Date().toISOString().slice(0, 10),
        localPdfUrl: url,
        localFileName: file.name,
        termContexts: {},
        summary: {
          oneLiner: `已通过 PDF.js 在本地加载「${file.name}」。`,
          problem: '本地后端未连接，无法持久化或调用 AI 导读。',
          method: '请启动 FastAPI 后端服务以启用完整 PyMuPDF 索引与模型导读。',
          results: '',
          limitations: '',
          keyTermIds: [],
          modelUsed: '纯前端离线直读',
          updatedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
        },
      }
      setPapers((prev) => [localPaper, ...prev])
      setActivePaperId(localPaper.id)
      setActiveTab('reader')
      showToast(`后端未连接，已使用本地直读模式打开 ${file.name}`)
    }
  }

  const handleRestorePaper = async (paperId: string) => {
    try {
      await api.restorePaper(paperId)
      const boot = await api.bootstrap()
      applyBootstrap(boot, '已从回收站恢复该论文')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '恢复论文失败')
    }
  }

  const executeDeletePaper = async (paperId: string, permanent = false) => {
    try {
      const res = await api.deletePaper(paperId, permanent)
      const boot = await api.bootstrap()
      if (permanent) {
        applyBootstrap(boot, '已永久移除该文献记录（不删除 Zotero 原始磁盘文件）')
      } else {
        const snapshots = res.undoSnapshots || []
        applyBootstrap(boot, '已移入回收站（30 天内可恢复）', {
          actionLabel: '撤销',
          onAction: () => {
            if (snapshots.length > 0) void triggerUndoSnapshots(snapshots)
            else void handleRestorePaper(paperId)
          },
        })
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '删除论文失败')
    }
  }

  const handleDeletePaper = async (paperId: string, permanent = false) => {
    const targetPaper =
      papers.find((p) => p.id === paperId) ?? trashPapers.find((p) => p.id === paperId)
    if (targetPaper?.deleteLocked) {
      showToast('该论文已开启「防误删锁定」，请先解锁后再删除')
      return
    }
    if (!confirmBeforeDelete) {
      await executeDeletePaper(paperId, permanent)
      return
    }
    const label = targetPaper?.shortTitle || targetPaper?.title || '该论文'
    setPendingDelete({
      title: permanent ? '永久删除论文' : '移入回收站',
      description: permanent
        ? `确定要从本地文献库永久移除「${label}」吗？此操作不可撤销（若来自 Zotero 同步，不会删除 Zotero 原始磁盘文件）。`
        : `确定要将「${label}」移入回收站吗？30 天内可从左侧「回收站」恢复。`,
      confirmLabel: permanent ? '永久删除' : '移入回收站',
      isPermanent: permanent,
      execute: () => executeDeletePaper(paperId, permanent),
    })
  }

  const executeEmptyTrash = async () => {
    try {
      const res = await api.emptyTrash()
      const lockedLeft = res.bootstrap.trashPapers?.length ?? 0
      const msg =
        lockedLeft > 0
          ? `已清空未锁定记录（移除 ${res.purgedCount} 篇，保留 ${lockedLeft} 篇已锁定论文）`
          : `已清空回收站（共彻底移除 ${res.purgedCount} 篇记录）`
      applyBootstrap(res.bootstrap, msg)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '清空回收站失败')
    }
  }

  const handleEmptyTrash = async () => {
    if (trashPapers.length === 0) return
    if (trashPapers.length > 0 && trashPapers.every((p) => p.deleteLocked)) {
      showToast('回收站中的论文均已锁定防误删，请先解锁后再清空')
      return
    }
    const unlockedCount = trashPapers.filter((p) => !p.deleteLocked).length
    const lockedCount = trashPapers.length - unlockedCount
    if (!confirmBeforeDelete) {
      await executeEmptyTrash()
      return
    }
    setPendingDelete({
      title: '清空回收站',
      description: `确定要清空回收站中 ${unlockedCount} 篇未锁定论文的本地记录吗？此操作不可恢复（不会删除 Zotero 原始磁盘文件）。`,
      warningNote:
        lockedCount > 0
          ? `其中 ${lockedCount} 篇已锁定防误删的论文将被自动跳过并保留在回收站中。`
          : undefined,
      confirmLabel: '确认清空',
      isPermanent: true,
      execute: executeEmptyTrash,
    })
  }

  const handleUpdatePaperCollections = async (
    paperId: string,
    collectionIds: string[],
    opts?: { lockZotero?: boolean },
  ) => {
    setPapers((prev) =>
      prev.map((p) =>
        p.id === paperId
          ? {
              ...p,
              collectionIds,
              collectionId: collectionIds[0] || 'col-inbox',
              ...(opts?.lockZotero !== undefined ? { collectionLocked: opts.lockZotero } : {}),
            }
          : p,
      ),
    )
    try {
      const updated = await api.patchPaper(paperId, {
        collectionIds,
        ...(opts?.lockZotero !== undefined ? { collectionLocked: opts.lockZotero } : {}),
      })
      setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      showToast('已更新论文所属文件夹')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新文件夹失败')
    }
  }

  const handleUpdatePaperMeta = async (paperId: string, patch: Partial<Paper>) => {
    const effectivePatch: Partial<Paper> =
      patch.isKeyPaper === true && patch.deleteLocked === undefined
        ? { ...patch, isKeyPaper: true, deleteLocked: true }
        : patch
    try {
      const updated = await api.patchPaper(paperId, effectivePatch)
      setPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      setTrashPapers((prev) => prev.map((p) => (p.id === paperId ? updated : p)))
      if (effectivePatch.isKeyPaper === true) {
        showToast('已加入「关键论文」并自动开启防误删锁定')
      } else if (patch.isKeyPaper === false) {
        showToast(
          updated.deleteLocked
            ? '已取消关键论文（防误删锁定仍保留，可在右键菜单解锁）'
            : '已取消关键论文标记',
        )
      } else if (
        Object.keys(effectivePatch).length === 1 &&
        effectivePatch.isPinned !== undefined
      ) {
        showToast(updated.isPinned ? '已置顶该论文' : '已取消论文置顶')
      } else if (
        Object.keys(effectivePatch).length === 1 &&
        effectivePatch.deleteLocked !== undefined
      ) {
        showToast(
          updated.deleteLocked ? '已锁定论文（防误删保护已开启）' : '已解除防误删锁定',
        )
      } else if (
        Object.keys(effectivePatch).length === 1 &&
        effectivePatch.isToRead !== undefined
      ) {
        showToast(updated.isToRead ? '已加入「待读论文」集合' : '已移出「待读论文」集合')
      } else {
        showToast('已更新文献信息')
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新文献信息失败')
    }
  }

  const handleTogglePaperCollection = (paperId: string, colId: string) => {
    const target = papers.find((p) => p.id === paperId)
    if (!target) return
    const curr = getPaperCollectionIds(target)
    const exists = curr.includes(colId)
    const next = exists ? curr.filter((c) => c !== colId) : [...curr, colId]
    void handleUpdatePaperCollections(paperId, next, { lockZotero: true })
    const cname = collections.find((c) => c.id === colId)?.name || '目标文件夹'
    showToast(exists ? `已从「${cname}」移除` : `已加入「${cname}」`)
  }

  const handleTogglePageBookmark = async (pageNum?: number) => {
    if (!activePaper) return
    const targetPage = pageNum ?? activePaper.lastReadPage
    const existing = pageBookmarks.find((b) => b.pageNum === targetPage)
    try {
      if (existing) {
        await api.deletePaperBookmark(activePaper.id, targetPage)
        const nextCount = Math.max(0, pageBookmarks.length - 1)
        setPageBookmarks((prev) => prev.filter((b) => b.pageNum !== targetPage))
        setPapers((prev) =>
          prev.map((p) =>
            p.id === activePaper.id ? { ...p, pageBookmarkCount: nextCount } : p,
          ),
        )
        showToast(`已取消第 ${targetPage} 页关键页书签`)
      } else {
        const saved = await api.upsertPaperBookmark(activePaper.id, targetPage, '')
        const nextList = [
          ...pageBookmarks.filter((b) => b.pageNum !== targetPage),
          saved,
        ].sort((a, b) => a.pageNum - b.pageNum)
        setPageBookmarks(nextList)
        setPapers((prev) =>
          prev.map((p) =>
            p.id === activePaper.id ? { ...p, pageBookmarkCount: nextList.length } : p,
          ),
        )
        showToast(`已收藏第 ${targetPage} 页为关键页书签`)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '操作关键页书签失败')
    }
  }

  const handleUpdatePageBookmarkLabel = async (pageNum: number, label: string) => {
    if (!activePaper) return
    try {
      const saved = await api.upsertPaperBookmark(activePaper.id, pageNum, label)
      setPageBookmarks((prev) =>
        [...prev.filter((b) => b.pageNum !== pageNum), saved].sort(
          (a, b) => a.pageNum - b.pageNum,
        ),
      )
      showToast('已更新书签备注')
    } catch (err) {
      showToast(err instanceof Error ? err.message : '更新书签备注失败')
    }
  }

  const handleDeletePageBookmark = async (pageNum: number) => {
    if (!activePaper) return
    try {
      await api.deletePaperBookmark(activePaper.id, pageNum)
      const nextList = pageBookmarks.filter((b) => b.pageNum !== pageNum)
      setPageBookmarks(nextList)
      setPapers((prev) =>
        prev.map((p) =>
          p.id === activePaper.id ? { ...p, pageBookmarkCount: nextList.length } : p,
        ),
      )
      showToast(`已移除第 ${pageNum} 页书签`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '移除书签失败')
    }
  }

  const handleEnrichPaper = async (paperId: string) => {
    showToast('正在联网查询 arXiv / Crossref 元数据…')
    try {
      const res = await api.enrichPaper(paperId)
      setPapers((prev) => prev.map((p) => (p.id === paperId ? res.paper : p)))
      showToast(
        res.enrichedFrom ? `已从 ${res.enrichedFrom} 补全文献信息` : '当前文献信息已较完整',
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '联网补全失败')
    }
  }

  type BatchActionPayload = {
    paperIds: string[]
    action:
      | 'move'
      | 'add_collections'
      | 'remove_collection'
      | 'add_tags'
      | 'set_status'
      | 'pin'
      | 'unpin'
      | 'lock_delete'
      | 'unlock_delete'
      | 'mark_key'
      | 'unmark_key'
      | 'mark_to_read'
      | 'unmark_to_read'
      | 'soft_delete'
      | 'restore'
      | 'hard_delete'
    collectionIds?: string[]
    sourceCollectionId?: string
    tags?: string[]
    readStatus?: ReadStatus
  }

  const executeBatchAction = async (payload: BatchActionPayload) => {
    try {
      const res = await api.batchPapers(payload)
      const labelMap: Record<string, string> = {
        move: `已移动 ${res.affected} 篇论文`,
        add_collections: `已添加到目标文件夹（${res.affected} 篇）`,
        remove_collection: `已从当前文件夹移除（${res.affected} 篇）`,
        add_tags: `已批量补充标签（${res.affected} 篇）`,
        set_status: `已更新阅读状态（${res.affected} 篇）`,
        pin: `已置顶 ${res.affected} 篇论文`,
        unpin: `已取消置顶 ${res.affected} 篇论文`,
        lock_delete: `已为 ${res.affected} 篇论文开启防误删锁定`,
        unlock_delete: `已为 ${res.affected} 篇论文解除防误删锁定`,
        mark_key: `已将 ${res.affected} 篇论文加入「关键论文」并自动锁定`,
        unmark_key: `已取消 ${res.affected} 篇关键论文标记`,
        mark_to_read: `已将 ${res.affected} 篇论文加入「待读论文」`,
        unmark_to_read: `已将 ${res.affected} 篇论文移出「待读论文」`,
        soft_delete: `已移入回收站（${res.affected} 篇）`,
        restore: `已从回收站恢复 ${res.affected} 篇论文`,
        hard_delete: `已永久移除 ${res.affected} 篇记录`,
      }
      const skipped = res.skippedLockedCount ?? 0
      let toastMsg = labelMap[payload.action] || `已处理 ${res.affected} 篇论文`
      if (skipped > 0) {
        toastMsg =
          res.affected === 0
            ? `选中的 ${skipped} 篇论文均已锁定防误删，请先解锁后再删除`
            : `${toastMsg}（已跳过 ${skipped} 篇防误删锁定论文）`
      }
      const undo = res.undoSnapshots || []
      applyBootstrap(
        res.bootstrap,
        toastMsg,
        payload.action !== 'hard_delete' && undo.length > 0
          ? { actionLabel: '撤销', onAction: () => void triggerUndoSnapshots(undo) }
          : undefined,
      )
    } catch (err) {
      showToast(err instanceof Error ? err.message : '批量操作失败')
    }
  }

  const handleBatchAction = async (payload: BatchActionPayload) => {
    if (payload.action === 'soft_delete' || payload.action === 'hard_delete') {
      const byId = new Map([...papers, ...trashPapers].map((p) => [p.id, p]))
      const targets = payload.paperIds
        .map((id) => byId.get(id))
        .filter((p): p is Paper => Boolean(p))
      const lockedCount = targets.filter((p) => p.deleteLocked).length
      const unlockedCount = targets.length - lockedCount
      if (targets.length > 0 && unlockedCount === 0) {
        showToast(
          lockedCount === 1
            ? '该论文已开启「防误删锁定」，请先解锁后再删除'
            : `选中的 ${lockedCount} 篇论文均已锁定防误删，请先解锁后再删除`,
        )
        return
      }
      if (confirmBeforeDelete) {
        const isPerm = payload.action === 'hard_delete'
        const effectiveCount = targets.length > 0 ? unlockedCount : payload.paperIds.length
        setPendingDelete({
          title: isPerm ? '批量永久删除论文' : '批量移入回收站',
          description: isPerm
            ? `确定要永久移除所选 ${effectiveCount} 篇论文的本地记录吗？此操作不可撤销（不会删除 Zotero 原始磁盘文件）。`
            : `确定要将所选 ${effectiveCount} 篇论文移入回收站吗？30 天内可随时恢复。`,
          warningNote:
            lockedCount > 0
              ? `其中 ${lockedCount} 篇论文已锁定防误删，将在删除时自动跳过。`
              : undefined,
          confirmLabel: isPerm ? '确认永久删除' : '移入回收站',
          isPermanent: isPerm,
          execute: () => executeBatchAction(payload),
        })
        return
      }
    }
    await executeBatchAction(payload)
  }

  const handleDropPapersToCollection = (
    paperIds: string[],
    targetColId: string,
    appendMode: boolean,
  ) => {
    if (paperIds.length === 0) return
    if (targetColId === 'col-trash') {
      void handleBatchAction({ paperIds, action: 'soft_delete' })
      return
    }
    if (targetColId === 'col-key-papers') {
      void handleBatchAction({ paperIds, action: 'mark_key' })
      return
    }
    if (targetColId === 'col-to-read') {
      void handleBatchAction({ paperIds, action: 'mark_to_read' })
      return
    }
    if (targetColId === 'col-inbox') {
      void handleBatchAction({ paperIds, action: 'move', collectionIds: [] })
      return
    }
    void handleBatchAction({
      paperIds,
      action: appendMode ? 'add_collections' : 'move',
      collectionIds: [targetColId],
    })
  }

  const handleSaveFilter = async (name: string, filter: SavedFilter['filter']) => {
    try {
      const created = await api.createSavedFilter(name, filter)
      setSavedFilters((prev) => [created, ...prev])
      showToast(`已保存视图「${created.name}」`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '保存视图失败')
    }
  }

  const handleDeleteSavedFilter = async (id: string) => {
    try {
      await api.deleteSavedFilter(id)
      setSavedFilters((prev) => prev.filter((f) => f.id !== id))
      showToast('已删除保存的视图')
    } catch {
      showToast('删除视图失败')
    }
  }

  return {
    handleTotalPagesDetected,
    applyZoteroBootstrap,
    triggerUndoSnapshots,
    handleSyncZotero,
    handlePaperIndexed,
    handleAttachPdfToPaper,
    handlePushNoteToZotero,
    handleCreateCollection,
    handleRenameCollection,
    handleMoveCollectionParent,
    handleDeleteCollection,
    handleCopyBibtex,
    runSummaryGeneration,
    handleImportLocalPdf,
    handleRestorePaper,
    handleDeletePaper,
    handleEmptyTrash,
    handleUpdatePaperCollections,
    handleUpdatePaperMeta,
    handleTogglePaperCollection,
    handleTogglePageBookmark,
    handleUpdatePageBookmarkLabel,
    handleDeletePageBookmark,
    handleEnrichPaper,
    handleBatchAction,
    handleDropPapersToCollection,
    handleSaveFilter,
    handleDeleteSavedFilter,
  }
}
