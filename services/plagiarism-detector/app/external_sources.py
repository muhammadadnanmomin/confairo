"""
Free External Academic API Connectors (no API keys required):
  - OpenAlex REST API (fast, indexes arXiv + IEEE/ACM/Crossref with abstracts)
  - arXiv Atom API (direct ID + keyword lookup)
  - Crossref REST API
  - Semantic Scholar Graph API (optional, graceful fallback on 429)

Runs connectors in parallel with short timeouts so total latency stays low.
"""
from __future__ import annotations

import re
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from typing import Literal, Optional

import httpx

_WORD_RE = re.compile(r"[a-zA-Z0-9]{4,}")
_ARXIV_ID_RE = re.compile(r"\barXiv:\s*(\d{4}\.\d{4,5}(?:v\d+)?)\b", re.IGNORECASE)
_HEADERS = {"User-Agent": "ConfairoPlagiarismService/1.0 (mailto:contact@confairo.com)"}
_STOPWORDS = {
    "with", "from", "that", "this", "these", "those", "their", "there",
    "which", "where", "when", "have", "been", "were", "will", "would",
    "could", "should", "about", "into", "over", "under", "between",
    "using", "used", "based", "paper", "study", "results", "method",
    "methods", "approach", "model", "models", "data", "analysis",
    "show", "shows", "present", "presents", "propose", "proposed",
    "open", "source", "test", "demo", "submission", "draft",
}


@dataclass
class ExternalPaper:
    id: str
    title: str
    text: str
    url: Optional[str]
    source_type: Literal["arxiv", "openalex", "semantic_scholar", "crossref"]


def _extract_arxiv_ids(text: str, limit: int = 2) -> list[str]:
    """Extracts explicit arXiv identifiers (e.g. arXiv:2403.18203v1) from PDF text."""
    seen: list[str] = []
    for match in _ARXIV_ID_RE.findall(text[:8000]):
        base_id = re.sub(r"v\d+$", "", match)
        if base_id not in seen:
            seen.append(base_id)
        if len(seen) >= limit:
            break
    return seen


def _reconstruct_openalex_abstract(inverted_index: Optional[dict[str, list[int]]]) -> str:
    """Rebuilds plain-text abstract from OpenAlex's abstract_inverted_index."""
    if not inverted_index or not isinstance(inverted_index, dict):
        return ""
    pos_to_word: dict[int, str] = {}
    for word, positions in inverted_index.items():
        for pos in positions:
            pos_to_word[pos] = word
    if not pos_to_word:
        return ""
    return " ".join(pos_to_word[i] for i in sorted(pos_to_word))


def extract_search_query(title: str, text: str, max_terms: int = 8) -> str:
    """Builds a clean academic keyword query from title + opening abstract fallback."""
    title_words = [w.lower() for w in _WORD_RE.findall(title)] if title.strip() else []
    keywords: list[str] = []
    for w in title_words:
        if w not in _STOPWORDS and w not in keywords:
            keywords.append(w)
        if len(keywords) >= max_terms:
            break

    # If the submitted title is short/generic (e.g. "Test Paper"), pull terms from text
    if len(keywords) < 4:
        for w in (tok.lower() for tok in _WORD_RE.findall(text[:1200])):
            if w not in _STOPWORDS and w not in keywords:
                keywords.append(w)
            if len(keywords) >= max_terms:
                break

    return " ".join(keywords)


def fetch_openalex(query: str, limit: int = 4) -> list[ExternalPaper]:
    if not query:
        return []
    papers: list[ExternalPaper] = []
    try:
        with httpx.Client(timeout=5.0, headers=_HEADERS) as client:
            resp = client.get(
                "https://api.openalex.org/works",
                params={"search": query, "per-page": limit},
            )
            resp.raise_for_status()
            items = resp.json().get("results", [])
        for item in items:
            abstract = _reconstruct_openalex_abstract(item.get("abstract_inverted_index"))
            if len(abstract) < 40:
                continue
            doi = item.get("doi")
            link = doi or item.get("id")
            papers.append(
                ExternalPaper(
                    id=doi or item.get("id") or f"openalex:{(item.get('title') or '')[:24]}",
                    title=item.get("title") or "OpenAlex Paper",
                    text=abstract,
                    url=link,
                    source_type="openalex",
                )
            )
    except Exception:
        pass
    return papers


