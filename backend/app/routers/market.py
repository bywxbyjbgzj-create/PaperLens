"""One preview/installation path for local, bundled and remote data."""
from __future__ import annotations

import hashlib
import re
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass, replace
from threading import Lock
from typing import Any, Literal

import httpx
from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .. import db, builtin_packs, term_store
from ..extensions import catalog, csv_import, pack_cache
from ..extensions.manifest import TERM_PACK
from ..services import index_queue, net_utils, term_job_service, term_pack_service

router = APIRouter(prefix="/api/term-packs")


def _terms_mode(request: Request, query_mode: str | None = None) -> str:
    raw = (query_mode or request.headers.get("x-paperlens-terms-mode") or "full").strip().lower()
    return "summary" if raw == "summary" else "full"


class TermPackInstallReq(BaseModel):
    builtinPackId: str | None = None
    installedPackId: str | None = None
    remoteUrl: str | None = None
    packData: dict[str, Any] | None = None
    registryId: str | None = None
    previewId: str | None = None
    summaryOnly: bool = False
    conflictMode: Literal["keep_local", "coexist", "overwrite_pack_only", "overwrite_all"] = "keep_local"
    boundCollectionIds: list[str] | None = None
    syncRemoved: bool = False


class PackRollbackReq(BaseModel):
    snapshotId: str


class CsvInspectReq(BaseModel):
    csvText: str
    filename: str = ""
    delimiter: str | None = None


class CsvPreviewReq(BaseModel):
    csvText: str
    mapping: dict[str, str]
    packMeta: dict[str, Any] = {}
    delimiter: str | None = None
    aliasDelimiter: str = "|"
    importMode: Literal["standard", "bilingual_basic"] = "standard"


class TermJobCreateReq(BaseModel):
    action: Literal["sync_indexes", "prepare_group", "install_group", "rebuild_index"]
    payload: dict[str, Any] = {}
    idempotencyKey: str | None = None


@dataclass(frozen=True)
class Prepared:
    pack: dict
    source: str
    url: str = ""
    registry: str | None = None
    revision: int | None = None


# Short-lived, process-local snapshots. The confirmed bytes cannot change between
# preview and install, including when a registry URL changes in the meantime.
_previews: OrderedDict[str, tuple[float, Prepared]] = OrderedDict()
_lock = Lock()


def peek_snapshot(token: str) -> Prepared | None:
    now = time.monotonic()
    with _lock:
        while _previews and next(iter(_previews.values()))[0] <= now:
            _previews.popitem(last=False)
        entry = _previews.get(token)
        return entry[1] if entry else None


def snapshot(prepared: Prepared | None = None, token: str = "") -> str | Prepared:
    now = time.monotonic()
    with _lock:
        while _previews and next(iter(_previews.values()))[0] <= now:
            _previews.popitem(last=False)
        if prepared is None:
            if token not in _previews:
                raise ValueError("预览已失效，请重新预览")
            return _previews.pop(token)[1]
        key = secrets.token_urlsafe(24)
        _previews[key] = (now + 900, prepared)
        while len(_previews) > 4:
            _previews.popitem(last=False)
        return key


def _has_update(installed: str, available: str) -> bool:
    # Numeric releases sort by component. Keep legacy labels (e.g. dates) comparable by identity.
    numeric = r"[vV]?([0-9]{1,12}(?:[.][0-9]{1,12}){0,3})"
    old, new = (re.fullmatch(numeric, str(value)) for value in (installed, available))
    if old and new:
        def components(match):
            return (list(map(int, match[1].split("."))) + [0] * 4)[:4]
        return components(new) > components(old)
    return bool(available and available != installed)


@router.get("/coverage/{paper_id}")
async def paper_coverage(paper_id: str, detailsOffset: int = 0, detailsLimit: int | None = None):
    from starlette.concurrency import run_in_threadpool
    from ..services.term_coverage import report
    result = await run_in_threadpool(
        report,
        paper_id,
        await catalog.official_catalog(),
        details_offset=max(0, detailsOffset),
        details_limit=(min(200, max(1, detailsLimit)) if detailsLimit is not None else None),
    )
    if result is None:
        raise HTTPException(404, "论文不存在")
    return result


