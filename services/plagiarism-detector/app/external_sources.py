"""
Free External Academic API Connectors (no API keys required):
  - arXiv Atom API
  - Crossref REST API
  - Semantic Scholar Graph API (optional, graceful fallback on 429)

Each connector fetches paper titles, abstracts/snippets, and source URLs
so the plagiarism matcher can highlight exact external span overlaps.
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from typing import Literal, Optional

import httpx

_WORD_RE = re.compile(r"[a-zA-Z0-9]{4,}")
_STOPWORDS = {
    "with", "from", "that", "this", "these", "those", "their", "there",
    "which", "where", "when", "have", "been", "were", "will", "would",
    "could", "should", "about", "into", "over", "under", "between",
    "using", "used", "based", "paper", "study", "results", "method",
    "methods", "approach", "model", "models", "data", "analysis",
    "show", "shows", "present", "presents", "propose", "proposed",
}


@dataclass
class ExternalPaper:
    id: str
    title: str
    text: str
    url: Optional[str]
    source_type: Literal["arxiv", "semantic_scholar", "crossref"]


def extract_search_query(title: str, text: str, max_terms: int = 8) -> str:
    """Builds a clean academic keyword query from title or opening paragraph."""
    raw = title.strip() if title.strip() else text[:400]
    words = [w.lower() for w in _WORD_RE.findall(raw)]
    keywords: list[str] = []
    for w in words:
        if w not in _STOPWORDS and w not in keywords:
            keywords.append(w)
        if len(keywords) >= max_terms:
            break
    return " ".join(keywords)


def fetch_arxiv(query: str, limit: int = 4) -> list[ExternalPaper]:
    if not query:
        return []
    papers: list[ExternalPaper] = []
    url = "https://export.arxiv.org/api/query"
    try:
        with httpx.Client(timeout=8.0, follow_redirects=True) as client:
            resp = client.get(
                url,
                params={"search_query": f"all:{query}", "start": 0, "max_results": limit},
            )
            resp.raise_for_status()
        root = ET.fromstring(resp.text)
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        for entry in root.findall("atom:entry", ns):
            entry_id = (entry.findtext("atom:id", "", ns) or "").strip()
            title = " ".join((entry.findtext("atom:title", "", ns) or "").split())
            summary = " ".join((entry.findtext("atom:summary", "", ns) or "").split())
            if len(summary) >= 40:
                papers.append(
                    ExternalPaper(
                        id=entry_id or f"arxiv:{title[:24]}",
                        title=title or "arXiv Paper",
                        text=summary,
                        url=entry_id or None,
                        source_type="arxiv",
                    )
                )
    except Exception:
        pass
    return papers


def fetch_crossref(query: str, limit: int = 3) -> list[ExternalPaper]:
    if not query:
        return []
    papers: list[ExternalPaper] = []
    url = "https://api.crossref.org/works"
    try:
        with httpx.Client(timeout=8.0) as client:
            resp = client.get(
                url,
                params={"query": query, "rows": limit},
                headers={"User-Agent": "ConfairoPlagiarismService/1.0"},
            )
            resp.raise_for_status()
            items = resp.json().get("message", {}).get("items", [])
        for item in items:
            title_list = item.get("title") or []
            title = title_list[0] if title_list else "Crossref Work"
            abstract_raw = item.get("abstract") or ""
            # Strip JATS XML tags from Crossref abstracts
            abstract = " ".join(re.sub(r"<[^>]+>", " ", abstract_raw).split())
            doi = item.get("DOI")
            link = item.get("URL") or (f"https://doi.org/{doi}" if doi else None)
            if len(abstract) >= 40:
                papers.append(
                    ExternalPaper(
                        id=doi or f"crossref:{title[:24]}",
                        title=title,
                        text=abstract,
                        url=link,
                        source_type="crossref",
                    )
                )
    except Exception:
        pass
    return papers


def fetch_semantic_scholar(query: str, limit: int = 3) -> list[ExternalPaper]:
    if not query:
        return []
    papers: list[ExternalPaper] = []
    url = "https://api.semanticscholar.org/graph/v1/paper/search"
    try:
        with httpx.Client(timeout=8.0) as client:
            resp = client.get(
                url,
                params={"query": query, "limit": limit, "fields": "title,abstract,url"},
            )
            if resp.status_code == 429:
                return []
            resp.raise_for_status()
            items = resp.json().get("data", [])
        for item in items:
            abstract = (item.get("abstract") or "").strip()
            if len(abstract) >= 40:
                papers.append(
                    ExternalPaper(
                        id=item.get("paperId") or f"s2:{item.get('title', '')[:24]}",
                        title=item.get("title") or "Semantic Scholar Paper",
                        text=abstract,
                        url=item.get("url"),
                        source_type="semantic_scholar",
                    )
                )
    except Exception:
        pass
    return papers


def search_external_papers(
    title: str,
    text: str,
    max_total: int = 6,
) -> list[ExternalPaper]:
    """Queries arXiv, Crossref, and Semantic Scholar and deduplicates by title."""
    query = extract_search_query(title, text)
    if not query:
        return []

    combined: list[ExternalPaper] = []
    combined.extend(fetch_arxiv(query, limit=min(4, max_total)))
    if len(combined) < max_total:
        combined.extend(fetch_semantic_scholar(query, limit=min(3, max_total)))
    if len(combined) < max_total:
        combined.extend(fetch_crossref(query, limit=min(3, max_total)))

    seen_titles: set[str] = set()
    unique: list[ExternalPaper] = []
    for p in combined:
        norm = re.sub(r"\W+", " ", p.title.lower()).strip()
        if norm and norm not in seen_titles:
            seen_titles.add(norm)
            unique.append(p)
        if len(unique) >= max_total:
            break
    return unique
