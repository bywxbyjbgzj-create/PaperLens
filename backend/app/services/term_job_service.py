"""Background job orchestrator for index sync, batch group preparation/installation & reindexing.

Allowlisted actions only: sync_indexes, prepare_group, install_group, rebuild_index.
Rejects arbitrary URLs, file paths, or shell commands.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import secrets
import threading
import time
from typing import Any

from .. import db, term_store
from ..extensions import catalog, pack_cache
from . import term_pack_service

ALLOWED_ACTIONS = frozenset({"sync_indexes", "prepare_group", "install_group", "rebuild_index"})

_lock = threading.Lock()
_cancel_flags: set[str] = set()
_batch_sessions: dict[str, dict[str, Any]] = {}
_BATCH_TTL_SEC = 1800  # 30 min
_MAX_BATCH_SESSIONS = 8


def _prune_sessions() -> None:
    now = time.monotonic()
    expired = [k for k, v in _batch_sessions.items() if v["expiresAt"] <= now]
    for k in expired:
        _batch_sessions.pop(k, None)
    while len(_batch_sessions) > _MAX_BATCH_SESSIONS:
        oldest = min(_batch_sessions.items(), key=lambda kv: kv[1]["expiresAt"])[0]
        _batch_sessions.pop(oldest, None)


def get_batch_session(session_id: str) -> dict[str, Any] | None:
    with _lock:
        _prune_sessions()
        return _batch_sessions.get(session_id)


def start_job(
    action: str,
    payload: dict[str, Any],
    *,
    idempotency_key: str | None = None,
) -> dict[str, Any]:
    if action not in ALLOWED_ACTIONS:
        raise ValueError(f"不支持的任务类型：{action}")
    for forbidden in ("url", "remoteUrl", "path", "filePath", "command", "cmd"):
        if forbidden in payload and payload[forbidden]:
            raise ValueError(f"任务参数不可包含 {forbidden}")

    job = term_store.create_job(action, checkpoint={"payload": payload}, idempotency_key=idempotency_key)
    if job["status"] != "queued":
        # Existing idempotent job already running/completed
        return job

    t = threading.Thread(
        target=_run_job_thread,
        args=(job["id"], action, payload),
        name=f"paperlens-tjob-{job['id']}",
        daemon=True,
    )
    t.start()
    return job


def cancel_job(job_id: str) -> dict[str, Any] | None:
    job = term_store.get_job(job_id)
    if not job:
        return None
    if job["status"] in ("completed", "cancelled", "failed", "interrupted"):
        return job
    with _lock:
        _cancel_flags.add(job_id)
    if job["status"] != "committing":
        return term_store.update_job(job_id, status="cancelling")
    return job


def _is_cancelled(job_id: str) -> bool:
    with _lock:
        return job_id in _cancel_flags


def _clear_cancel(job_id: str) -> None:
    with _lock:
        _cancel_flags.discard(job_id)


def _run_job_thread(job_id: str, action: str, payload: dict[str, Any]) -> None:
    try:
        term_store.update_job(job_id, status="running", phase="starting")
        if action == "sync_indexes":
            result = _exec_sync_indexes(job_id, payload)
        elif action == "prepare_group":
            result = _exec_prepare_group(job_id, payload)
        elif action == "install_group":
            result = _exec_install_group(job_id, payload)
        elif action == "rebuild_index":
            result = _exec_rebuild_index(job_id, payload)
        else:
            raise ValueError(f"Unknown action: {action}")

        if result.get("cancelled"):
            term_store.update_job(job_id, status="cancelled", phase="cancelled", result=result)
        else:
            term_store.update_job(job_id, status="completed", phase="done", result=result)
    except Exception as exc:
        term_store.update_job(job_id, status="failed", phase="failed", error=str(exc))
    finally:
        _clear_cancel(job_id)


def _exec_sync_indexes(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    group_ids = payload.get("groupIds")
    if group_ids is not None and (not isinstance(group_ids, list) or any(not isinstance(x, str) for x in group_ids)):
        raise ValueError("groupIds 必须为字符串数组")

    def on_progress(done: int, total: int, current: str) -> None:
        term_store.update_job(job_id, total=total, completed=done, phase=f"syncing:{current}")

    res = asyncio.run(
        catalog.sync_recommendation_indexes(
            group_ids=group_ids,
            progress_cb=on_progress,
            cancel_check=lambda: _is_cancelled(job_id),
        )
    )
    term_store.update_job(job_id, completed=res["synced"] + res["skipped"], failed=len(res["failed"]))
    return res


def _exec_prepare_group(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    pack_ids = payload.get("packIds") or []
    group_id = str(payload.get("groupId") or "").strip()
    cat = asyncio.run(catalog.official_catalog(refresh=False))
    if not pack_ids and group_id:
        grp = next((g for g in cat.get("groups") or [] if g["id"] == group_id), None)
        if not grp:
            raise ValueError(f"目录中未找到学科组合：{group_id}")
        pack_ids = list(grp["packIds"])
    if not pack_ids:
        raise ValueError("请指定要准备的 packIds 或 groupId")

    pack_ids = list(dict.fromkeys(pack_ids))
    by_id = {p["id"]: p for p in cat.get("packs") or []}
    entries: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    total = len(pack_ids)
    term_store.update_job(job_id, total=total, phase="verifying")

    for i, pid in enumerate(pack_ids, start=1):
        if _is_cancelled(job_id):
            return {"cancelled": True, "prepared": entries, "failed": failed}
        meta = by_id.get(pid)
        if not meta:
            failed.append({"packId": pid, "error": "目录中不存在该词包"})
            continue
        if meta.get("requiresUpgrade"):
            failed.append({"packId": pid, "error": "需要升级客户端"})
            continue
        try:
            validated = asyncio.run(
                term_pack_service.fetch_remote_pack(meta["downloadUrl"], meta, official=True)
            )
            raw_bytes = json.dumps(validated, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            ok, _ = pack_cache.store_staged(raw_bytes)
            if not ok:
                raise ValueError("磁盘空间不足，无法暂存批次文件")
            digest = hashlib.sha256(raw_bytes).hexdigest()
            entries.append({
                "packId": pid,
                "version": validated["version"],
                "sha256": digest,
                "rawSha256": meta["sha256"],
                "termCount": len(validated["terms"]),
                "sizeBytes": meta.get("sizeBytes") or len(raw_bytes),
            })
        except Exception as exc:
            failed.append({"packId": pid, "error": str(exc)})
        term_store.update_job(job_id, completed=len(entries), failed=len(failed), phase=f"preparing:{pid}")

    with db.get_conn() as conn:
        rev = term_store.get_catalog_state_in_conn(conn)["termsRevision"]
    session_id = "bsess-" + secrets.token_urlsafe(16)
    with _lock:
        _prune_sessions()
        _batch_sessions[session_id] = {
            "sessionId": session_id,
            "groupId": group_id,
            "entries": entries,
            "termsRevision": rev,
            "expiresAt": time.monotonic() + _BATCH_TTL_SEC,
        }
    return {
        "sessionId": session_id,
        "groupId": group_id,
        "prepared": entries,
        "failed": failed,
        "totalTerms": sum(e["termCount"] for e in entries),
        "totalBytes": sum(e["sizeBytes"] for e in entries),
        "termsRevision": rev,
        "cancelled": False,
    }


def _exec_install_group(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    session_id = str(payload.get("sessionId") or "").strip()
    conflict_mode = str(payload.get("conflictMode") or "keep_local")
    bound_ids = payload.get("boundCollectionIds")
    retry_pack_ids = set(payload.get("onlyPackIds") or [])

    sess = get_batch_session(session_id)
    if not sess:
        raise ValueError("批量预览会话已失效，请重新准备")

    with _lock:
        if sess.get("committing"):
            raise ValueError("批量预览正在提交")
        sess["committing"] = True
    try:
        return _commit_session(job_id, sess, session_id, retry_pack_ids, conflict_mode, bound_ids)
    finally:
        with _lock:
            sess["committing"] = False


def _commit_session(job_id, sess, session_id, retry_pack_ids, conflict_mode, bound_ids):
    # A successful shard consumes its preview. Only failed or unstarted shards remain.
    entries = sess["entries"]
    if retry_pack_ids:
        entries = [e for e in entries if e["packId"] in retry_pack_ids]

    term_store.update_job(job_id, total=len(entries), phase="committing")
    succeeded: list[dict[str, Any]] = []
    failed: list[dict[str, str]] = []
    not_started: list[str] = []
    cancelled = False

    for i, item in enumerate(entries):
        if _is_cancelled(job_id):
            cancelled = True
            not_started = [e["packId"] for e in entries[i:]]
            break
        pid = item["packId"]
        term_store.update_job(job_id, status="committing", phase=f"installing:{pid}")
        raw = pack_cache.read_staged(item["sha256"])
        if raw is None:
            failed.append({"packId": pid, "error": "暂存文件已丢失或校验失败"})
            term_store.update_job(job_id, completed=len(succeeded), failed=len(failed))
            continue
        try:
            pack_data = json.loads(raw)
            res = db.install_term_pack(
                pack_data,
                source_type="official",
                source_url="",
                registry_id=catalog.OFFICIAL_ID,
                conflict_mode=conflict_mode,
                bound_collection_ids=bound_ids,
                expected_revision=sess["termsRevision"],
            )
            sess["termsRevision"] = res.get("termsRevision", sess["termsRevision"])
            sess["entries"] = [e for e in sess["entries"] if e["packId"] != pid]
            succeeded.append({
                "packId": pid,
                "version": item["version"],
                "installed": res.get("installed", True),
                "addedCount": res.get("addedCount", 0),
                "updatedCount": res.get("updatedCount", 0),
                "skippedCount": res.get("skippedCount", 0),
                "snapshotId": res.get("snapshotId"),
            })
        except Exception as exc:
            failed.append({"packId": pid, "error": str(exc)})
        term_store.update_job(job_id, completed=len(succeeded), failed=len(failed))

    return {
        "sessionId": session_id,
        "succeeded": succeeded,
        "failed": failed,
        "notStarted": not_started,
        "cancelled": cancelled,
    }


def _exec_rebuild_index(job_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    del payload
    term_store.update_job(job_id, total=1, phase="rebuilding_search_index")
    with db.get_conn() as conn:
        term_store.set_state_value_in_conn(conn, "search_index_v198_done", "0")
        term_store.backfill_search_index_in_conn(conn)
        cnt = int(conn.execute("SELECT COUNT(*) FROM terms").fetchone()[0])
    term_store.update_job(job_id, completed=1)
    return {"rebuiltTerms": cnt, "cancelled": False}
