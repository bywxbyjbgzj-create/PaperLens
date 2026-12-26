from __future__ import annotations

from .llm_call import chat_create
import csv
import io
import json
import re
from pathlib import Path
from typing import Any

import pymupdf as fitz

from . import llm_router

# ---------- Curated Domain Matrix Presets ----------

MATRIX_PRESETS: list[dict[str, Any]] = [
    {
        "id": "general",
        "name": "通用论文对比",
        "description": "适用于跨方向快速横向梳理核心问题、方法、数据与局限",
        "columns": [
            {
                "id": "col-problem",
                "key": "problem",
                "label": "核心研究问题",
                "prompt": "本文要解决的核心痛点、研究动机或关键局限是什么",
            },
            {
                "id": "col-method",
                "key": "method",
                "label": "核心方法 / 机制",
                "prompt": "作者提出了什么关键方法、模型架构或理论贡献",
            },
            {
                "id": "col-datasets",
                "key": "datasets",
                "label": "数据集 / 实验对象",
                "prompt": "使用了哪些公开数据集、测试基准或样本对象",
            },
            {
                "id": "col-metrics",
                "key": "key_results",
                "label": "关键实验指标",
                "prompt": "最核心的量化指标结果（如 PSNR/SSIM/Accuracy/p 值/提升幅度）",
            },
            {
                "id": "col-limitations",
                "key": "limitations",
                "label": "局限与边界条件",
                "prompt": "作者明确指出的局限性、失效场景或假设条件",
            },
        ],
    },
    {
        "id": "cv_restoration",
        "name": "CV / 图像复原",
        "description": "面向超分、去噪、去模糊、去雨等计算机视觉方向",
        "columns": [
            {
                "id": "col-task",
                "key": "task",
                "label": "退化任务 / 场景",
                "prompt": "覆盖哪些图像/视频复原任务（去模糊/去噪/去雨/低光照等）",
            },
            {
                "id": "col-arch",
                "key": "architecture",
                "label": "骨干网络 / 核心模块",
                "prompt": "核心模块设计（如自注意力、SSM/Mamba、CNN、多尺度设计）",
            },
            {
                "id": "col-datasets",
                "key": "datasets",
                "label": "训练与测试基准",
                "prompt": "使用的数据集如 DIV2K / SIDD / GoPro / Rain100 / CBSD 等",
            },
            {
                "id": "col-metrics",
                "key": "metrics",
                "label": "核心指标 (PSNR/SSIM)",
                "prompt": "代表性的定量对比数据（PSNR dB、SSIM、LPIPS 等数值与对比提升）",
            },
            {
                "id": "col-cost",
                "key": "complexity",
                "label": "计算复杂度 / 开销",
                "prompt": "参数量 (Params)、FLOPs、推理耗时或显存效率说明",
            },
        ],
    },
    {
        "id": "llm_method",
        "name": "大模型 / 算法系统",
        "description": "面向 LLM 架构、推理加速、对齐微调与系统优化",
        "columns": [
            {
                "id": "col-bottleneck",
                "key": "problem",
                "label": "核心瓶颈",
                "prompt": "解决的训练/推理/上下文长度/显存带宽或对齐瓶颈",
            },
            {
                "id": "col-algo",
                "key": "algorithm",
                "label": "关键算法 / 核优化",
                "prompt": "提出的算法细节、算子设计或训练目标",
            },
            {
                "id": "col-bench",
                "key": "datasets",
                "label": "评测基准 / 基座模型",
                "prompt": "评测任务集与所用基座模型（如 Llama/Qwen/MMLU/GSM8K 等）",
            },
            {
                "id": "col-gains",
                "key": "key_gains",
                "label": "速度 / 精度收益",
                "prompt": "加速比、显存降幅、吞吐或评测得分的具体数值",
            },
            {
                "id": "col-assumptions",
                "key": "limitations",
                "label": "适用条件与局限",
                "prompt": "依赖硬件条件、近似误差边界或明确提到的局限性",
            },
        ],
    },
    {
        "id": "bio_med",
        "name": "生物医学 / 生信",
        "description": "面向基因组学、结构生物、临床研究与实验医学",
        "columns": [
            {
                "id": "col-hypothesis",
                "key": "hypothesis",
                "label": "科学问题 / 研究假设",
                "prompt": "研究的生物学机制、疾病靶点或核心科学假设",
            },
            {
                "id": "col-assay",
                "key": "assay",
                "label": "实验体系 / 测序队列",
                "prompt": "模式生物、细胞系、队列规模、湿实验或生信测序方法",
            },
            {
                "id": "col-findings",
                "key": "key_findings",
                "label": "核心发现与统计显著性",
                "prompt": "主要表型变化、效应量、p 值或 AUC/精度等验证指标",
            },
            {
                "id": "col-validation",
                "key": "validation",
                "label": "验证方式 / 对照组",
                "prompt": "体内外验证方式、独立队列或阴性/阳性对照设置",
            },
            {
                "id": "col-limits",
                "key": "limitations",
                "label": "局限与转化限制",
                "prompt": "样本量、种族偏差、脱靶风险或临床转化局限",
            },
        ],
    },
]