def fetch_openalex_by_arxiv_id(arxiv_id: str) -> list[ExternalPaper]:
    if not arxiv_id:
        return []
    try:
        with httpx.Client(timeout=5.0, headers=_HEADERS) as client:
            resp = client.get(
                f"https://api.openalex.org/works/https://doi.org/10.48550/arXiv.{arxiv_id}"
            )
            if resp.status_code != 200:
                return []
            item = resp.json()
        abstract = _reconstruct_openalex_abstract(item.get("abstract_inverted_index"))
        if len(abstract) < 40:
            return []
        doi = item.get("doi") or f"https://arxiv.org/abs/{arxiv_id}"
        return [
            ExternalPaper(
                id=doi,
                title=item.get("title") or f"arXiv:{arxiv_id}",
                text=abstract,
                url=doi,
                source_type="openalex",
            )
        ]
    except Exception:
        return []


def _parse_arxiv_atom(xml_text: str) -> list[ExternalPaper]:
    papers: list[ExternalPaper] = []
    root = ET.fromstring(xml_text)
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
    return papers


def fetch_arxiv_by_ids(arxiv_ids: list[str]) -> list[ExternalPaper]:
    if not arxiv_ids:
        return []
    try:
        with httpx.Client(timeout=4.5, follow_redirects=True, headers=_HEADERS) as client:
            resp = client.get(
                "https://export.arxiv.org/api/query",
                params={"id_list": ",".join(arxiv_ids)},
            )
            resp.raise_for_status()
        return _parse_arxiv_atom(resp.text)
    except Exception:
        return []


def fetch_arxiv(query: str, limit: int = 4) -> list[ExternalPaper]:
    if not query:
        return []
    try:
        with httpx.Client(timeout=4.5, follow_redirects=True, headers=_HEADERS) as client:
            resp = client.get(
                "https://export.arxiv.org/api/query",
                params={"search_query": f"all:{query}", "start": 0, "max_results": limit},
            )
            resp.raise_for_status()
        return _parse_arxiv_atom(resp.text)
    except Exception:
        return []


def fetch_crossref(query: str, limit: int = 3) -> list[ExternalPaper]:
    if not query:
        return []
    papers: list[ExternalPaper] = []
    url = "https://api.crossref.org/works"
    try:
        with httpx.Client(timeout=5.0, headers=_HEADERS) as client:
            resp = client.get(
                url,
                params={"query": query, "rows": limit},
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
        with httpx.Client(timeout=4.5, headers=_HEADERS) as client:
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
    """Queries OpenAlex, arXiv, Semantic Scholar, and Crossref in parallel."""
    query = extract_search_query(title, text)
    arxiv_ids = _extract_arxiv_ids(text, limit=2)

    tasks = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        if arxiv_ids:
            for aid in arxiv_ids:
                tasks.append(pool.submit(fetch_openalex_by_arxiv_id, aid))
            tasks.append(pool.submit(fetch_arxiv_by_ids, arxiv_ids))
        if query:
            tasks.append(pool.submit(fetch_openalex, query, min(4, max_total)))
            tasks.append(pool.submit(fetch_arxiv, query, min(3, max_total)))
            tasks.append(pool.submit(fetch_semantic_scholar, query, min(3, max_total)))
            tasks.append(pool.submit(fetch_crossref, query, min(3, max_total)))

        combined: list[ExternalPaper] = []
        for future in as_completed(tasks, timeout=7.0):
            try:
                combined.extend(future.result())
            except Exception:
                pass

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
