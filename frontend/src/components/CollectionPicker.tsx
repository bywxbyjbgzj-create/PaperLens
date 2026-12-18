import { useMemo, useState } from 'react'
import { Check, FolderPlus, Search, Sparkles, X } from 'lucide-react'
import { useI18n } from '../i18n'
import type { Collection } from '../types'
import { flattenCollectionsWithDepth } from '../utils/collections'

interface CollectionPickerProps {
  collections: Collection[]
  selectedIds: string[]
  mode?: 'single' | 'multi'
  allowAutoOption?: boolean
  autoSelected?: boolean
  onSelectAuto?: () => void
  onChange: (nextIds: string[]) => void
  onCreateCollection?: (name: string, parentId: string | null) => Promise<Collection | null> | void
  excludeIds?: string[]
  allowRootOption?: boolean
  rootSelected?: boolean
  onSelectRoot?: () => void
  placeholder?: string
  onClose?: () => void
  embedded?: boolean
  className?: string
}

export function CollectionPicker({
  collections,
  selectedIds,
  mode = 'single',
  allowAutoOption = false,
  autoSelected = false,
  onSelectAuto,
  onChange,
  onCreateCollection,
  excludeIds = [],
  allowRootOption = false,
  rootSelected = false,
  onSelectRoot,
  placeholder,
  onClose,
  embedded = false,
  className = '',
}: CollectionPickerProps) {
  const { bi, colName } = useI18n()
  const resolvedPlaceholder = placeholder ?? bi('搜索文件夹名称或路径...', 'Search folder name or path...')
  const [query, setQuery] = useState('')
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [parentForNew, setParentForNew] = useState<string | null>(null)

  const excludeSet = useMemo(() => new Set(excludeIds), [excludeIds])
  const flat = useMemo(
    () =>
      flattenCollectionsWithDepth(collections).filter(({ col }) => !excludeSet.has(col.id)),
    [collections, excludeSet],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return flat
    return flat.filter(({ path }) => path.toLowerCase().includes(q))
  }, [flat, query])

  const selectedSet = new Set(selectedIds)

  const toggleId = (id: string) => {
    if (mode === 'single') {
      onChange([id])
      onClose?.()
      return
    }
    const next = selectedSet.has(id)
      ? selectedIds.filter((c) => c !== id)
      : [...selectedIds, id]
    onChange(next)
  }

  const handleCreate = async () => {
    const name = newName.trim()
    if (!name || !onCreateCollection) return
    const created = await onCreateCollection(name, parentForNew)
    setNewName('')
    setCreating(false)
    if (created && created.id) {
      if (mode === 'single') {
        onChange([created.id])
        onClose?.()
      } else {
        onChange([...selectedIds, created.id])
      }
    }
  }

  return (
    <div
      className={
        embedded
          ? `w-full min-w-0 space-y-1.5 text-xs ${className}`
          : `w-[270px] max-w-[calc(100vw-24px)] rounded-xl p-2 space-y-1.5 text-xs ${className}`
      }
      style={
        embedded
          ? undefined
          : {
              backgroundColor: 'var(--bg-elevated)',
              border: '1px solid var(--border)',
              boxShadow: 'var(--popover-shadow)',
            }
      }
      onClick={(e) => e.stopPropagation()}
    >
      <div
        className="flex items-center gap-1.5 px-2 py-1 rounded-lg"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          border: '1px solid var(--border)',
        }}
      >
        <Search className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--text-muted)' }} />
        <input
          type="text"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={resolvedPlaceholder}
          className="flex-1 min-w-0 bg-transparent outline-none text-xs"
          style={{ color: 'var(--text-primary)' }}
        />
        {query && (
          <button
            onClick={() => setQuery('')}
            className="p-0.5 cursor-pointer opacity-60 hover:opacity-100"
          >
            <X className="w-3 h-3" />
          </button>
        )}
      </div>

      <div className="max-h-[220px] overflow-y-auto space-y-0.5 pr-0.5">
        {allowAutoOption && onSelectAuto && (
          <button
            onClick={() => {
              onSelectAuto()
              onClose?.()
            }}
            className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors"
            style={{
              backgroundColor: autoSelected ? 'var(--accent-soft)' : 'transparent',
              color: autoSelected ? 'var(--accent)' : 'var(--text-primary)',
            }}
          >
            <span className="flex items-center gap-1.5 truncate font-medium">
              <Sparkles className="w-3.5 h-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
              <span className="truncate">{bi('自动分类（规则 + AI 推荐）', 'Auto-classify (Rules + AI)')}</span>
            </span>
            {autoSelected && <Check className="w-3.5 h-3.5 shrink-0" />}
          </button>
        )}

        {allowRootOption && onSelectRoot && (
          <button
            onClick={() => {
              onSelectRoot()
              onClose?.()
            }}
            className="w-full px-2 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors"
            style={{
              backgroundColor: rootSelected ? 'var(--accent-soft)' : 'transparent',
              color: rootSelected ? 'var(--accent)' : 'var(--text-secondary)',
            }}
          >
            <span className="truncate">{bi('顶级目录（无父文件夹）', 'Top-level (no parent)')}</span>
            {rootSelected && <Check className="w-3.5 h-3.5 shrink-0" />}
          </button>
        )}

        {filtered.map(({ col, depth, path }) => {
          const active = !autoSelected && !rootSelected && selectedSet.has(col.id)
          return (
            <button
              key={col.id}
              onClick={() => toggleId(col.id)}
              title={path}
              className="w-full pr-2 py-1.5 rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors"
              style={{
                paddingLeft: `${8 + depth * 12}px`,
                backgroundColor: active ? 'var(--accent-soft)' : 'transparent',
                color: active ? 'var(--accent)' : 'var(--text-primary)',
              }}
            >
              <span className="flex items-center gap-1.5 truncate">
                {depth > 0 && <span className="opacity-45">↳</span>}
                <span className="truncate">{colName(col)}</span>
              </span>
              {active && <Check className="w-3.5 h-3.5 shrink-0" />}
            </button>
          )
        })}

        {filtered.length === 0 && (
          <div className="py-4 text-center text-[11px]" style={{ color: 'var(--text-muted)' }}>
            {bi('没有匹配的文件夹', 'No matching folders')}
          </div>
        )}
      </div>

      {onCreateCollection && (
        <div className="pt-1" style={{ borderTop: '1px solid var(--border-soft)' }}>
          {creating ? (
            <div className="space-y-1.5 pt-1">
              <div className="flex items-center gap-1">
                <input
                  type="text"
                  autoFocus
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleCreate()
                    if (e.key === 'Escape') setCreating(false)
                  }}
                  placeholder={bi('新文件夹名，回车创建', 'New folder name, press Enter')}
                  className="flex-1 min-w-0 px-2 py-1 rounded-md outline-none text-xs"
                  style={{
                    backgroundColor: 'var(--bg-canvas)',
                    border: '1px solid var(--border-strong)',
                    color: 'var(--text-primary)',
                  }}
                />
                <button
                  onClick={() => void handleCreate()}
                  className="px-2 py-1 rounded-md text-white text-[11px] font-medium cursor-pointer"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {bi('创建', 'Create')}
                </button>
              </div>
              {selectedIds.length === 1 && !selectedIds[0].startsWith('col-all') && (
                <label className="flex items-center gap-1.5 text-[11px] cursor-pointer" style={{ color: 'var(--text-muted)' }}>
                  <input
                    type="checkbox"
                    checked={parentForNew === selectedIds[0]}
                    onChange={(e) => setParentForNew(e.target.checked ? selectedIds[0] : null)}
                  />
                  <span>{bi('建在当前选中文件夹下', 'Create under selected folder')}</span>
                </label>
              )}
            </div>
          ) : (
            <button
              onClick={() => setCreating(true)}
              className="w-full px-2 py-1 rounded-lg flex items-center gap-1.5 cursor-pointer hover:opacity-80"
              style={{ color: 'var(--text-secondary)' }}
            >
              <FolderPlus className="w-3.5 h-3.5" />
              <span>{bi('快速新建文件夹', 'Quick new folder')}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}