def get_preset(preset_id: str) -> dict[str, Any]:
    for p in MATRIX_PRESETS:
        if p["id"] == preset_id:
            return p
    return MATRIX_PRESETS[0]


# ---------- Read-Only Per-Page PDF Extraction & Grounded Quote Verification ----------

_REF_HEADING_RE = re.compile(
    r"(?im)^\s*(?:\d+\.?\s*)?(references|bibliography|参考文献)\s*$"
)
_LIGATURE_MAP = str.maketrans({"ﬁ": "fi", "ﬂ": "fl", "ﬀ": "ff", "ﬃ": "ffi", "ﬄ": "ffl"})


_LINE_NUM_ONLY_RE = re.compile(r"^\s*\d{1,4}\s*$")
_LEADING_LINE_NUM_RE = re.compile(r"^\s*(\d{1,4})\s+(?=[A-Za-z\(\[\u4e00-\u9fff])")


def _strip_margin_line_numbers(raw: str) -> str:
    lines = (raw or "").splitlines()
    if not lines:
        return ""
    marked = sum(
        1 for ln in lines if _LINE_NUM_ONLY_RE.match(ln) or _LEADING_LINE_NUM_RE.match(ln)
    )
    if marked < 6:
        return raw
    cleaned: list[str] = []
    for ln in lines:
        if _LINE_NUM_ONLY_RE.match(ln):
            continue
        ln = _LEADING_LINE_NUM_RE.sub("", ln, count=1)
        cleaned.append(ln)
    return "\n".join(cleaned)


def _normalize_page_text(raw: str) -> str:
    txt = _strip_margin_line_numbers(raw or "").translate(_LIGATURE_MAP)
    txt = re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ufffd]+", " ", txt)
    txt = re.sub(r"([A-Za-z])-\s*\n\s*([a-z])", r"\1\2", txt)
    txt = re.sub(r"(\d)\s*×\s*(\d)", r"\1×\2", txt)
    txt = re.sub(r"\s+", " ", txt).strip()
    return txt


def _trim_unbalanced_inline_math(text: str) -> str:
    s = text or ""
    in_display = False
    display_open = -1
    in_inline = False
    inline_open = -1
    i = 0
    n = len(s)
    while i < n:
        if s[i] == "\\" and i + 1 < n:
            i += 2
            continue
        if s[i : i + 2] == "$$":
            if in_display:
                in_display = False
                display_open = -1
            elif not in_inline:
                in_display = True
                display_open = i
            i += 2
            continue
        if s[i] == "$":
            if not in_display:
                if in_inline:
                    in_inline = False
                    inline_open = -1
                else:
                    in_inline = True
                    inline_open = i
        i += 1
    if in_display and display_open >= 0:
        return s[:display_open]
    if in_inline and inline_open >= 0:
        return s[:inline_open]
    return s


def _truncate_clean(text: str, limit: int = 180) -> str:
    s = re.sub(r"\s+", " ", (text or "")).strip()
    if len(s) <= limit:
        return _trim_unbalanced_inline_math(s).strip()
    head = s[:limit]
    min_sent = int(limit * 0.55)
    for sep in ("。", "；", "！", "？", ". "):
        idx = head.rfind(sep)
        if idx >= min_sent:
            cut = idx + 1
            safe = _trim_unbalanced_inline_math(head[:cut]).rstrip(" ,;:-—")
            return (safe or head[:cut].rstrip(" ,;:-—")) + "…"
    min_clause = int(limit * 0.6)
    for sep in ("，", ", ", "; ", " "):
        idx = head.rfind(sep)
        if idx >= min_clause:
            safe = _trim_unbalanced_inline_math(head[:idx]).rstrip(" ,;:-—")
            return (safe or head[:idx].rstrip(" ,;:-—")) + "…"
    safe = _trim_unbalanced_inline_math(head).rstrip(" ,;:-—")
    return (safe or head.rstrip(" ,;:-—")) + "…"


