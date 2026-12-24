import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import { api } from '../api/client'
import type { NoteFocusRequest } from '../components/NotesWorkbench'
import type {
  AnnotationColor,
  FormulaNote,
  NavTab,
  NoteType,
  Paper,
  PaperAnnotation,
  PaperNotation,
  SearchHit,
  StoredNote,
} from '../types'

interface UseNotesAndAnnotationsActionsParams {
  activePaper: Paper | undefined
  papers: Paper[]
  setPapers: Dispatch<SetStateAction<Paper[]>>
  currentPaperRef: MutableRefObject<string | undefined>
  setAnnotations: Dispatch<SetStateAction<PaperAnnotation[]>>
  setFlashedAnnotationId: Dispatch<SetStateAction<string | null>>
  setStoredNotes: Dispatch<SetStateAction<StoredNote[]>>
  setNotesError: Dispatch<SetStateAction<string | null>>
  setNotesLoading: Dispatch<SetStateAction<boolean>>
  setNotesReloadNonce: Dispatch<SetStateAction<number>>
  setNoteFocusRequest: Dispatch<SetStateAction<NoteFocusRequest | null>>
  setNotations: Dispatch<SetStateAction<PaperNotation[]>>
  setActivePaperId: Dispatch<SetStateAction<string>>
  setActiveTab: Dispatch<SetStateAction<NavTab>>
  setRightOpen: Dispatch<SetStateAction<boolean>>
  setRightPanelTab: Dispatch<SetStateAction<'summary' | 'notes' | 'formula'>>
  jumpToPageWithHistory: (targetPage: number, targetNy?: number | null) => void
  bi: (zh: string, en: string) => string
  showToast: (msg: string) => void
}

