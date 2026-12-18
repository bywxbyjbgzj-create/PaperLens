from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path
from typing import Any

import httpx

_ARXIV_NEW_RE = re.compile(r"(?:arXiv[:\s/]|abs/|pdf/)?(\d{4}\.\d{4,5})(?:v\d+)?", re.I)
_DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"'<>\]\)]+)", re.I)


def extract_arxiv_and_doi(
    *,
    filename: str = "",
    first_page_text: str = "",
    pdf_metadata: dict[str, Any] | None = None,
) -> tuple[str | None, str | None]:
    meta_parts = []
    if pdf_metadata:
        for k in ("subject", "title", "keywords", "creator"):
            val = pdf_metadata.get(k)
            if val:
                meta_parts.append(str(val))
    haystack = "\n".join([filename, *meta_parts, first_page_text[:4500]])

    arxiv_id: str | None = None
    # Prefer explicit arXiv: prefix first
    m_pref = re.search(r"arXiv[:\s]+(\d{4}\.\d{4,5}(?:v\d+)?)", haystack, re.I)
    if m_pref:
        arxiv_id = m_pref.group(1)
    else:
        # Check filename for YYMM.NNNNN pattern (month 01..12, year 07..35)
        m_fn = re.search(r"(?:^|[^0-9])((?:0[7-9]|[12]\d|3[0-5])(?:0[1-9]|1[0-2])\.\d{4,5}(?:v\d+)?)", filename)
        if m_fn:
            arxiv_id = m_fn.group(1)
        else:
            m_txt = _ARXIV_NEW_RE.search(first_page_text[:3000])
            if m_txt and "arxiv" in first_page_text[:3000].lower():
                arxiv_id = m_txt.group(1)

    doi: str | None = None
    m_doi = _DOI_RE.search(haystack)
    if m_doi:
        doi = m_doi.group(1).rstrip(".,;:")
        if not arxiv_id and doi.lower().startswith("10.48550/arxiv."):
            arxiv_id = doi.split("arxiv.", 1)[1]

    return arxiv_id, doi


def _build_bibtex(
    *,
    cite_prefix: str,
    title: str,
    authors: list[str],
    year: int,
    venue: str,
    doi: str | None = None,
    arxiv_id: str | None = None,
    primary_class: str | None = None,
) -> str:
    first_surname = "paper"
    if authors:
        parts = re.sub(r"[^A-Za-z\s]", "", authors[0]).split()
        if parts:
            first_surname = parts[-1].lower()
    safe_suffix = re.sub(r"[^a-zA-Z0-9]", "_", cite_prefix)[:20]
    key = f"{first_surname}{year}_{safe_suffix}"
    author_str = " and ".join(authors) if authors else "Unknown"
    clean_arxiv = (arxiv_id or "").strip()
    inferred_class = (primary_class or "").strip()
    journal_val = venue
    if clean_arxiv:
        m_arx = re.match(r"^arxiv(?:\s*\(([^)]+)\)|\s*preprint)?$", (venue or "").strip(), re.I)
        if m_arx:
            if not inferred_class and m_arx.group(1):
                inferred_class = m_arx.group(1).strip()
            journal_val = f"arXiv preprint arXiv:{clean_arxiv}"

    fields: list[tuple[str, str]] = [
        ("title", title),
        ("author", author_str),
        ("journal", journal_val),
        ("year", str(year)),
    ]
    if doi:
        fields.append(("doi", doi))
    if clean_arxiv:
        fields.append(("eprint", clean_arxiv))
        fields.append(("archivePrefix", "arXiv"))
        if inferred_class:
            fields.append(("primaryClass", inferred_class))

    body = ",\n".join(f"  {name} = {{{value}}}" for name, value in fields)
    return f"@article{{{key},\n{body}\n}}"


