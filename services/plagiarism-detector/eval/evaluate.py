"""
Precision / Recall / F1 Benchmark for Confairo Semantic Plagiarism Service.

Compares three retrieval/matching modes against a labeled dataset containing:
  - exact_copy  (label = 1)
  - paraphrase  (label = 1)
  - clean       (label = 0)

Usage:
  python eval/evaluate.py
  EMBEDDING_BACKEND=gemini python eval/evaluate.py
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

# Load root Confairo .env.local if present (convenient for GEMINI_API_KEY)
load_dotenv(ROOT.parent.parent / ".env.local")
load_dotenv(ROOT / ".env")

from app.embeddings import EmbeddingService  # noqa: E402
from app.matcher import analyze_submission  # noqa: E402
from app.schemas import CheckRequest, CorpusDocument  # noqa: E402


def compute_metrics(tp: int, fp: int, tn: int, fn: int) -> dict[str, float]:
    precision = tp / (tp + fp) if (tp + fp) else 0.0
    recall = tp / (tp + fn) if (tp + fn) else 0.0
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) else 0.0
    fpr = fp / (fp + tn) if (fp + tn) else 0.0
    acc = (tp + tn) / max(1, tp + fp + tn + fn)
    return {
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "fpr": fpr,
        "accuracy": acc,
    }


def main() -> None:
    dataset_path = Path(__file__).parent / "dataset.json"
    raw = json.loads(dataset_path.read_text(encoding="utf-8"))
    corpus = [CorpusDocument(**d) for d in raw["corpus"]]
    cases = raw["cases"]

    embedder = EmbeddingService()
    print(f"Embedding backend: {embedder.backend}")
    print(f"Corpus docs: {len(corpus)} | Test cases: {len(cases)}\n")

    rows: list[str] = []
    category_rows: list[str] = []

    for mode in ("lexical", "semantic", "hybrid"):
        tp = fp = tn = fn = 0
        cat_hits: dict[str, list[int]] = {}
        total_ms = 0

        for c in cases:
            req = CheckRequest(
                submission_id=c["id"],
                title=c["title"],
                text=c["text"],
                corpus=corpus,
                check_external_apis=False,
                mode=mode,
            )
            res = analyze_submission(req, embedder=embedder)
            total_ms += res.latency_ms

            pred = 1 if res.is_flagged else 0
            label = int(c["label"])

            if pred == 1 and label == 1:
                tp += 1
            elif pred == 1 and label == 0:
                fp += 1
            elif pred == 0 and label == 0:
                tn += 1
            else:
                fn += 1

            cat_hits.setdefault(c["category"], []).append(1 if pred == label else 0)

        m = compute_metrics(tp, fp, tn, fn)
        avg_ms = total_ms / max(1, len(cases))
        rows.append(
            f"| `{mode}` | {m['precision']*100:.1f}% | {m['recall']*100:.1f}% | "
            f"{m['f1']*100:.1f}% | {m['fpr']*100:.1f}% | {avg_ms:.1f} ms |"
        )
        cat_summary = " | ".join(
            f"{sum(cat_hits.get(cat, []))}/{len(cat_hits.get(cat, []))}"
            for cat in ("exact_copy", "paraphrase", "clean", "hard_negative")
        )
        category_rows.append(f"| `{mode}` | {cat_summary} |")

        print(
            f"[{mode:8s}] P={m['precision']*100:5.1f}%  R={m['recall']*100:5.1f}%  "
            f"F1={m['f1']*100:5.1f}%  FPR={m['fpr']*100:4.1f}%  avg={avg_ms:5.1f}ms  "
            f"(TP={tp} FP={fp} TN={tn} FN={fn})"
        )

    n_exact = sum(1 for c in cases if c["category"] == "exact_copy")
    n_para = sum(1 for c in cases if c["category"] == "paraphrase")
    n_clean = sum(1 for c in cases if c["category"] == "clean")
    n_hard = sum(1 for c in cases if c["category"] == "hard_negative")

    report = "\n".join(
        [
            "# Plagiarism Detector Evaluation Report",
            "",
            f"- **Embedding Backend:** `{embedder.backend}`",
            f"- **Corpus Size:** {len(corpus)} source papers",
            f"- **Test Set:** {len(cases)} cases ({n_exact} exact copy, {n_para} paraphrased, {n_clean} clean, {n_hard} hard-negative same-domain)",
            "",
            "## Mode Comparison",
            "",
            "| Mode | Precision | Recall | F1 | False Positive Rate | Avg Latency |",
            "| --- | ---: | ---: | ---: | ---: | ---: |",
            *rows,
            "",
            "## Accuracy by Category (Correct / Total)",
            "",
            "| Mode | Exact Copy | Paraphrase | Clean | Hard Negative (Same Domain) |",
            "| --- | ---: | ---: | ---: | ---: |",
            *category_rows,
            "",
        ]
    )

    out_path = Path(__file__).parent / "latest_report.md"
    out_path.write_text(report, encoding="utf-8")
    print(f"\nSaved report to {out_path}")


if __name__ == "__main__":
    main()
