import type {
  AnnotationColor,
  CatalogPackItem,
  PackRequest,
  PackPreview,
  PaperGlossaryResponse,
  ClassificationRule,
  ClassifyPreviewResponse,
  Collection,
  CsvInspectResponse,
  CustomHeader,
  DuplicateGroup,
  FolderImportResult,
  FolderPackPreviewResponse,
  FormulaNote,
  IndexQueueStatus,
  IngestPreferences,
  LiteratureMatrix,
  MatrixCell,
  MatrixColumn,
  MatrixPreset,
  MatrixSummaryItem,
  MindmapTemplateId,
  MindmapTemplateSummary,
  MindmapTree,
  MindmapVersionItem,
  ModelProvider,
  NetworkProxyConfig,
  PageBookmark,
  PageTermOccurrence,
  PageXref,
  Paper,
  PaperAnnotation,
  PaperFindHit,
  PaperFindCursor,
  PaperMindmap,
  PaperNotation,
  PaperUndoSnapshot,
  ReadStatus,
  SavedFilter,
  SearchHit,
  SystemInfo,
  TaskKey,
  TaskRouteConfig,
  TermEntry,
  TermJob,
  TermPack,
  TermPackCatalogResponse,
  TermPackSnapshot,
  TermRegistry,
  TermSearchResponse,
  TocItem,
  ZoteroConfig,
  ZoteroProbeResult,
  ZoteroPushNoteResult,
  ZoteroSyncResult,
} from '../types'

export interface BootstrapResponse {
  collections: Collection[]
  papers: Paper[]
  trashPapers?: Paper[]
  trashCount?: number
  terms: TermEntry[]
  termsMode?: 'summary' | 'full'
  termsCount?: number
  termsRevision?: number
  scopeRevision?: number
  catalogGeneration?: string
  matcherRevision?: string
  termPacks?: TermPack[]
  providers: ModelProvider[]
  taskRoutes: TaskRouteConfig[]
  savedFilters?: SavedFilter[]
}

export interface PaperTermsResponse {
  occurrences: PageTermOccurrence[]
  termsMap: Record<string, TermEntry>
  justIndexed?: boolean
  pageCount?: number
  termsIndexed?: boolean
  termsRevision?: number
  scopeRevision?: number
  indexStatus?: string
}

const SUMMARY_MODE_HEADERS = { 'X-PaperLens-Terms-Mode': 'summary' }