_CANONICAL_DATASET_NAMES: dict[str, str] = {
    "ixi": "IXI",
    "aapm": "AAPM",
    "brats": "BraTS",
    "brats2020": "BraTS2020",
    "brats2021": "BraTS2021",
    "acdc": "ACDC",
    "fastmri": "fastMRI",
    "sidd": "SIDD",
    "dnd": "DND",
    "gopro": "GoPro",
    "hide": "HIDE",
    "realblur": "RealBlur",
    "dpdd": "DPDD",
    "div2k": "DIV2K",
    "flickr2k": "Flickr2K",
    "set5": "Set5",
    "set14": "Set14",
    "bsd100": "BSD100",
    "urban100": "Urban100",
    "manga109": "Manga109",
    "imagenet": "ImageNet",
    "imagenet-1k": "ImageNet-1K",
    "coco": "COCO",
    "ade20k": "ADE20K",
    "cifar-10": "CIFAR-10",
    "cifar-100": "CIFAR-100",
    "svhn": "SVHN",
    "cityscapes": "Cityscapes",
    "rain100h": "Rain100H",
    "rain100l": "Rain100L",
    "test100": "Test100",
    "test1200": "Test1200",
    "sots": "SOTS",
    "lolv1": "LOLv1",
    "lolv2": "LOLv2",
}


def _norm_for_match(txt: str) -> str:
    cleaned = _normalize_page_text(txt).lower()
    return re.sub(r"[^a-z0-9\u4e00-\u9fff]+", " ", cleaned).strip()


def read_pdf_pages_text(
    paper: dict[str, Any], pdf_path: Path | None
) -> list[tuple[int, str]]:
    pages: list[tuple[int, str]] = []
    if pdf_path and pdf_path.is_file():
        with fitz.open(str(pdf_path)) as doc:
            for idx in range(len(doc)):
                raw = doc[idx].get_text("text") or ""
                pages.append((idx + 1, _normalize_page_text(raw)))
        if pages:
            return pages

    # Fallback for demo / metadata-only Zotero papers
    demo_pages = paper.get("demoPages") or []
    if demo_pages:
        for dp in demo_pages:
            pnum = int(dp.get("pageNum") or 1)
            parts: list[str] = []
            for blk in list(dp.get("leftCol") or []) + list(dp.get("rightCol") or []):
                parts.append(str(blk.get("heading") or ""))
                parts.extend(str(p) for p in (blk.get("paragraphs") or []))
            pages.append((pnum, _normalize_page_text(" ".join(parts))))
        if pages:
            return pages

    fallback_blob = _normalize_page_text(
        f"{paper.get('title', '')}. {paper.get('abstractText', '')}. {paper.get('fullTextClean', '')}"
    )
    return [(1, fallback_blob)] if fallback_blob else []


def verify_quote_in_pages(
    quote: str,
    claimed_page: int | None,
    pages: list[tuple[int, str]],
) -> tuple[int | None, bool]:
    """Verify verbatim quote against real PDF pages; snaps page_num to true match page."""
    if not pages:
        return None, False
    norm_q = _norm_for_match(quote)
    if len(norm_q) < 6:
        clamped = (
            max(1, min(len(pages), int(claimed_page)))
            if claimed_page is not None
            else None
        )
        return clamped, False

    page_norms = [(pnum, _norm_for_match(txt)) for pnum, txt in pages]
    # Check claimed page first so duplicate quotes stay on claimed page if valid
    if claimed_page is not None:
        page_norms.sort(key=lambda item: 0 if item[0] == claimed_page else item[0])

    # Pass 1: exact substring match (after normalization)
    if len(norm_q) >= 12:
        for pnum, pnorm in page_norms:
            if norm_q in pnorm:
                return pnum, True

    # Pass 2: 5-word sliding window or 12-char CJK slice
    words = norm_q.split()
    if len(words) >= 5:
        for start in range(0, min(len(words) - 4, 8)):
            phrase = " ".join(words[start : start + 5])
            if len(phrase) >= 14:
                for pnum, pnorm in page_norms:
                    if phrase in pnorm:
                        return pnum, True

    cjk_only = "".join(re.findall(r"[\u4e00-\u9fff]+", norm_q))
    if len(cjk_only) >= 10:
        for pnum, pnorm in page_norms:
            p_cjk = "".join(re.findall(r"[\u4e00-\u9fff]+", pnorm))
            if cjk_only[:12] in p_cjk:
                return pnum, True

    # Pass 3: high token overlap (>= 72% with at least 4 content tokens matched)
    content_tokens = [w for w in words if len(w) >= 3]
    if len(content_tokens) >= 4:
        tok_set = set(content_tokens)
        best_page = None
        best_ratio = 0.0
        for pnum, pnorm in page_norms:
            pwords = set(pnorm.split())
            overlap = len(tok_set & pwords) / len(tok_set)
            if overlap > best_ratio:
                best_ratio = overlap
                best_page = pnum
        if best_ratio >= 0.72 and best_page is not None:
            return best_page, True

    clamped = (
        max(1, min(len(pages), int(claimed_page)))
        if claimed_page is not None
        else None
    )
    return clamped, False


