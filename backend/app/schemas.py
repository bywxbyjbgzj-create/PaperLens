"""Pydantic request schemas for PaperLens HTTP API endpoints."""
from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class TermBatchReq(BaseModel):
    ids: list[str]
    paperId: str | None = None


class TermLearningReq(BaseModel):
    favorited: bool | None = None
    mastered: bool | None = None



# ---------- Pydantic Request Models ----------

class CollectionCreateReq(BaseModel):
    name: str
    parentId: str | None = None


class CollectionPatchReq(BaseModel):
    name: str | None = None
    parentId: str | None = None
    sortOrder: int | None = None


class ArxivImportReq(BaseModel):
    arxivInput: str
    collectionId: str = ""
    autoClassify: bool = False
    classifyMode: str = "prefer_existing_or_create"
    onDuplicate: str = "keep"


class PaperPatchReq(BaseModel):
    readStatus: str | None = None
    collectionId: str | None = None
    collectionIds: list[str] | None = None
    collectionLocked: bool | None = None
    isPinned: bool | None = None
    deleteLocked: bool | None = None
    isKeyPaper: bool | None = None
    isToRead: bool | None = None
    lastReadPage: int | None = None
    title: str | None = None
    shortTitle: str | None = None
    venue: str | None = None
    year: int | None = None
    doi: str | None = None
    arxivId: str | None = None
    abstractText: str | None = None
    bibtex: str | None = None
    tags: list[str] | None = None
    authors: list[str] | None = None


class BatchPapersReq(BaseModel):
    paperIds: list[str] = []
    action: Literal[
        "move",
        "add_collections",
        "remove_collection",
        "add_tags",
        "set_status",
        "pin",
        "unpin",
        "lock_delete",
        "unlock_delete",
        "mark_key",
        "unmark_key",
        "mark_to_read",
        "unmark_to_read",
        "soft_delete",
        "restore",
        "hard_delete",
        "restore_snapshots",
    ]
    collectionIds: list[str] | None = None
    collectionId: str | None = None
    sourceCollectionId: str | None = None
    tags: list[str] | None = None
    readStatus: str | None = None
    snapshots: list[dict[str, Any]] | None = None


class ImportFolderReq(BaseModel):
    folderPath: str
    preserveStructure: bool = True
    parentCollectionId: str | None = None
    autoClassify: bool = False
    classifyMode: str = "prefer_existing_or_create"
    onDuplicate: str = "skip"


class MergePapersReq(BaseModel):
    keepPaperId: str
    dropPaperIds: list[str]


class RuleCreateReq(BaseModel):
    name: str
    pattern: str
    matchFields: list[str] = ["title", "abstract", "tags", "venue"]
    isRegex: bool = False
    collectionIds: list[str] = []
    addTags: list[str] = []
    priority: int = 100
    enabled: bool = True


class RulePatchReq(BaseModel):
    name: str | None = None
    pattern: str | None = None
    matchFields: list[str] | None = None
    isRegex: bool | None = None
    collectionIds: list[str] | None = None
    addTags: list[str] | None = None
    priority: int | None = None
    enabled: bool | None = None


class RuleTestReq(BaseModel):
    pattern: str
    matchFields: list[str] = ["title", "abstract", "tags", "venue"]
    isRegex: bool = False


class PageBookmarkUpsertReq(BaseModel):
    pageNum: int
    label: str = ""


class ClassifyPreviewReq(BaseModel):
    paperIds: list[str]
    mode: Literal["prefer_existing_or_create", "existing_only"] = "prefer_existing_or_create"
    useAi: bool = True
    includeTags: bool = True
    skipOrganized: bool = True


class ClassifyApplyReq(BaseModel):
    decisions: list[dict[str, Any]]
    approvedNewFolders: list[str] | None = None
    applyTags: bool = True
    preserveExistingFolders: bool = True


class SavedFilterCreateReq(BaseModel):
    name: str
    filter: dict[str, Any]