@router.get("/catalog")
async def get_term_pack_catalog(refresh: bool = False):
    installed = db.list_term_packs()
    installed_map = {p["id"]: p for p in installed}
    registries = db.list_term_registries()
    if refresh:
        registries = [await term_pack_service.refresh_registry(r) for r in registries]
    official = await catalog.official_catalog(refresh)
    cached = pack_cache.cached_digests()

    def annotated(item: dict, source: str):
        inst = installed_map.get(item["id"])
        if inst and source == "remote_url" and inst["sourceUrl"] != item.get("downloadUrl"):
            inst = None
        if inst and source != "remote_url" and inst["sourceType"] not in ("builtin", "official"):
            inst = None
        return {
            **item,
            "sourceType": source,
            "installed": bool(inst),
            "enabled": bool(inst and inst["enabled"]),
            "installedVersion": inst["version"] if inst else None,
            "updateAvailable": bool(inst and _has_update(inst["version"], item.get("version", ""))),
        }

    bundled = []
    errors = [official["error"]] if official["error"] else []
    for spec in catalog.BUNDLED["packs"]:
        try:
            pack = catalog.bundled_pack(spec["id"])
        except ValueError as exc:
            errors.append(f"{spec['id']} · {exc}")
            continue
        terms = pack.pop("terms")
        bundled.append(annotated({**pack, "termCount": len(terms)}, "builtin"))
    annotated_regs = [{**reg, "cachedPacks": [annotated(p, "remote_url")
                       for p in reg["cachedPacks"] if p.get("id") and p.get("downloadUrl")]} for reg in registries]
    eff, mode, detected = net_utils.resolve_effective_proxy()
    return {
        "builtIn": bundled,
        "installed": installed,
        "registries": annotated_regs,
        "official": [{**annotated(p, "official"), "cached": p["sha256"] in cached} for p in official["packs"]],
        "groups": official.get("groups") or [],
        "indexes": official.get("indexes") or [],
        "indexStatus": official.get("indexStatus") or {"status": "unsynced", "totalIndexes": 0, "syncedIndexes": 0, "staleIndexes": 0, "totalBytes": 0},
        "generation": official.get("generation") or "",
        "warnings": official.get("warnings") or [],
        "officialFetchedAt": official.get("fetchedAt"),
        "categories": official["categories"],
        "officialConfigured": official["configured"],
        "officialError": " / ".join(errors),
        "network": {**db.get_network_config(), "effectiveProxy": eff, "mode": mode, "detectedSystemProxy": detected},
    }


@router.get("/builtin/{pack_id}")
def get_builtin_pack_detail(pack_id: str):
    try:
        return catalog.bundled_pack(pack_id)
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc


async def prepare(req: TermPackInstallReq) -> Prepared:
    if req.builtinPackId:
        raw = catalog.bundled_pack(req.builtinPackId)
        return Prepared(TERM_PACK.validate(raw, trusted=True), "builtin")
    if req.installedPackId:
        exported = db.export_term_pack(req.installedPackId)
        if not exported:
            raise ValueError("找不到已安装术语包")
        return Prepared(exported, "installed")
    if req.remoteUrl:
        official = req.registryId == catalog.OFFICIAL_ID
        entry = None
        if req.registryId:
            if official:
                entries = (await catalog.official_catalog())["packs"]
            else:
                entries = [p for r in db.list_term_registries() if r["id"] == req.registryId
                           for p in r["cachedPacks"]]
            entry = next((p for p in entries if p.get("downloadUrl") == req.remoteUrl), None)
            if not entry:
                raise ValueError("目录中没有该资源，请刷新后重试")
        pack = await term_pack_service.fetch_remote_pack(req.remoteUrl, entry, official=official)
        source = "official" if official else "remote_url"
    elif req.packData is not None:
        pack = term_pack_service.validate_pack_payload(req.packData)
        source = "folder_gen" if req.packData.get("sourceType") == "folder_gen" else "local_file"
    else:
        raise ValueError("无效的术语包来源")
    if source != "official" and (builtin_packs.get_builtin_pack(pack["id"]) or pack["id"].startswith("paperlens.")):
        # Users can import a copy of an exported built-in without claiming its identity.
        pack["id"] = "import-" + hashlib.sha256(pack["id"].encode()).hexdigest()[:24]
    pack["distribution"]["channel"] = {
        "official": "official", "remote_url": "third-party",
        "folder_gen": "local", "local_file": "local",
    }[source]
    return Prepared(pack, source, req.remoteUrl or "", req.registryId if req.remoteUrl else None)


