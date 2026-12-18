from __future__ import annotations

import json
import re
from typing import Any, Literal
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from .. import db, mindmap_repo
from ..services import mindmap_service, secret_store

router = APIRouter(tags=["mindmap"])


class MindmapSkeletonReq(BaseModel):
    templateId: Literal["logic", "toc", "notes"] = "logic"
    lang: str = "zh-CN"
    preserveLocked: bool = True


class MindmapGenerateReq(BaseModel):
    templateId: Literal["logic", "toc", "notes"] = "logic"
    lang: str = "zh-CN"
    focusNodeId: str | None = None
    preserveLocked: bool = True


class MindmapSaveReq(BaseModel):
    templateId: Literal["logic", "toc", "notes"] = "logic"
    title: str = ""
    tree: dict[str, Any]
    expectedRevision: int | None = None
    snapshotReason: str | None = None


def _sse_event(payload: dict[str, Any]) -> str:
    return f"data: {json.dumps(payload, ensure_ascii=False)}\n\n"


@router.get("/api/papers/{paper_id}/mindmap")
def get_paper_mindmap(
    paper_id: str,
    template: Literal["logic", "toc", "notes"] = "logic",
    autoSkeleton: bool = False,
    lang: str = "zh-CN",
):
    paper = db.get_paper(paper_id, lightweight=True)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    existing = mindmap_repo.get_mindmap(paper_id, template)
    if not existing and autoSkeleton:
        skel = mindmap_service.build_zero_ai_skeleton(paper_id, template, lang=lang)
        existing = mindmap_repo.upsert_mindmap(
            paper_id,
            template,
            title=paper.get("shortTitle") or paper.get("title") or "Paper",
            tree=skel,
            model_used="",
            gen_status="skeleton",
        )
    return {
        "mindmap": existing,
        "templates": mindmap_repo.list_paper_mindmaps(paper_id),
    }


@router.post("/api/papers/{paper_id}/mindmap/skeleton")
def build_paper_mindmap_skeleton(paper_id: str, req: MindmapSkeletonReq):
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    existing = mindmap_repo.get_mindmap(paper_id, req.templateId)
    skel = mindmap_service.build_zero_ai_skeleton(paper_id, req.templateId, lang=req.lang)
    if existing and req.preserveLocked:
        skel, _ = mindmap_service.merge_preserving_user_edits(
            existing["tree"],
            skel,
            is_en=(req.lang == "en"),
        )
    saved = mindmap_repo.upsert_mindmap(
        paper_id,
        req.templateId,
        title=paper.get("shortTitle") or paper.get("title") or "Paper",
        tree=skel,
        source_file_hash=str(paper.get("fileHash") or ""),
        model_used="",
        gen_status="skeleton",
        snapshot_reason="pre_reset" if existing else None,
    )
    return {"mindmap": saved}


@router.post("/api/papers/{paper_id}/mindmap/generate")
async def generate_paper_mindmap_sse(paper_id: str, req: MindmapGenerateReq, request: Request):
    paper = db.get_paper(paper_id, lightweight=True)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")

    async def event_gen():
        try:
            async for evt in mindmap_service.stream_generate_mindmap(
                paper_id,
                template_id=req.templateId,
                lang=req.lang,
                focus_node_id=req.focusNodeId,
                preserve_locked=req.preserveLocked,
                is_disconnected=request.is_disconnected,
            ):
                yield _sse_event(evt)
        except Exception as exc:
            yield _sse_event(
                {
                    "type": "error",
                    "message": secret_store.redact_secret_text(str(exc)),
                    "retryable": True,
                }
            )

    return StreamingResponse(event_gen(), media_type="text/event-stream")


@router.put("/api/papers/{paper_id}/mindmap")
def save_paper_mindmap(paper_id: str, req: MindmapSaveReq):
    paper = db.get_paper_internal(paper_id)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")

    fallback_title = req.title.strip() or paper.get("shortTitle") or paper.get("title") or "Paper"
    normalized = mindmap_service.normalize_tree(req.tree, fallback_title=fallback_title)
    existing = mindmap_repo.get_mindmap(paper_id, req.templateId)
    next_status = existing["genStatus"] if existing and existing["genStatus"] in {"ready", "skeleton"} else "ready"
    model_used = existing["modelUsed"] if existing else ""
    try:
        saved = mindmap_repo.upsert_mindmap(
            paper_id,
            req.templateId,
            title=fallback_title,
            tree=normalized,
            source_file_hash=str(paper.get("fileHash") or ""),
            model_used=model_used,
            gen_status=next_status,
            expected_revision=req.expectedRevision,
            snapshot_reason=req.snapshotReason,
        )
    except mindmap_repo.MindmapConflictError as exc:
        raise HTTPException(
            status_code=409,
            detail={
                "message": str(exc),
                "currentRevision": exc.current_revision,
                "mindmap": exc.current_mindmap,
            },
        )
    return {"mindmap": saved}


@router.get("/api/papers/{paper_id}/mindmap/versions")
def list_paper_mindmap_versions(
    paper_id: str,
    template: Literal["logic", "toc", "notes"] = "logic",
):
    paper = db.get_paper(paper_id, lightweight=True)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    return {"versions": mindmap_repo.list_versions(paper_id, template)}


@router.post("/api/papers/{paper_id}/mindmap/restore/{version_id}")
def restore_paper_mindmap_version(
    paper_id: str,
    version_id: str,
    template: Literal["logic", "toc", "notes"] = "logic",
):
    restored = mindmap_repo.restore_version(paper_id, template, version_id)
    if not restored:
        raise HTTPException(status_code=404, detail="历史快照不存在")
    return {"mindmap": restored}


@router.get("/api/papers/{paper_id}/mindmap/export")
def export_paper_mindmap(
    paper_id: str,
    template: Literal["logic", "toc", "notes"] = "logic",
    format: Literal["md", "mm", "opml", "json"] = "md",
):
    paper = db.get_paper(paper_id, lightweight=True)
    if not paper:
        raise HTTPException(status_code=404, detail="论文不存在")
    mm = mindmap_repo.get_mindmap(paper_id, template)
    if not mm:
        skel = mindmap_service.build_zero_ai_skeleton(paper_id, template)
        mm = {
            "id": "ephemeral",
            "paperId": paper_id,
            "templateId": template,
            "title": paper.get("shortTitle") or paper.get("title") or "MindMap",
            "tree": skel,
            "modelUsed": "",
            "genStatus": "skeleton",
            "revision": 1,
        }
    content, media_type, ext = mindmap_service.export_mindmap(mm, paper, format)
    stem = re.sub(r'[\\/:*?"<>|]+', "_", str(paper.get("shortTitle") or "mindmap")).strip()[:48] or "mindmap"
    enc_name = quote(f"{stem}_{template}.{ext}")
    return Response(
        content=content,
        media_type=media_type,
        headers={
            "Content-Disposition": f"attachment; filename=\"mindmap.{ext}\"; filename*=UTF-8''{enc_name}"
        },
    )
