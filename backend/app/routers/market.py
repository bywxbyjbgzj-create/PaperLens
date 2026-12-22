"""One preview/installation path for local, bundled and remote data."""
from __future__ import annotations

import hashlib
import re
import secrets
import time
from collections import OrderedDict
from dataclasses import dataclass
from threading import Lock
from typing import Any, Literal

import httpx
from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from .. import db, builtin_packs
from ..extensions import catalog, csv_import, pack_cache
from ..extensions.manifest import TERM_PACK
from ..services import index_queue, net_utils, term_pack_service

router = APIRouter(prefix="/api/term-packs")


class TermPackInstallReq(BaseModel):
    builtinPackId: str | None = None
    installedPackId: str | None = None
    remoteUrl: str | None = None
    packData: dict[str, Any] | None = None
    registryId: str | None = None
    previewId: str | None = None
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


@dataclass(frozen=True)
class Prepared:
    pack: dict
    source: str
    url: str = ""
    registry: str | None = None


# Short-lived, process-local snapshots. The confirmed bytes cannot change between
# preview and install, including when a registry URL changes in the meantime.
_previews: OrderedDict[str, tuple[float, Prepared]] = OrderedDict()
_lock = Lock()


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
async def paper_coverage(paper_id: str):
    from starlette.concurrency import run_in_threadpool
    from ..services.term_coverage import report
    result = await run_in_threadpool(report, paper_id, await catalog.official_catalog())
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
        "builtIn": bundled, "installed": installed, "registries": annotated_regs,
        "official": [{**annotated(p, "official"), "cached": p["sha256"] in cached} for p in official["packs"]],
        "officialFetchedAt": official.get("fetchedAt"),
        "categories": official["categories"], "officialConfigured": official["configured"],
        "officialError": " / ".join(errors),
        "network": {**db.get_network_config(), "effectiveProxy": eff, "mode": mode,
                    "detectedSystemProxy": detected},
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