export function useNotesAndAnnotationsActions({
  activePaper,
  papers,
  setPapers,
  currentPaperRef,
  setAnnotations,
  setFlashedAnnotationId,
  setStoredNotes,
  setNotesError,
  setNotesLoading,
  setNotesReloadNonce,
  setNoteFocusRequest,
  setNotations,
  setActivePaperId,
  setActiveTab,
  setRightOpen,
  setRightPanelTab,
  jumpToPageWithHistory,
  bi,
  showToast,
}: UseNotesAndAnnotationsActionsParams) {
  const handleCreateAnnotation = useCallback(
    async (payload: {
      pageNum: number
      color: AnnotationColor
      quote: string
      note: string
      rects: [number, number, number, number][]
    }) => {
      if (!activePaper) return
      try {
        const result = await api.setPaperHighlight(activePaper.id, payload)
        if (currentPaperRef.current !== activePaper.id) return
        setAnnotations(result.items)
        setFlashedAnnotationId(result.id)
        window.setTimeout(() => setFlashedAnnotationId(null), 1400)
        window.getSelection()?.removeAllRanges()
        showToast(
          payload.color === 'none'
            ? bi('已取消高亮', 'Highlight removed')
            : payload.note
              ? bi('已保存高亮与批注', 'Annotation saved')
              : bi('已更新高亮', 'Highlight updated'),
        )
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存高亮批注失败')
        throw err
      }
    },
    [activePaper, bi, currentPaperRef, setAnnotations, setFlashedAnnotationId, showToast],
  )

  const handleUpdateAnnotation = useCallback(
    async (annId: string, patch: { color?: AnnotationColor; note?: string }) => {
      if (!activePaper) return
      try {
        const updated = await api.updatePaperAnnotation(activePaper.id, annId, patch)
        setAnnotations((prev) => prev.map((a) => (a.id === annId ? updated : a)))
        showToast('已更新批注')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新批注失败')
        throw err
      }
    },
    [activePaper, setAnnotations, showToast],
  )

  const handleDeleteAnnotation = useCallback(
    async (annId: string) => {
      if (!activePaper) return
      try {
        await api.deletePaperAnnotation(activePaper.id, annId)
        setAnnotations((prev) => prev.filter((a) => a.id !== annId))
        showToast('已删除高亮批注')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除高亮批注失败')
        throw err
      }
    },
    [activePaper, setAnnotations, showToast],
  )

  const handleJumpToAnnotation = useCallback(
    (ann: PaperAnnotation) => {
      jumpToPageWithHistory(ann.pageNum, (ann.anchorRects ?? ann.rects)[0]?.[1] ?? null)
      setFlashedAnnotationId(ann.id)
      window.setTimeout(() => setFlashedAnnotationId(null), 1500)
    },
    [jumpToPageWithHistory, setFlashedAnnotationId],
  )

  const handleUpdateStoredNote = useCallback(
    async (
      noteId: string,
      patch: { content?: string; sourceLabel?: string; question?: string },
    ) => {
      if (!activePaper) throw new Error('未选择论文')
      try {
        const updated = await api.updatePaperNote(activePaper.id, noteId, patch)
        setStoredNotes((prev) => prev.map((n) => (n.id === noteId ? updated : n)))
        showToast(bi('已更新笔记', 'Note updated'))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新笔记失败')
        throw err
      }
    },
    [activePaper, bi, setStoredNotes, showToast],
  )

  const handleDeleteStoredNote = useCallback(
    async (noteId: string) => {
      if (!activePaper) throw new Error('未选择论文')
      try {
        await api.deletePaperNote(activePaper.id, noteId)
        setStoredNotes((prev) => prev.filter((n) => n.id !== noteId))
        showToast(bi('已删除该条笔记', 'Note deleted'))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除笔记失败')
        throw err
      }
    },
    [activePaper, bi, setStoredNotes, showToast],
  )

  const handleStoredNoteSaved = useCallback(
    (note: StoredNote) => {
      if (!note || !note.id) return
      setStoredNotes((prev) => {
        const idx = prev.findIndex((n) => n.id === note.id)
        if (idx >= 0) {
          const next = prev.slice()
          next[idx] = note
          return next
        }
        return [...prev, note]
      })
      setNotesError(null)
    },
    [setNotesError, setStoredNotes],
  )

  const handleViewStoredNote = useCallback(
    (note: StoredNote) => {
      if (!note?.id) return
      const targetPaperId = note.paperId || activePaper?.id || ''
      setRightOpen(true)
      setRightPanelTab('notes')
      setNoteFocusRequest({
        seq: Date.now(),
        paperId: targetPaperId,
        noteType: note.kind,
        noteId: note.id,
      })
    },
    [activePaper?.id, setNoteFocusRequest, setRightOpen, setRightPanelTab],
  )

  const handleFormulaNoteSaved = useCallback(
    (note: FormulaNote) => {
      if (!note || !note.id) return
      setPapers((prev) =>
        prev.map((p) => {
          if (p.id !== note.paperId) return p
          const list = p.formulaNotes ?? []
          const idx = list.findIndex((n) => n.id === note.id)
          const nextList =
            idx >= 0 ? list.map((n) => (n.id === note.id ? note : n)) : [note, ...list]
          return { ...p, formulaNotes: nextList }
        }),
      )
      setNotesError(null)
    },
    [setNotesError, setPapers],
  )

  const handleViewFormulaNote = useCallback(
    (note: FormulaNote) => {
      if (!note?.id) return
      const targetPaperId = note.paperId || activePaper?.id || ''
      setRightOpen(true)
      setRightPanelTab('formula')
      setNoteFocusRequest({
        seq: Date.now(),
        paperId: targetPaperId,
        noteType: 'formula',
        noteId: note.id,
      })
    },
    [activePaper?.id, setNoteFocusRequest, setRightOpen, setRightPanelTab],
  )

  const handleDeleteFormulaNote = async (noteId: string) => {
    if (!activePaper) return
    try {
      await api.deleteFormulaNote(activePaper.id, noteId)
      setPapers((prev) =>
        prev.map((p) =>
          p.id === activePaper.id
            ? { ...p, formulaNotes: (p.formulaNotes ?? []).filter((n) => n.id !== noteId) }
            : p,
        ),
      )
      showToast('已删除该条公式笔记')
    } catch (err) {
      showToast('删除公式笔记失败')
      throw err
    }
  }

  const handleNotationCreated = useCallback(
    (notation: PaperNotation) => {
      if (!notation || !notation.id) return
      setNotations((prev) => (prev.some((n) => n.id === notation.id) ? prev : [...prev, notation]))
    },
    [setNotations],
  )

  const handleOpenMatchedNote = useCallback(
    (hit: SearchHit) => {
      const target = papers.find((p) => p.id === hit.paperId)
      if (!target) {
        showToast(
          bi(
            '目标笔记所在论文已删除或不可用',
            'The paper containing this note is no longer available',
          ),
        )
        return
      }
      const m = hit.matchedNotes?.[0]
      if (!m) {
        showToast(
          bi('这篇论文只有正文命中，没有可直接定位的笔记', 'Text match only — no locatable note'),
        )
        return
      }
      const k = String(m.noteType ?? m.kind ?? 'term')
      const noteType: NoteType =
        k === 'formula' || k === 'translation' || k === 'annotation' || k === 'term' ? k : 'term'
      if (hit.paperId !== activePaper?.id) {
        setAnnotations([])
        setStoredNotes([])
        setNotesError(null)
        setNotesLoading(true)
      }
      setActivePaperId(hit.paperId)
      setActiveTab('reader')
      setRightOpen(true)
      setRightPanelTab(noteType === 'formula' ? 'formula' : 'notes')
      setNoteFocusRequest({ seq: Date.now(), paperId: hit.paperId, noteType, noteId: m.noteId })
    },
    [
      activePaper?.id,
      bi,
      papers,
      setActivePaperId,
      setActiveTab,
      setAnnotations,
      setNoteFocusRequest,
      setNotesError,
      setNotesLoading,
      setRightOpen,
      setRightPanelTab,
      setStoredNotes,
      showToast,
    ],
  )

  const handleRetryNotes = useCallback(() => {
    setNotesReloadNonce((n) => n + 1)
  }, [setNotesReloadNonce])

  const handleRefreshNotations = useCallback(async () => {
    if (!activePaper) return
    try {
      const res = await api.refreshPaperNotations(activePaper.id)
      setNotations(res.items ?? [])
      showToast(`已从原文定义句提取 ${res.items?.length ?? 0} 个数学符号`)
    } catch (err) {
      showToast(err instanceof Error ? err.message : '提取符号失败')
    }
  }, [activePaper, setNotations, showToast])

  const handleCreateNotation = useCallback(
    async (payload: {
      symbol: string
      definition: string
      pageNum: number
      sourceSentence?: string
    }) => {
      if (!activePaper) return
      try {
        const created = await api.createPaperNotation(activePaper.id, payload)
        setNotations((prev) => [...prev, created])
        showToast(`已添加符号 ${created.symbol}`)
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加符号失败')
      }
    },
    [activePaper, setNotations, showToast],
  )

  const handleUpdateNotation = useCallback(
    async (
      notId: string,
      patch: Partial<Pick<PaperNotation, 'symbol' | 'definition' | 'pageNum' | 'sourceSentence'>>,
    ) => {
      if (!activePaper) return
      try {
        const updated = await api.updatePaperNotation(activePaper.id, notId, patch)
        setNotations((prev) => prev.map((n) => (n.id === notId ? updated : n)))
        showToast('已更新符号定义')
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新符号失败')
      }
    },
    [activePaper, setNotations, showToast],
  )

  const handleDeleteNotation = useCallback(
    async (notId: string) => {
      if (!activePaper) return
      try {
        await api.deletePaperNotation(activePaper.id, notId)
        setNotations((prev) => prev.filter((n) => n.id !== notId))
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除符号失败')
      }
    },
    [activePaper, setNotations, showToast],
  )

  return {
    handleCreateAnnotation,
    handleUpdateAnnotation,
    handleDeleteAnnotation,
    handleJumpToAnnotation,
    handleUpdateStoredNote,
    handleDeleteStoredNote,
    handleStoredNoteSaved,
    handleViewStoredNote,
    handleFormulaNoteSaved,
    handleViewFormulaNote,
    handleDeleteFormulaNote,
    handleNotationCreated,
    handleOpenMatchedNote,
    handleRetryNotes,
    handleRefreshNotations,
    handleCreateNotation,
    handleUpdateNotation,
    handleDeleteNotation,
  }
}