async function requestJson<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...options,
    headers: {
      ...(options?.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      ...(options?.headers ?? {}),
    },
  })
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`
    try {
      const err = await res.json()
      if (err?.detail) msg = String(err.detail)
    } catch {
      // ignore non-json error body
    }
    throw new Error(msg)
  }
  return (await res.json()) as T
}

export async function consumeSseStream(
  url: string,
  body: Record<string, unknown>,
  onDelta: (chunk: string) => void,
  onDone: () => void,
  onError: (errMsg: string) => void,
  signal?: AbortSignal,
  onEvent?: (evt: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })

    if (!res.ok || !res.body) {
      let msg = `流式请求失败 (${res.status})`
      try {
        const err = await res.json()
        if (err?.detail) msg = String(err.detail)
      } catch {
        // ignore
      }
      onError(msg)
      return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''

      for (const part of parts) {
        const line = part
          .split('\n')
          .find((l) => l.startsWith('data:'))
        if (!line) continue
        const rawJson = line.slice(5).trim()
        if (!rawJson) continue
        try {
          const evt = JSON.parse(rawJson) as Record<string, unknown>
          if (evt.error) {
            onError(String(evt.error))
            return
          }
          onEvent?.(evt)
          if (typeof evt.delta === 'string' && evt.delta) {
            onDelta(evt.delta)
          }
          if (evt.done) {
            onDone()
            return
          }
        } catch {
          // ignore malformed chunk
        }
      }
    }
    if (!signal?.aborted) onError('响应中断，请重试 / Incomplete response. Please retry.')
  } catch (err) {
    if ((err as Error).name === 'AbortError') return
    onError(err instanceof Error ? err.message : '网络连接失败')
  }
}

export async function consumeSseJsonEvents<T>(
  url: string,
  body: Record<string, unknown>,
  onEvent: (event: T) => void,
  onError: (errMsg: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal,
    })

    if (!res.ok || !res.body) {
      let msg = `流式请求失败 (${res.status})`
      try {
        const err = await res.json()
        if (err?.detail) msg = String(err.detail)
      } catch {
        // ignore
      }
      onError(msg)
      return
    }

    const reader = res.body.getReader()
    const decoder = new TextDecoder('utf-8')
    let buffer = ''

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })

      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''

      for (const part of parts) {
        const line = part
          .split('\n')
          .find((l) => l.startsWith('data:'))
        if (!line) continue
        const rawJson = line.slice(5).trim()
        if (!rawJson) continue
        try {
          onEvent(JSON.parse(rawJson) as T)
        } catch {
          // ignore malformed event chunk
        }
      }
    }
  } catch (err) {
    if ((err as Error).name === 'AbortError') return
    onError(err instanceof Error ? err.message : '网络连接失败')
  }
}

export const api = {
  bootstrap: (termsMode: 'summary' | 'full' = 'summary') =>
    requestJson<BootstrapResponse>(`/api/bootstrap?termsMode=${termsMode}`, {
      headers: termsMode === 'summary' ? SUMMARY_MODE_HEADERS : undefined,
    }),

  createCollection: (name: string, parentId: string | null) =>
    requestJson<Collection>('/api/collections', {
      method: 'POST',
      body: JSON.stringify({ name, parentId }),
    }),

  updateCollection: (
    colId: string,
    patch: { name?: string; parentId?: string | null; sortOrder?: number },
  ) =>
    requestJson<Collection>(`/api/collections/${encodeURIComponent(colId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteCollection: (colId: string) =>
    requestJson<{ ok: boolean; bootstrap: BootstrapResponse }>(
      `/api/collections/${encodeURIComponent(colId)}`,
      { method: 'DELETE' },
    ),

  uploadPdf: (
    file: File,
    collectionId: string,
    opts?: { autoClassify?: boolean; classifyMode?: string; onDuplicate?: string; autoEnrich?: boolean },
  ) => {
    const fd = new FormData()
    fd.append('file', file)
    fd.append('collectionId', collectionId)
    if (opts?.autoClassify !== undefined) fd.append('autoClassify', String(opts.autoClassify))
    if (opts?.classifyMode) fd.append('classifyMode', opts.classifyMode)
    if (opts?.onDuplicate) fd.append('onDuplicate', opts.onDuplicate)
    if (opts?.autoEnrich !== undefined) fd.append('autoEnrich', String(opts.autoEnrich))
    return requestJson<
      Paper & {
        duplicateSkipped?: boolean
        duplicateMerged?: boolean
        duplicateReason?: string
        autoClassifyInfo?: { classified: boolean; folderPaths: string[]; notice?: string }
      }
    >('/api/papers/upload', {
      method: 'POST',
      body: fd,
    })
  },

  importArxiv: (
    arxivInput: string,
    collectionId: string,
    opts?: { autoClassify?: boolean; classifyMode?: string; onDuplicate?: string },
  ) =>
    requestJson<
      Paper & {
        duplicateSkipped?: boolean
        duplicateMerged?: boolean
        autoClassifyInfo?: { classified: boolean; folderPaths: string[]; notice?: string }
      }
    >('/api/papers/arxiv', {
      method: 'POST',
      body: JSON.stringify({
        arxivInput,
        collectionId,
        autoClassify: opts?.autoClassify ?? false,
        classifyMode: opts?.classifyMode ?? 'prefer_existing_or_create',
        onDuplicate: opts?.onDuplicate ?? 'keep',
      }),
    }),

  importFolder: (payload: {
    folderPath: string
    preserveStructure: boolean
    parentCollectionId?: string | null
    autoClassify: boolean
    classifyMode?: string
    onDuplicate?: string
  }) =>
    requestJson<FolderImportResult & { bootstrap: BootstrapResponse }>('/api/papers/import-folder', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getPaper: (paperId: string) =>
    requestJson<Paper>(`/api/papers/${encodeURIComponent(paperId)}`),

  patchPaper: (paperId: string, patch: Partial<Paper>) =>
    requestJson<Paper>(`/api/papers/${encodeURIComponent(paperId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deletePaper: (paperId: string, permanent = false) =>
    requestJson<{ ok: boolean; permanent: boolean; undoSnapshots?: PaperUndoSnapshot[] }>(
      `/api/papers/${encodeURIComponent(paperId)}?permanent=${permanent}`,
      { method: 'DELETE' },
    ),

  restorePaper: (paperId: string) =>
    requestJson<{ ok: boolean; paper: Paper }>(
      `/api/papers/${encodeURIComponent(paperId)}/restore`,
      { method: 'POST' },
    ),

  emptyTrash: () =>
    requestJson<{ purgedCount: number; bootstrap: BootstrapResponse }>('/api/papers/trash/empty', {
      method: 'POST',
    }),

  enrichPaper: (paperId: string) =>
    requestJson<{ paper: Paper; enrichedFrom: string }>(
      `/api/papers/${encodeURIComponent(paperId)}/enrich`,
      { method: 'POST' },
    ),

  batchPapers: (payload: {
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
      | 'restore_snapshots'
    collectionIds?: string[]
    collectionId?: string
    sourceCollectionId?: string
    tags?: string[]
    readStatus?: ReadStatus
    snapshots?: PaperUndoSnapshot[]
  }) =>
    requestJson<{
      affected: number
      skippedLockedIds?: string[]
      skippedLockedCount?: number
      undoSnapshots: PaperUndoSnapshot[]
      bootstrap: BootstrapResponse
    }>('/api/papers/batch', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  searchPapers: (q: string) =>
    requestJson<{ hits: SearchHit[] }>(`/api/papers/search?q=${encodeURIComponent(q)}`),

  listDuplicates: () => requestJson<{ groups: DuplicateGroup[] }>('/api/papers/duplicates'),

  mergePapers: (keepPaperId: string, dropPaperIds: string[]) =>
    requestJson<{ paper: Paper; bootstrap: BootstrapResponse }>('/api/papers/merge', {
      method: 'POST',
      body: JSON.stringify({ keepPaperId, dropPaperIds }),
    }),

  listRules: () => requestJson<{ rules: ClassificationRule[] }>('/api/classify/rules'),

  createRule: (payload: Omit<ClassificationRule, 'id' | 'createdAt'>) =>
    requestJson<ClassificationRule>('/api/classify/rules', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateRule: (ruleId: string, patch: Partial<ClassificationRule>) =>
    requestJson<ClassificationRule>(`/api/classify/rules/${encodeURIComponent(ruleId)}`, {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  deleteRule: (ruleId: string) =>
    requestJson<{ ok: boolean }>(`/api/classify/rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE',
    }),

  testRule: (payload: { pattern: string; matchFields: string[]; isRegex: boolean }) =>
    requestJson<{ matchedPaperIds: string[]; count: number }>('/api/classify/rules/test', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  previewClassify: (payload: {
    paperIds: string[]
    mode: 'prefer_existing_or_create' | 'existing_only'
    useAi: boolean
    includeTags: boolean
    skipOrganized?: boolean
  }) =>
    requestJson<ClassifyPreviewResponse>('/api/classify/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  applyClassify: (payload: {
    decisions: {
      paperId: string
      collectionIds?: string[]
      folderPaths?: string[]
      tags?: string[]
      replaceFolders?: boolean
      rememberRule?: boolean
      ruleKeyword?: string
    }[]
    approvedNewFolders?: string[]
    applyTags: boolean
    preserveExistingFolders?: boolean
  }) =>
    requestJson<{
      appliedCount: number
      createdFoldersCount: number
      createdRulesCount: number
      undoSnapshots: PaperUndoSnapshot[]
      bootstrap: BootstrapResponse
    }>('/api/classify/apply', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createSavedFilter: (name: string, filter: SavedFilter['filter']) =>
    requestJson<SavedFilter>('/api/filters', {
      method: 'POST',
      body: JSON.stringify({ name, filter }),
    }),

  deleteSavedFilter: (filterId: string) =>
    requestJson<{ ok: boolean }>(`/api/filters/${encodeURIComponent(filterId)}`, {
      method: 'DELETE',
    }),

  getPaperTerms: (paperId: string, page?: number) =>
    requestJson<PaperTermsResponse>(
      `/api/papers/${encodeURIComponent(paperId)}/terms${page ? `?page=${page}` : ''}`,
    ),

  createTerm: (entry: Omit<TermEntry, 'id' | 'updatedAt'>) =>
    requestJson<TermEntry>('/api/terms', {
      method: 'POST',
      body: JSON.stringify(entry),
    }),

  updateTerm: (termId: string, entry: Omit<TermEntry, 'id' | 'updatedAt'>) =>
    requestJson<TermEntry>(`/api/terms/${encodeURIComponent(termId)}`, {
      method: 'PUT',
      body: JSON.stringify(entry),
    }),

  deleteTerm: (termId: string) =>
    requestJson<{ ok: boolean }>(`/api/terms/${encodeURIComponent(termId)}`, {
      method: 'DELETE',
    }),

  patchTerm: (
    termId: string,
    patch: Partial<
      Pick<TermEntry, 'termZh' | 'briefDef' | 'detailDef' | 'domain' | 'sourceName' | 'sourceUrl' | 'verified' | 'ignored'>
    >,
  ) =>
    requestJson<TermEntry>(`/api/terms/${encodeURIComponent(termId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  resetTermOverride: (termId: string) =>
    requestJson<TermEntry>(`/api/terms/${encodeURIComponent(termId)}/override`, {
      method: 'DELETE',
    }),

  searchTerms: (
    params: {
      q?: string
      paperId?: string
      packId?: string
      category?: string
      domain?: string
      origin?: string
      status?: string
      cursor?: string | null
      limit?: number
    },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams()
    if (params.q) sp.set('q', params.q)
    if (params.paperId) sp.set('paperId', params.paperId)
    if (params.packId && params.packId !== 'all') sp.set('packId', params.packId)
    if (params.category && params.category !== 'all') sp.set('category', params.category)
    if (params.domain && params.domain !== 'all') sp.set('domain', params.domain)
    if (params.origin && params.origin !== 'all') sp.set('origin', params.origin)
    if (params.status && params.status !== 'all') sp.set('status', params.status)
    if (params.cursor) sp.set('cursor', params.cursor)
    if (params.limit) sp.set('limit', String(params.limit))
    return requestJson<TermSearchResponse>(`/api/terms/search?${sp.toString()}`, { signal })
  },

  batchTerms: (ids: string[], paperId?: string, signal?: AbortSignal) =>
    requestJson<{ items: TermEntry[]; missingIds: string[]; revision: number }>('/api/terms/batch', {
      method: 'POST',
      body: JSON.stringify({ ids, paperId }),
      signal,
    }),

  patchTermLearning: (termId: string, patch: { favorited?: boolean; mastered?: boolean }) =>
    requestJson<{ termId: string; favorited: boolean; mastered: boolean; updatedAt: string }>(
      `/api/terms/${encodeURIComponent(termId)}/learning`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ),

  getPaperGlossary: (
    paperId: string,
    params?: { sort?: 'freq' | 'first' | 'alpha'; status?: 'all' | 'favorited' | 'unmastered' | 'mastered'; cursor?: string | null; limit?: number },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams()
    if (params?.sort) sp.set('sort', params.sort)
    if (params?.status) sp.set('status', params.status)
    if (params?.cursor) sp.set('cursor', params.cursor)
    if (params?.limit) sp.set('limit', String(params.limit))
    return requestJson<PaperGlossaryResponse>(
      `/api/papers/${encodeURIComponent(paperId)}/glossary?${sp.toString()}`,
      { signal },
    )
  },

  paperCoverage: (id: string, signal: AbortSignal) =>
    requestJson<{
      candidates: string[]
      candidateDetails?: Array<{ phrase: string; normalized: string; hits: number; reason: string }>
      total: number; covered: number; bilingual?: number; defined?: number; missing?: number
      ambiguousCount?: number; fullText: boolean; scanned: number
      scope?: { textScope: string; indexStatus: string; syncedIndexes?: number; totalIndexes?: number; generation?: string; readablePacks?: number }
      revision?: number
      details: Array<{ id?: string; name: string; translation: string; hits: number; covered: boolean; hasTranslation?: boolean; hasDefinition?: boolean }>
      recommendations: Array<{ id: string; gain: number; additional: number; examples: string[]; installed: boolean; enabled?: boolean; action?: string; sizeBytes?: number; alternatives?: string[]; duplicateOf?: string }>
    }>(`/api/term-packs/coverage/${encodeURIComponent(id)}`, { signal }),

  getTermPackCatalog: (refresh = false) =>
    requestJson<TermPackCatalogResponse>(`/api/term-packs/catalog?refresh=${refresh}`),

  getBuiltinPackDetail: (packId: string) =>
    requestJson<CatalogPackItem & { terms: NonNullable<CatalogPackItem['previewTerms']> }>(
      `/api/term-packs/builtin/${encodeURIComponent(packId)}`,
    ),

  previewTermPack: (payload: PackRequest & { summaryOnly?: boolean }) =>
    requestJson<PackPreview>('/api/term-packs/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getPreviewEntries: (
    previewId: string,
    params?: { q?: string; filter?: string; offset?: number; limit?: number },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams()
    if (params?.q) sp.set('q', params.q)
    if (params?.filter) sp.set('filter', params.filter)
    if (params?.offset !== undefined) sp.set('offset', String(params.offset))
    if (params?.limit !== undefined) sp.set('limit', String(params.limit))
    return requestJson<{
      items: Array<PackPreview['pack']['terms'][number] & { _index?: number; _hasConflict?: boolean; _hasAliasConflict?: boolean }>
      total: number
      offset: number
      nextOffset: number | null
    }>(`/api/term-packs/previews/${encodeURIComponent(previewId)}/entries?${sp.toString()}`, { signal })
  },

  inspectCsvPack: (payload: { csvText: string; filename?: string; delimiter?: string }) =>
    requestJson<CsvInspectResponse>('/api/term-packs/csv/inspect', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  previewCsvPack: (payload: {
    csvText: string
    mapping: Record<string, string>
    packMeta: Record<string, unknown>
    delimiter?: string
    aliasDelimiter?: string
    importMode?: 'standard' | 'bilingual_basic'
  }) =>
    requestJson<PackPreview>('/api/term-packs/csv/preview', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createTermJob: (action: TermJob['action'], payload: Record<string, unknown> = {}, idempotencyKey?: string) =>
    requestJson<TermJob>('/api/term-packs/jobs', {
      method: 'POST',
      body: JSON.stringify({ action, payload, idempotencyKey }),
    }),

  getTermJob: (jobId: string, signal?: AbortSignal) =>
    requestJson<TermJob>(`/api/term-packs/jobs/${encodeURIComponent(jobId)}`, { signal }),

  cancelTermJob: (jobId: string) =>
    requestJson<TermJob>(`/api/term-packs/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }),

  installTermPack: (payload: {
    previewId?: string
    builtinPackId?: string
    remoteUrl?: string
    packData?: Record<string, unknown>
    registryId?: string | null
    conflictMode?: 'keep_local' | 'coexist' | 'overwrite_pack_only' | 'overwrite_all'
    boundCollectionIds?: string[]
    syncRemoved?: boolean
  }) =>
    requestJson<{
      pack: TermPack
      installed?: boolean
      reason?: string
      addedCount: number
      updatedCount: number
      skippedCount: number
      removedCount?: number
      preservedCount?: number
      snapshotId?: string | null
      bootstrap: BootstrapResponse
    }>('/api/term-packs/install?termsMode=summary', {
      method: 'POST',
      headers: SUMMARY_MODE_HEADERS,
      body: JSON.stringify(payload),
    }),

  listTermPackSnapshots: (packId: string) =>
    requestJson<{ snapshots: TermPackSnapshot[] }>(
      `/api/term-packs/${encodeURIComponent(packId)}/snapshots`,
    ),

  rollbackTermPack: (packId: string, snapshotId: string) =>
    requestJson<{
      pack: TermPack
      restoredVersion: string
      addedCount: number
      updatedCount: number
      removedCount: number
      preservedCount: number
      snapshotId?: string | null
      bootstrap: BootstrapResponse
    }>(`/api/term-packs/${encodeURIComponent(packId)}/rollback?termsMode=summary`, {
      method: 'POST',
      headers: SUMMARY_MODE_HEADERS,
      body: JSON.stringify({ snapshotId }),
    }),

  updateTermPack: (
    packId: string,
    patch: { enabled?: boolean; boundCollectionIds?: string[] },
  ) =>
    requestJson<{ pack: TermPack; termPacks: TermPack[] }>(
      `/api/term-packs/${encodeURIComponent(packId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(patch),
      },
    ),

  uninstallTermPack: (packId: string) =>
    requestJson<{
      ok: boolean
      removedCount: number
      preservedCount: number
      bootstrap: BootstrapResponse
    }>(`/api/term-packs/${encodeURIComponent(packId)}`, {
      method: 'DELETE',
    }),

  exportTermPackUrl: (packId: string, domain?: string) =>
    `/api/term-packs/${encodeURIComponent(packId)}/export${
      domain && domain !== 'all' ? `?domain=${encodeURIComponent(domain)}` : ''
    }`,

  previewFolderPack: (payload: {
    collectionId?: string | null
    includeSubfolders?: boolean
    domainHint: string
    maxTerms: number
    useOnlineLookup: boolean
  }) =>
    requestJson<FolderPackPreviewResponse>('/api/term-packs/preview-folder', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  generateFolderPackAiDrafts: (payload: { items: Record<string, unknown>[]; domainHint: string }) =>
    requestJson<{ items: FolderPackPreviewResponse['items'] }>('/api/term-packs/ai-draft', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  createTermRegistry: (name: string, url: string) =>
    requestJson<{ registry: TermRegistry }>('/api/term-packs/registries', {
      method: 'POST',
      body: JSON.stringify({ name, url }),
    }),

  deleteTermRegistry: (regId: string) =>
    requestJson<{ ok: boolean }>(`/api/term-packs/registries/${encodeURIComponent(regId)}`, {
      method: 'DELETE',
    }),

  refreshTermRegistry: (regId: string) =>
    requestJson<{ registry: TermRegistry }>(
      `/api/term-packs/registries/${encodeURIComponent(regId)}/refresh`,
      { method: 'POST' },
    ),

  getNetworkConfig: () => requestJson<NetworkProxyConfig>('/api/settings/network'),

  saveNetworkConfig: (patch: Partial<Pick<NetworkProxyConfig, 'mode' | 'proxyUrl'>>) =>
    requestJson<NetworkProxyConfig>('/api/settings/network', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  getIngestConfig: () => requestJson<IngestPreferences>('/api/settings/ingest-prefs'),

  saveIngestConfig: (patch: Partial<IngestPreferences>) =>
    requestJson<IngestPreferences>('/api/settings/ingest-prefs', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  importTerms: (entries: Omit<TermEntry, 'id' | 'updatedAt'>[]) =>
    requestJson<{ inserted: TermEntry[]; count: number }>('/api/terms/import', {
      method: 'POST',
      body: JSON.stringify({ entries }),
    }),

  lookupTerm: (query: string, paperId?: string, contextSnippet?: string) =>
    requestJson<{ term: TermEntry; contextNote?: string | null; layer: string }>('/api/terms/lookup', {
      method: 'POST',
      body: JSON.stringify({ query, paperId, contextSnippet }),
    }),

  generateSummary: (paperId: string) =>
    requestJson<Paper>(`/api/ai/summary/${encodeURIComponent(paperId)}`, {
      method: 'POST',
    }),

  createFormulaNote: (
    paperId: string,
    payload: {
      pageNum?: number
      imageDataUrl?: string | null
      latex: string
      explanation: string
      modelUsed: string
      sourceKey?: string
      anchor?: Record<string, unknown> | null
      symbols?: { symbol: string; meaning?: string; definition?: string; sourceSentence?: string }[]
      force?: boolean
    },
  ) =>
    requestJson<FormulaNote>(`/api/papers/${encodeURIComponent(paperId)}/formulas`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteFormulaNote: (paperId: string, noteId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/papers/${encodeURIComponent(paperId)}/formulas/${encodeURIComponent(noteId)}`,
      { method: 'DELETE' },
    ),

  analyzeFormula: (
    paperId: string,
    payload: {
      imageBase64?: string | null
      fallbackText?: string | null
      pageNum?: number
      contextExcerpt?: string | null
    },
  ) =>
    requestJson<import('../types').FormulaAnalyzeResult>(
      `/api/papers/${encodeURIComponent(paperId)}/formulas/analyze`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  explainFormulaSymbols: (
    payload: {
      paperId: string
      pageNum?: number
      imageBase64?: string
      latex?: string
      fallbackText?: string
    },
  ) =>
    requestJson<import('../types').FormulaAnalyzeResult>('/api/ai/formula-symbols', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  // ---- Unified learning notes (term / translation stored in paper_notes) ----
  getPaperNotes: (paperId: string, kind?: 'term' | 'translation') =>
    requestJson<{
      notes?: import('../types').StoredNote[]
      items?: import('../types').StoredNote[]
      tombstones?: unknown[]
      conflicts?: unknown[]
    }>(
      `/api/papers/${encodeURIComponent(paperId)}/notes${kind ? `?kind=${kind}` : ''}`,
    ).then((res) => ({
      notes: res.notes ?? res.items ?? [],
      tombstones: res.tombstones ?? [],
      conflicts: res.conflicts ?? [],
    })),

  createPaperNote: (
    paperId: string,
    payload: {
      id?: string
      kind: 'term' | 'translation'
      sourceKey: string
      sourceLabel?: string
      anchor?: Record<string, unknown> | null
      question?: string
      content?: string
      symbols?: unknown[]
      modelUsed?: string
      force?: boolean
    },
  ) =>
    requestJson<import('../types').StoredNote>(
      `/api/papers/${encodeURIComponent(paperId)}/notes`,
      { method: 'POST', body: JSON.stringify(payload) },
    ),

  updatePaperNote: (
    paperId: string,
    noteId: string,
    patch: {
      sourceKey?: string
      sourceLabel?: string
      anchor?: Record<string, unknown> | null
      question?: string
      content?: string
      symbols?: unknown[]
      modelUsed?: string
      expectedUpdatedAt?: string
      force?: boolean
    },
  ) =>
    requestJson<import('../types').StoredNote>(
      `/api/papers/${encodeURIComponent(paperId)}/notes/${encodeURIComponent(noteId)}`,
      { method: 'PATCH', body: JSON.stringify(patch) },
    ),

  deletePaperNote: (paperId: string, noteId: string) =>
    requestJson<{ ok: boolean; noteId?: string }>(
      `/api/papers/${encodeURIComponent(paperId)}/notes/${encodeURIComponent(noteId)}`,
      { method: 'DELETE' },
    ),

  getTranslationCacheStats: () =>
    requestJson<{ count: number }>('/api/settings/translation-cache'),

  clearTranslationCache: () =>
    requestJson<{ deleted: number }>('/api/settings/translation-cache', {
      method: 'DELETE',
    }),

  listPaperBookmarks: (paperId: string) =>
    requestJson<PageBookmark[]>(`/api/papers/${encodeURIComponent(paperId)}/bookmarks`),

  upsertPaperBookmark: (paperId: string, pageNum: number, label = '') =>
    requestJson<PageBookmark>(`/api/papers/${encodeURIComponent(paperId)}/bookmarks`, {
      method: 'PUT',
      body: JSON.stringify({ pageNum, label }),
    }),

  deletePaperBookmark: (paperId: string, pageNum: number) =>
    requestJson<{ ok: boolean }>(
      `/api/papers/${encodeURIComponent(paperId)}/bookmarks/${pageNum}`,
      { method: 'DELETE' },
    ),

  updateProvider: (provider: ModelProvider) =>
    requestJson<ModelProvider>(`/api/settings/providers/${encodeURIComponent(provider.id)}`, {
      method: 'PUT',
      body: JSON.stringify(provider),
    }),

  createProvider: (provider: ModelProvider) =>
    requestJson<ModelProvider>('/api/settings/providers', {
      method: 'POST',
      body: JSON.stringify(provider),
    }),

  deleteProvider: (providerId: string) =>
    requestJson<{
      deleted: boolean
      providerId: string
      fallbackProviderId?: string
      reassignedRoutes: string[]
    }>(`/api/settings/providers/${encodeURIComponent(providerId)}`, {
      method: 'DELETE',
    }),

  updateRoute: (taskKey: TaskKey, providerId: string, modelName: string, temperature?: number) =>
    requestJson<TaskRouteConfig>(`/api/settings/routes/${encodeURIComponent(taskKey)}`, {
      method: 'PUT',
      body: JSON.stringify({ providerId, modelName, temperature }),
    }),

  probeOllama: (baseUrl: string) =>
    requestJson<{ models: string[]; online: boolean; provider?: ModelProvider | null }>(
      '/api/settings/probe-ollama',
      {
        method: 'POST',
        body: JSON.stringify({ baseUrl }),
      },
    ),

  probeLocal: (baseUrl: string, providerId?: string) =>
    requestJson<{ models: string[]; online: boolean; provider?: ModelProvider | null }>(
      '/api/settings/probe-local',
      {
        method: 'POST',
        body: JSON.stringify({ baseUrl, providerId }),
      },
    ),

  probeProvider: (payload: {
    providerId?: string
    baseUrl: string
    apiKey?: string
    type?: 'cloud' | 'local' | 'ollama'
    persist?: boolean
    customHeaders?: Pick<CustomHeader, 'key' | 'value'>[]
  }) =>
    requestJson<{ models: string[]; online: boolean; provider?: ModelProvider | null }>(
      '/api/settings/probe-provider',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  attachPdfToPaper: (paperId: string, file: File) => {
    const fd = new FormData()
    fd.append('file', file)
    return requestJson<Paper>(`/api/papers/${encodeURIComponent(paperId)}/attach-pdf`, {
      method: 'POST',
      body: fd,
    })
  },

  getZoteroConfig: () =>
    requestJson<{ config: ZoteroConfig; probe: ZoteroProbeResult }>('/api/zotero/config'),

  saveZoteroConfig: (patch: Partial<ZoteroConfig>) =>
    requestJson<{ config: ZoteroConfig; probe: ZoteroProbeResult }>('/api/zotero/config', {
      method: 'PUT',
      body: JSON.stringify(patch),
    }),

  probeZotero: (patch?: Partial<ZoteroConfig>) =>
    requestJson<{ config: ZoteroConfig; probe: ZoteroProbeResult }>('/api/zotero/probe', {
      method: 'POST',
      body: JSON.stringify(patch ?? {}),
    }),

  syncZotero: (mode: 'auto' | 'local' | 'local_api' | 'web' = 'auto') =>
    requestJson<ZoteroSyncResult>('/api/zotero/sync', {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),

  pushNoteToZotero: (paperId: string) =>
    requestJson<ZoteroPushNoteResult>(`/api/zotero/push-note/${encodeURIComponent(paperId)}`, {
      method: 'POST',
    }),

  getSystemInfo: () => requestJson<SystemInfo>('/api/system/info'),

  getIndexStatus: () => requestJson<IndexQueueStatus>('/api/system/index-status'),

  getPaperToc: (paperId: string) =>
    requestJson<{ items: TocItem[] }>(`/api/papers/${encodeURIComponent(paperId)}/toc`),

  getPaperXrefs: (paperId: string, page: number) =>
    requestJson<{ items: PageXref[] }>(
      `/api/papers/${encodeURIComponent(paperId)}/xrefs?page=${page}`,
    ),

  getPaperCropUrl: (paperId: string, page: number, ny: number, kind: string) =>
    `/api/papers/${encodeURIComponent(paperId)}/crop?page=${page}&ny=${encodeURIComponent(
      ny.toFixed(4),
    )}&kind=${encodeURIComponent(kind)}`,

  findInPaper: (paperId: string, query: string, cursor: PaperFindCursor | null, signal: AbortSignal) =>
    requestJson<{ query: string; hits: PaperFindHit[]; nextCursor: PaperFindCursor | null }>(
      `/api/papers/${encodeURIComponent(paperId)}/find?q=${encodeURIComponent(
        query,
      )}&snippets=false&startPage=${cursor?.page ?? 1}&offset=${cursor?.offset ?? 0}`,
      { signal },
    ),

  getPaperAnnotations: (paperId: string) =>
    requestJson<{ items: PaperAnnotation[] }>(
      `/api/papers/${encodeURIComponent(paperId)}/annotations`,
    ),

  setPaperHighlight: (
    paperId: string,
    payload: {
      pageNum: number
      color: AnnotationColor
      quote: string
      note?: string
      rects: [number, number, number, number][]
    },
  ) =>
    requestJson<{ items: PaperAnnotation[]; id: string | null }>(
      `/api/papers/${encodeURIComponent(paperId)}/annotations/highlight`,
      {
        method: 'PUT',
        body: JSON.stringify(payload),
      },
    ),

  updatePaperAnnotation: (
    paperId: string,
    annId: string,
    payload: { color?: AnnotationColor; note?: string },
  ) =>
    requestJson<PaperAnnotation>(
      `/api/papers/${encodeURIComponent(paperId)}/annotations/${encodeURIComponent(annId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  deletePaperAnnotation: (paperId: string, annId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/papers/${encodeURIComponent(paperId)}/annotations/${encodeURIComponent(annId)}`,
      {
        method: 'DELETE',
      },
    ),

  getAnnotatedPdfDownloadUrl: (paperId: string) =>
    `/api/papers/${encodeURIComponent(paperId)}/export-annotated-pdf`,

  getPaperNotations: (paperId: string) =>
    requestJson<{ items: PaperNotation[]; extracted?: boolean }>(
      `/api/papers/${encodeURIComponent(paperId)}/notations`,
    ),

  refreshPaperNotations: (paperId: string) =>
    requestJson<{ items: PaperNotation[] }>(
      `/api/papers/${encodeURIComponent(paperId)}/notations/refresh`,
      { method: 'POST' },
    ),

  createPaperNotation: (
    paperId: string,
    payload: { symbol: string; definition: string; pageNum: number; sourceSentence?: string },
  ) =>
    requestJson<PaperNotation>(
      `/api/papers/${encodeURIComponent(paperId)}/notations`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  updatePaperNotation: (
    paperId: string,
    notId: string,
    payload: Partial<Pick<PaperNotation, 'symbol' | 'definition' | 'pageNum' | 'sourceSentence'>>,
  ) =>
    requestJson<PaperNotation>(
      `/api/papers/${encodeURIComponent(paperId)}/notations/${encodeURIComponent(notId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  deletePaperNotation: (paperId: string, notId: string) =>
    requestJson<{ ok: boolean }>(
      `/api/papers/${encodeURIComponent(paperId)}/notations/${encodeURIComponent(notId)}`,
      { method: 'DELETE' },
    ),

  getMatrixPresets: () =>
    requestJson<{ presets: MatrixPreset[] }>('/api/matrices/presets'),

  listMatrices: (collectionId?: string) =>
    requestJson<{ items: MatrixSummaryItem[] }>(
      `/api/matrices${collectionId ? `?collectionId=${encodeURIComponent(collectionId)}` : ''}`,
    ),

  createMatrix: (payload: {
    name?: string
    collectionId?: string | null
    presetId?: string
    columns?: MatrixColumn[]
    paperIds: string[]
  }) =>
    requestJson<LiteratureMatrix>('/api/matrices', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getMatrix: (matrixId: string) =>
    requestJson<LiteratureMatrix>(`/api/matrices/${encodeURIComponent(matrixId)}`),

  updateMatrix: (
    matrixId: string,
    patch: {
      name?: string
      presetId?: string
      columns?: MatrixColumn[]
      paperIds?: string[]
    },
  ) =>
    requestJson<LiteratureMatrix>(`/api/matrices/${encodeURIComponent(matrixId)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteMatrix: (matrixId: string) =>
    requestJson<{ ok: boolean }>(`/api/matrices/${encodeURIComponent(matrixId)}`, {
      method: 'DELETE',
    }),

  patchMatrixCell: (
    matrixId: string,
    payload: {
      paperId: string
      columnId: string
      value?: string
      pageNum?: number | null
      quote?: string
      verified?: boolean
    },
  ) =>
    requestJson<MatrixCell>(
      `/api/matrices/${encodeURIComponent(matrixId)}/cells`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      },
    ),

  getMatrixExportUrl: (matrixId: string, format: 'md' | 'csv') =>
    `/api/matrices/${encodeURIComponent(matrixId)}/export?format=${format}`,

  getMindmap: (
    paperId: string,
    template: MindmapTemplateId = 'logic',
    autoSkeleton = false,
    lang: string = 'zh-CN',
  ) =>
    requestJson<{ mindmap: PaperMindmap | null; templates: MindmapTemplateSummary[] }>(
      `/api/papers/${encodeURIComponent(paperId)}/mindmap?template=${template}&autoSkeleton=${
        autoSkeleton ? 'true' : 'false'
      }&lang=${encodeURIComponent(lang)}`,
    ),

  buildMindmapSkeleton: (
    paperId: string,
    payload: { templateId: MindmapTemplateId; lang?: string; preserveLocked?: boolean },
  ) =>
    requestJson<{ mindmap: PaperMindmap }>(
      `/api/papers/${encodeURIComponent(paperId)}/mindmap/skeleton`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      },
    ),

  getMindmapGenerateUrl: (paperId: string) =>
    `/api/papers/${encodeURIComponent(paperId)}/mindmap/generate`,

  saveMindmap: async (
    paperId: string,
    payload: {
      templateId: MindmapTemplateId
      title: string
      tree: MindmapTree
      expectedRevision?: number
      snapshotReason?: string
    },
  ): Promise<{ mindmap: PaperMindmap }> => {
    const res = await fetch(`/api/papers/${encodeURIComponent(paperId)}/mindmap`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (res.status === 409) {
      const errData = await res.json().catch(() => ({}))
      const detail = errData?.detail
      const msg =
        typeof detail === 'object' && detail?.message
          ? String(detail.message)
          : '导图版本冲突，请刷新'
      const conflictErr = new Error(msg) as Error & {
        status?: number
        currentRevision?: number
        mindmap?: PaperMindmap
      }
      conflictErr.status = 409
      if (typeof detail === 'object' && detail) {
        conflictErr.currentRevision = Number(detail.currentRevision)
        conflictErr.mindmap = detail.mindmap as PaperMindmap
      }
      throw conflictErr
    }
    if (!res.ok) {
      let msg = `保存失败 (${res.status})`
      try {
        const err = await res.json()
        if (err?.detail) msg = typeof err.detail === 'string' ? err.detail : String(err.detail?.message ?? msg)
      } catch {
        // ignore
      }
      throw new Error(msg)
    }
    return (await res.json()) as { mindmap: PaperMindmap }
  },

  listMindmapVersions: (paperId: string, template: MindmapTemplateId = 'logic') =>
    requestJson<{ versions: MindmapVersionItem[] }>(
      `/api/papers/${encodeURIComponent(paperId)}/mindmap/versions?template=${template}`,
    ),

  restoreMindmapVersion: (
    paperId: string,
    versionId: string,
    template: MindmapTemplateId = 'logic',
  ) =>
    requestJson<{ mindmap: PaperMindmap }>(
      `/api/papers/${encodeURIComponent(paperId)}/mindmap/restore/${encodeURIComponent(
        versionId,
      )}?template=${template}`,
      { method: 'POST' },
    ),

  getMindmapExportUrl: (
    paperId: string,
    template: MindmapTemplateId,
    format: 'md' | 'mm' | 'opml' | 'json',
  ) =>
    `/api/papers/${encodeURIComponent(paperId)}/mindmap/export?template=${template}&format=${format}`,
}
