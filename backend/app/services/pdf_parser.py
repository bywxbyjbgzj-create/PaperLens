from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pymupdf as fitz


@dataclass
class WordBox:
    text: str
    nx0: float
    ny0: float
    nx1: float
    ny1: float
    block_no: int
    line_no: int


@dataclass
class ParsedPdf:
    page_count: int
    file_hash: str
    title: str
    authors: list[str]
    full_text_clean: str
    sections: list[dict[str, str]]
    pages_words: list[list[WordBox]]


_REF_HEADING_RE = re.compile(
    r"(?im)^\s*(?:\d+\.?\s*)?(references|bibliography|acknowledg(?:e)?ments)\s*$"
)
_SECTION_HEADING_RE = re.compile(
    r"(?m)^((?:abstract|introduction|related work|background|method(?:ology)?|approach|experiments?|evaluation|results|discussion|conclusion(?:s)?|limitations)|\d+(?:\.\d+)?\.?\s+[A-Z][^\n]{2,70})\s*$",
    re.IGNORECASE,
)


def _compute_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _clean_text(raw: str) -> str:
    # De-hyphenate words split across line breaks
    text = re.sub(r"([A-Za-z])-\s*\n\s*([a-z])", r"\1\2", raw)
    # Collapse excessive blank lines
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _strip_references(text: str) -> str:
    # Only strip if heading appears after the first 35% of the document
    cutoff = int(len(text) * 0.35)
    for m in _REF_HEADING_RE.finditer(text):
        if m.start() >= cutoff:
            return text[: m.start()].strip()
    return text


def _split_sections(text: str) -> list[dict[str, str]]:
    matches = list(_SECTION_HEADING_RE.finditer(text))
    if not matches:
        return [{"heading": "Full Text", "text": text}]

    sections: list[dict[str, str]] = []
    if matches[0].start() > 120:
        intro_blob = text[: matches[0].start()].strip()
        if intro_blob:
            sections.append({"heading": "Header & Abstract", "text": intro_blob})

    for i, m in enumerate(matches):
        start = m.end()
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        body = text[start:end].strip()
        if body:
            sections.append({"heading": m.group(1).strip(), "text": body})

    return sections or [{"heading": "Full Text", "text": text}]


def _guess_title_from_first_page(page: fitz.Page, fallback_name: str) -> str:
    try:
        blocks = page.get_text("dict").get("blocks", [])
        candidates: list[tuple[float, str]] = []
        for b in blocks:
            if b.get("type") != 0:
                continue
            for line in b.get("lines", []):
                spans = line.get("spans", [])
                if not spans:
                    continue
                line_text = "".join(s.get("text", "") for s in spans).strip()
                if len(line_text) < 8 or re.match(r"^arXiv:\d+", line_text, re.I):
                    continue
                max_size = max(float(s.get("size", 0)) for s in spans)
                candidates.append((max_size, line_text))
        if candidates:
            top_size = max(s for s, _ in candidates)
            title_lines = [t for s, t in candidates if s >= top_size - 0.8][:3]
            joined = " ".join(title_lines).strip()
            if len(joined) >= 8:
                return joined[:220]
    except Exception:
        pass
    return fallback_name


def parse_pdf_file(pdf_path: Path, fallback_title: str = "") -> ParsedPdf:
    file_hash = _compute_sha256(pdf_path)
    doc = fitz.open(pdf_path)
    try:
        page_count = doc.page_count
        meta = doc.metadata or {}
        meta_title = (meta.get("title") or "").strip()
        meta_author = (meta.get("author") or "").strip()

        pages_words: list[list[WordBox]] = []
        raw_pages_text: list[str] = []

        for page_index in range(page_count):
            page = doc.load_page(page_index)
            rect = page.rect
            pw = max(float(rect.width), 1.0)
            ph = max(float(rect.height), 1.0)

            words_raw = page.get_text("words")
            word_boxes: list[WordBox] = []
            for item in words_raw:
                x0, y0, x1, y1, word_text, block_no, line_no, _word_no = item
                if not str(word_text).strip():
                    continue
                word_boxes.append(
                    WordBox(
                        text=str(word_text),
                        nx0=max(0.0, min(1.0, float(x0) / pw)),
                        ny0=max(0.0, min(1.0, float(y0) / ph)),
                        nx1=max(0.0, min(1.0, float(x1) / pw)),
                        ny1=max(0.0, min(1.0, float(y1) / ph)),
                        block_no=int(block_no),
                        line_no=int(line_no),
                    )
                )
            pages_words.append(word_boxes)
            raw_pages_text.append(page.get_text("text") or "")

        clean_full = _strip_references(_clean_text("\n\n".join(raw_pages_text)))
        sections = _split_sections(clean_full)

        fallback = fallback_title or pdf_path.stem.replace("_", " ").replace("-", " ").strip()
        if meta_title and len(meta_title) >= 6 and not meta_title.lower().startswith("microsoft word"):
            title = meta_title
        elif page_count > 0:
            title = _guess_title_from_first_page(doc.load_page(0), fallback)
        else:
            title = fallback

        authors = (
            [a.strip() for a in re.split(r"[,;]| and ", meta_author) if a.strip()][:8]
            if meta_author
            else ["本地导入 PDF"]
        )

        return ParsedPdf(
            page_count=page_count,
            file_hash=file_hash,
            title=title,
            authors=authors,
            full_text_clean=clean_full,
            sections=sections,
            pages_words=pages_words,
        )
    finally:
        doc.close()
