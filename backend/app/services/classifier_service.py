from __future__ import annotations

from .llm_call import chat_create
import re
from typing import Any

from .. import db
from . import llm_router

_STOPWORDS = {
    "the",
    "and",
    "for",
    "with",
    "via",
    "using",
    "from",
    "towards",
    "learning",
    "neural",
    "network",
    "networks",
    "deep",
    "model",
    "models",
    "image",
    "vision",
    "efficient",
    "representation",
    "representations",
    "attention",
    "based",
}


def build_collection_path_map(
    collections: list[dict[str, Any]]
) -> tuple[dict[str, str], dict[str, str]]:
    """Return ({col_id: 'Parent / Child'}, {'parent / child': col_id}) excluding virtual roots."""
    by_id = {
        c["id"]: c
        for c in collections
        if c["id"] not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash")
    }
    id_to_path: dict[str, str] = {}
    lower_path_to_id: dict[str, str] = {}

    def resolve_path(cid: str, seen: set[str]) -> str:
        if cid in id_to_path:
            return id_to_path[cid]
        c = by_id.get(cid)
        if not c or cid in seen:
            return ""
        seen.add(cid)
        pid = c.get("parentId")
        if pid and pid in by_id:
            parent_path = resolve_path(pid, seen)
            path = f"{parent_path} / {c['name']}" if parent_path else c["name"]
        else:
            path = c["name"]
        id_to_path[cid] = path
        lower_path_to_id[path.lower()] = cid
        return path

    for cid in by_id:
        resolve_path(cid, set())
    return id_to_path, lower_path_to_id


def _suggest_keyword_for_paper(title: str, tags: list[str]) -> str:
    for t in tags:
        clean = str(t).strip()
        if clean and clean.lower() not in ("zotero", "arxiv", "本地pdf"):
            return clean
    tokens = re.findall(r"[A-Za-z][A-Za-z0-9\-]{2,}", title or "")
    for tok in tokens:
        if tok.lower() not in _STOPWORDS:
            return tok
    return tokens[0] if tokens else ""


def match_rules_for_paper(
    paper: dict[str, Any],
    rules: list[dict[str, Any]],
    valid_col_ids: set[str],
) -> dict[str, Any]:
    """Evaluate offline keyword/regex rules against a paper."""
    col_ids: list[str] = []
    add_tags: list[str] = []
    matched_names: list[str] = []

    field_values = {
        "title": str(paper.get("title") or ""),
        "abstract": str(paper.get("abstractText") or "") + " " + str((paper.get("summary") or {}).get("oneLiner") or ""),
        "tags": " ".join(str(t) for t in (paper.get("tags") or [])),
        "venue": str(paper.get("venue") or ""),
    }

    for r in rules:
        if not r.get("enabled", True):
            continue
        pattern = str(r.get("pattern") or "").strip()
        if not pattern:
            continue
        fields = r.get("matchFields") or ["title", "abstract", "tags", "venue"]
        haystack = "\n".join(field_values.get(f, "") for f in fields)
        if not haystack.strip():
            continue

        matched = False
        if r.get("isRegex"):
            try:
                matched = bool(re.search(pattern, haystack, re.IGNORECASE))
            except re.error:
                matched = False
        else:
            terms = [p.strip() for p in re.split(r"[,，;；|]", pattern) if p.strip()]
            hl = haystack.lower()
            matched = any(t.lower() in hl for t in terms)

        if matched:
            rule_cids = [c for c in (r.get("collectionIds") or []) if c in valid_col_ids]
            col_ids.extend(rule_cids)
            add_tags.extend(str(t).strip() for t in (r.get("addTags") or []) if str(t).strip())
            matched_names.append(str(r.get("name") or pattern))

    return {
        "collectionIds": list(dict.fromkeys(col_ids)),
        "addTags": list(dict.fromkeys(add_tags)),
        "matchedRuleNames": matched_names,
    }


def _resolve_classify_route() -> tuple[dict[str, Any], dict[str, Any], bool]:
    for key in ("classify", "summary"):
        try:
            return llm_router._resolve_route(key)
        except ValueError:
            continue
    raise ValueError("尚未配置可用的云端 API Key 或本机 Ollama / llama.cpp 模型")


def _clamp_path_parts(raw_path: str, max_depth: int = 3) -> list[str]:
    parts = [p.strip() for p in re.split(r"[/\\>]+", raw_path) if p and p.strip()]
    if len(parts) > max_depth:
        parts = parts[:max_depth]
    return parts


