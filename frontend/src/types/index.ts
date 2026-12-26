import type { ExtensionManifest } from "../extensions/types"
export type NavTab = 'library' | 'reader' | 'glossary'
export type ThemeMode = 'light' | 'dark'
export type HoverTriggerMode = 'auto' | 'alt' | 'click'
export type ReadStatus = 'unread' | 'reading' | 'done'
export type TermOrigin = 'l1' | 'l2' | 'l3'
export type TaskKey = 'summary' | 'term_l3' | 'translate' | 'explain' | 'vision_formula' | 'classify' | 'mindmap'

export interface FormulaNote {
  id: string
  paperId: string
  pageNum: number
  imageDataUrl?: string | null
  latex: string
  explanation: string
  modelUsed: string
  createdAt: string
  sourceKey?: string | null
  anchor?: Record<string, unknown> | null
  symbols?: { symbol: string; meaning?: string; definition?: string }[]
  updatedAt?: string
}

// ---- Unified learning notes (annotations + formulas + term/translation notes) ----
export type NoteType = 'annotation' | 'term' | 'translation' | 'formula'
export type NoteRect = [number, number, number, number]
export type NoteAnchor =
  | { source: 'pdf'; pageNum: number; rects: NoteRect[]; textOffset?: number; quote?: string }
  | { source: 'guide'; sectionId: string; quote?: string; pageNum?: number }
  | { source: 'note'; noteType: NoteType; noteId: string; quote?: string }

export type NoteTurn = { role: 'user' | 'assistant'; content: string }

export interface StoredNote {
  id: string
  paperId: string
  kind: 'term' | 'translation'
  sourceKey: string
  sourceLabel: string
  anchor?: Record<string, unknown> | null
  question?: string
  content: string
  symbols?: { symbol: string; meaning?: string; definition?: string; sourceSentence?: string }[]
  modelUsed?: string
  createdAt: string
  updatedAt: string
}

export interface UnifiedNoteItem {
  id: string
  paperId: string
  noteType: NoteType
  pageNum: number | null
  anchor?: NoteAnchor | Record<string, unknown> | null
  title: string
  quote: string
  content: string
  createdAt: string
  updatedAt?: string
  raw: PaperAnnotation | FormulaNote | StoredNote
}

export interface MatchedNoteHit {
  noteId: string
  noteType?: NoteType
  kind?: string
  sourceKey?: string
  sourceLabel?: string
  pageNum?: number | null
  snippet?: string
  updatedAt?: string
}

export interface FormulaAnalyzeResult {
  latex: string
  explanation: string
  symbols: { symbol: string; meaning?: string; definition?: string; sourceSentence?: string }[]
  terms: { name: string; meaning: string; noteId?: string; termId?: string; termEn?: string; termZh?: string }[]
  modelUsed: string
  source?: string
  downgraded?: boolean
  isLocal?: boolean
  parseFailed?: boolean
  promptVersion?: string
}

export interface Collection {
  id: string
  parentId: string | null
  name: string
  source: 'local' | 'zotero'
  externalKey?: string | null
  sortOrder?: number
}

export type TermDomain =
  | 'AI / LLM'
  | 'Systems & GPU'
  | 'Optimization'
  | 'CV & Multimodal'
  | 'RL & Alignment'
  | 'Math'
  | 'Biology'

export interface TermMatchingRule {
  caseSensitive?: boolean
  strictAcronym?: boolean
  wholeWord?: boolean
  minLength?: number
  excludePatterns?: string[]
  sections?: string[]
  excludeSections?: string[]
}

export type HighlightDensityMode = 'off' | 'first_only' | 'domain' | 'favorited' | 'all'

export interface FieldProvenance {
  method: 'source' | 'crosswalk' | 'ai' | 'human' | 'none' | 'unknown'
  review: 'unreviewed' | 'reviewed' | 'disputed'
  sourceRef?: number
  model?: string
  reviewedAt?: string
  reviewer?: string
}

export interface TermProvenance {
  translation?: FieldProvenance
  definition?: FieldProvenance
  regionLabels?: Array<{ locale: string; text: string; sourceRef?: number }>
}

