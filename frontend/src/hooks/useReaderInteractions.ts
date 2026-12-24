import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'
import { api, consumeSseStream } from '../api/client'
import type { FormulaSnipState } from '../components/FormulaSnipPopover'
import type { SnipCapturePayload } from '../components/PdfReaderCanvas'
import type { TextSelectionState } from '../components/SelectionFloatMenu'
import type {
  ActiveTermHover,
  ActiveXrefHover,
  HoverTriggerMode,
  NavTab,
  PageXref,
  Paper,
} from '../types'
import { matchesShortcut } from '../utils/shortcut'
import { clampZoom, ZOOM_STEP } from '../utils/zoom'

function hasNativeTextSelection(): boolean {
  const sel = window.getSelection()
  return Boolean(sel && !sel.isCollapsed && sel.toString().trim().length > 0)
}

export interface SplitRestoreSnapshot {
  leftOpen: boolean
  rightOpen: boolean
  rightWidth: number
  didCollapseLeft: boolean
  didCollapseRight: boolean
  didTightenRight: boolean
}

interface UseReaderInteractionsParams {
  activeTab: NavTab
  setActiveTab: Dispatch<SetStateAction<NavTab>>
  activePaper: Paper | undefined
  papers: Paper[]
  setPapers: Dispatch<SetStateAction<Paper[]>>
  setActivePaperId: Dispatch<SetStateAction<string>>
  zoom: number
  setZoom: Dispatch<SetStateAction<number>>
  leftOpen: boolean
  setLeftOpen: Dispatch<SetStateAction<boolean>>
  rightOpen: boolean
  setRightOpen: Dispatch<SetStateAction<boolean>>
  rightWidth: number
  setRightWidth: Dispatch<SetStateAction<number>>
  splitOpen: boolean
  setSplitOpen: Dispatch<SetStateAction<boolean>>
  splitWidth: number
  setSplitWidth: Dispatch<SetStateAction<number>>
  mindmapMode: 'closed' | 'split' | 'modal'
  setMindmapMode: Dispatch<SetStateAction<'closed' | 'split' | 'modal'>>
  mindmapWidth: number
  setMindmapDrawerOpen: Dispatch<SetStateAction<boolean>>
  splitRestoreRef: MutableRefObject<SplitRestoreSnapshot | null>
  triggerMode: HoverTriggerMode
  snipShortcut: string
  snipMode: boolean
  setSnipMode: Dispatch<SetStateAction<boolean>>
  snipState: FormulaSnipState | null
  setSnipState: Dispatch<SetStateAction<FormulaSnipState | null>>
  snipPinned: boolean
  setSnipPinned: Dispatch<SetStateAction<boolean>>
  activeHover: ActiveTermHover | null
  setActiveHover: Dispatch<SetStateAction<ActiveTermHover | null>>
  pinnedHover: boolean
  setPinnedHover: Dispatch<SetStateAction<boolean>>
  selectionState: TextSelectionState | null
  setSelectionState: Dispatch<SetStateAction<TextSelectionState | null>>
  xrefHover: ActiveXrefHover | null
  setXrefHover: Dispatch<SetStateAction<ActiveXrefHover | null>>
  setXrefsByPage: Dispatch<SetStateAction<Record<number, PageXref[]>>>
  xrefRequestedPagesRef: MutableRefObject<Set<number>>
  jumpHistory: number[]
  setJumpHistory: Dispatch<SetStateAction<number[]>>
  setJumpNonce: Dispatch<SetStateAction<number>>
  setJumpTargetNy: Dispatch<SetStateAction<number | null>>
  setFindOpen: Dispatch<SetStateAction<boolean>>
  findPageChange: MutableRefObject<(page: number) => void>
  anyModalOpen: boolean
  importOpen: boolean
  settingsOpen: boolean
  setMatrixState: Dispatch<
    SetStateAction<{
      open: boolean
      paperIds: string[]
      label: string
      collectionId: string | null
    }>
  >
  showToast: (msg: string) => void
}