def _is_paper_organized(curr_cids: list[str], valid_col_ids: set[str]) -> bool:
    real = [
        c
        for c in curr_cids
        if c in valid_col_ids and c not in ("col-all", "col-inbox", "col-key-papers", "col-to-read", "col-bookmarked-pages", "col-trash")
    ]
    return bool(real) and not (len(real) == 1 and real[0] == "col-zotero-root")


def _merge_tags_preserve(existing: list[str], additions: list[str]) -> list[str]:
    out: list[str] = []
    seen_lower: set[str] = set()
    for raw in existing:
        t = str(raw).strip()
        if not t:
            continue
        low = t.lower()
        if low not in seen_lower:
            seen_lower.add(low)
            out.append(t)
    for raw in additions:
        t = str(raw).strip()
        if not t:
            continue
        low = t.lower()
        if low not in seen_lower:
            seen_lower.add(low)
            out.append(t)
    return out


def _filter_new_tags(
    existing: list[str], candidates: list[str], *, limit: int = 4
) -> list[str]:
    existing_lower = {str(t).strip().lower() for t in existing if str(t).strip()}
    out: list[str] = []
    seen_lower: set[str] = set()
    for raw in candidates:
        t = str(raw).strip()
        if not t:
            continue
        low = t.lower()
        if low in existing_lower or low in seen_lower:
            continue
        seen_lower.add(low)
        out.append(t)
        if len(out) >= limit:
            break
    return out