async def resolve(req: TermPackInstallReq, *, installing: bool = False) -> Prepared:
    try:
        sources = (req.builtinPackId, req.remoteUrl, req.packData, req.installedPackId, req.previewId)
        if sum(x is not None for x in sources) != 1:
            raise ValueError("请选择一个术语包来源")
        if installing and req.previewId:
            result = snapshot(token=req.previewId)
            assert isinstance(result, Prepared)
            return result
        if installing and req.installedPackId:
            raise ValueError("已安装的快照仅可查看")
        return await prepare(req)
    except (ValueError, RecursionError) as exc:
        raise HTTPException(400, str(exc)) from exc
    except (RuntimeError, httpx.HTTPError) as exc:
        raise HTTPException(502, "无法读取远程术语包，请检查地址或网络设置") from exc


def _build_preview_response(
    prepared: Prepared,
    *,
    is_installed_view: bool = False,
    summary_only: bool = False,
) -> dict[str, Any]:
    terms = prepared.pack["terms"]
    pack_id = prepared.pack["id"]
    conflicts: list[int] = []
    conflict_details: list[dict[str, Any]] = []
    alias_conflicts: list[dict[str, Any]] = []

    if not is_installed_view:
        with db.get_conn() as conn:
            revision = term_store.get_catalog_state_in_conn(conn)["termsRevision"]
        prepared = replace(prepared, revision=revision)
        # Batched SQL lookup via term_search_keys (never calls db.list_terms()!)
        conflicts, conflict_details, alias_conflicts = term_store.lookup_conflicts_for_candidates(terms, pack_id)

    version_diff = None if is_installed_view else db.compute_pack_diff(pack_id, prepared.pack)
    preview_id = None if is_installed_view else snapshot(prepared)
    pack_payload = {**prepared.pack, "sourceType": prepared.source, "termCount": len(terms)}
    if summary_only:
        pack_payload["terms"] = terms[:25]
    return {
        "pack": pack_payload,
        "previewId": preview_id,
        "summaryOnly": summary_only,
        "conflictCount": len(conflicts),
        "aliasConflictCount": len(alias_conflicts),
        "conflicts": conflicts,
        "conflictDetails": conflict_details if not summary_only else conflict_details[:25],
        "aliasConflicts": alias_conflicts if not summary_only else alias_conflicts[:25],
        "versionDiff": version_diff,
    }


@router.get("/previews/{preview_id}/entries")
def list_preview_entries(
    preview_id: str,
    q: str = "",
    filter: str = "all",
    offset: int = 0,
    limit: int = 25,
):
    prepared = peek_snapshot(preview_id)
    if prepared is None:
        raise HTTPException(410, "预览快照已过期或不存在，请重新预览")
    terms = prepared.pack["terms"]
    pack_id = prepared.pack["id"]
    conflicts, _, alias_conflicts = term_store.lookup_conflicts_for_candidates(terms, pack_id)
    conflict_set = set(conflicts)
    alias_set = {c["index"] for c in alias_conflicts}
    q_low = q.strip().casefold()
    matched: list[dict[str, Any]] = []
    for idx, t in enumerate(terms):
        if filter == "conflicts" and idx not in conflict_set:
            continue
        if filter == "alias_conflicts" and idx not in alias_set:
            continue
        if filter == "missing_only" and idx in conflict_set:
            continue
        if q_low:
            hay = " ".join([
                str(t.get("termEn") or ""),
                str(t.get("termZh") or ""),
                str(t.get("briefDef") or ""),
                *(str(a) for a in (t.get("aliases") or [])),
            ]).casefold()
            if q_low not in hay:
                continue
        matched.append({
            **t,
            "_index": idx,
            "_hasConflict": idx in conflict_set,
            "_hasAliasConflict": idx in alias_set,
        })
    page_size = max(1, min(100, int(limit or 25)))
    start = max(0, int(offset or 0))
    page = matched[start : start + page_size]
    next_offset = start + page_size if start + page_size < len(matched) else None
    return {
        "items": page,
        "total": len(matched),
        "offset": start,
        "nextOffset": next_offset,
    }