def _build_preview_response(prepared: Prepared, *, is_installed_view: bool = False) -> dict[str, Any]:
    terms = prepared.pack["terms"]
    pack_id = prepared.pack["id"]
    conflicts: list[int] = []
    conflict_details: list[dict[str, Any]] = []
    alias_conflicts: list[dict[str, Any]] = []

    if not is_installed_view:
        existing_terms = db.list_terms()
        pack_names = {p["id"]: p["name"] for p in db.list_term_packs()}
        by_en: dict[str, list[dict[str, Any]]] = {}
        by_alias: dict[str, list[dict[str, Any]]] = {}
        for et in existing_terms:
            if et.get("ignored"):
                continue
            en_low = et["termEn"].strip().lower()
            by_en.setdefault(en_low, []).append(et)
            for al in et.get("aliases") or []:
                al_low = str(al).strip().lower()
                if al_low:
                    by_alias.setdefault(al_low, []).append(et)

        seen_alias_keys: set[tuple[int, str, str]] = set()
        for i, term in enumerate(terms):
            en_raw = str(term["termEn"]).strip()
            en_low = en_raw.lower()
            en_matches = by_en.get(en_low, [])
            if en_matches:
                conflicts.append(i)
                ep_ids = list(dict.fromkeys(
                    pid for m in en_matches for pid in (m.get("packIds") or ([m["packId"]] if m.get("packId") else []))
                ))
                conflict_details.append({
                    "index": i,
                    "termEn": en_raw,
                    "existingTermIds": [m["id"] for m in en_matches],
                    "existingPackIds": ep_ids,
                    "existingPackNames": [pack_names.get(pid, pid) for pid in ep_ids],
                    "samePack": any(pack_id in (m.get("packIds") or ([m["packId"]] if m.get("packId") else [])) for m in en_matches),
                })

            def _is_self(existing_entry: dict[str, Any]) -> bool:
                pids = existing_entry.get("packIds") or ([existing_entry["packId"]] if existing_entry.get("packId") else [])
                return pack_id in pids and existing_entry["termEn"].strip().lower() == en_low

            for hit in by_alias.get(en_low, []):
                if _is_self(hit):
                    continue
                key = (i, en_low, hit["id"])
                if key in seen_alias_keys:
                    continue
                seen_alias_keys.add(key)
                pid = hit.get("packId")
                alias_conflicts.append({
                    "index": i,
                    "termEn": en_raw,
                    "matchedSurface": en_raw,
                    "conflictKind": "term_hits_existing_alias",
                    "existingTermId": hit["id"],
                    "existingTermEn": hit["termEn"],
                    "existingPackId": pid,
                    "existingPackName": pack_names.get(pid, "个人术语库") if pid else "个人术语库",
                })

            for al in term.get("aliases") or []:
                al_raw = str(al).strip()
                al_low = al_raw.lower()
                if not al_low:
                    continue
                for hit in by_en.get(al_low, []):
                    if _is_self(hit):
                        continue
                    key = (i, al_low, hit["id"])
                    if key in seen_alias_keys:
                        continue
                    seen_alias_keys.add(key)
                    pid = hit.get("packId")
                    alias_conflicts.append({
                        "index": i,
                        "termEn": en_raw,
                        "matchedSurface": al_raw,
                        "conflictKind": "alias_hits_existing_term",
                        "existingTermId": hit["id"],
                        "existingTermEn": hit["termEn"],
                        "existingPackId": pid,
                        "existingPackName": pack_names.get(pid, "个人术语库") if pid else "个人术语库",
                    })
                for hit in by_alias.get(al_low, []):
                    if _is_self(hit):
                        continue
                    key = (i, al_low, hit["id"])
                    if key in seen_alias_keys:
                        continue
                    seen_alias_keys.add(key)
                    pid = hit.get("packId")
                    alias_conflicts.append({
                        "index": i,
                        "termEn": en_raw,
                        "matchedSurface": al_raw,
                        "conflictKind": "alias_hits_existing_alias",
                        "existingTermId": hit["id"],
                        "existingTermEn": hit["termEn"],
                        "existingPackId": pid,
                        "existingPackName": pack_names.get(pid, "个人术语库") if pid else "个人术语库",
                    })

    version_diff = None if is_installed_view else db.compute_pack_diff(pack_id, prepared.pack)
    return {
        "pack": {**prepared.pack, "sourceType": prepared.source, "termCount": len(terms)},
        "previewId": None if is_installed_view else snapshot(prepared),
        "conflicts": conflicts,
        "conflictDetails": conflict_details,
        "aliasConflicts": alias_conflicts,
        "versionDiff": version_diff,
    }


@router.post("/preview")
async def preview(req: TermPackInstallReq):
    prepared = await resolve(req)
    return _build_preview_response(prepared, is_installed_view=bool(req.installedPackId))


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


@router.post("/install")
async def install_term_pack_endpoint(req: TermPackInstallReq):
    prepared = await resolve(req, installing=True)
    try:
        res = TERM_PACK.install(
            prepared.pack, source_type=prepared.source, source_url=prepared.url,
            registry_id=prepared.registry, conflict_mode=req.conflictMode,
            bound_collection_ids=req.boundCollectionIds,
            sync_removed=req.syncRemoved,
        )
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    pending = db.list_unindexed_paper_ids(limit=2000)
    if pending:
        index_queue.index_queue.enqueue_many(pending)
    return {**res, "bootstrap": db.get_bootstrap_data()}


@router.get("/{pack_id}/snapshots")
def list_pack_snapshots_endpoint(pack_id: str):
    if not db.get_term_pack(pack_id):
        raise HTTPException(404, "术语包不存在")
    return {"snapshots": db.list_term_pack_snapshots(pack_id)}


@router.post("/{pack_id}/rollback")
def rollback_pack_endpoint(pack_id: str, req: PackRollbackReq):
    try:
        res = db.rollback_term_pack(pack_id, req.snapshotId)
    except ValueError as exc:
        raise HTTPException(404, str(exc)) from exc
    pending = db.list_unindexed_paper_ids(limit=2000)
    if pending:
        index_queue.index_queue.enqueue_many(pending)
    return {**res, "bootstrap": db.get_bootstrap_data()}