export interface TermEntry {
  id: string
  conceptId?: string
  entryLevel?: 'basic' | 'enhanced' | 'curated'
  termEn: string
  aliases: string[]
  termZh: string
  briefDef: string
  detailDef: string
  domain: TermDomain
  origin: TermOrigin
  packId?: string | null
  packIds?: string[]
  hasPersonalOverride?: boolean
  hasTranslation?: boolean
  hasDefinition?: boolean
  provenance?: TermProvenance
  favorited?: boolean
  mastered?: boolean
  matching?: TermMatchingRule
  formula?: string
  relatedTerms?: string[]
  sources?: Array<{ title?: string; name?: string; url?: string; doi?: string; license?: string }>
  sourceRights?: Record<string, string>
  sourceName?: string
  sourceUrl?: string
  verified?: boolean
  isAiGenerated?: boolean
  ignored?: boolean
  userEdited?: boolean
  updatedAt: string
}

export interface TermPack {
  id: string
  name: string
  category: 'AI' | 'Math' | 'Biology' | string
  domain: TermDomain | string
  version: string
  author: string
  description: string
  sourceType: 'builtin' | 'local_file' | 'remote_url' | 'folder_gen' | string
  sourceUrl: string
  registryId?: string | null
  license: string
  legacyLicense?: string
  enabled: boolean
  boundCollectionIds: string[]
  termCount: number
  installedAt: string
  updatedAt: string
}

export interface CatalogPackQuality {
  entryLevel?: string
  termCount?: number
  bilingualRate?: number
  briefDefRate?: number
  aiRate?: number
  humanReviewedRate?: number
}

export interface MarketGroup {
  id: string
  category: string
  name: string
  nameEn?: string
  packIds: string[]
  indexIds: string[]
  termCount: number
  totalSizeBytes: number
  license?: string
}

export interface MarketIndexDescriptor {
  id: string
  groupId: string
  category: string
  entryCount: number
  sizeBytes: number
  sha256: string
}

export interface MarketIndexStatus {
  status: 'synced' | 'partial' | 'stale' | 'unsynced'
  totalIndexes: number
  syncedIndexes: number
  staleIndexes: number
  totalBytes: number
}

export interface TermJob {
  id: string
  action: 'sync_indexes' | 'prepare_group' | 'install_group' | 'rebuild_index'
  status: 'queued' | 'running' | 'verifying' | 'committing' | 'completed' | 'cancelling' | 'cancelled' | 'failed' | 'interrupted'
  phase: string
  total: number
  completed: number
  failed: number
  checkpoint?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: string
  createdAt: string
  updatedAt: string
}

export interface TermSearchResponse {
  items: TermEntry[]
  nextCursor: string | null
  revision: number
  cursorStale?: boolean
  total?: number
}

export interface PaperGlossaryItem {
  termId: string
  term: TermEntry
  frequency: number
  firstPage: number
  pages: number[]
  hasCoords: boolean
}

export interface PaperGlossaryResponse {
  items: PaperGlossaryItem[]
  nextCursor: string | null
  total: number
  revision: number
  termsIndexed: boolean
}

export interface CatalogPackItem {
  id: string
  groupId?: string
  name: string
  category: string
  domain: string
  version: string
  author: string
  license: string
  legacyLicense?: string
  description: string
  termCount: number
  sizeBytes?: number
  requiresUpgrade?: boolean
  quality?: CatalogPackQuality
  sourceType: 'builtin' | 'remote_url' | 'official' | 'trial'
  categories?: string[]
  nameEn?: string
  tags?: string[]
  languages?: string[]
  downloadUrl?: string
  registryId?: string | null
  registryName?: string
  installed: boolean
  enabled: boolean
  installedVersion?: string | null
  cached?: boolean
  updateAvailable?: boolean
  previewTerms?: Array<{
    termEn: string
    aliases: string[]
    termZh: string
    briefDef: string
    detailDef: string
    domain: string
    sourceName: string
    sourceUrl: string
  }>
}

export interface TermRegistry {
  id: string
  name: string
  url: string
  enabled: boolean
  lastFetchedAt: string | null
  lastError: string
  cachedPacks: CatalogPackItem[]
  createdAt: string
}