@router.post("/preview")
async def preview(req: TermPackInstallReq):
    prepared = await resolve(req)
    return _build_preview_response(
        prepared,
        is_installed_view=bool(req.installedPackId),
        summary_only=bool(req.summaryOnly),
    )


@router.post("/csv/inspect")
def inspect_csv_pack(req: CsvInspectReq):
    try:
        return csv_import.inspect_csv(req.csvText, filename=req.filename, delimiter=req.delimiter)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/csv/preview")
def preview_csv_pack(req: CsvPreviewReq):
    try:
        pack_payload, invalid_rows = csv_import.build_pack_from_csv(
            req.csvText,
            req.mapping,
            pack_meta=req.packMeta,
            delimiter=req.delimiter,
            alias_delimiter=req.aliasDelimiter,
            import_mode=req.importMode,
        )
        validated = TERM_PACK.validate(pack_payload)
        if invalid_rows:
            validated["invalidRows"] = invalid_rows
        if builtin_packs.get_builtin_pack(validated["id"]) or validated["id"].startswith("paperlens."):
            validated["id"] = "import-" + hashlib.sha256(validated["id"].encode()).hexdigest()[:24]
        validated["distribution"]["channel"] = "local"
        prepared = Prepared(validated, "local_file")
        return _build_preview_response(prepared, is_installed_view=False)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.post("/jobs")
def create_term_job(req: TermJobCreateReq):
    try:
        job = term_job_service.start_job(
            req.action,
            req.payload,
            idempotency_key=req.idempotencyKey,
        )
        return JSONResponse(job, status_code=202)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/jobs/{job_id}")
def get_term_job(job_id: str):
    job = term_store.get_job(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    return job


@router.post("/jobs/{job_id}/cancel")
def cancel_term_job(job_id: str):
    job = term_job_service.cancel_job(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    return job


@router.post("/install")
async def install_term_pack_endpoint(req: TermPackInstallReq, request: Request, termsMode: str | None = None):
    prepared = await resolve(req, installing=True)
    try:
        res = TERM_PACK.install(
            prepared.pack, source_type=prepared.source, source_url=prepared.url,
            registry_id=prepared.registry, conflict_mode=req.conflictMode,
            bound_collection_ids=req.boundCollectionIds,
            sync_removed=req.syncRemoved, expected_revision=prepared.revision,
        )
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    pending = db.list_unindexed_paper_ids(limit=2000)
    if pending:
        index_queue.index_queue.enqueue_many(pending)
    return {**res, "bootstrap": db.get_bootstrap_data(terms_mode=_terms_mode(request, termsMode))}


@router.get("/{pack_id}/snapshots")
def list_pack_snapshots_endpoint(pack_id: str):
    if not db.get_term_pack(pack_id):
        raise HTTPException(404, "术语包不存在")
    return {"snapshots": db.list_term_pack_snapshots(pack_id)}


@router.post("/{pack_id}/rollback")
def rollback_pack_endpoint(pack_id: str, req: PackRollbackReq, request: Request, termsMode: str | None = None):
    try:
        res = db.rollback_term_pack(pack_id, req.snapshotId)
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    pending = db.list_unindexed_paper_ids(limit=2000)
    if pending:
        index_queue.index_queue.enqueue_many(pending)
    return {**res, "bootstrap": db.get_bootstrap_data(terms_mode=_terms_mode(request, termsMode))}