# ---------- Deterministic Zero-AI Offline Extractor ----------

_DATASET_RE = re.compile(
    r"\b(?:DIV2K|SIDD|GoPro|HIDE|RealBlur|Rain100[HL]?|Test100|Test1200|CBSD68|Kodak|McMaster|Urban100|Manga109|ImageNet|COCO|CIFAR-?(?:10|100)|MMLU|GSM8K|HumanEval|MATH|BLEU|WMT|benchmark(?:s)?|dataset(?:s)?)\b|(?:数据集|基准)",
    re.IGNORECASE,
)
_BIO_ASSAY_RE = re.compile(
    r"\b(?:GEO|TCGA|UK\s*Biobank|MIMIC-?IV|RNA-?seq|scRNA-?seq|ChIP-?seq|ATAC-?seq|CRISPR|patient(?:s)?|cohort(?:s)?|cell\s+line(?:s)?|zebrafish|mouse|mice|clinical\s+trial(?:s)?|biopsy)\b|(?:细胞系|模式生物|临床队列|测序|伦理审批)",
    re.IGNORECASE,
)
_METRIC_RE = re.compile(
    r"(?:\b\d+(?:\.\d+)?\s*(?:dB|%|×|x|FPS|ms|GFLOPs|TFLOPs|M\s*params|B\s*params)\b|\b(?:PSNR|SSIM|LPIPS|FID|mAP|F1|AUC|BLEU|ROUGE|accuracy|perplexity)\b|p\s*[<≤]\s*0\.\d+|实验结果|提升)",
    re.IGNORECASE,
)
_COST_RE = re.compile(
    r"\b(?:FLOPs|MACs|GFLOPs|Params|parameters|latency|throughput|runtime|inference\s+time|memory|VRAM|FPS|ms)\b|(?:参数量|计算量|显存|耗时)",
    re.IGNORECASE,
)
_LIMIT_RE = re.compile(
    r"\b(?:limitation(?:s)?|drawback(?:s)?|shortcoming(?:s)?|future\s+work|failure\s+case(?:s)?|challenge(?:s)?|assume(?:s)?)\b|(?:局限|不足|未来工作)",
    re.IGNORECASE,
)
_METHOD_RE = re.compile(
    r"\b(?:we\s+propose|we\s+introduce|we\s+design|our\s+framework|consists?\s+of|architecture|transformer|attention|diffusion|mamba)\b|(?:提出|核心方法|架构|模块)",
    re.IGNORECASE,
)
_PROBLEM_RE = re.compile(
    r"\b(?:however|although|suffer(?:s)?\s+from|bottleneck|challenging|existing\s+methods?|to\s+address\s+this|conventional)\b|(?:痛点|瓶颈|解决)",
    re.IGNORECASE,
)


def _split_body_sentences(pages: list[tuple[int, str]]) -> list[tuple[int, str]]:
    out: list[tuple[int, str]] = []
    total_pages = len(pages)
    for pnum, txt in pages:
        body = txt
        if total_pages >= 3 and pnum >= int(total_pages * 0.45):
            m = _REF_HEADING_RE.search(body)
            if m:
                body = body[: m.start()]
                if m.start() < 120:
                    break
        for s in re.split(r"(?<=[.!?。；;])\s+", body):
            clean = s.strip()
            if 22 <= len(clean) <= 360:
                out.append((pnum, clean))
    return out


def _pick_best_page_for_summary_text(text: str, pages: list[tuple[int, str]]) -> int:
    if not pages:
        return 1
    words = {w for w in _norm_for_match(text).split() if len(w) >= 4}
    if not words:
        return 1
    best_p = 1
    best_hits = -1
    for pnum, ptxt in pages:
        pwords = set(_norm_for_match(ptxt).split())
        hits = len(words & pwords)
        if hits > best_hits:
            best_hits = hits
            best_p = pnum
    return best_p