export interface NetworkProxyConfig {
  mode: 'auto' | 'direct' | 'custom'
  proxyUrl: string
  effectiveProxy: string | null
  detectedSystemProxy: string | null
}

export interface MarketCategory {
  id: string
  name: string
  nameEn?: string
  parentId?: string
}

export interface PackRequest {
  packData?: Record<string, unknown>
  builtinPackId?: string
  installedPackId?: string
  remoteUrl?: string
  registryId?: string | null
}

export interface PackConflictDetail {
  index: number
  termEn: string
  existingTermIds: string[]
  existingPackIds: string[]
  existingPackNames: string[]
  samePack: boolean
}

export interface PackAliasConflict {
  index: number
  termEn: string
  matchedSurface: string
  conflictKind: 'term_hits_existing_alias' | 'alias_hits_existing_term' | 'alias_hits_existing_alias' | string
  existingTermId: string
  existingTermEn: string
  existingPackId?: string | null
  existingPackName: string
}

export interface PackVersionDiff {
  installedVersion: string
  incomingVersion: string
  added: Array<{ index: number; entryKey: string; termEn: string; termZh: string; briefDef: string }>
  updated: Array<{
    index: number
    entryKey: string
    termId: string
    termEn: string
    changedFields: string[]
    hasPersonalOverride: boolean
    before: { termEn: string; termZh: string; briefDef: string; aliases: string[] }
    after: { termEn: string; termZh: string; briefDef: string; aliases: string[] }
  }>
  removed: Array<{
    entryKey: string
    termId: string
    termEn: string
    termZh: string
    briefDef: string
    hasPersonalOverride: boolean
  }>
  unchangedCount: number
}

export interface TermPackSnapshot {
  id: string
  packId: string
  version: string
  reason: string
  boundCollectionIds: string[]
  termCount: number
  createdAt: string
}

export interface CsvInspectResponse {
  headers: string[]
  delimiter: string
  totalRows: number
  sampleRows: string[][]
  suggestedMapping: Record<string, string>
  suggestedPackName: string
}

export interface PackPreview {
  previewId: string | null
  summaryOnly?: boolean
  conflictCount?: number
  aliasConflictCount?: number
  conflicts: number[]
  conflictDetails?: PackConflictDetail[]
  aliasConflicts?: PackAliasConflict[]
  versionDiff?: PackVersionDiff | null
  pack: Partial<ExtensionManifest> & {
    id: string
    name: string
    version: string
    schemaVersion: number
    termCount?: number
    nameEn?: string
    sourceType: string
    invalidRows?: number[]
    license: string
    legacyLicense?: string
    domain: string
    quality?: CatalogPackQuality
    integrity?: { signed: boolean; sha256: string; fromCache?: boolean; cached?: boolean }
    languages?: string[]
    terms: Array<NonNullable<CatalogPackItem['previewTerms']>[number] & {
      id?: string
      conceptId?: string
      entryLevel?: 'basic' | 'enhanced' | 'curated'
      hasTranslation?: boolean
      hasDefinition?: boolean
      provenance?: TermProvenance
      verified?: boolean
      isAiGenerated?: boolean
      formula?: string
      relatedTerms?: string[]
      matching?: TermMatchingRule
      sources?: Array<{ title?: string; name?: string; url?: string; doi?: string; license?: string }>
      sourceRights?: { license?: string; author?: string; pack?: string; attribution?: string }
    }>
  }
}

export interface TermPackCatalogResponse {
  categories: MarketCategory[]
  official: CatalogPackItem[]
  officialConfigured: boolean
  officialFetchedAt?: string | null
  officialError?: string
  groups?: MarketGroup[]
  indexes?: MarketIndexDescriptor[]
  indexStatus?: MarketIndexStatus
  generation?: string
  warnings?: string[]
  builtIn: CatalogPackItem[]
  installed: TermPack[]
  registries: TermRegistry[]
  network: NetworkProxyConfig
}

export interface FolderPackCandidate {
  sourceRights?: Record<string, string>
  tempId: string
  termEn: string
  aliases: string[]
  termZh: string
  briefDef: string
  detailDef: string
  domain: TermDomain | string
  sourceName: string
  sourceUrl: string
  verified: boolean
  isAiGenerated: boolean
  resolution: 'existing_l1' | 'builtin_pack' | 'authoritative_web' | 'paper_definition' | 'ai_draft' | 'unresolved'
  frequency: number
  paperTitle: string
  contextSnippet: string
  selected: boolean
}