class TermCreateReq(BaseModel):
    termEn: str
    aliases: list[str] = []
    termZh: str
    briefDef: str
    detailDef: str = ""
    domain: str = "AI / LLM"
    origin: str = "l1"
    packId: str | None = None
    sourceName: str = ""
    sourceUrl: str = ""
    verified: bool = True
    isAiGenerated: bool = False
    ignored: bool = False


class TermPatchReq(BaseModel):
    termZh: str | None = None
    briefDef: str | None = None
    detailDef: str | None = None
    domain: str | None = None
    sourceName: str | None = None
    sourceUrl: str | None = None
    verified: bool | None = None
    ignored: bool | None = None


class TermImportReq(BaseModel):
    entries: list[dict[str, Any]]


class TermLookupReq(BaseModel):
    query: str
    paperId: str | None = None
    contextSnippet: str | None = None
    allowAi: bool = True


class TermPackPatchReq(BaseModel):
    enabled: bool | None = None
    boundCollectionIds: list[str] | None = None


class FolderPackPreviewReq(BaseModel):
    collectionId: str | None = None
    includeSubfolders: bool = True
    domainHint: str = "AI / LLM"
    maxTerms: int = 25
    useOnlineLookup: bool = True


class FolderAiDraftReq(BaseModel):
    items: list[dict[str, Any]]
    domainHint: str = "AI / LLM"


class RegistryCreateReq(BaseModel):
    name: str = ""
    url: str


class NetworkConfigPatchReq(BaseModel):
    mode: Literal["auto", "direct", "custom"] | None = None
    proxyUrl: str | None = None


class IngestConfigPatchReq(BaseModel):
    autoSummaryOnImport: bool | None = None
    autoIndexOnImport: bool | None = None


class TranslationTurn(BaseModel):
    question: str
    answer: str


class AiTextReq(BaseModel):
    translation: str | None = None
    history: list[TranslationTurn] = Field(default_factory=list)
    text: str
    paperId: str | None = None
    contextSnippet: str | None = None
    question: str | None = None
    source: str | None = None
    targetLang: str | None = None
    forceRefresh: bool = False
    pageNum: int | None = None
    anchor: dict[str, Any] | None = None


class TermFollowupReq(BaseModel):
    termEn: str
    termZh: str = ""
    paperId: str | None = None
    contextNote: str | None = None
    question: str | None = None
    history: list[dict[str, str]] = []
    pageNum: int | None = None
    anchor: dict[str, Any] | None = None


class FormulaSymbolsReq(BaseModel):
    # 设计文档契约：paperId + pageNum，以及 imageBase64 / latex / fallbackText 至少一项。
    # `text` 为旧版纯文本调用方保留（等价于 fallbackText）。
    paperId: str | None = None
    pageNum: int | None = None
    imageBase64: str | None = None
    latex: str | None = None
    fallbackText: str | None = None
    text: str | None = None
    contextSnippet: str | None = None


class VisionFormulaReq(BaseModel):
    imageBase64: str | None = None
    fallbackText: str | None = None
    paperId: str | None = None
    pageNum: int | None = None
    contextExcerpt: str | None = None


class FormulaNoteCreateReq(BaseModel):
    id: str | None = None
    sourceKey: str | None = None
    pageNum: int = 1
    imageDataUrl: str | None = None
    latex: str = ""
    explanation: str = ""
    modelUsed: str = ""
    anchor: dict[str, Any] | None = None
    symbols: list[Any] = []
    force: bool = False


class FormulaAnalyzeReq(BaseModel):
    imageBase64: str | None = None
    fallbackText: str | None = None
    paperId: str | None = None
    pageNum: int | None = None
    contextExcerpt: str | None = None


class NoteCreateReq(BaseModel):
    id: str | None = None
    kind: Literal["term", "translation"]
    sourceKey: str
    sourceLabel: str = ""
    anchor: dict[str, Any] | None = None
    question: str = ""
    content: str = ""
    symbols: list[Any] = []
    modelUsed: str = ""
    force: bool = False