_KNOWN_DATASET_TOKEN_RE = re.compile(
    r"\b(?:DIV2K|SIDD|GoPro|HIDE|RealBlur|Rain100[HL]?|Test100|Test1200|CBSD68|Kodak|McMaster|Urban100|Manga109|ImageNet|COCO|CIFAR-?(?:10|100)|MMLU|GSM8K|HumanEval|MATH|WMT\d*|PolarStar\s*m\d+|AAPM|IXI|fastMRI|BraTS|Cityscapes|ADE20K|KITTI|nuScenes|Set5|Set14|BSD100|Flickr2K|LOL(?:-v[12])?|SOTS|RESIDE|CelebA(?:-HQ)?|FFHQ|LAION|WikiText|C4|The Pile|TCGA|MIMIC-?IV|UK\s*Biobank)\b",
    re.IGNORECASE,
)
_LIMIT_EXCLUDE_FOR_PROBLEM_RE = re.compile(
    r"\b(?:our\s+study\s+has\s+limitation|limitation(?:s)?|future\s+work|drawback(?:s)?|shortcoming(?:s)?)\b|局限|不足|未来工作",
    re.IGNORECASE,
)


def _is_real_summary_text(txt: str | None) -> bool:
    s = (txt or "").strip()
    if len(s) < 16:
        return False
    placeholders = (
        "尚未生成",
        "点击右上角",
        "未生成",
        "Zotero 已同步",
        "暂无",
        "等待模型",
        "纯前端离线直读",
        "待按需建立",
    )
    return not any(ph in s for ph in placeholders)


def _resolve_summary_field(key: str, label: str, prompt: str) -> str | None:
    primary = f"{key} {label}".lower()
    for text, allow_bare_hypothesis in ((primary, True), (prompt.lower(), False)):
        if any(k in text for k in ("limit", "shortcoming", "assumption", "drawback", "局限", "边界", "限制", "不足")):
            return "limitations"
        if any(
            k in text
            for k in (
                "dataset",
                "bench",
                "corpus",
                "assay",
                "cohort",
                "cost",
                "complex",
                "param",
                "flop",
                "数据",
                "基准",
                "复杂度",
                "开销",
                "样本",
                "测序",
                "参数量",
            )
        ):
            return None
        if any(k in text for k in ("method", "arch", "algo", "mechanism", "方法", "架构", "模块", "机制", "算法")):
            return "method"
        if any(k in text for k in ("result", "gain", "finding", "metric", "psnr", "ssim", "结论", "收益", "指标", "发现")):
            return "results"
        prob_keys = ["problem", "pain", "bottleneck", "问题", "痛点", "瓶颈", "研究假设", "科学假设"]
        if allow_bare_hypothesis:
            prob_keys.extend(["hypothesis", "假设"])
        if any(k in text for k in prob_keys):
            return "problem"
    return None


def _resolve_offline_regex(key: str, label: str, prompt: str) -> tuple[re.Pattern[str] | None, bool, bool]:
    """Return (regex, is_problem_col, is_dataset_col)."""
    primary = f"{key} {label}".lower()
    secondary = prompt.lower()
    for text in (primary, secondary):
        if any(k in text for k in ("limit", "drawback", "shortcoming", "assumption", "局限", "不足", "边界", "限制")):
            return _LIMIT_RE, False, False
        if any(k in text for k in ("dataset", "bench", "corpus", "数据", "基准")):
            return _DATASET_RE, False, True
        if any(k in text for k in ("assay", "cohort", "样本", "测序", "细胞", "伦理")):
            return _BIO_ASSAY_RE, False, False
        if any(k in text for k in ("cost", "complex", "param", "flop", "latency", "效率", "开销", "参数", "显存")):
            return _COST_RE, False, False
        if any(k in text for k in ("metric", "psnr", "ssim", "score", "result", "gain", "finding", "指标", "定量", "显著", "收益", "发现")):
            return _METRIC_RE, False, False
        if any(k in text for k in ("method", "arch", "algo", "mechanism", "方法", "架构", "算法", "模块")):
            return _METHOD_RE, False, False
        if any(k in text for k in ("problem", "bottleneck", "task", "hypothesis", "问题", "瓶颈", "任务", "研究假设", "科学假设")):
            return _PROBLEM_RE, True, False
    return None, False, False