export interface FolderPackPreviewResponse {
  items: FolderPackCandidate[]
  paperCount: number
  unindexedPaperCount: number
  networkStatus: 'online' | 'offline' | 'disabled'
  networkNotice: string
  suggestedPackName: string
}

export interface PageTermOccurrence {
  id: number
  pageNum: number
  termId: string
  senseIds?: string[]
  senseTermIds?: string[]
  surfaceText: string
  contextNote?: string | null
  bboxes: [number, number, number, number][]
}

export interface PaperSectionBlock {
  heading: string
  paragraphs: string[]
  formula?: string
}

export interface PaperSummary {
  oneLiner: string
  problem: string
  method: string
  results: string
  limitations: string
  keyTermIds: string[]
  modelUsed: string
  updatedAt: string
}

export interface Paper {
  id: string
  title: string
  shortTitle: string
  authors: string[]
  year: number
  venue: string
  arxivId?: string
  doi?: string
  bibtex: string
  collectionId: string
  collectionIds?: string[]
  collectionLocked?: boolean
  isPinned?: boolean
  deleteLocked?: boolean
  isKeyPaper?: boolean
  isToRead?: boolean
  pageBookmarkCount?: number
  deletedAt?: string | null
  tags: string[]
  readStatus: ReadStatus
  pageCount: number
  lastReadPage: number
  addedAt: string
  /** Backend-served PDF stream URL */
  pdfUrl?: string
  /** Fallback local object URL when offline */
  localPdfUrl?: string
  localFileName?: string
  /** Built-in rich interactive academic layout for demo papers */
  demoPages?: {
    pageNum: number
    leftCol: PaperSectionBlock[]
    rightCol: PaperSectionBlock[]
    footerLeft: string
  }[]
  /** Paper-specific context explanations keyed by TermEntry.id */
  termContexts: Record<string, string>
  summary: PaperSummary
  formulaNotes?: FormulaNote[]
  formulaCount?: number
  hasDemoPages?: boolean
  source?: 'local' | 'zotero'
  externalKey?: string | null
  termsIndexed?: boolean
  abstractText?: string
  zoteroNoteKey?: string | null
  autoSummaryQueued?: boolean
}

export interface PaperUndoSnapshot {
  paperId: string
  collectionIds: string[]
  collectionLocked: boolean
  isPinned?: boolean
  deleteLocked?: boolean
  isKeyPaper?: boolean
  isToRead?: boolean
  tags: string[]
  readStatus: ReadStatus
  deletedAt: string | null
}

export interface ClassificationRule {
  id: string
  name: string
  pattern: string
  matchFields: string[]
  isRegex: boolean
  collectionIds: string[]
  addTags: string[]
  priority: number
  enabled: boolean
  createdAt: string
}

export interface SavedFilter {
  id: string
  name: string
  filter: {
    query?: string
    status?: 'all' | ReadStatus
    source?: 'all' | 'zotero' | 'local' | 'missing_pdf'
    tags?: string[]
    collectionId?: string
    sort?: string
  }
  createdAt: string
}

export interface SearchHit {
  paperId: string
  snippet: string
  matchedNotes?: MatchedNoteHit[]
}

export interface ClassifyPreviewItem {
  paperId: string
  title: string
  currentCollectionIds: string[]
  currentPaths: string[]
  currentTags?: string[]
  alreadyOrganized?: boolean
  suggestedCollectionIds: string[]
  suggestedPaths: string[]
  suggestedTags: string[]
  reason: string
  matchedBy: 'rule' | 'ai' | 'kept' | 'none'
  suggestedKeyword?: string
  rememberRule?: boolean
}

export interface ClassifyPreviewResponse {
  items: ClassifyPreviewItem[]
  proposedNewFolders: string[]
  skippedOrganizedCount?: number
  aiUsed: boolean
  aiModel: string
  aiNotice?: string | null
}

export interface DuplicateGroup {
  groupId: string
  reason: string
  recommendedKeepId: string
  papers: Paper[]
}

