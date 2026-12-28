// ============================================================
// Confairo — Client for Python FastAPI Semantic Plagiarism Service
// Gracefully returns null when PLAGIARISM_SERVICE_URL is unset or
// unreachable so /api/plagiarism-check falls back cleanly.
// ============================================================

export interface FastAPICorpusDocument {
  id: string;
  title: string;
  text: string;
  url?: string | null;
}

export interface FastAPIMatchedSpan {
  query_span: string;
  source_span: string;
  source_id: string;
  source_title: string;
  source_url: string | null;
  source_type: "internal_corpus" | "arxiv" | "openalex" | "semantic_scholar" | "crossref";
  lexical_score: number;
  semantic_score: number;
  combined_score: number;
  match_type: "exact_copy" | "paraphrase" | "shared_terminology";
}

export interface FastAPIStylometrics {
  repetition_ratio: number;
  vocabulary_diversity: number;
  sentence_length_variance: number;
  ai_risk_score: number;
}

export interface FastAPIPlagiarismResponse {
  submission_id: string;
  risk_score: number;
  risk_level: "Low" | "Medium" | "High";
  is_flagged: boolean;
  mode: string;
  embedding_backend: string;
  sources_checked: number;
  matched_spans: FastAPIMatchedSpan[];
  stylometrics: FastAPIStylometrics;
  latency_ms: number;
}

const REQUEST_TIMEOUT_MS = 20_000;

export function getPlagiarismServiceUrl(): string | null {
  const raw = process.env.PLAGIARISM_SERVICE_URL?.trim();
  if (!raw) return null;
  return raw.replace(/\/+$/, "");
}

export async function callPlagiarismService(payload: {
  submissionId: string;
  title: string;
  text: string;
  corpus?: FastAPICorpusDocument[];
  checkExternalApis?: boolean;
  maxExternalResults?: number;
  mode?: "hybrid" | "lexical" | "semantic";
}): Promise<FastAPIPlagiarismResponse | null> {
  const baseUrl = getPlagiarismServiceUrl();
  if (!baseUrl) return null;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const res = await fetch(`${baseUrl}/v1/check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        submission_id: payload.submissionId,
        title: payload.title,
        text: payload.text,
        corpus: payload.corpus ?? [],
        check_external_apis: payload.checkExternalApis ?? true,
        max_external_results: payload.maxExternalResults ?? 6,
        mode: payload.mode ?? "hybrid",
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      console.warn(
        `[plagiarism-service] HTTP ${res.status} from ${baseUrl}/v1/check — falling back`
      );
      return null;
    }

    const data = (await res.json()) as FastAPIPlagiarismResponse;
    if (
      typeof data?.risk_score !== "number" ||
      !Array.isArray(data?.matched_spans)
    ) {
      console.warn("[plagiarism-service] Invalid response shape — falling back");
      return null;
    }

    return data;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[plagiarism-service] Request failed (${msg}) — falling back`);
    return null;
  } finally {
    clearTimeout(timeout);
  }
}