async def fetch_arxiv_metadata(arxiv_id: str) -> dict[str, Any] | None:
    clean_id = re.sub(r"v\d+$", "", arxiv_id.strip(), flags=re.I)
    url = f"https://export.arxiv.org/api/query?id_list={clean_id}"
    try:
        async with httpx.AsyncClient(
            timeout=4.5,
            follow_redirects=True,
            headers={"User-Agent": "PaperLens/1.1 (academic reader)"},
        ) as client:
            resp = await client.get(url)
            resp.raise_for_status()
        ns = {"atom": "http://www.w3.org/2005/Atom", "arxiv": "http://arxiv.org/schemas/atom"}
        root = ET.fromstring(resp.text)
        entry = root.find("atom:entry", ns)
        if entry is None:
            return None
        raw_title = (entry.findtext("atom:title", default="", namespaces=ns) or "").strip()
        title = re.sub(r"\s+", " ", raw_title)
        if not title or title.lower() == "error":
            return None
        authors = [
            re.sub(r"\s+", " ", (a.findtext("atom:name", default="", namespaces=ns) or "").strip())
            for a in entry.findall("atom:author", ns)
        ]
        authors = [a for a in authors if a]
        summary = re.sub(
            r"\s+", " ", (entry.findtext("atom:summary", default="", namespaces=ns) or "").strip()
        )
        published = entry.findtext("atom:published", default="", namespaces=ns) or ""
        year = int(published[:4]) if published[:4].isdigit() else datetime.now().year
        doi = entry.findtext("arxiv:doi", default=None, namespaces=ns)
        cat_el = entry.find("arxiv:primary_category", ns)
        cat = cat_el.attrib.get("term") if cat_el is not None else None
        venue = f"arXiv ({cat})" if cat else "arXiv Preprint"
        return {
            "title": title,
            "shortTitle": title[:68] + ("…" if len(title) > 68 else ""),
            "authors": authors,
            "year": year,
            "venue": venue,
            "arxivId": arxiv_id,
            "doi": doi,
            "abstractText": summary,
            "tags": ["arXiv", cat] if cat else ["arXiv"],
            "bibtex": _build_bibtex(
                cite_prefix=clean_id,
                title=title,
                authors=authors,
                year=year,
                venue=venue,
                doi=doi,
                arxiv_id=arxiv_id,
                primary_class=cat,
            ),
            "enrichedFrom": "arXiv API",
        }
    except Exception:
        return None


async def fetch_crossref_metadata(doi: str) -> dict[str, Any] | None:
    url = f"https://api.crossref.org/works/{doi.strip()}"
    try:
        async with httpx.AsyncClient(
            timeout=4.5,
            follow_redirects=True,
            headers={"User-Agent": "PaperLens/1.1 (mailto:paperlens@local)"},
        ) as client:
            resp = await client.get(url)
            if resp.status_code != 200:
                return None
            msg = resp.json().get("message") or {}

        titles = msg.get("title") or []
        title = re.sub(r"\s+", " ", str(titles[0])).strip() if titles else ""
        if not title:
            return None

        authors: list[str] = []
        for au in msg.get("author") or []:
            given = str(au.get("given") or "").strip()
            family = str(au.get("family") or "").strip()
            full = f"{given} {family}".strip() or str(au.get("name") or "").strip()
            if full:
                authors.append(full)

        year = datetime.now().year
        for date_key in ("published-print", "published-online", "created", "issued"):
            parts = ((msg.get(date_key) or {}).get("date-parts") or [[]])[0]
            if parts and isinstance(parts[0], int):
                year = int(parts[0])
                break

        container = msg.get("container-title") or msg.get("short-container-title") or []
        venue = str(container[0]).strip() if container else str(msg.get("publisher") or "Crossref")
        raw_abs = str(msg.get("abstract") or "")
        abstract_text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", " ", raw_abs)).strip()
        return {
            "title": title,
            "shortTitle": title[:68] + ("…" if len(title) > 68 else ""),
            "authors": authors,
            "year": year,
            "venue": venue,
            "doi": doi,
            "abstractText": abstract_text,
            "tags": [],
            "bibtex": _build_bibtex(
                cite_prefix=doi,
                title=title,
                authors=authors,
                year=year,
                venue=venue,
                doi=doi,
            ),
            "enrichedFrom": "Crossref API",
        }
    except Exception:
        return None


async def enrich_paper_metadata(
    *,
    filename: str = "",
    first_page_text: str = "",
    pdf_metadata: dict[str, Any] | None = None,
    explicit_arxiv_id: str | None = None,
    explicit_doi: str | None = None,
) -> dict[str, Any] | None:
    arxiv_id, doi = extract_arxiv_and_doi(
        filename=filename,
        first_page_text=first_page_text,
        pdf_metadata=pdf_metadata,
    )
    arxiv_id = explicit_arxiv_id or arxiv_id
    doi = explicit_doi or doi

    if arxiv_id:
        res = await fetch_arxiv_metadata(arxiv_id)
        if res:
            if doi and not res.get("doi"):
                res["doi"] = doi
            return res

    if doi:
        res = await fetch_crossref_metadata(doi)
        if res:
            return res

    return None