export interface FolderImportResult {
  importedCount: number
  skippedCount: number
  failedCount: number
  errors: string[]
}

export type UiLang = 'zh-CN' | 'en'

export interface ZoteroConfig {
  dataDir: string
  userId: string
  apiKey: string
  hasApiKey?: boolean
  apiKeyMasked?: string
  keyEncrypted?: boolean
  apiKeyInvalid?: boolean
  clearApiKey?: boolean
  libraryType: string
  localApiPort: number
  autoSyncOnStartup?: boolean
  lastSyncAt: string | null
  lastSyncSummary: string
}

export interface ZoteroProbeResult {
  configuredDataDir: string
  resolvedDataDir: string | null
  sqlitePath: string | null
  sqliteFound: boolean
  storageExists: boolean
  exePath: string | null
  localApiOnline: boolean
  webApiConfigured: boolean
  webApiOnline: boolean
  webApiWriteAccess: boolean
  recommendedMode: 'local' | 'local_api' | 'web' | 'none'
  hint: string
}

export interface ZoteroSyncResult {
  createdCount: number
  updatedCount: number
  totalSynced: number
  collectionsCount: number
  pdfLinkedCount: number
  syncSource: string
  summaryText: string
  config: ZoteroConfig
  bootstrap: {
    collections: Collection[]
    papers: Paper[]
    terms: TermEntry[]
    providers: ModelProvider[]
    taskRoutes: TaskRouteConfig[]
  }
}

export interface ZoteroPushNoteResult {
  ok: boolean
  noteKey: string
  updated: boolean
  pushedAt: string
  paper?: Paper
}

export interface ModelProvider {
  id: string
  name: string
  type: 'cloud' | 'ollama' | 'local'
  baseUrl: string
  apiKey: string
  hasApiKey?: boolean
  apiKeyMasked?: string
  keyEncrypted?: boolean
  apiKeyInvalid?: boolean
  clearApiKey?: boolean
  customHeaders: CustomHeader[]
  supportsPrefixCache: boolean
  models: string[]
  status: 'connected' | 'local-ready' | 'unconfigured' | 'needs_reauth'
}

/**
 * 随模型请求发送的自定义 HTTP 请求头。
 * 从后端读取时 value 恒为空，只返回 masked / hasValue；提交时填新值才会更新。
 */
export interface CustomHeader {
  key: string
  value: string
  masked?: string
  hasValue?: boolean
  encrypted?: boolean
}

export interface TaskRouteConfig {
  taskKey: TaskKey
  label: string
  description: string
  providerId: string
  modelName: string
  temperature: number
}

export interface ActiveTermHover {
  term: TermEntry
  senses?: TermEntry[]
  contextNote?: string
  surfaceText: string
  /** 1-based PDF page number where the term was hovered/clicked (for note anchors). */
  pageNum?: number
  anchorRect: {
    left: number
    top: number
    bottom: number
    right: number
  }
}

export type AnnotationColor = 'amber' | 'sage' | 'rose' | 'none'
export type ReaderViewMode = 'single' | 'continuous'
export type XrefKind = 'fig' | 'table' | 'eq' | 'sec' | 'ref' | 'thm' | 'other'

export interface TocItem {
  id: string
  level: number
  title: string
  pageNum: number
  source: 'bookmark' | 'heuristic'
}

export interface PageXref {
  id: string
  pageNum: number
  rect: [number, number, number, number]
  label: string
  kind: XrefKind
  targetPage: number
  targetNy: number
  source: 'link' | 'regex'
  refSnippet?: string
  matchedPaperId?: string | null
  matchedPaperTitle?: string | null
}

export interface ActiveXrefHover {
  xref: PageXref
  anchorRect: {
    left: number
    top: number
    bottom: number
    right: number
  }
}

export interface PaperFindCursor {
  page: number
  offset: number
}

export interface PaperFindHit {
  id: string
  pageNum: number
  rect: [number, number, number, number]
  snippet: string
}

export interface PaperAnnotation {
  anchorRects?: [number, number, number, number][]
  id: string
  paperId: string
  pageNum: number
  color: AnnotationColor
  quote: string
  note: string
  rects: [number, number, number, number][]
  createdAt: string
  updatedAt: string
}

