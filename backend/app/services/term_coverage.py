"""Local paper vocabulary coverage & un-downloaded pack recommendation.

Zero network requests. Strictly local using installed terms, bundled packs, verified cached packs,
and synced lightweight recommendation indexes.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import Counter, defaultdict
from pathlib import Path
from typing import Any

from .. import db, term_store
from ..extensions import catalog, pack_cache
from ..extensions.manifest import TERM_PACK
from .term_matcher import english_forms, match_text

SPACE = re.compile(r"\s+")
WORD = re.compile(r"[a-z0-9_]+")
# Avoid common prose and ambiguous English function words (e.g. related work).
NOISE = {"work", "it", "or", "in", "is", "as", "at", "on", "an", "of", "to", "we", "by"}
_STOP_CANDIDATES = NOISE | {"pdf", "doi", "url", "isbn", "fig", "table", "abstract", "introduction", "references"}

# Simple in-memory cache of compiled external pack metadata keyed by revision/generation tuple
_PACK_SOURCE_CACHE: dict[tuple[Any, ...], tuple[dict[str, list[dict[str, Any]]], dict[str, int]]] = {}


def normal(value: str | None) -> str:
    return SPACE.sub(" ", match_text(value or "")).strip().casefold()


def active(pack: dict[str, Any], scoped_ids: set[str]) -> bool:
    return bool(pack["enabled"]) and (not pack["boundCollectionIds"] or pack["id"] in scoped_ids)


def _concept_key(term: dict[str, Any]) -> str:
    cid = str(term.get("conceptId") or "").strip()
    if cid:
        return cid
    return normal(term.get("termEn"))


def _has_real_zh(term: dict[str, Any]) -> bool:
    if "hasTranslation" in term:
        return bool(term["hasTranslation"])
    zh = str(term.get("termZh") or "").strip()
    en = str(term.get("termEn") or "").strip()
    return bool(zh and zh.casefold() != en.casefold())


def _has_real_def(term: dict[str, Any]) -> bool:
    if "hasDefinition" in term:
        return bool(term["hasDefinition"])
    return bool(str(term.get("briefDef") or "").strip())


def _strip_duplicate_prefix(body: str, title: str, abstract: str) -> str:
    """Avoid double-weighting title/abstract copies that also appear in full_text_clean."""
    cleaned = body
    if title and cleaned.startswith(title):
        cleaned = cleaned[len(title) :].lstrip()
    if abstract and len(abstract) >= 24 and abstract in cleaned:
        cleaned = cleaned.replace(abstract, " ", 1)
    return cleaned


def analyze(
    paper: dict[str, Any],
    terms: list[dict[str, Any]],
    packs: dict[str, list[dict[str, Any]]],
    enabled: set[str],
    installed: dict[str, dict[str, Any]],
    *,
    pack_sizes: dict[str, int] | None = None,
    in_scope_ids: set[str] | None = None,
    official_versions: dict[str, str] | None = None,
    scope_info: dict[str, Any] | None = None,
    revision: int = 1,
) -> dict[str, Any]:
    title = normal(paper.get("title"))
    abstract = normal(paper.get("abstractText"))
    body_raw = normal(paper.get("fullTextClean"))
    body = _strip_duplicate_prefix(body_raw, title, abstract)
    segments = [title, abstract, body]
    text = "\n".join(segments)

    text_scope = "full_text" if body_raw else ("title_abstract_only" if (title or abstract) else "empty")

    surfaces: dict[str, set[str]] = defaultdict(set)
    primary_keys: set[str] = set()
    sources: dict[str, set[str]] = defaultdict(set)
    labels: dict[str, str] = {}
    translations: dict[str, str] = {}
    local: set[str] = set()
    local_bilingual: set[str] = set()
    local_defined: set[str] = set()
    ignored: set[str] = set()
    term_zh_by_key: dict[str, str] = {}

    def register(term: dict[str, Any], pid: str | None = None) -> None:
        key = _concept_key(term)
        if not key:
            return
        en = str(term.get("termEn") or "")
        en_norm = normal(en)
        if term.get("ignored"):
            ignored.add(key)
            if en_norm:
                ignored.add(en_norm)
            return
        is_light_index = bool(term.get("isLightweightIndex"))
        if pid:
            sources[key].add(pid)
        else:
            local.add(key)
            if _has_real_zh(term):
                local_bilingual.add(key)
            if _has_real_def(term) and not is_light_index:
                local_defined.add(key)
        labels.setdefault(key, en or key)
        if _has_real_zh(term) and str(term.get("termZh") or "").strip():
            translations.setdefault(key, str(term["termZh"]).strip())
            term_zh_by_key.setdefault(key, str(term["termZh"]).strip())

        if en_norm and en_norm not in NOISE:
            primary_keys.add(en_norm)
            for i, form in enumerate(english_forms(en)):
                sf = normal(form)
                if 2 <= len(sf) <= 160:
                    surfaces[sf].add(key)
                    if i == 0:
                        primary_keys.add(sf)
        for value in [term.get("termZh"), *(term.get("aliases") or [])]:
            if not value or normal(value) in NOISE:
                continue
            for form in english_forms(str(value)):
                sf = normal(form)
                if 2 <= len(sf) <= 160:
                    surfaces[sf].add(key)

    for term in terms:
        ids = term.get("packIds") or ([term["packId"]] if term.get("packId") else [])
        if not ids or any(pid in enabled or pid not in installed for pid in ids):
            register(term)
    for pid, entries in packs.items():
        for term in entries:
            register(term, pid)

    # Index candidate starts once. Longest non-overlapping match; skip ambiguous aliases.
    by_start: dict[str, list[tuple[str, str, bool]]] = defaultdict(list)
    ambiguous_surfaces: set[str] = set()
    for surface, keys in surfaces.items():
        active_keys = [k for k in keys if k not in ignored]
        if not active_keys:
            continue
        is_ambiguous = len(active_keys) > 1 and surface not in active_keys and surface not in primary_keys
        if is_ambiguous:
            ambiguous_surfaces.add(surface)
            first = WORD.match(surface)
            by_start[first.group() if first else surface[0]].append((surface, "", True))
            continue
        chosen = surface if surface in active_keys else sorted(active_keys)[0]
        first = WORD.match(surface)
        by_start[first.group() if first else surface[0]].append((surface, chosen, False))
    for choices in by_start.values():
        choices.sort(key=lambda x: (-len(x[0]), 1 if x[2] else 0))

    counts: Counter[str] = Counter()
    weights: Counter[str] = Counter()
    ambiguous_hits = 0
    end = 0
    title_end = len(title)
    abs_end = title_end + 1 + len(abstract)

    for match in re.finditer(r"[a-z0-9_]+|[^\sa-z0-9_]", text):
        i = match.start()
        if i < end:
            continue
        for surface, key, is_amb in by_start.get(match.group(), ()):
            j = i + len(surface)
            if not text.startswith(surface, i):
                continue
            if WORD.match(surface[-1]) and WORD.match(text, j):
                continue
            if is_amb:
                ambiguous_hits += 1
                end = j
                break
            counts[key] += 1
            pos_weight = 4 if i < title_end else (2 if i < abs_end else 1)
            weights[key] = min(10, weights[key] + pos_weight)
            end = j
            break

    confirmed = set(counts.keys())
    in_local = confirmed & local
    missing = confirmed - local
    bilingual_count = len(in_local & local_bilingual)
    defined_count = len(in_local & local_defined)

    # Group uncovered concepts by candidate pack
    groups: dict[str, list[str]] = defaultdict(list)
    for key in sorted(missing, key=lambda k: (-weights[k], k)):
        for pid in sorted(sources[key] - enabled):
            groups[pid].append(key)

    size_map = pack_sizes or {}
    scoped = in_scope_ids if in_scope_ids is not None else set()
    off_vers = official_versions or {}

    # Deterministic greedy ordering maximizing remaining uncovered weight sum
    remaining = set(missing)
    pool = set(groups.keys())
    ordered_rows: list[dict[str, Any]] = []
    covered_by_prev: set[str] = set()

    while pool:
        best_pid = None
        best_rank = None
        for pid in pool:
            keys = groups[pid]
            rem_keys = [k for k in keys if k in remaining]
            rem_weight = sum(min(weights[k], 10) for k in rem_keys)
            gain = len(keys)
            add_cnt = len(rem_keys)
            sz = size_map.get(pid, 0)
            # Maximize rem_weight, then gain, then minimize sizeBytes, then stable pack ID
            rank = (-rem_weight, -gain, sz, pid)
            if best_rank is None or rank < best_rank:
                best_rank = rank
                best_pid = pid
        if best_pid is None:
            break
        pool.remove(best_pid)
        keys = groups[best_pid]
        unique = [k for k in keys if k not in covered_by_prev]
        inst_pack = installed.get(best_pid)
        if inst_pack:
            if not inst_pack["enabled"]:
                action = "enable"
            elif inst_pack["boundCollectionIds"] and best_pid not in scoped:
                action = "adjust_scope"
            elif off_vers.get(best_pid) and off_vers[best_pid] != inst_pack.get("version"):
                action = "update"
            else:
                action = "install"
        else:
            action = "install"

        ordered_rows.append({
            "id": best_pid,
            "gain": len(keys),
            "additional": len(unique),
            "score": sum(min(weights[k], 10) for k in keys),
            "installed": bool(inst_pack),
            "enabled": bool(inst_pack and inst_pack["enabled"]),
            "action": action,
            "sizeBytes": size_map.get(best_pid, 0),
            "examples": [labels[k] for k in (unique or keys)[:6]],
            "conceptKeys": keys,
            "alternatives": [],
        })
        covered_by_prev.update(keys)
        remaining -= set(keys)

    # Mark 100%-overlapping packs as alternatives to earlier pack with same concept set
    seen_sets: dict[frozenset[str], dict[str, Any]] = {}
    for row in ordered_rows:
        fset = frozenset(row.pop("conceptKeys"))
        lead = seen_sets.get(fset)
        if lead is not None:
            lead["alternatives"].append(row["id"])
            row["duplicateOf"] = lead["id"]
        else:
            seen_sets[fset] = row

    details = [
        {
            "id": key,
            "name": labels[key],
            "translation": translations.get(key, ""),
            "hits": counts[key],
            "covered": key in in_local,
            "hasTranslation": key in local_bilingual if key in in_local else bool(translations.get(key)),
            "hasDefinition": key in local_defined if key in in_local else False,
        }
        for key in sorted(counts, key=lambda k: (k in in_local, -counts[k], k))
    ]

    # Candidate unknown phrases (never counted in R denominator)
    unknown: Counter[str] = Counter()
    orig_case: dict[str, str] = {}
    for m in re.finditer(
        r"\b(?:[A-Z]{2,8}s?|[A-Z][a-z]+(?:[ -][A-Z][a-z]+){1,3}|"
        r"[a-z]{3,}(?:[ -][a-z]{3,})? (?:laws|algorithms?|networks?|models?|methods?|systems?|equations?|theorems?))\b",
        "\n".join(paper.get(k) or "" for k in ("title", "abstractText", "fullTextClean")),
    ):
        phrase = normal(m[0])
        if phrase not in surfaces and phrase not in _STOP_CANDIDATES:
            unknown[phrase] += 1
            orig_case.setdefault(phrase, m[0])

    candidate_names = [name for name, _ in unknown.most_common(20)]
    candidate_details = [
        {"phrase": orig_case.get(name, name), "normalized": name, "hits": cnt, "reason": "unlisted_phrase"}
        for name, cnt in unknown.most_common(20)
    ]

    return {
        "candidates": candidate_names,
        "candidateDetails": candidate_details,
        "total": len(confirmed),
        "covered": len(in_local),
        "bilingual": bilingual_count,
        "defined": defined_count,
        "missing": len(missing),
        "ambiguousCount": ambiguous_hits,
        "fullText": bool(body_raw),
        "details": details,
        "scanned": len(packs),
        "recommendations": ordered_rows,
        "scope": scope_info or {"textScope": text_scope, "indexStatus": "local", "indexCount": 0, "generation": ""},
        "revision": revision,
    }


def _load_external_sources(official: dict[str, Any]) -> tuple[dict[str, list[dict[str, Any]]], dict[str, int]]:
    generation = official.get("generation") or ""
    idx_digests = tuple(sorted(pack_cache.cached_index_digests()))
    pack_digests = tuple(sorted(pack_cache.cached_digests()))
    cache_key = (generation, idx_digests, pack_digests, len(official.get("packs") or []))
    cached = _PACK_SOURCE_CACHE.get(cache_key)
    if cached is not None:
        return cached

    packs: dict[str, list[dict[str, Any]]] = {
        p["id"]: catalog.bundled_pack(p["id"])["terms"] for p in catalog.BUNDLED["packs"]
    }
    pack_sizes: dict[str, int] = {}

    folder = Path(__file__).resolve().parents[1] / "extensions" / "trial"
    if not folder.is_dir():
        folder = Path(__file__).resolve().parents[3] / "frontend/src/components/marketplace/trial"
    files = {p.stem: p for p in folder.glob("*.json")} if folder.is_dir() else {}

    # Verified lightweight indexes (zero network!)
    idx_packs = catalog.load_verified_index_packs(official)
    for pid, entries in idx_packs.items():
        packs[pid] = entries

    # Verified full cached packs override lightweight indexes for the same pack ID
    for item in official.get("packs") or []:
        if item.get("sizeBytes"):
            pack_sizes[item["id"]] = int(item["sizeBytes"])
        data = pack_cache.read(item["sha256"])
        if data is None and item["id"] in files:
            data = files[item["id"]].read_bytes()
        if not data or hashlib.sha256(data).hexdigest() != item["sha256"]:
            continue
        try:
            catalog.verify_signature(data, item["signature"])
            pack = TERM_PACK.validate(json.loads(data), trusted=True)
            if pack["id"] == item["id"]:
                packs[pack["id"]] = pack["terms"]
        except (ValueError, TypeError):
            continue

    signed_ids = {p["id"] for p in official.get("packs") or []}
    for pid, path in files.items():
        if not official.get("configured") or (pid.endswith("-extra") and pid not in signed_ids):
            try:
                packs[pid] = json.loads(path.read_bytes())["terms"]
            except Exception:
                continue

    if len(_PACK_SOURCE_CACHE) > 4:
        _PACK_SOURCE_CACHE.clear()
    _PACK_SOURCE_CACHE[cache_key] = (packs, pack_sizes)
    return packs, pack_sizes


def report(
    paper_id: str,
    official: dict[str, Any],
    *,
    details_offset: int = 0,
    details_limit: int | None = None,
) -> dict[str, Any] | None:
    with db.get_conn() as conn:
        row = conn.execute(
            "SELECT title, abstract_text, full_text_clean, collection_id FROM papers WHERE id=?",
            (paper_id,),
        ).fetchone()
        if not row:
            return None
        paper = dict(title=row["title"], abstractText=row["abstract_text"], fullTextClean=row["full_text_clean"])
        cids = {r[0] for r in conn.execute("SELECT collection_id FROM paper_collections WHERE paper_id=?", (paper_id,))}
        if not cids and row["collection_id"]:
            cids = {row["collection_id"]}
        cat_state = term_store.get_catalog_state_in_conn(conn)

    installed = {p["id"]: p for p in db.list_term_packs()}
    with db.get_conn() as conn:
        in_scope = {
            pid
            for pid, p in installed.items()
            if p["boundCollectionIds"]
            and cids.intersection(db._expand_collection_ids_in_conn(conn, p["boundCollectionIds"]))
        }
    enabled = {pid for pid, p in installed.items() if active(p, in_scope)}
    # Single scoped query to avoid scanning full terms table twice
    with db.get_conn() as conn:
        trows = conn.execute(
            "SELECT id, term_en, term_zh, aliases_json, domain, entry_json, pack_id, user_edited, brief_def, ignored "
            "FROM terms"
        ).fetchall()
        tpack_map, _ = db._load_term_relations_in_conn(conn, [r["id"] for r in trows])
    terms: list[dict[str, Any]] = []
    for r in trows:
        tid = r["id"]
        try:
            aliases = json.loads(r["aliases_json"] or "[]")
        except Exception:
            aliases = []
        try:
            ej = json.loads(r["entry_json"] or "{}")
        except Exception:
            ej = {}
        entry_dict: dict[str, Any] = {
            "id": tid,
            "termEn": r["term_en"],
            "termZh": r["term_zh"],
            "aliases": aliases if isinstance(aliases, list) else [],
            "domain": r["domain"],
            "matching": ej.get("matching") if isinstance(ej.get("matching"), dict) else {},
            "packId": r["pack_id"],
            "packIds": tpack_map.get(tid) or ([r["pack_id"]] if r["pack_id"] else []),
            "userEdited": bool(r["user_edited"]),
            "briefDef": r["brief_def"],
            "ignored": bool(r["ignored"]),
        }
        if isinstance(ej.get("conceptId"), str):
            entry_dict["conceptId"] = ej["conceptId"]
        if "hasTranslation" in ej:
            entry_dict["hasTranslation"] = bool(ej["hasTranslation"])
        if "hasDefinition" in ej:
            entry_dict["hasDefinition"] = bool(ej["hasDefinition"])
        terms.append(entry_dict)

    ext_packs, pack_sizes = _load_external_sources(official)
    packs: dict[str, list[dict[str, Any]]] = dict(ext_packs)
    for term in terms:
        for pid in term.get("packIds") or ([term["packId"]] if term.get("packId") else []):
            if pid in installed and pid not in enabled:
                packs.setdefault(pid, []).append(term)

    idx_status = official.get("indexStatus") or {}
    text_scope = "full_text" if (paper.get("fullTextClean") or "").strip() else (
        "title_abstract_only" if ((paper.get("title") or "").strip() or (paper.get("abstractText") or "").strip()) else "empty"
    )
    scope_info = {
        "textScope": text_scope,
        "indexStatus": idx_status.get("status", "unsynced"),
        "syncedIndexes": idx_status.get("syncedIndexes", 0),
        "totalIndexes": idx_status.get("totalIndexes", 0),
        "generation": official.get("generation", ""),
        "readablePacks": len(packs),
    }
    off_vers = {p["id"]: p.get("version", "") for p in official.get("packs") or []}

    result = analyze(
        paper,
        terms,
        packs,
        enabled,
        installed,
        pack_sizes=pack_sizes,
        in_scope_ids=in_scope,
        official_versions=off_vers,
        scope_info=scope_info,
        revision=cat_state["termsRevision"],
    )
    if details_limit is not None and details_limit > 0:
        all_details = result["details"]
        result["detailsTotal"] = len(all_details)
        sliced = all_details[details_offset : details_offset + details_limit]
        result["details"] = sliced
        result["detailsNextOffset"] = details_offset + details_limit if details_offset + details_limit < len(all_details) else None
    return result