class NoteUpdateReq(BaseModel):
    sourceKey: str | None = None
    sourceLabel: str | None = None
    anchor: dict[str, Any] | None = None
    question: str | None = None
    content: str | None = None
    symbols: list[Any] | None = None
    modelUsed: str | None = None
    expectedUpdatedAt: str | None = None
    force: bool = False


class NoteSyncReq(BaseModel):
    items: list[dict[str, Any]] = []
    force: bool = False


class NoteConflictResolveReq(BaseModel):
    resolution: Literal["keep_local", "accept_remote"] = "keep_local"


class AnnotationCreateReq(BaseModel):
    pageNum: int = 1
    color: Literal["amber", "sage", "rose"] = "amber"
    quote: str = ""
    note: str = ""
    rects: list[list[float]] = []


class HighlightReq(AnnotationCreateReq):
    color: Literal["amber", "sage", "rose", "none"]


class AnnotationPatchReq(BaseModel):
    color: Literal["amber", "sage", "rose"] | None = None
    note: str | None = None


class NotationCreateReq(BaseModel):
    symbol: str
    definition: str
    pageNum: int = 1
    sourceSentence: str = ""


class NotationPatchReq(BaseModel):
    symbol: str | None = None
    definition: str | None = None
    pageNum: int | None = None
    sourceSentence: str | None = None


class MatrixColumnReq(BaseModel):
    id: str | None = None
    key: str = ""
    label: str
    prompt: str = ""


class MatrixCreateReq(BaseModel):
    name: str = ""
    collectionId: str | None = None
    presetId: str = "general"
    columns: list[MatrixColumnReq] | None = None
    paperIds: list[str] = []


class MatrixPatchReq(BaseModel):
    name: str | None = None
    presetId: str | None = None
    columns: list[MatrixColumnReq] | None = None
    paperIds: list[str] | None = None


class MatrixCellPatchReq(BaseModel):
    paperId: str
    columnId: str
    value: str | None = None
    pageNum: int | None = None
    quote: str | None = None
    verified: bool | None = None


class MatrixExtractReq(BaseModel):
    mode: Literal["offline", "ai"] = "offline"
    paperIds: list[str] | None = None
    force: bool = False
    overwriteManual: bool = False
    language: str = "zh-CN"


class ProviderCustomHeaderReq(BaseModel):
    key: str = ""
    value: str = ""


class ProviderUpdateReq(BaseModel):
    id: str | None = None
    name: str
    type: str
    baseUrl: str
    apiKey: str = ""
    clearApiKey: bool = False
    supportsPrefixCache: bool = False
    models: list[str] = []
    # None = leave stored custom headers untouched; [] = clear all.
    customHeaders: list[ProviderCustomHeaderReq] | None = None
    status: str = "connected"


class RouteUpdateReq(BaseModel):
    providerId: str
    modelName: str
    temperature: float | None = None


class ProbeOllamaReq(BaseModel):
    baseUrl: str = "http://127.0.0.1:11434/v1"


class ProbeLocalReq(BaseModel):
    providerId: str | None = None
    baseUrl: str = "http://127.0.0.1:8080/v1"


class ProbeProviderReq(BaseModel):
    providerId: str | None = None
    baseUrl: str
    apiKey: str | None = None
    type: str | None = None
    persist: bool = True
    # Draft rows from the UI. None = probe with the saved headers of providerId.
    customHeaders: list[ProviderCustomHeaderReq] | None = None


class ZoteroConfigReq(BaseModel):
    dataDir: str | None = None
    userId: str | None = None
    apiKey: str | None = None
    clearApiKey: bool = False
    libraryType: str | None = None
    localApiPort: int | None = None
    autoSyncOnStartup: bool | None = None


class ZoteroSyncReq(BaseModel):
    mode: Literal["auto", "local", "local_api", "web"] = "auto"