def extract_paper_cells_offline(
    paper: dict[str, Any],
    columns: list[dict[str, Any]],
    pdf_path: Path | None,
) -> list[dict[str, Any]]:
    pages = read_pdf_pages_text(paper, pdf_path)
    sentences = _split_body_sentences(pages)
    summary = paper.get("summary") or {}
    out: list[dict[str, Any]] = []

    for col in columns:
        cid = str(col.get("id") or "")
        key = str(col.get("key") or "").lower()
        label = str(col.get("label") or "")
        prompt = str(col.get("prompt") or "")

        matched_val = "—"
        matched_page: int | None = None
        matched_quote = ""

        # Check non-placeholder structured summary first for core problem/method/results/limitations
        summary_field = _resolve_summary_field(key, label, prompt)

        if summary_field and _is_real_summary_text(summary.get(summary_field)):
            sval = str(summary[summary_field]).strip()
            p_guess = _pick_best_page_for_summary_text(sval, pages)
            # Find closest verbatim sentence on that page or any page
            s_tokens = {w for w in _norm_for_match(sval).split() if len(w) >= 4}
            best_sent = ""
            best_sent_page = p_guess
            best_score = 0
            for sp, st in sentences:
                score = len(s_tokens & set(_norm_for_match(st).split()))
                if score > best_score:
                    best_score = score
                    best_sent = st
                    best_sent_page = sp
            matched_val = _truncate_clean(sval, 180)
            matched_page = best_sent_page if best_sent else p_guess
            matched_quote = _truncate_clean(
                best_sent if best_sent else (pages[min(len(pages) - 1, max(0, p_guess - 1))][1] if pages else ""),
                240,
            )
        else:
            # Rule-based sentence scan (strict zero AI)
            regex, is_problem_col, is_dataset_col = _resolve_offline_regex(key, label, prompt)

            cands: list[tuple[int, str, int]] = []
            if regex is not None:
                for sp, st in sentences:
                    if is_problem_col and _LIMIT_EXCLUDE_FOR_PROBLEM_RE.search(st):
                        continue
                    hits = regex.findall(st)
                    if hits:
                        score = len(hits) * 3 + (1 if st.lower().startswith(("we ", "in ", "our ")) else 0)
                        cands.append((sp, st, score))
            else:
                # Custom column: match meaningful query tokens against sentence text
                q_tokens = [
                    tok
                    for tok in re.findall(r"[a-zA-Z0-9\u4e00-\u9fff]{2,}", f"{label} {prompt}".lower())
                    if tok not in {"the", "and", "for", "with", "what", "how", "什么", "哪些", "如何"}
                ]
                for sp, st in sentences:
                    low = st.lower()
                    hit_n = sum(1 for tok in q_tokens if tok in low)
                    if hit_n >= (2 if len(q_tokens) >= 2 else 1):
                        cands.append((sp, st, hit_n * 2))

            if cands:
                cands.sort(key=lambda item: -item[2])
                best_p, best_s, _ = cands[0]
                matched_page = best_p
                matched_quote = _truncate_clean(best_s, 240)
                if is_dataset_col:
                    found_names: list[str] = []
                    seen_names: set[str] = set()
                    for _sp, st, _sc in cands:
                        for m in _KNOWN_DATASET_TOKEN_RE.finditer(st):
                            tok = re.sub(r"\s+", " ", m.group(0)).strip()
                            low = tok.lower()
                            canon = _CANONICAL_DATASET_NAMES.get(low, tok)
                            if low not in seen_names:
                                seen_names.add(low)
                                found_names.append(canon)
                                if len(found_names) >= 10:
                                    break
                        if len(found_names) >= 10:
                            break
                    matched_val = "、".join(found_names) if found_names else _truncate_clean(best_s, 160)
                else:
                    matched_val = _truncate_clean(best_s, 160)

        if matched_val != "—" and matched_page is not None:
            out.append(
                {
                    "columnId": cid,
                    "value": matched_val,
                    "pageNum": matched_page,
                    "quote": matched_quote,
                    "source": "offline",
                    "verified": True,
                    "modelUsed": "offline-rules",
                }
            )
        else:
            out.append(
                {
                    "columnId": cid,
                    "value": "—",
                    "pageNum": None,
                    "quote": "",
                    "source": "empty",
                    "verified": False,
                    "modelUsed": "",
                }
            )
    return out


# ---------- Grounded AI Matrix Extractor (Strict [P.x] + Quote Verification) ----------


def _build_tagged_pages_context(pages: list[tuple[int, str]], max_chars: int) -> str:
    chunks: list[str] = []
    used = 0
    total_pages = len(pages)
    for pnum, txt in pages:
        body = txt
        if total_pages >= 4 and pnum >= int(total_pages * 0.55):
            m = _REF_HEADING_RE.search(body)
            if m and len(body) > 200:
                body = body[: m.start()].strip()
        if not body:
            continue
        block = f"[PAGE {pnum}]\n{body}\n"
        if used + len(block) > max_chars:
            rem = max_chars - used
            if rem > 300:
                chunks.append(block[:rem])
            break
        chunks.append(block)
        used += len(block)
    return "\n".join(chunks)


