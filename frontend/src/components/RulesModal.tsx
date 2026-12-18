import { useCallback, useEffect, useState } from 'react'
import { FlaskConical, Plus, SlidersHorizontal, Trash2, X } from 'lucide-react'
import { api } from '../api/client'
import { useI18n } from '../i18n'
import type { ClassificationRule, Collection } from '../types'
import { getCollectionPath } from '../utils/collections'
import { CollectionPicker } from './CollectionPicker'

interface RulesModalProps {
  isOpen: boolean
  onClose: () => void
  collections: Collection[]
  onCreateCollection?: (name: string, parentId: string | null) => Promise<Collection | null> | void
}

const MATCH_FIELD_OPTIONS = [
  { key: 'title', label: '标题' },
  { key: 'abstract', label: '摘要' },
  { key: 'venue', label: '期刊/会议' },
  { key: 'tags', label: '标签' },
]

export function RulesModal({
  isOpen,
  onClose,
  collections,
  onCreateCollection,
}: RulesModalProps) {
  const { bi } = useI18n()
  const [rules, setRules] = useState<ClassificationRule[]>([])
  const [loading, setLoading] = useState(false)
  const [creating, setCreating] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')

  const [name, setName] = useState('')
  const [pattern, setPattern] = useState('')
  const [isRegex, setIsRegex] = useState(false)
  const [matchFields, setMatchFields] = useState<string[]>(['title', 'abstract', 'venue', 'tags'])
  const [collectionIds, setCollectionIds] = useState<string[]>([])
  const [tagsText, setTagsText] = useState('')
  const [priority, setPriority] = useState(10)
  const [testResult, setTestResult] = useState<string>('')
  const [saving, setSaving] = useState(false)

  const loadRules = useCallback(async () => {
    if (!isOpen) return
    setLoading(true)
    setErrorMsg('')
    try {
      const res = await api.listRules()
      setRules(res.rules || [])
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '加载规则失败')
    } finally {
      setLoading(false)
    }
  }, [isOpen])

  useEffect(() => {
    void loadRules()
  }, [loadRules])

  if (!isOpen) return null

  const toggleField = (key: string) => {
    setMatchFields((prev) =>
      prev.includes(key) ? (prev.length > 1 ? prev.filter((f) => f !== key) : prev) : [...prev, key],
    )
  }

  const handleTest = async () => {
    if (!pattern.trim()) {
      setTestResult('请输入关键词或表达式')
      return
    }
    try {
      const res = await api.testRule({
        pattern: pattern.trim(),
        matchFields,
        isRegex,
      })
      setTestResult(`命中当前文献库中的 ${res.count} 篇论文`)
    } catch (err) {
      setTestResult(err instanceof Error ? err.message : '测试失败')
    }
  }

  const handleCreate = async () => {
    if (!pattern.trim()) {
      setErrorMsg('请输入匹配关键词或正则表达式')
      return
    }
    if (collectionIds.length === 0) {
      setErrorMsg('请至少选择一个目标文件夹')
      return
    }
    setSaving(true)
    setErrorMsg('')
    try {
      const addTags = tagsText
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
      await api.createRule({
        name: name.trim() || pattern.trim(),
        pattern: pattern.trim(),
        matchFields,
        isRegex,
        collectionIds,
        addTags,
        priority,
        enabled: true,
      })
      setName('')
      setPattern('')
      setTagsText('')
      setCollectionIds([])
      setTestResult('')
      setCreating(false)
      await loadRules()
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '创建规则失败')
    } finally {
      setSaving(false)
    }
  }

  const handleToggleRule = async (rule: ClassificationRule) => {
    try {
      const updated = await api.updateRule(rule.id, { enabled: !rule.enabled })
      setRules((prev) => prev.map((r) => (r.id === rule.id ? updated : r)))
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '更新规则失败')
    }
  }

  const handleDeleteRule = async (ruleId: string) => {
    try {
      await api.deleteRule(ruleId)
      setRules((prev) => prev.filter((r) => r.id !== ruleId))
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '删除规则失败')
    }
  }

  return (
    <div
      className="fixed inset-0 z-[85] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[2px]"
      onClick={onClose}
    >
      <div
        className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border shadow-2xl"
        style={{
          backgroundColor: 'var(--bg-surface)',
          borderColor: 'var(--border)',
          color: 'var(--text-primary)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <div
          className="flex items-center justify-between border-b px-5 py-3.5"
          style={{ borderColor: 'var(--border)' }}
        >
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="h-4 w-4" style={{ color: 'var(--accent)' }} />
            <h2 className="text-[15px] font-semibold">
              {bi('自动归类规则（离线零 Token）', 'Auto-Classification Rules (Offline, Zero Tokens)')}
            </h2>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCreating((v) => !v)}
              className="flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-white"
              style={{ backgroundColor: 'var(--accent)' }}
            >
              <Plus className="h-3.5 w-3.5" />
              {creating ? bi('收起表单', 'Hide Form') : bi('新建规则', 'New Rule')}
            </button>
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg p-1.5 transition-colors hover:opacity-75"
              style={{ color: 'var(--text-muted)' }}
              aria-label="关闭"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {errorMsg && (
            <div
              className="rounded-lg border px-3 py-2 text-[12px]"
              style={{
                backgroundColor: 'var(--bg-elevated)',
                borderColor: 'var(--border)',
                color: 'var(--text-primary)',
              }}
            >
              {errorMsg}
            </div>
          )}

          {creating && (
            <div
              className="space-y-3 rounded-xl border p-4"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
              }}
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    规则名称（可选）
                  </label>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="例如：Mamba 图像恢复"
                    className="w-full rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    优先级（数值越高越先匹配）
                  </label>
                  <input
                    type="number"
                    value={priority}
                    onChange={(e) => setPriority(Number(e.target.value) || 0)}
                    className="w-full rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    匹配关键词（英文可用逗号/竖线分隔或启用正则）
                  </label>
                  <label className="flex cursor-pointer items-center gap-1.5 text-[11px] select-none" style={{ color: 'var(--text-secondary)' }}>
                    <input
                      type="checkbox"
                      checked={isRegex}
                      onChange={(e) => setIsRegex(e.target.checked)}
                      className="accent-[var(--accent)]"
                    />
                    正则表达式
                  </label>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={pattern}
                    onChange={(e) => setPattern(e.target.value)}
                    placeholder={isRegex ? '\\bmamba(ir)?\\b' : 'MambaIR'}
                    className="min-w-0 flex-1 rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-primary)',
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => void handleTest()}
                    className="flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-[12px]"
                    style={{
                      backgroundColor: 'var(--bg-surface)',
                      borderColor: 'var(--border)',
                      color: 'var(--text-secondary)',
                    }}
                  >
                    <FlaskConical className="h-3.5 w-3.5" />
                    测试命中
                  </button>
                </div>
                {testResult && (
                  <p className="mt-1 text-[11px]" style={{ color: 'var(--accent)' }}>
                    {testResult}
                  </p>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11.5px]">
                <span style={{ color: 'var(--text-muted)' }}>匹配字段：</span>
                {MATCH_FIELD_OPTIONS.map((f) => {
                  const active = matchFields.includes(f.key)
                  return (
                    <button
                      key={f.key}
                      type="button"
                      onClick={() => toggleField(f.key)}
                      className="rounded-md border px-2 py-0.5 transition-colors"
                      style={{
                        backgroundColor: active ? 'var(--bg-elevated)' : 'var(--bg-surface)',
                        borderColor: active ? 'var(--resize-active)' : 'var(--border)',
                        color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                      }}
                    >
                      {f.label}
                    </button>
                  )
                })}
              </div>

              <div>
                <label className="mb-1 block text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  目标文件夹（支持多选）
                </label>
                <div
                  className="rounded-lg border p-2"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border)',
                  }}
                >
                  <CollectionPicker
                    collections={collections}
                    selectedIds={collectionIds}
                    mode="multi"
                    onChange={setCollectionIds}
                    onCreateCollection={onCreateCollection}
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  附加标签（可选，逗号或空格分隔）
                </label>
                <input
                  type="text"
                  value={tagsText}
                  onChange={(e) => setTagsText(e.target.value)}
                  placeholder="例如：Mamba 图像恢复"
                  className="w-full rounded-lg border px-2.5 py-1.5 text-[12.5px] outline-none"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-primary)',
                  }}
                />
              </div>

              <div className="flex justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setCreating(false)}
                  className="rounded-lg border px-3 py-1.5 text-[12px]"
                  style={{
                    backgroundColor: 'var(--bg-surface)',
                    borderColor: 'var(--border)',
                    color: 'var(--text-secondary)',
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void handleCreate()}
                  className="rounded-lg px-3.5 py-1.5 text-[12px] font-medium text-white disabled:opacity-50"
                  style={{ backgroundColor: 'var(--accent)' }}
                >
                  {saving ? '保存中...' : '保存规则'}
                </button>
              </div>
            </div>
          )}

          {loading ? (
            <p className="py-10 text-center text-[13px]" style={{ color: 'var(--text-muted)' }}>
              正在读取规则...
            </p>
          ) : rules.length === 0 ? (
            <div
              className="rounded-xl border py-12 text-center text-[13px]"
              style={{
                backgroundColor: 'var(--bg-canvas)',
                borderColor: 'var(--border)',
                color: 'var(--text-muted)',
              }}
            >
              暂无自动归类规则。你可以在上方“新建规则”，或在“智能整理”预览中勾选“记住为规则”。
            </div>
          ) : (
            <div className="space-y-2">
              {rules.map((rule) => (
                <div
                  key={rule.id}
                  className="flex items-start justify-between gap-3 rounded-xl border p-3"
                  style={{
                    backgroundColor: rule.enabled ? 'var(--bg-surface)' : 'var(--bg-canvas)',
                    borderColor: 'var(--border)',
                    opacity: rule.enabled ? 1 : 0.65,
                  }}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-medium">{rule.name}</span>
                      <code
                        className="rounded px-1.5 py-0.5 text-[11px]"
                        style={{
                          backgroundColor: 'var(--bg-elevated)',
                          color: 'var(--text-secondary)',
                        }}
                      >
                        {rule.pattern}
                      </code>
                      {rule.isRegex && (
                        <span
                          className="rounded px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--accent)',
                          }}
                        >
                          正则
                        </span>
                      )}
                      <span className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                        优先级 {rule.priority}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span style={{ color: 'var(--text-muted)' }}>归入：</span>
                      {rule.collectionIds.map((id) => (
                        <span
                          key={id}
                          className="rounded-md border px-2 py-0.5"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            borderColor: 'var(--border)',
                            color: 'var(--text-secondary)',
                          }}
                        >
                          {getCollectionPath(collections, id) || id}
                        </span>
                      ))}
                      {rule.addTags.map((t) => (
                        <span
                          key={t}
                          className="rounded px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor: 'var(--bg-elevated)',
                            color: 'var(--text-muted)',
                          }}
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleToggleRule(rule)}
                      className="rounded-lg border px-2 py-1 text-[11px]"
                      style={{
                        backgroundColor: 'var(--bg-elevated)',
                        borderColor: 'var(--border)',
                        color: 'var(--text-secondary)',
                      }}
                    >
                      {rule.enabled ? '已启用' : '已停用'}
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleDeleteRule(rule.id)}
                      className="rounded-lg p-1.5 transition-colors hover:opacity-75"
                      style={{ color: 'var(--text-muted)' }}
                      title="删除规则"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
