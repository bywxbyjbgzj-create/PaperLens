import { useEffect, useRef, useState } from 'react'
import {
  CheckCircle2,
  FileUp,
  FolderOpen,
  FolderTree,
  Globe,
  Loader2,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { api, type BootstrapResponse } from '../api/client'
import type { Collection, Paper } from '../types'
import { useI18n } from '../i18n'
import { isMacPlatform } from '../utils/platform'
import { getCollectionPath } from '../utils/collections'
import { CollectionPicker } from './CollectionPicker'

interface ImportModalProps {
  open: boolean
  collections: Collection[]
  defaultCollectionId: string
  onClose: () => void
  onImported: (papers: Paper[], toastMsg?: string, bootstrap?: BootstrapResponse) => void
  onCreateCollection?: (name: string, parentId: string | null) => Promise<Collection | null> | void
}

function isConcreteFolder(id?: string): boolean {
  return Boolean(id && !['all', 'col-all', 'col-inbox', 'col-trash'].includes(id))
}

function parseArxivLines(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[\n,;\s]+/)
        .map((s) => s.trim())
        .filter((s) => s.length >= 5),
    ),
  )
}

export function ImportModal({
  open,
  collections,
  defaultCollectionId,
  onClose,
  onImported,
  onCreateCollection,
}: ImportModalProps) {
  const { bi } = useI18n()
  const [tab, setTab] = useState<'pdf' | 'folder' | 'arxiv'>('pdf')

  // Target folder vs auto-classify
  const [targetMode, setTargetMode] = useState<'auto' | 'folder'>(
    isConcreteFolder(defaultCollectionId) ? 'folder' : 'auto',
  )
  const [collectionId, setCollectionId] = useState(
    isConcreteFolder(defaultCollectionId) ? defaultCollectionId : 'col-inbox',
  )

  useEffect(() => {
    if (!open) return
    if (isConcreteFolder(defaultCollectionId)) {
      setTargetMode('folder')
      setCollectionId(defaultCollectionId)
    } else {
      setTargetMode('auto')
      setCollectionId('col-inbox')
    }
  }, [open, defaultCollectionId])
  const [pickerOpen, setPickerOpen] = useState(false)
  const [onDuplicate, setOnDuplicate] = useState<'skip' | 'merge' | 'keep'>('skip')
  const [autoEnrich, setAutoEnrich] = useState(true)

  // Batch PDF state
  const [selectedFiles, setSelectedFiles] = useState<File[]>([])
  const [dragOver, setDragOver] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)

  // Local folder state
  const [desktopFolderPath, setDesktopFolderPath] = useState('')
  const [preserveStructure, setPreserveStructure] = useState(true)
  const [parentFolderId, setParentFolderId] = useState<string | null>(null)
  const [parentPickerOpen, setParentPickerOpen] = useState(false)
  const [browserFolderFiles, setBrowserFolderFiles] = useState<File[]>([])
  const folderInputRef = useRef<HTMLInputElement>(null)

  // Batch arXiv state
  const [arxivText, setArxivText] = useState('')

  // Common progress / error state
  const [importing, setImporting] = useState(false)
  const [progressText, setProgressText] = useState('')
  const [error, setError] = useState('')

  if (!open) return null

  const isDesktop = Boolean(window.paperlensDesktop?.isDesktop)
  const targetLabel =
    targetMode === 'auto'
      ? '✨ 自动归类（规则 + AI）'
      : getCollectionPath(collections, collectionId) || '待整理'

  const appendPdfFiles = (incoming: FileList | File[]) => {
    const valid = Array.from(incoming).filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'),
    )
    if (valid.length === 0) {
      setError('请选择 .pdf 格式的论文文件。')
      return
    }
    setError('')
    setSelectedFiles((prev) => {
      const seen = new Set(prev.map((f) => `${f.name}-${f.size}`))
      const next = [...prev]
      for (const f of valid) {
        const key = `${f.name}-${f.size}`
        if (!seen.has(key)) {
          seen.add(key)
          next.push(f)
        }
      }
      return next
    })
  }

  const resetAndClose = () => {
    if (importing) return
    setSelectedFiles([])
    setBrowserFolderFiles([])
    setArxivText('')
    setProgressText('')
    setError('')
    onClose()
  }

  const handleUploadPdfs = async () => {
    if (selectedFiles.length === 0) return
    setImporting(true)
    setError('')
    const added: Paper[] = []
    let skipped = 0
    let merged = 0
    const failed: string[] = []

    try {
      for (let i = 0; i < selectedFiles.length; i++) {
        const file = selectedFiles[i]
        setProgressText(`正在解析 (${i + 1}/${selectedFiles.length})：${file.name}`)
        try {
          const res = await api.uploadPdf(
            file,
            targetMode === 'auto' ? 'col-inbox' : collectionId || 'col-inbox',
            {
              autoClassify: targetMode === 'auto',
              classifyMode: 'prefer_existing_or_create',
              onDuplicate,
              autoEnrich,
            },
          )
          if (res.duplicateSkipped) {
            skipped++
          } else {
            if (res.duplicateMerged) merged++
            added.push(res)
          }
        } catch (err) {
          failed.push(`${file.name}: ${err instanceof Error ? err.message : '失败'}`)
        }
      }

      if (failed.length > 0 && added.length === 0 && skipped === 0 && merged === 0) {
        setError(failed.join('\n'))
        return
      }

      const bootstrap = await api.bootstrap().catch(() => undefined)
      const parts = [
        added.length > 0 ? `成功导入 ${added.length} 篇` : '',
        merged > 0 ? `合并 ${merged} 篇` : '',
        skipped > 0 ? `跳过重复 ${skipped} 篇` : '',
        failed.length > 0 ? `失败 ${failed.length} 篇` : '',
      ].filter(Boolean)
      onImported(added, parts.join('，') || '导入完成', bootstrap)
      setSelectedFiles([])
      onClose()
    } finally {
      setImporting(false)
      setProgressText('')
    }
  }

  const handleImportDesktopFolder = async () => {
    if (!desktopFolderPath.trim()) {
      setError('请先选择本地文件夹')
      return
    }
    setImporting(true)
    setError('')
    setProgressText('正在扫描目录并批量解析 PDF...')
    try {
      const res = await api.importFolder({
        folderPath: desktopFolderPath.trim(),
        preserveStructure,
        parentCollectionId: preserveStructure
          ? parentFolderId
          : targetMode === 'folder'
            ? collectionId
            : null,
        autoClassify: !preserveStructure && targetMode === 'auto',
        classifyMode: 'prefer_existing_or_create',
        onDuplicate,
      })
      const parts = [
        `导入 ${res.importedCount} 篇`,
        res.skippedCount > 0 ? `跳过重复 ${res.skippedCount} 篇` : '',
        res.failedCount > 0 ? `失败 ${res.failedCount} 篇` : '',
      ].filter(Boolean)
      if (res.errors.length > 0 && res.importedCount === 0 && res.skippedCount === 0) {
        setError(res.errors.slice(0, 5).join('\n'))
        return
      }
      onImported([], parts.join('，'), res.bootstrap)
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '文件夹导入失败')
    } finally {
      setImporting(false)
      setProgressText('')
    }
  }

  const handleImportBrowserFolder = async () => {
    if (browserFolderFiles.length === 0) {
      setError('请选择包含 PDF 的本地文件夹')
      return
    }
    setImporting(true)
    setError('')
    const pathToColId = new Map<string, string>()
    const added: Paper[] = []
    let skipped = 0

    try {
      const ensureRelFolder = async (relParts: string[]): Promise<string> => {
        if (!preserveStructure || relParts.length === 0) {
          return targetMode === 'auto' ? 'col-inbox' : collectionId || 'col-inbox'
        }
        let parent: string | null = parentFolderId
        let accKey = ''
        for (const seg of relParts.slice(0, 3)) {
          accKey = accKey ? `${accKey}/${seg}` : seg
          const cached = pathToColId.get(accKey)
          if (cached) {
            parent = cached
            continue
          }
          const created = onCreateCollection
            ? await onCreateCollection(seg, parent)
            : await api.createCollection(seg, parent)
          if (created?.id) {
            pathToColId.set(accKey, created.id)
            parent = created.id
          }
        }
        return parent || 'col-inbox'
      }

      for (let i = 0; i < browserFolderFiles.length; i++) {
        const file = browserFolderFiles[i]
        setProgressText(`正在导入 (${i + 1}/${browserFolderFiles.length})：${file.name}`)
        const relPath = (file as File & { webkitRelativePath?: string }).webkitRelativePath || ''
        const segments = relPath.split('/').filter(Boolean)
        const folderSegments = segments.length > 1 ? segments.slice(1, -1) : []
        const targetColId = await ensureRelFolder(folderSegments)
        const res = await api.uploadPdf(file, targetColId, {
          autoClassify: !preserveStructure && targetMode === 'auto',
          classifyMode: 'prefer_existing_or_create',
          onDuplicate,
          autoEnrich,
        })
        if (res.duplicateSkipped) skipped++
        else added.push(res)
      }

      const bootstrap = await api.bootstrap().catch(() => undefined)
      onImported(
        added,
        `文件夹导入完成：新增 ${added.length} 篇${skipped > 0 ? `，跳过重复 ${skipped} 篇` : ''}`,
        bootstrap,
      )
      setBrowserFolderFiles([])
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : '浏览器文件夹导入失败')
    } finally {
      setImporting(false)
      setProgressText('')
    }
  }

  const handleImportArxivBatch = async () => {
    const entries = parseArxivLines(arxivText)
    if (entries.length === 0) {
      setError('请输入至少一个 arXiv ID 或链接')
      return
    }
    setImporting(true)
    setError('')
    const added: Paper[] = []
    let skipped = 0
    const failed: string[] = []

    try {
      for (let i = 0; i < entries.length; i++) {
        const item = entries[i]
        setProgressText(`正在拉取 (${i + 1}/${entries.length})：${item}`)
        try {
          const res = await api.importArxiv(
            item,
            targetMode === 'auto' ? 'col-inbox' : collectionId || 'col-inbox',
            {
              autoClassify: targetMode === 'auto',
              classifyMode: 'prefer_existing_or_create',
              onDuplicate,
            },
          )
          if (res.duplicateSkipped) skipped++
          else added.push(res)
        } catch (err) {
          failed.push(`${item}: ${err instanceof Error ? err.message : '拉取失败'}`)
        }
      }

      if (failed.length > 0 && added.length === 0 && skipped === 0) {
        setError(failed.join('\n'))
        return
      }
      const bootstrap = await api.bootstrap().catch(() => undefined)
      const parts = [
        added.length > 0 ? `导入 ${added.length} 篇 arXiv 论文` : '',
        skipped > 0 ? `跳过重复 ${skipped} 篇` : '',
        failed.length > 0 ? `失败 ${failed.length} 篇` : '',
      ].filter(Boolean)
      onImported(added, parts.join('，'), bootstrap)
      setArxivText('')
      onClose()
    } finally {
      setImporting(false)
      setProgressText('')
    }
  }

  const arxivCount = parseArxivLines(arxivText).length

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center p-4 backdrop-blur-[2px]"
      style={{ backgroundColor: 'rgba(24, 21, 18, 0.42)' }}
      onClick={resetAndClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="animate-bubble flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden rounded-2xl"
        style={{
          backgroundColor: 'var(--bg-elevated)',
          border: '1px solid var(--border)',
          boxShadow: 'var(--modal-shadow)',
        }}
      >
        {/* Header */}
        <div
          className="flex shrink-0 items-center justify-between px-5 py-4"
          style={{ borderBottom: '1px solid var(--border-soft)' }}
        >
          <div>
            <h2 className="font-editorial text-[17px] font-semibold">
              {bi('导入论文到 PaperLens', 'Import Papers to PaperLens')}
            </h2>
            <p className="mt-0.5 text-xs" style={{ color: 'var(--text-muted)' }}>
              {bi(
                '支持多 PDF 批量解析、整目录导入与 arXiv 批量拉取',
                'Batch PDF import, folder tree sync, and arXiv ID / URL fetching',
              )}
            </p>
          </div>
          <button
            type="button"
            onClick={resetAndClose}
            className="cursor-pointer rounded-lg p-1.5"
            style={{ color: 'var(--text-muted)' }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* 3 Mode Tabs */}
        <div className="flex shrink-0 gap-2 px-5 pt-4">
          {[
            { id: 'pdf' as const, label: bi('本地 PDF 批量', 'Batch PDFs'), icon: FileUp },
            { id: 'folder' as const, label: bi('本地文件夹', 'Local Folder'), icon: FolderTree },
            { id: 'arxiv' as const, label: bi('arXiv 批量', 'Batch arXiv'), icon: Globe },
          ].map(({ id, label, icon: Icon }) => {
            const active = tab === id
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  setTab(id)
                  setError('')
                }}
                className="flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-xl py-2 text-[12px] font-medium transition-colors"
                style={{
                  backgroundColor: active ? 'var(--bg-hover)' : 'var(--bg-surface)',
                  border: `1px solid ${active ? 'var(--resize-active)' : 'var(--border)'}`,
                  color: active ? 'var(--text-primary)' : 'var(--text-secondary)',
                }}
              >
                <Icon className="h-3.5 w-3.5" style={{ color: active ? 'var(--accent)' : undefined }} />
                <span>{label}</span>
              </button>
            )
          })}
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {tab === 'pdf' && (
            <div className="space-y-3">
              <div
                onDragOver={(e) => {
                  e.preventDefault()
                  setDragOver(true)
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setDragOver(false)
                  if (e.dataTransfer.files.length > 0) appendPdfFiles(e.dataTransfer.files)
                }}
                onClick={() => fileInputRef.current?.click()}
                className="cursor-pointer rounded-xl border-2 border-dashed p-6 text-center transition-colors"
                style={{
                  borderColor: dragOver ? 'var(--resize-active)' : 'var(--border)',
                  backgroundColor: dragOver ? 'var(--bg-hover)' : 'var(--bg-surface)',
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  accept=".pdf,application/pdf"
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files && e.target.files.length > 0) {
                      appendPdfFiles(e.target.files)
                      e.target.value = ''
                    }
                  }}
                />
                <FileUp className="mx-auto mb-2 h-6 w-6" style={{ color: 'var(--accent)' }} />
                <div className="text-[13px] font-medium">拖拽一个或多个 PDF 到这里，或点击选择</div>
                <div className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  支持多文件队列解析、arXiv/Crossref 元数据补全与去重检测
                </div>
              </div>

              {selectedFiles.length > 0 && (
                <div
                  className="max-h-36 space-y-1.5 overflow-y-auto rounded-xl border p-2.5"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  {selectedFiles.map((file, idx) => (
                    <div
                      key={`${file.name}-${idx}`}
                      className="flex items-center justify-between gap-2 rounded-lg px-2 py-1 text-[12px]"
                      style={{ backgroundColor: 'var(--bg-canvas)' }}
                    >
                      <span className="truncate font-medium">{file.name}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                          {(file.size / 1024 / 1024).toFixed(1)} MB
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setSelectedFiles((prev) => prev.filter((_, i) => i !== idx))
                          }
                          className="rounded p-0.5 hover:opacity-75"
                          style={{ color: 'var(--text-muted)' }}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {tab === 'folder' && (
            <div className="space-y-3">
              {isDesktop ? (
                <div
                  className="space-y-2.5 rounded-xl border p-4"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12.5px] font-medium">选择磁盘中的论文目录</span>
                    <button
                      type="button"
                      onClick={() => {
                        void window.paperlensDesktop
                          ?.selectDirectory(desktopFolderPath || undefined, '选择要导入的文献文件夹')
                          .then((picked) => {
                            if (picked) setDesktopFolderPath(picked)
                          })
                      }}
                      className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px] font-medium"
                      style={{
                        backgroundColor: 'var(--bg-canvas)',
                        borderColor: 'var(--border)',
                      }}
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      浏览文件夹
                    </button>
                  </div>
                  <input
                    type="text"
                    value={desktopFolderPath}
                    onChange={(e) => setDesktopFolderPath(e.target.value)}
                    placeholder={
                      isMacPlatform()
                        ? '例如 ~/Papers/ImageRestoration'
                        : '例如 D:\\Papers\\ImageRestoration'
                    }
                    className="w-full rounded-lg border px-2.5 py-1.5 font-mono-code text-[12px] outline-none"
                    style={{
                      backgroundColor: 'var(--bg-canvas)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              ) : (
                <div
                  onClick={() => folderInputRef.current?.click()}
                  className="cursor-pointer rounded-xl border-2 border-dashed p-5 text-center"
                  style={{
                    borderColor: 'var(--border)',
                    backgroundColor: 'var(--bg-surface)',
                  }}
                >
                  <input
                    ref={folderInputRef}
                    type="file"
                    multiple
                    {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
                    className="hidden"
                    onChange={(e) => {
                      const list = Array.from(e.target.files || []).filter((f) =>
                        f.name.toLowerCase().endsWith('.pdf'),
                      )
                      setBrowserFolderFiles(list)
                      e.target.value = ''
                    }}
                  />
                  <FolderTree className="mx-auto mb-2 h-6 w-6" style={{ color: 'var(--accent)' }} />
                  <div className="text-[13px] font-medium">点击选择一个本地文献文件夹</div>
                  <div className="mt-1 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {browserFolderFiles.length > 0
                      ? `已扫描到 ${browserFolderFiles.length} 个 PDF 文件`
                      : '会自动读取各级子目录中的全部 PDF'}
                  </div>
                </div>
              )}

              <div
                className="space-y-2.5 rounded-xl border p-3.5 text-[12px]"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border)',
                }}
              >
                <label className="flex cursor-pointer items-center gap-2 select-none">
                  <input
                    type="checkbox"
                    checked={preserveStructure}
                    onChange={(e) => setPreserveStructure(e.target.checked)}
                    className="accent-[var(--accent)]"
                  />
                  <span>保留磁盘子文件夹层级（最多 3 级，自动在左侧边栏创建对应文件夹）</span>
                </label>

                {preserveStructure && (
                  <div className="pt-1">
                    <div className="flex items-center justify-between gap-2">
                      <span style={{ color: 'var(--text-muted)' }}>挂载到：</span>
                      <button
                        type="button"
                        onClick={() => setParentPickerOpen((v) => !v)}
                        className="rounded-lg border px-2.5 py-1 text-[12px]"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                        }}
                      >
                        {parentFolderId
                          ? getCollectionPath(collections, parentFolderId) || '顶层目录'
                          : '文献库根目录（顶层）'}
                      </button>
                    </div>
                    {parentPickerOpen && (
                      <div
                        className="mt-2 rounded-lg border p-2"
                        style={{
                          backgroundColor: 'var(--bg-canvas)',
                          borderColor: 'var(--border)',
                        }}
                      >
                        <CollectionPicker
                          collections={collections}
                          selectedIds={parentFolderId ? [parentFolderId] : []}
                          mode="single"
                          allowRootOption
                          rootSelected={!parentFolderId}
                          onSelectRoot={() => {
                            setParentFolderId(null)
                            setParentPickerOpen(false)
                          }}
                          onChange={(ids) => {
                            setParentFolderId(ids[0] || null)
                            setParentPickerOpen(false)
                          }}
                          onCreateCollection={onCreateCollection}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === 'arxiv' && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span style={{ color: 'var(--text-secondary)' }}>
                  每行一个 arXiv ID 或链接（支持批量抓取与自动分类）
                </span>
                {arxivCount > 0 && (
                  <span style={{ color: 'var(--accent)' }}>识别到 {arxivCount} 篇</span>
                )}
              </div>
              <textarea
                rows={5}
                value={arxivText}
                onChange={(e) => setArxivText(e.target.value)}
                placeholder={'2405.14831\nhttps://arxiv.org/abs/2303.11366\narXiv:1706.03762'}
                className="w-full rounded-xl border px-3 py-2.5 font-mono-code text-[12.5px] outline-none"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              />
            </div>
          )}

          {/* Shared classification & deduplication settings */}
          {!(tab === 'folder' && preserveStructure) && (
            <div
              className="space-y-2 rounded-xl border p-3.5 text-[12px]"
              style={{
                backgroundColor: 'var(--bg-surface)',
                borderColor: 'var(--border)',
              }}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
                  导入后归类位置
                </span>
                <button
                  type="button"
                  onClick={() => setPickerOpen((v) => !v)}
                  className="flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[12px]"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: pickerOpen ? 'var(--resize-active)' : 'var(--border)',
                    color: 'var(--text-primary)',
                  }}
                >
                  {targetMode === 'auto' && <Sparkles className="h-3.5 w-3.5" style={{ color: 'var(--accent)' }} />}
                  <span>{targetLabel}</span>
                </button>
              </div>

              {pickerOpen && (
                <div
                  className="mt-2 rounded-lg border p-2"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <CollectionPicker
                    collections={collections}
                    selectedIds={targetMode === 'folder' ? [collectionId] : []}
                    mode="single"
                    allowAutoOption
                    autoSelected={targetMode === 'auto'}
                    onSelectAuto={() => {
                      setTargetMode('auto')
                      setPickerOpen(false)
                    }}
                    onChange={(ids) => {
                      if (ids[0]) {
                        setTargetMode('folder')
                        setCollectionId(ids[0])
                      }
                      setPickerOpen(false)
                    }}
                    onCreateCollection={onCreateCollection}
                  />
                </div>
              )}
            </div>
          )}

          <div
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-[12px]"
            style={{
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border)',
            }}
          >
            <div className="flex items-center gap-2">
              <span style={{ color: 'var(--text-muted)' }}>遇到重复文献：</span>
              <select
                value={onDuplicate}
                onChange={(e) => setOnDuplicate(e.target.value as 'skip' | 'merge' | 'keep')}
                className="rounded-lg border px-2 py-1 text-[12px] outline-none"
                style={{
                  backgroundColor: 'var(--bg-canvas)',
                  borderColor: 'var(--border)',
                  color: 'var(--text-primary)',
                }}
              >
                <option value="skip">智能跳过（推荐）</option>
                <option value="merge">合并目录与标签</option>
                <option value="keep">仍作为新条目保留</option>
              </select>
            </div>

            {tab !== 'arxiv' && (
              <label className="flex cursor-pointer items-center gap-1.5 select-none">
                <input
                  type="checkbox"
                  checked={autoEnrich}
                  onChange={(e) => setAutoEnrich(e.target.checked)}
                  className="accent-[var(--accent)]"
                />
                <span style={{ color: 'var(--text-secondary)' }}>自动补全作者/年份/期刊</span>
              </label>
            )}
          </div>

          {progressText && (
            <div
              className="flex items-center gap-2 rounded-lg border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-secondary)',
              }}
            >
              <Loader2 className="h-3.5 w-3.5 animate-spin" style={{ color: 'var(--accent)' }} />
              <span className="truncate">{progressText}</span>
            </div>
          )}

          {error && (
            <div
              className="whitespace-pre-line rounded-lg px-3 py-2 text-xs"
              style={{
                backgroundColor: 'var(--accent-soft)',
                color: 'var(--accent)',
                border: '1px solid var(--accent-border)',
              }}
            >
              {error}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className="flex shrink-0 items-center justify-end gap-2 px-5 py-3.5"
          style={{
            backgroundColor: 'var(--bg-surface)',
            borderTop: '1px solid var(--border-soft)',
          }}
        >
          <button
            type="button"
            disabled={importing}
            onClick={resetAndClose}
            className="cursor-pointer rounded-lg px-3.5 py-1.5 text-xs font-medium disabled:opacity-50"
            style={{
              backgroundColor: 'var(--bg-canvas)',
              border: '1px solid var(--border)',
              color: 'var(--text-secondary)',
            }}
          >
            取消
          </button>

          {tab === 'pdf' && (
            <button
              type="button"
              disabled={selectedFiles.length === 0 || importing}
              onClick={() => void handleUploadPdfs()}
              className="flex cursor-pointer items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium text-white disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
              <span>{importing ? '导入中...' : `开始导入 (${selectedFiles.length})`}</span>
            </button>
          )}

          {tab === 'folder' && (
            <button
              type="button"
              disabled={
                importing ||
                (isDesktop ? !desktopFolderPath.trim() : browserFolderFiles.length === 0)
              }
              onClick={() =>
                void (isDesktop ? handleImportDesktopFolder() : handleImportBrowserFolder())
              }
              className="flex cursor-pointer items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium text-white disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <FolderTree className="h-3.5 w-3.5" />}
              <span>{importing ? '导入中...' : '扫描并导入文件夹'}</span>
            </button>
          )}

          {tab === 'arxiv' && (
            <button
              type="button"
              disabled={arxivCount === 0 || importing}
              onClick={() => void handleImportArxivBatch()}
              className="flex cursor-pointer items-center gap-1.5 rounded-lg px-4 py-1.5 text-xs font-medium text-white disabled:opacity-50"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              {importing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
              <span>{importing ? '拉取中...' : `抓取并导入 (${arxivCount})`}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