async def extract_paper_cells_ai(
    paper: dict[str, Any],
    columns: list[dict[str, Any]],
    pdf_path: Path | None,
    *,
    language: str = "zh-CN",
) -> list[dict[str, Any]]:
    route, provider, is_cloud = llm_router._resolve_route("summary")
    client = llm_router._make_client(provider)

    pages = read_pdf_pages_text(paper, pdf_path)
    budget = 90000 if is_cloud else 14000
    context = _build_tagged_pages_context(pages, budget)
    if not context.strip():
        return extract_paper_cells_offline(paper, columns, pdf_path)

    col_specs = [
        {"columnId": c["id"], "label": c["label"], "requirement": c.get("prompt") or c["label"]}
        for c in columns
    ]
    model_name = str(route.get("modelName") or "AI")
    model_label = f"{provider['name']} / {model_name}"

    if language == "en":
        lang_rule = (
            "4. Every non-empty value MUST be written in concise, fluent academic English (10–60 words) without Chinese text; "
            "keep quote as the verbatim excerpt from the paper. Output valid JSON only."
        )
        val_hint = "concise English summary or —"
    else:
        lang_rule = (
            "4. value 必须统一使用简练、流畅的简体中文概括核心事实（建议 10–110 字）。"
            "除专有名词、数据集名、模型缩写、公式与指标符号（如 PSNR、SSIM、Mamba、ImageNet）外，"
            "禁止在 value 中整句照抄或混杂大段英文句子；仅 quote 保持论文原文逐字引文。只输出合法 JSON。"
        )
        val_hint = "简练简体中文概括或—"

    sys_prompt = (
        "你是一位严谨的学术文献核验助手。你的任务是从给定带有 [PAGE N] 页码标记的论文原文中，"
        "严格抽取用户指定维度的对比信息。\n"
        "核心铁律（必须 100% 遵守）：\n"
        "1. 绝不允许臆测、推理或补充原文未明确写出的数据、模型名或结论。\n"
        "2. 若原文中未提及该维度，对应项的 value 必须严格填 \"—\"，pageNum 必须为 null，quote 必须为空字符串 \"\"。\n"
        "3. 每条非空抽取结果必须给出精确的整数页码 pageNum（来自对应的 [PAGE N]），以及从该页原文一字不差复制的连续短句 quote（15–220 字符，英文论文保持英文原文引用）。\n"
        f"{lang_rule}"
    )

    user_prompt = (
        f"论文标题：{paper.get('title', '')}\n\n"
        f"需要抽取的列清单（JSON）：\n{json.dumps(col_specs, ensure_ascii=False, indent=2)}\n\n"
        "请严格返回以下结构的 JSON 对象：\n"
        "{\n"
        '  "cells": {\n'
        f'    "<columnId>": {{ "value": "{val_hint}", "pageNum": 3, "quote": "原文连续逐字引文或空串" }}\n'
        "  }\n"
        "}\n\n"
        f"带页码标记的论文原文：\n{context}"
    )

    resp = await chat_create(client, task_key='summary', provider=provider, paper_id=paper.get("id"),
        model=model_name,
        temperature=0.1,
        max_tokens=1800,
        messages=[
            {"role": "system", "content": sys_prompt},
            {"role": "user", "content": user_prompt},
        ],
    )
    raw = resp.choices[0].message.content or "{}"
    parsed = llm_router._extract_json_object(raw)
    raw_cells = parsed.get("cells") if isinstance(parsed, dict) else {}
    if not isinstance(raw_cells, dict):
        raw_cells = {}

    out: list[dict[str, Any]] = []
    for col in columns:
        cid = str(col["id"])
        entry = raw_cells.get(cid)
        if not isinstance(entry, dict):
            entry = {}
        raw_val = re.sub(r"\s+", " ", str(entry.get("value") or "")).strip()
        raw_quote = re.sub(r"\s+", " ", str(entry.get("quote") or "")).strip()
        raw_page_val = entry.get("pageNum")
        claimed_page: int | None = None
        if raw_page_val is not None and str(raw_page_val).strip():
            m_num = re.search(r"\d+", str(raw_page_val))
            if m_num:
                claimed_page = int(m_num.group(0))

        is_missing = (
            not raw_val
            or raw_val in ("—", "-", "--", "N/A", "无", "未提及", "原文未提及", "未知")
        )
        if is_missing:
            out.append(
                {
                    "columnId": cid,
                    "value": "—",
                    "pageNum": None,
                    "quote": "",
                    "source": "empty",
                    "verified": False,
                    "modelUsed": "",
                }
            )
            continue

        resolved_page, ok_verified = verify_quote_in_pages(raw_quote, claimed_page, pages)
        out.append(
            {
                "columnId": cid,
                "value": _truncate_clean(raw_val, 260),
                "pageNum": resolved_page,
                "quote": _truncate_clean(raw_quote, 320),
                "source": "ai_verified" if ok_verified else "ai_unverified",
                "verified": ok_verified,
                "modelUsed": model_label[:80],
            }
        )
    return out