async def preview_classification(
    paper_ids: list[str],
    *,
    mode: str = "prefer_existing_or_create",
    use_ai: bool = True,
    include_tags: bool = True,
    skip_already_organized: bool = True,
    max_depth: int = 3,
) -> dict[str, Any]:
    all_cols = db.list_collections()
    id_to_path, lower_path_to_id = build_collection_path_map(all_cols)
    valid_col_ids = set(id_to_path.keys())
    rules = db.list_classification_rules()

    papers_by_id: dict[str, dict[str, Any]] = {}
    for pid in paper_ids:
        p = db.get_paper_internal(pid)
        if p and not p.get("deletedAt"):
            papers_by_id[pid] = p

    preview_map: dict[str, dict[str, Any]] = {}
    need_ai_ids: list[str] = []
    skipped_organized_count = 0

    for pid, paper in papers_by_id.items():
        curr_cids = list(paper.get("collectionIds") or [])
        curr_paths = [id_to_path[c] for c in curr_cids if c in id_to_path]
        curr_tags = [str(t).strip() for t in (paper.get("tags") or []) if str(t).strip()]
        already_organized = _is_paper_organized(curr_cids, valid_col_ids)

        if skip_already_organized and already_organized:
            skipped_organized_count += 1
            preview_map[pid] = {
                "paperId": pid,
                "title": paper["title"],
                "currentCollectionIds": curr_cids,
                "currentPaths": curr_paths,
                "currentTags": curr_tags,
                "alreadyOrganized": True,
                "suggestedCollectionIds": curr_cids,
                "suggestedPaths": curr_paths,
                "suggestedTags": [],
                "reason": "已归类，已自动跳过以保留原有目录与标签",
                "matchedBy": "kept",
                "suggestedKeyword": "",
                "rememberRule": False,
            }
            continue

        rule_hit = match_rules_for_paper(paper, rules, valid_col_ids)
        if rule_hit["collectionIds"]:
            new_rule_tags = (
                _filter_new_tags(curr_tags, rule_hit["addTags"], limit=6)
                if include_tags
                else []
            )
            preview_map[pid] = {
                "paperId": pid,
                "title": paper["title"],
                "currentCollectionIds": curr_cids,
                "currentPaths": curr_paths,
                "currentTags": curr_tags,
                "alreadyOrganized": already_organized,
                "suggestedCollectionIds": rule_hit["collectionIds"],
                "suggestedPaths": [id_to_path[c] for c in rule_hit["collectionIds"] if c in id_to_path],
                "suggestedTags": new_rule_tags,
                "reason": f"命中本地规则：{'、'.join(rule_hit['matchedRuleNames'])}",
                "matchedBy": "rule",
                "suggestedKeyword": _suggest_keyword_for_paper(paper["title"], new_rule_tags or curr_tags),
                "rememberRule": False,
            }
        else:
            need_ai_ids.append(pid)

    ai_used = False
    ai_model = ""
    ai_notice: str | None = None
    proposed_new_folders: list[str] = []

    if need_ai_ids and use_ai:
        try:
            route, provider, _is_cloud = _resolve_classify_route()
            client = llm_router._make_client(provider)
            ai_model = route["modelName"]
            ai_used = True

            # Process in chunks of 15 papers so prompt stays fast & accurate
            chunk_size = 15
            for offset in range(0, len(need_ai_ids), chunk_size):
                chunk_pids = need_ai_ids[offset : offset + chunk_size]
                known_paths = sorted(set(id_to_path.values()) | set(proposed_new_folders))
                # Exclude Zotero root folder from preferred AI targets
                candidate_paths = [p for p in known_paths if p != "Zotero 文库"]

                papers_desc = []
                for pid in chunk_pids:
                    p = papers_by_id[pid]
                    abs_txt = str(p.get("abstractText") or p.get("fullTextClean") or "")[:520]
                    abs_txt = re.sub(r"\s+", " ", abs_txt).strip()
                    papers_desc.append(
                        {
                            "paperId": pid,
                            "title": p["title"],
                            "venue": f"{p.get('venue', '')} {p.get('year', '')}".strip(),
                            "existingTags": [
                                str(t).strip() for t in (p.get("tags") or []) if str(t).strip()
                            ][:8],
                            "snippet": abs_txt,
                        }
                    )

                mode_instruction = (
                    "优先复用【已有目录树】中最贴切的文件夹；若遇到明显属于新研究方向（尽量能聚合多篇或清晰成体系）且现有目录无法覆盖时，"
                    f"可在 newFolders 中建议简洁合理的中文（或中英混合）新目录路径（用 ' / ' 分隔层级，最多 {max_depth} 层，如 '视觉架构 / 状态空间模型'）。"
                    if mode != "existing_only"
                    else "严格只能从【已有目录树】中选择归属，禁止创造任何新目录；若确实都不匹配则返回空列表。"
                )

                system_prompt = (
                    "你是一位擅长整理学术文献库的科研助手。请为每篇论文推荐 1~2 个最精准的归属文件夹（支持一文多分类，例如一篇将状态空间模型用于图像恢复的论文可以同时属于两个目录）和 2~3 个精炼主题标签。\n"
                    f"分类策略：{mode_instruction}\n"
                    "已有标签（existingTags）会被完整保留，请勿重复输出已有标签（含大小写变体），仅在有必要补充时返回 0~3 个新的精准主题标签。\n"
                    "请严格只输出 JSON（不要额外文字）：\n"
                    '{"newFolders": ["新路径1"], "assignments": [{"paperId": "...", "folderPaths": ["路径1"], "tags": ["标签1", "标签2"], "reason": "不超过22字中文理由"}]}'
                )
                user_prompt = (
                    f"【已有目录树】:\n{candidate_paths}\n\n"
                    f"【待分类论文列表】:\n{papers_desc}"
                )

                resp = await chat_create(client, task_key='classify', provider=provider, paper_id=chunk_pids[0] if len(chunk_pids) == 1 else None,
                    model=route["modelName"],
                    messages=[
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                    temperature=float(route.get("temperature") or 0.1),
                    response_format={"type": "json_object"},
                )
                parsed = llm_router._extract_json_object(resp.choices[0].message.content or "")

                if mode != "existing_only":
                    for nf in parsed.get("newFolders") or []:
                        parts = _clamp_path_parts(str(nf), max_depth=max_depth)
                        if not parts:
                            continue
                        clean_nf = " / ".join(parts)
                        if clean_nf.lower() not in lower_path_to_id and clean_nf not in proposed_new_folders:
                            proposed_new_folders.append(clean_nf)

                assign_by_pid = {
                    str(a.get("paperId") or ""): a for a in (parsed.get("assignments") or [])
                }
                for pid in chunk_pids:
                    p = papers_by_id[pid]
                    curr_cids = list(p.get("collectionIds") or [])
                    curr_paths = [id_to_path[c] for c in curr_cids if c in id_to_path]
                    curr_tags = [str(t).strip() for t in (p.get("tags") or []) if str(t).strip()]
                    already_organized = _is_paper_organized(curr_cids, valid_col_ids)
                    a = assign_by_pid.get(pid) or {}
                    raw_paths = [str(x) for x in (a.get("folderPaths") or []) if str(x).strip()]

                    s_cids: list[str] = []
                    s_paths: list[str] = []
                    for rp in raw_paths[:3]:
                        parts = _clamp_path_parts(rp, max_depth=max_depth)
                        if not parts:
                            continue
                        norm_p = " / ".join(parts)
                        if norm_p.lower() in lower_path_to_id:
                            cid = lower_path_to_id[norm_p.lower()]
                            if cid not in s_cids:
                                s_cids.append(cid)
                                s_paths.append(id_to_path[cid])
                        elif mode != "existing_only":
                            if norm_p not in s_paths:
                                s_paths.append(norm_p)
                            if norm_p not in proposed_new_folders:
                                proposed_new_folders.append(norm_p)

                    s_tags = (
                        _filter_new_tags(
                            curr_tags,
                            [str(t) for t in (a.get("tags") or [])],
                            limit=4,
                        )
                        if include_tags
                        else []
                    )
                    preview_map[pid] = {
                        "paperId": pid,
                        "title": p["title"],
                        "currentCollectionIds": curr_cids,
                        "currentPaths": curr_paths,
                        "currentTags": curr_tags,
                        "alreadyOrganized": already_organized,
                        "suggestedCollectionIds": s_cids,
                        "suggestedPaths": s_paths,
                        "suggestedTags": s_tags,
                        "reason": str(a.get("reason") or ("AI 语义匹配" if s_paths else "未匹配到合适目录，建议暂留待整理")),
                        "matchedBy": "ai" if s_paths else "none",
                        "suggestedKeyword": _suggest_keyword_for_paper(p["title"], s_tags or curr_tags),
                        "rememberRule": False,
                    }
        except ValueError as exc:
            ai_notice = f"{exc}；本次仅运行了离线关键词规则匹配。"
        except Exception as exc:
            ai_notice = f"模型分类调用失败（{exc}）；已展示本地规则匹配结果。"
    elif need_ai_ids and not use_ai:
        ai_notice = "本次已关闭模型分类，仅使用离线关键词规则。"
    elif not need_ai_ids and skipped_organized_count > 0 and not ai_notice:
        ai_notice = (
            f"已自动跳过 {skipped_organized_count} 篇已整理论文（保留原有目录与标签）；"
            "如需全部重新识别，请取消勾选「跳过已整理」。"
        )

    # Fill any remaining papers not yet populated in preview_map
    items_out: list[dict[str, Any]] = []
    for pid in paper_ids:
        if pid in preview_map:
            items_out.append(preview_map[pid])
        elif pid in papers_by_id:
            p = papers_by_id[pid]
            curr_cids = list(p.get("collectionIds") or [])
            curr_tags = [str(t).strip() for t in (p.get("tags") or []) if str(t).strip()]
            items_out.append(
                {
                    "paperId": pid,
                    "title": p["title"],
                    "currentCollectionIds": curr_cids,
                    "currentPaths": [id_to_path[c] for c in curr_cids if c in id_to_path],
                    "currentTags": curr_tags,
                    "alreadyOrganized": _is_paper_organized(curr_cids, valid_col_ids),
                    "suggestedCollectionIds": [],
                    "suggestedPaths": [],
                    "suggestedTags": [],
                    "reason": "未命中本地规则",
                    "matchedBy": "none",
                    "suggestedKeyword": _suggest_keyword_for_paper(p["title"], curr_tags),
                    "rememberRule": False,
                }
            )

    return {
        "items": items_out,
        "proposedNewFolders": proposed_new_folders,
        "skippedOrganizedCount": skipped_organized_count,
        "aiUsed": ai_used,
        "aiModel": ai_model,
        "aiNotice": ai_notice,
    }


def apply_classification(
    decisions: list[dict[str, Any]],
    *,
    approved_new_folders: list[str] | None = None,
    apply_tags: bool = True,
    preserve_existing_folders: bool = True,
    lock_zotero: bool = True,
) -> dict[str, Any]:
    all_cols = db.list_collections()
    id_to_path, lower_path_to_id = build_collection_path_map(all_cols)
    created_folders = 0

    def resolve_or_create_path(raw_path: str) -> str | None:
        nonlocal created_folders
        parts = _clamp_path_parts(raw_path, max_depth=3)
        if not parts:
            return None
        norm = " / ".join(parts)
        if norm.lower() in lower_path_to_id:
            return lower_path_to_id[norm.lower()]
        # Create if explicitly approved OR not restricted
        created = db.ensure_collection_path(parts)
        all_now = db.list_collections()
        id_map_now, lower_map_now = build_collection_path_map(all_now)
        id_to_path.update(id_map_now)
        lower_path_to_id.update(lower_map_now)
        created_folders += 1
        return created["id"]

    # Ensure approved new folders upfront
    allowed_new_lower = (
        {" / ".join(_clamp_path_parts(p)).lower() for p in approved_new_folders}
        if approved_new_folders is not None
        else None
    )
    if approved_new_folders:
        for fp in approved_new_folders:
            parts = _clamp_path_parts(fp)
            if parts and (" / ".join(parts)).lower() not in lower_path_to_id:
                resolve_or_create_path(fp)

    target_pids = [str(d.get("paperId") or "") for d in decisions if d.get("paperId")]
    undo_snapshots = []
    if target_pids:
        with db.get_conn() as conn:
            undo_snapshots = db._capture_snapshots_in_conn(conn, target_pids)

    applied_count = 0
    created_rules = 0

    for d in decisions:
        pid = str(d.get("paperId") or "").strip()
        if not pid:
            continue
        paper = db.get_paper(pid)
        if not paper:
            continue

        cids: list[str] = [
            c for c in (d.get("collectionIds") or []) if c in id_to_path
        ]
        for path_str in d.get("folderPaths") or []:
            parts = _clamp_path_parts(str(path_str))
            if not parts:
                continue
            norm_lower = " / ".join(parts).lower()
            if norm_lower in lower_path_to_id:
                cid = lower_path_to_id[norm_lower]
            elif allowed_new_lower is None or norm_lower in allowed_new_lower:
                cid = resolve_or_create_path(str(path_str))
            else:
                cid = None
            if cid and cid not in cids:
                cids.append(cid)

        existing_cids = [
            c
            for c in (paper.get("collectionIds") or [])
            if c in id_to_path and c != "col-zotero-root"
        ]
        replace_folders = bool(d.get("replaceFolders"))
        paper_changed = False
        final_cids = cids
        if cids:
            if preserve_existing_folders and existing_cids and not replace_folders:
                final_cids = list(dict.fromkeys(existing_cids + cids))
            db.set_paper_collections(pid, final_cids, lock_zotero=lock_zotero)
            paper_changed = True
        elif replace_folders:
            db.set_paper_collections(pid, [], lock_zotero=lock_zotero)
            paper_changed = True

        new_tags = [str(t).strip() for t in (d.get("tags") or []) if str(t).strip()]
        if apply_tags and new_tags:
            existing_tags = list(paper.get("tags") or [])
            merged_tags = _merge_tags_preserve(existing_tags, new_tags)
            if merged_tags != existing_tags:
                db.update_paper(pid, {"tags": merged_tags})
                paper_changed = True

        if paper_changed:
            applied_count += 1

        if d.get("rememberRule") and final_cids:
            kw = str(d.get("ruleKeyword") or "").strip()
            if kw:
                first_name = id_to_path.get(final_cids[0], kw).split(" / ")[-1]
                db.create_classification_rule(
                    {
                        "name": f"{kw} → {first_name}",
                        "pattern": kw,
                        "matchFields": ["title", "abstract", "tags"],
                        "isRegex": False,
                        "collectionIds": final_cids,
                        "addTags": new_tags[:3] if apply_tags else [],
                        "priority": 50,
                        "enabled": True,
                    }
                )
                created_rules += 1

    return {
        "appliedCount": applied_count,
        "createdFoldersCount": created_folders,
        "createdRulesCount": created_rules,
        "undoSnapshots": undo_snapshots,
        "bootstrap": db.get_bootstrap_data(),
    }


async def auto_classify_single_paper(
    paper_id: str,
    *,
    mode: str = "prefer_existing_or_create",
) -> dict[str, Any]:
    preview = await preview_classification(
        [paper_id],
        mode=mode,
        use_ai=True,
        include_tags=True,
        skip_already_organized=False,
        max_depth=3,
    )
    items = preview.get("items") or []
    if not items:
        return {"classified": False, "notice": preview.get("aiNotice")}
    item = items[0]
    if not item["suggestedCollectionIds"] and not item["suggestedPaths"]:
        return {"classified": False, "notice": preview.get("aiNotice") or item.get("reason")}

    res = apply_classification(
        [
            {
                "paperId": paper_id,
                "collectionIds": item["suggestedCollectionIds"],
                "folderPaths": item["suggestedPaths"],
                "tags": item["suggestedTags"],
            }
        ],
        approved_new_folders=item["suggestedPaths"],
        apply_tags=True,
        lock_zotero=True,
    )
    updated_paper = db.get_paper(paper_id)
    return {
        "classified": True,
        "paper": updated_paper,
        "folderPaths": item["suggestedPaths"],
        "tagsAdded": item["suggestedTags"],
        "reason": item["reason"],
        "matchedBy": item["matchedBy"],
        "createdFoldersCount": res["createdFoldersCount"],
        "notice": preview.get("aiNotice"),
    }