export interface PaperNotation {
  id: string
  paperId: string
  symbol: string
  definition: string
  pageNum: number
  sourceSentence: string
  isManual: boolean
  createdAt: string
}

export interface IndexQueueStatus {
  running: boolean
  pending: number
  currentPaperId: string | null
  completedCount: number
  failedCount: number
}

export interface SystemInfo {
  version: string
  apiVersion?: string
  dataDir: string
  dbPath: string
  pdfDir: string
  staticSource?: 'builtin' | 'override'
  overrideBuiltAt?: string | null
  secretEncryption?: 'dpapi' | 'keychain' | 'none'
  platform?: string
}

export type MatrixCellSource = 'empty' | 'offline' | 'ai_verified' | 'ai_unverified' | 'manual'

export interface MatrixColumn {
  id: string
  key: string
  label: string
  prompt: string
}

export interface MatrixPreset {
  id: string
  name: string
  description: string
  columns: MatrixColumn[]
}

export interface MatrixCell {
  matrixId: string
  paperId: string
  columnId: string
  value: string
  pageNum: number | null
  quote: string
  source: MatrixCellSource
  verified: boolean
  modelUsed: string
  updatedAt: string
}

export interface MatrixPaperSummary {
  id: string
  title: string
  shortTitle: string
  authors: string[]
  year: number
  venue: string
  pageCount: number
  hasPdf: boolean
}

export interface MatrixSummaryItem {
  id: string
  name: string
  collectionId: string | null
  presetId: string
  columnCount: number
  paperCount: number
  filledCellCount: number
  createdAt: string
  updatedAt: string
}

export interface LiteratureMatrix {
  id: string
  name: string
  collectionId: string | null
  presetId: string
  columns: MatrixColumn[]
  paperIds: string[]
  papers: MatrixPaperSummary[]
  cells: MatrixCell[]
  createdAt: string
  updatedAt: string
}

export interface IngestPreferences {
  autoSummaryOnImport: boolean
  autoIndexOnImport: boolean
}

export interface PageBookmark {
  id: string
  paperId: string
  pageNum: number
  label: string
  createdAt: string
}

// ---- Grounded Paper Mind Map ----
export type MindmapTemplateId = 'logic' | 'toc' | 'notes'
export type MindmapNodeKind =
  | 'root'
  | 'problem'
  | 'method'
  | 'formula'
  | 'experiment'
  | 'limitation'
  | 'section'
  | 'note'
export type MindmapProvenance = 'skeleton' | 'ai' | 'user' | 'note'
export type MindmapReadState = 'unread' | 'read' | 'question'

export interface MindmapEvidence {
  pageNum: number
  quote: string
  verified: boolean
  ny?: number | null
}

export interface MindmapAttachedRef {
  type: 'annotation' | 'formula' | 'stored_note' | 'bookmark'
  id: string
  label: string
  pageNum?: number | null
}

export interface MindmapNode {
  id: string
  parentId: string | null
  order: number
  title: string
  summary: string
  kind: MindmapNodeKind
  provenance: MindmapProvenance
  userLocked: boolean
  collapsed: boolean
  readState: MindmapReadState
  pageStart?: number | null
  pageEnd?: number | null
  evidence?: MindmapEvidence | null
  attachedRefs: MindmapAttachedRef[]
}

export interface MindmapTree {
  rootId: string
  nodes: Record<string, MindmapNode>
}

export interface PaperMindmap {
  id: string
  paperId: string
  templateId: MindmapTemplateId
  title: string
  tree: MindmapTree
  sourceFileHash: string
  stale: boolean
  modelUsed: string
  genStatus: 'empty' | 'skeleton' | 'generating' | 'ready' | 'failed'
  revision: number
  createdAt: string
  updatedAt: string
}

export interface MindmapTemplateSummary {
  id: string
  paperId: string
  templateId: MindmapTemplateId
  title: string
  modelUsed: string
  genStatus: string
  revision: number
  nodeCount: number
  updatedAt: string
}

export interface MindmapVersionItem {
  id: string
  mindmapId: string
  revision: number
  modelUsed: string
  reason: string
  nodeCount: number
  createdAt: string
}