# ---------- Markdown & Excel-Friendly UTF-8 BOM CSV Exporters ----------


def _md_escape(text: str) -> str:
    return re.sub(r"\s*\n\s*", "<br>", text.replace("|", "\\|")).strip()


def build_matrix_markdown(matrix: dict[str, Any]) -> str:
    cols: list[dict[str, Any]] = matrix.get("columns") or []
    papers: list[dict[str, Any]] = matrix.get("papers") or []
    cell_map = {
        (c["paperId"], c["columnId"]): c for c in (matrix.get("cells") or [])
    }

    lines: list[str] = [
        f"# {matrix.get('name', '文献横向对比矩阵')}",
        "",
        f"- 对比篇数：{len(papers)} 篇 · 列数：{len(cols)} 列 · 更新时间：{matrix.get('updatedAt', '')}",
        "",
    ]
    if not cols or not papers:
        lines.append("暂无数据。")
        return "\n".join(lines)

    header = ["论文", "年份", *[str(c["label"]) for c in cols]]
    lines.append("| " + " | ".join(_md_escape(h) for h in header) + " |")
    lines.append("| " + " | ".join("---" for _ in header) + " |")

    evidence_blocks: list[str] = []
    for p in papers:
        row_cells: list[str] = [_md_escape(str(p.get("shortTitle") or p.get("title") or "")), str(p.get("year") or "")]
        p_quotes: list[str] = []
        for c in cols:
            cell = cell_map.get((p["id"], c["id"]))
            if not cell or cell.get("source") == "empty" or cell.get("value") == "—":
                row_cells.append("—")
            else:
                val = _md_escape(str(cell["value"]))
                pnum = cell.get("pageNum")
                anchor = f" `[P.{pnum}]`" if pnum else ""
                flag = " *(待核验)*" if cell.get("source") == "ai_unverified" else ""
                row_cells.append(f"{val}{anchor}{flag}")
                if cell.get("quote"):
                    p_quotes.append(
                        f"- **{c['label']}**{f' [P.{pnum}]' if pnum else ''}：\"{cell['quote']}\""
                    )
        lines.append("| " + " | ".join(row_cells) + " |")
        if p_quotes:
            evidence_blocks.append(f"### {p.get('title', p['id'])}\n" + "\n".join(p_quotes))

    if evidence_blocks:
        lines.extend(["", "## 原文依据句摘录", "", *evidence_blocks])

    return "\n".join(lines)


def build_matrix_csv_bytes(matrix: dict[str, Any]) -> bytes:
    cols: list[dict[str, Any]] = matrix.get("columns") or []
    papers: list[dict[str, Any]] = matrix.get("papers") or []
    cell_map = {
        (c["paperId"], c["columnId"]): c for c in (matrix.get("cells") or [])
    }

    buf = io.StringIO()
    writer = csv.writer(buf)
    header = ["论文标题", "第一作者", "年份", "期刊/会议"]
    for c in cols:
        lbl = str(c["label"])
        header.extend([lbl, f"{lbl} (页码)", f"{lbl} (原文依据)"])
    writer.writerow(header)

    for p in papers:
        authors = p.get("authors") or []
        row = [
            str(p.get("title") or ""),
            str(authors[0]) if authors else "",
            str(p.get("year") or ""),
            str(p.get("venue") or ""),
        ]
        for c in cols:
            cell = cell_map.get((p["id"], c["id"]))
            if not cell or cell.get("source") == "empty" or cell.get("value") == "—":
                row.extend(["—", "", ""])
            else:
                pnum = cell.get("pageNum")
                row.extend(
                    [
                        str(cell.get("value") or "—"),
                        f"P.{pnum}" if pnum else "",
                        str(cell.get("quote") or ""),
                    ]
                )
        writer.writerow(row)

    # UTF-8 BOM for clean Chinese display in Microsoft Excel on Windows
    return ("\ufeff" + buf.getvalue()).encode("utf-8")