export function useReaderInteractions({
  activeTab,
  setActiveTab,
  activePaper,
  papers,
  setPapers,
  setActivePaperId,
  zoom,
  setZoom,
  leftOpen,
  setLeftOpen,
  rightOpen,
  setRightOpen,
  rightWidth,
  setRightWidth,
  splitOpen,
  setSplitOpen,
  splitWidth,
  setSplitWidth,
  mindmapMode,
  setMindmapMode,
  mindmapWidth,
  setMindmapDrawerOpen,
  splitRestoreRef,
  triggerMode,
  snipShortcut,
  setSnipMode,
  setSnipState,
  snipPinned,
  setSnipPinned,
  activeHover,
  setActiveHover,
  pinnedHover,
  setPinnedHover,
  selectionState,
  setSelectionState,
  xrefHover,
  setXrefHover,
  setXrefsByPage,
  xrefRequestedPagesRef,
  jumpHistory,
  setJumpHistory,
  setJumpNonce,
  setJumpTargetNy,
  setFindOpen,
  findPageChange,
  anyModalOpen,
  importOpen,
  settingsOpen,
  setMatrixState,
  showToast,
}: UseReaderInteractionsParams) {
  const hoverShowTimer = useRef<number | null>(null)
  const hoverHideTimer = useRef<number | null>(null)
  const xrefShowTimerRef = useRef<number | null>(null)
  const xrefHideTimerRef = useRef<number | null>(null)
  const isHoveringXrefCardRef = useRef(false)
  const snipAbortRef = useRef<AbortController | null>(null)
  const lastArrowTurnRef = useRef<number>(0)
  const lastZoomKeyRef = useRef<number>(0)
  const selectionActiveRef = useRef(false)
  selectionActiveRef.current = Boolean(selectionState)
  const isHoveringCardRef = useRef(false)
  const pinnedHoverRef = useRef(false)
  pinnedHoverRef.current = pinnedHover
  const snipPinnedRef = useRef(false)
  snipPinnedRef.current = snipPinned

  const clearHoverTimers = useCallback(() => {
    if (hoverShowTimer.current) {
      window.clearTimeout(hoverShowTimer.current)
      hoverShowTimer.current = null
    }
    if (hoverHideTimer.current) {
      window.clearTimeout(hoverHideTimer.current)
      hoverHideTimer.current = null
    }
  }, [])

  useEffect(() => {
    if (!activeHover) isHoveringCardRef.current = false
  }, [activeHover])

  const handleSelectionChange = useCallback(
    (sel: TextSelectionState | null) => {
      selectionActiveRef.current = Boolean(sel)
      setSelectionState(sel)
      if (sel) {
        clearHoverTimers()
        setActiveHover(null)
        setPinnedHover(false)
      }
    },
    [clearHoverTimers, setActiveHover, setPinnedHover, setSelectionState],
  )

  const handleCancelPendingHover = useCallback(() => {
    clearHoverTimers()
    setActiveHover((curr) => (pinnedHover ? curr : null))
  }, [clearHoverTimers, pinnedHover, setActiveHover])

  const handlePageChange = useCallback(
    (page: number) => {
      if (!activePaper) return
      const maxPage = Math.max(1, activePaper.pageCount)
      const clamped = Math.min(maxPage, Math.max(1, page))
      if (clamped === activePaper.lastReadPage) return
      setPapers((prev) =>
        prev.map((p) => (p.id === activePaper.id ? { ...p, lastReadPage: clamped } : p)),
      )
      setActiveHover(null)
      setPinnedHover(false)
      handleSelectionChange(null)
      void api.patchPaper(activePaper.id, { lastReadPage: clamped }).catch(() => {})
    },
    [activePaper, handleSelectionChange, setActiveHover, setPapers, setPinnedHover],
  )

  useEffect(() => {
    findPageChange.current = handlePageChange
  }, [findPageChange, handlePageChange])

  const handleZoomChange = useCallback(
    (next: number) => {
      const clamped = clampZoom(next)
      if (clamped === zoom) return
      setZoom(clamped)
      setActiveHover(null)
      setPinnedHover(false)
      handleSelectionChange(null)
    },
    [handleSelectionChange, setActiveHover, setPinnedHover, setZoom, zoom],
  )

  const handleToggleSplit = useCallback(() => {
    if (!splitOpen) {
      if (mindmapMode === 'split') {
        setMindmapMode('closed')
      }
      if (!splitRestoreRef.current) {
        const snap: SplitRestoreSnapshot = {
          leftOpen,
          rightOpen,
          rightWidth,
          didCollapseLeft: leftOpen,
          didCollapseRight: false,
          didTightenRight: false,
        }
        if (leftOpen) setLeftOpen(false)
        const targetSplitW = Math.max(
          300,
          Math.min(splitWidth, Math.floor(window.innerWidth * 0.4)),
        )
        if (targetSplitW !== splitWidth) setSplitWidth(targetSplitW)
        if (rightOpen && window.innerWidth - targetSplitW - rightWidth < 500) {
          const tightened = Math.max(250, Math.min(rightWidth, 288))
          if (tightened < rightWidth) {
            snap.didTightenRight = true
            setRightWidth(tightened)
          }
        }
        splitRestoreRef.current = snap
      }
      setSplitOpen(true)
      return
    }

    const snap = splitRestoreRef.current
    splitRestoreRef.current = null
    setSplitOpen(false)
    if (snap) {
      if (snap.didCollapseLeft) setLeftOpen(snap.leftOpen)
      if (snap.didCollapseRight) setRightOpen(snap.rightOpen)
      if (snap.didTightenRight) setRightWidth(snap.rightWidth)
    }
  }, [
    leftOpen,
    mindmapMode,
    rightOpen,
    rightWidth,
    setLeftOpen,
    setMindmapMode,
    setRightOpen,
    setRightWidth,
    setSplitOpen,
    setSplitWidth,
    splitOpen,
    splitRestoreRef,
    splitWidth,
  ])

  const handleSetMindmapMode = useCallback(
    (nextMode: 'closed' | 'split' | 'modal') => {
      if (nextMode === 'split') {
        if (splitOpen) setSplitOpen(false)
        if (!splitRestoreRef.current) {
          const snap: SplitRestoreSnapshot = {
            leftOpen,
            rightOpen,
            rightWidth,
            didCollapseLeft: leftOpen,
            didCollapseRight: false,
            didTightenRight: false,
          }
          if (leftOpen) setLeftOpen(false)
          const effectiveMapW = Math.max(
            360,
            Math.min(mindmapWidth, Math.floor(window.innerWidth * 0.45)),
          )
          if (rightOpen && window.innerWidth < 1660) {
            snap.didCollapseRight = true
            setRightOpen(false)
          } else if (rightOpen && window.innerWidth - effectiveMapW - rightWidth < 560) {
            const tightened = Math.max(250, Math.min(rightWidth, 288))
            if (tightened < rightWidth) {
              snap.didTightenRight = true
              setRightWidth(tightened)
            }
          }
          splitRestoreRef.current = snap
        }
        setMindmapMode('split')
        return
      }

      if (mindmapMode === 'split' && !splitOpen) {
        const snap = splitRestoreRef.current
        splitRestoreRef.current = null
        if (snap) {
          if (snap.didCollapseLeft) setLeftOpen(snap.leftOpen)
          if (snap.didCollapseRight) setRightOpen(snap.rightOpen)
          if (snap.didTightenRight) setRightWidth(snap.rightWidth)
        }
      }
      if (nextMode === 'closed') {
        setMindmapDrawerOpen(false)
      }
      setMindmapMode(nextMode)
    },
    [
      leftOpen,
      mindmapMode,
      mindmapWidth,
      rightOpen,
      rightWidth,
      setLeftOpen,
      setMindmapDrawerOpen,
      setMindmapMode,
      setRightOpen,
      setRightWidth,
      setSplitOpen,
      splitOpen,
      splitRestoreRef,
    ],
  )

  useEffect(() => {
    if (!anyModalOpen && activeTab === 'reader') return
    clearHoverTimers()
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (xrefHideTimerRef.current) {
      window.clearTimeout(xrefHideTimerRef.current)
      xrefHideTimerRef.current = null
    }
    setSnipMode(false)
    setActiveHover(null)
    setPinnedHover(false)
    setXrefHover(null)
    handleSelectionChange(null)
    if (anyModalOpen) {
      window.getSelection()?.removeAllRanges()
      if (!snipPinnedRef.current) {
        snipAbortRef.current?.abort()
        setSnipState(null)
      }
    }
  }, [
    activeTab,
    anyModalOpen,
    clearHoverTimers,
    handleSelectionChange,
    setActiveHover,
    setPinnedHover,
    setSnipMode,
    setSnipState,
    setXrefHover,
  ])

  useEffect(() => {
    snipAbortRef.current?.abort()
    snipAbortRef.current = null
    setSnipState(null)
    setSnipPinned(false)
    setSnipMode(false)
    setActiveHover(null)
    setPinnedHover(false)
    setXrefHover(null)
    clearHoverTimers()
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (xrefHideTimerRef.current) {
      window.clearTimeout(xrefHideTimerRef.current)
      xrefHideTimerRef.current = null
    }
    handleSelectionChange(null)
  }, [
    activePaper?.id,
    clearHoverTimers,
    handleSelectionChange,
    setActiveHover,
    setPinnedHover,
    setSnipMode,
    setSnipPinned,
    setSnipState,
    setXrefHover,
  ])

  const jumpToPageWithHistory = useCallback(
    (targetPage: number, targetNy: number | null = null) => {
      if (!activePaper) return
      const maxP = Math.max(1, activePaper.pageCount || 1)
      const clamped = Math.max(1, Math.min(maxP, targetPage))
      const curPage = activePaper.lastReadPage || 1
      if (clamped !== curPage) {
        setJumpHistory((prev) => [...prev.slice(-19), curPage])
      }
      setJumpTargetNy(targetNy)
      setJumpNonce((n) => n + 1)
      handlePageChange(clamped)
    },
    [activePaper, handlePageChange, setJumpHistory, setJumpNonce, setJumpTargetNy],
  )

  const handleJumpBack = useCallback(() => {
    if (!activePaper || jumpHistory.length === 0) return
    const prevPage = jumpHistory[jumpHistory.length - 1]
    setJumpHistory((prev) => prev.slice(0, -1))
    setJumpTargetNy(null)
    setJumpNonce((n) => n + 1)
    handlePageChange(prevPage)
  }, [activePaper, handlePageChange, jumpHistory, setJumpHistory, setJumpNonce, setJumpTargetNy])

  const jumpBackRef = useRef(handleJumpBack)
  jumpBackRef.current = handleJumpBack

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setSnipMode(false)
        setActiveHover(null)
        setPinnedHover(false)
        setXrefHover(null)
        setFindOpen(false)
        handleSelectionChange(null)
        const target = e.target as HTMLElement | null
        const isEditable = Boolean(
          target &&
            (target.tagName === 'INPUT' ||
              target.tagName === 'TEXTAREA' ||
              target.tagName === 'SELECT' ||
              target.isContentEditable),
        )
        if (!isEditable) {
          window.getSelection()?.removeAllRanges()
        }
        setSnipState(null)
        setSnipPinned(false)
        return
      }

      if (
        activeTab === 'reader' &&
        !anyModalOpen &&
        !e.isComposing &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        e.key.toLowerCase() === 'f'
      ) {
        e.preventDefault()
        setFindOpen(true)
        const input = document.querySelector<HTMLInputElement>('[data-find-bar] input')
        input?.focus({ preventScroll: true })
        input?.select()
        return
      }

      if (
        activeTab === 'reader' &&
        !importOpen &&
        !settingsOpen &&
        !e.ctrlKey &&
        !e.metaKey &&
        e.altKey &&
        e.key === 'ArrowLeft'
      ) {
        e.preventDefault()
        jumpBackRef.current()
        return
      }

      if (
        activeTab === 'reader' &&
        !importOpen &&
        !settingsOpen &&
        matchesShortcut(e, snipShortcut)
      ) {
        e.preventDefault()
        if (e.repeat) return
        setActiveHover(null)
        handleSelectionChange(null)
        setSnipMode((v) => !v)
        return
      }

      if (
        activeTab === 'reader' &&
        !importOpen &&
        !settingsOpen &&
        !e.isComposing &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'PageUp' ||
          e.key === 'PageDown')
      ) {
        const target = e.target as HTMLElement | null
        if (
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.tagName === 'SELECT' ||
            target.isContentEditable)
        ) {
          return
        }
        e.preventDefault()
        const now = Date.now()
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          if (e.repeat && now - lastArrowTurnRef.current < 220) return
          lastArrowTurnRef.current = now
          if (!activePaper) return
          const delta = e.key === 'ArrowRight' ? 1 : -1
          setJumpTargetNy(null)
          setJumpNonce((n) => n + 1)
          handlePageChange(activePaper.lastReadPage + delta)
          return
        }
        if (e.repeat && now - lastZoomKeyRef.current < 180) return
        lastZoomKeyRef.current = now
        const delta = e.key === 'PageUp' ? ZOOM_STEP : -ZOOM_STEP
        handleZoomChange(zoom + delta)
      }
    }
    const onClick = () => {
      if (pinnedHover || triggerMode === 'click') {
        setActiveHover(null)
        setPinnedHover(false)
      }
      setXrefHover(null)
      if (!snipPinned) {
        setSnipState((curr) => (curr && !curr.loading ? null : curr))
      }
      if (!hasNativeTextSelection()) {
        handleSelectionChange(null)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('click', onClick)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('click', onClick)
    }
  }, [
    activePaper,
    activeTab,
    anyModalOpen,
    handlePageChange,
    handleSelectionChange,
    handleZoomChange,
    importOpen,
    pinnedHover,
    setActiveHover,
    setFindOpen,
    setJumpNonce,
    setJumpTargetNy,
    setPinnedHover,
    setSnipMode,
    setSnipPinned,
    setSnipState,
    setXrefHover,
    settingsOpen,
    snipPinned,
    snipShortcut,
    triggerMode,
    zoom,
  ])

  const handleTermHoverStart = (hover: ActiveTermHover, immediate = false) => {
    clearHoverTimers()
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (!isHoveringXrefCardRef.current) {
      setXrefHover(null)
    }
    if (
      pinnedHoverRef.current ||
      isHoveringCardRef.current ||
      selectionActiveRef.current ||
      hasNativeTextSelection()
    ) {
      return
    }
    if (immediate) {
      setActiveHover(hover)
    } else {
      hoverShowTimer.current = window.setTimeout(() => {
        hoverShowTimer.current = null
        if (
          pinnedHoverRef.current ||
          isHoveringCardRef.current ||
          selectionActiveRef.current ||
          hasNativeTextSelection()
        ) {
          return
        }
        setActiveHover(hover)
      }, 260)
    }
  }

  const handleTermHoverEnd = () => {
    if (hoverShowTimer.current) {
      window.clearTimeout(hoverShowTimer.current)
      hoverShowTimer.current = null
    }
    if (hoverHideTimer.current) {
      window.clearTimeout(hoverHideTimer.current)
      hoverHideTimer.current = null
    }
    if (pinnedHoverRef.current || isHoveringCardRef.current) return
    hoverHideTimer.current = window.setTimeout(() => {
      hoverHideTimer.current = null
      if (pinnedHoverRef.current || isHoveringCardRef.current) return
      setActiveHover(null)
    }, 340)
  }

  const handleCardMouseEnter = () => {
    isHoveringCardRef.current = true
    clearHoverTimers()
  }

  const handleCardMouseLeave = () => {
    isHoveringCardRef.current = false
    handleTermHoverEnd()
  }

  const handleTermClick = (hover: ActiveTermHover) => {
    clearHoverTimers()
    handleSelectionChange(null)
    setActiveHover(hover)
    if (triggerMode === 'click') {
      setPinnedHover(true)
    }
  }

  const clearXrefTimers = useCallback(() => {
    if (xrefShowTimerRef.current) {
      window.clearTimeout(xrefShowTimerRef.current)
      xrefShowTimerRef.current = null
    }
    if (xrefHideTimerRef.current) {
      window.clearTimeout(xrefHideTimerRef.current)
      xrefHideTimerRef.current = null
    }
  }, [])

  useEffect(() => {
    if (!xrefHover) isHoveringXrefCardRef.current = false
  }, [xrefHover])

  const handleXrefHoverStart = useCallback(
    (hover: ActiveXrefHover) => {
      clearXrefTimers()
      if (selectionActiveRef.current || hasNativeTextSelection()) return
      clearHoverTimers()
      if (!pinnedHoverRef.current) {
        setActiveHover(null)
      }
      if (xrefHover?.xref.id === hover.xref.id) return
      xrefShowTimerRef.current = window.setTimeout(
        () => {
          xrefShowTimerRef.current = null
          if (selectionActiveRef.current || hasNativeTextSelection()) return
          setXrefHover(hover)
        },
        xrefHover ? 60 : 140,
      )
    },
    [clearHoverTimers, clearXrefTimers, setActiveHover, setXrefHover, xrefHover],
  )

  const handleXrefHoverEnd = useCallback(() => {
    clearXrefTimers()
    if (isHoveringXrefCardRef.current) return
    xrefHideTimerRef.current = window.setTimeout(() => {
      xrefHideTimerRef.current = null
      if (isHoveringXrefCardRef.current) return
      setXrefHover(null)
    }, 320)
  }, [clearXrefTimers, setXrefHover])

  const handleXrefCardMouseEnter = useCallback(() => {
    isHoveringXrefCardRef.current = true
    clearXrefTimers()
  }, [clearXrefTimers])

  const handleXrefCardMouseLeave = useCallback(() => {
    isHoveringXrefCardRef.current = false
    handleXrefHoverEnd()
  }, [handleXrefHoverEnd])

  const handleOpenMatchedXrefPaper = useCallback(
    (mpId: string) => {
      isHoveringXrefCardRef.current = false
      clearXrefTimers()
      setXrefHover(null)
      setActivePaperId(mpId)
      showToast('已切换到库内对应参考文献')
    },
    [clearXrefTimers, setActivePaperId, setXrefHover, showToast],
  )

  const handleEnsurePageXrefs = useCallback(
    (pageNum: number) => {
      const pid = activePaper?.id
      if (!pid || xrefRequestedPagesRef.current.has(pageNum)) return
      xrefRequestedPagesRef.current.add(pageNum)
      api
        .getPaperXrefs(pid, pageNum)
        .then((res) => {
          setXrefsByPage((prev) => ({ ...prev, [pageNum]: res.items ?? [] }))
        })
        .catch(() => {
          xrefRequestedPagesRef.current.delete(pageNum)
        })
    },
    [activePaper?.id, setXrefsByPage, xrefRequestedPagesRef],
  )

  const handleOpenPaperAtPage = useCallback(
    (paperId: string, pageNum: number) => {
      const targetPaper = papers.find((p) => p.id === paperId)
      const maxP = Math.max(1, targetPaper?.pageCount || pageNum || 1)
      const clampedPage = Math.max(1, Math.min(maxP, pageNum))
      setMatrixState((s) => ({ ...s, open: false }))
      setActiveHover(null)
      setPinnedHover(false)
      setSelectionState(null)
      setXrefHover(null)
      setActivePaperId(paperId)
      setPapers((prev) =>
        prev.map((p) => (p.id === paperId ? { ...p, lastReadPage: clampedPage } : p)),
      )
      setJumpTargetNy(null)
      setJumpNonce((n) => n + 1)
      setActiveTab('reader')
      void api.patchPaper(paperId, { lastReadPage: clampedPage }).catch(() => {})
      showToast(`已定位至第 ${clampedPage} 页`)
    },
    [
      papers,
      setActiveHover,
      setActivePaperId,
      setActiveTab,
      setJumpNonce,
      setJumpTargetNy,
      setMatrixState,
      setPapers,
      setPinnedHover,
      setSelectionState,
      setXrefHover,
      showToast,
    ],
  )

  const handleSnipComplete = (payload: SnipCapturePayload) => {
    if (!activePaper) return
    snipAbortRef.current?.abort()
    const ctrl = new AbortController()
    snipAbortRef.current = ctrl

    const snipId = `snip-${Date.now()}`
    setSnipPinned(false)
    setSnipState({
      id: snipId,
      pageNum: payload.pageNum,
      imageDataUrl: payload.imageDataUrl,
      fallbackText: payload.fallbackText,
      anchorRect: payload.anchorRect,
      loading: true,
      streaming: true,
      output: '',
      error: null,
    })

    void consumeSseStream(
      '/api/ai/vision-formula',
      {
        imageBase64: payload.imageDataUrl ?? null,
        fallbackText: payload.fallbackText ?? null,
        paperId: activePaper.id,
        pageNum: payload.pageNum,
      },
      (delta) => {
        setSnipState((curr) =>
          curr && curr.id === snipId
            ? { ...curr, loading: false, output: curr.output + delta }
            : curr,
        )
      },
      () => {
        setSnipState((curr) =>
          curr && curr.id === snipId ? { ...curr, loading: false, streaming: false } : curr,
        )
      },
      (err) => {
        setSnipState((curr) =>
          curr && curr.id === snipId
            ? { ...curr, loading: false, streaming: false, error: err }
            : curr,
        )
      },
      ctrl.signal,
    )
  }

  const handleCloseSnip = useCallback(() => {
    snipAbortRef.current?.abort()
    setSnipState(null)
    setSnipPinned(false)
  }, [setSnipPinned, setSnipState])

  return {
    handleSelectionChange,
    handleCancelPendingHover,
    handlePageChange,
    handleZoomChange,
    handleToggleSplit,
    handleSetMindmapMode,
    handleTermHoverStart,
    handleTermHoverEnd,
    handleCardMouseEnter,
    handleCardMouseLeave,
    handleTermClick,
    handleXrefHoverStart,
    handleXrefHoverEnd,
    handleXrefCardMouseEnter,
    handleXrefCardMouseLeave,
    handleOpenMatchedXrefPaper,
    handleEnsurePageXrefs,
    jumpToPageWithHistory,
    handleJumpBack,
    handleOpenPaperAtPage,
    handleSnipComplete,
    handleCloseSnip,
  }
}
