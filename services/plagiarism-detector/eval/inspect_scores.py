"""
Score Distribution Inspector for Calibration.
Prints top lexical, semantic, and combined scores for every labeled case
so thresholds can be tuned from data rather than guesswork.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT.parent.parent / ".env.local")
load_dotenv(ROOT / ".env")

from app.embeddings import EmbeddingService  # noqa: E402
from app.matcher import analyze_submission  # noqa: E402
from app.schemas import CheckRequest, CorpusDocument  # noqa: E402


def main() -> None:
    raw = json.loads((Path(__file__).parent / "dataset.json").read_text(encoding="utf-8"))
    corpus = [CorpusDocument(**d) for d in raw["corpus"]]
    embedder = EmbeddingService()
    print(f"Backend: {embedder.backend}\n")
    print(f"{'ID':8s} {'Category':14s} {'Label':5s} {'Risk':4s} {'Lex':6s} {'Sem':6s} {'Comb':6s} {'Type'}")
    print("-" * 78)

    for c in raw["cases"]:
        res = analyze_submission(
            CheckRequest(
                submission_id=c["id"],
                title=c["title"],
                text=c["text"],
                corpus=corpus,
                check_external_apis=False,
                mode="hybrid",
            ),
            embedder=embedder,
        )
        top = res.matched_spans[0] if res.matched_spans else None
        lex = top.lexical_score if top else 0.0
        sem = top.semantic_score if top else 0.0
        comb = top.combined_score if top else 0.0
        mtype = top.match_type if top else "-"
        print(
            f"{c['id']:8s} {c['category']:14s} {str(c['label']):5s} {res.risk_score:4d} "
            f"{lex:6.3f} {sem:6.3f} {comb:6.3f} {mtype}"
        )


if __name__ == "__main__":
    main()
