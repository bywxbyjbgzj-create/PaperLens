from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from pathlib import Path
from typing import Any

import httpx


def extract_arxiv_id(raw: str) -> str:
    s = raw.strip()
    m = re.search(r"(\d{4}\.\d{4,5}(?:v\d+)?)", s)
    if m:
        return m.group(1)
    m_old = re.search(r"([a-z\-]+(?:\.[A-Z]{2})?/\d{7}(?:v\d+)?)", s)
    if m_old:
        return m_old.group(1)
    raise ValueError(f"无法从「{raw}」识别有效的 arXiv 编号")


def _build_bibtex(
    arxiv_id: str,
    title: str,
    authors: list[str],
    year: int,
    primary_class: str | None = None,
) -> str:
    first_surname = "author"
    if authors:
        parts = re.sub(r"[^A-Za-z\s]", "", authors[0]).split()
        if parts:
            first_surname = parts[-1].lower()
    key = f"{first_surname}{year}arxiv_{re.sub(r'[^0-9A-Za-z]', '_', arxiv_id)}"
    author_str = " and ".join(authors) if authors else "Unknown"
    fields: list[tuple[str, str]] = [
        ("title", title),
        ("author", author_str),
        ("journal", f"arXiv preprint arXiv:{arxiv_id}"),
        ("year", str(year)),
        ("eprint", arxiv_id),
        ("archivePrefix", "arXiv"),
    ]
    if primary_class and primary_class.strip():
        fields.append(("primaryClass", primary_class.strip()))
    body = ",\n".join(f"  {name} = {{{value}}}" for name, value in fields)
    return f"@article{{{key},\n{body}\n}}"


async def fetch_arxiv_paper(arxiv_id: str, dest_pdf_path: Path) -> dict[str, Any]:
    api_url = f"https://export.arxiv.org/api/query?id_list={arxiv_id}"
    pdf_url = f"https://arxiv.org/pdf/{arxiv_id}.pdf"

    async with httpx.AsyncClient(
        timeout=30.0,
        follow_redirects=True,
        headers={"User-Agent": "PaperLens/0.1 (academic reader)"},
    ) as client:
        meta_resp = await client.get(api_url)
        meta_resp.raise_for_status()

        ns = {
            "atom": "http://www.w3.org/2005/Atom",
            "arxiv": "http://arxiv.org/schemas/atom",
        }
        root = ET.fromstring(meta_resp.text)
        entry = root.find("atom:entry", ns)
        if entry is None:
            raise ValueError(f"arXiv 未找到编号 {arxiv_id}")

        raw_title = (entry.findtext("atom:title", default="", namespaces=ns) or "").strip()
        title = re.sub(r"\s+", " ", raw_title) or f"arXiv:{arxiv_id}"
        authors = [
            re.sub(r"\s+", " ", (a.findtext("atom:name", default="", namespaces=ns) or "").strip())
            for a in entry.findall("atom:author", ns)
        ]
        authors = [a for a in authors if a] or ["Unknown"]

        published = entry.findtext("atom:published", default="2026", namespaces=ns) or "2026"
        year = int(published[:4]) if published[:4].isdigit() else 2026
        doi = entry.findtext("arxiv:doi", default=None, namespaces=ns)
        primary_cat_el = entry.find("arxiv:primary_category", ns)
        primary_cat = primary_cat_el.attrib.get("term") if primary_cat_el is not None else None

        pdf_resp = await client.get(pdf_url)
        pdf_resp.raise_for_status()
        content = pdf_resp.content
        if not content.startswith(b"%PDF"):
            raise ValueError(f"下载 {pdf_url} 失败，返回内容不是有效 PDF")

        dest_pdf_path.write_bytes(content)

    tags = ["arXiv"]
    if primary_cat:
        tags.append(primary_cat)

    return {
        "title": title,
        "shortTitle": title[:72] + ("…" if len(title) > 72 else ""),
        "authors": authors,
        "year": year,
        "venue": f"arXiv ({primary_cat})" if primary_cat else "arXiv Preprint",
        "arxivId": arxiv_id,
        "doi": doi,
        "bibtex": _build_bibtex(arxiv_id, title, authors, year, primary_class=primary_cat),
        "tags": tags,
    }
