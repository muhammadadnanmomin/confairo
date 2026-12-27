// ============================================================
// Confairo Chatbot — Hybrid RAG Retrieval, Grounding & Logging
// Uses Reciprocal Rank Fusion (dense pgvector + Postgres FTS)
// and emits structured source citations for every answer.
// ============================================================
import { supabaseServer } from "@/lib/supabase/server";
import { generateEmbedding, getValidGeminiKey } from "./embeddings";
import type { Citation, UserRole } from "./types";

export const DEFAULT_ALLOWED_ROLES: UserRole[] = [
  "guest",
  "participant",
  "organizer",
  "reviewer",
  "admin",
];

export interface RetrievedChunk {
  id: string;
  content: string;
  metadata: {
    type?: string;
    title?: string;
    source?: string;
    url?: string;
    tags?: string[];
  };
  source_type: string;
  conference_id: string | null;
  vector_score: number;
  keyword_score: number;
  rrf_score: number;
}

export interface HybridSearchResult {
  chunks: RetrievedChunk[];
  citations: Citation[];
  contextText: string;
  retrievalMode: "hybrid_rrf" | "dense_only" | "fallback";
  latencyMs: number;
}

/**
 * Paragraph-aware text chunker with character overlap.
 * Keeps chunks sized cleanly for embedding and citation precision.
 */
export function chunkText(
  text: string,
  maxChars = 900,
  overlapChars = 150
): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) {
    return normalized ? [normalized] : [];
  }

  const chunks: string[] = [];
  let start = 0;

  while (start < normalized.length) {
    let end = Math.min(start + maxChars, normalized.length);

    // Prefer splitting at a paragraph or sentence boundary
    if (end < normalized.length) {
      const slice = normalized.slice(start, end);
      const lastPara = slice.lastIndexOf("\n\n");
      const lastSentence = Math.max(
        slice.lastIndexOf(". "),
        slice.lastIndexOf("\n")
      );
      if (lastPara > maxChars * 0.5) {
        end = start + lastPara;
      } else if (lastSentence > maxChars * 0.5) {
        end = start + lastSentence + 1;
      }
    }

    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push(piece);

    if (end >= normalized.length) break;
    start = Math.max(end - overlapChars, start + 1);
  }

  return chunks;
}

/**
 * Formats retrieved chunks as numbered sources [1], [2], ...
 * and returns the matching structured citations array.
 */
export function formatContextWithCitations(chunks: RetrievedChunk[]): {
  contextText: string;
  citations: Citation[];
} {
  const citations: Citation[] = chunks.map((chunk, idx) => {
    const rawUrl = chunk.metadata?.url || chunk.metadata?.source || null;
    const url =
      rawUrl && (rawUrl.startsWith("http://") || rawUrl.startsWith("https://") || rawUrl.startsWith("/"))
        ? rawUrl
        : null;

    return {
      index: idx + 1,
      documentId: chunk.id,
      title: chunk.metadata?.title || "Confairo Knowledge Base",
      sourceType: chunk.source_type || chunk.metadata?.type || "faq",
      url,
      conferenceId: chunk.conference_id,
      vectorScore: Number((chunk.vector_score ?? 0).toFixed(4)),
      keywordScore: Number((chunk.keyword_score ?? 0).toFixed(4)),
      rrfScore: Number((chunk.rrf_score ?? 0).toFixed(4)),
    };
  });

  const contextText = chunks
    .map((chunk, idx) => {
      const meta = chunk.metadata ?? {};
      const header = [
        `[${idx + 1}]`,
        `Title: ${meta.title || "Confairo Knowledge Base"}`,
        `Type: ${chunk.source_type || meta.type || "faq"}`,
        meta.url ? `URL: ${meta.url}` : null,
      ]
        .filter(Boolean)
        .join(" | ");
      return `${header}\n${chunk.content}`;
    })
    .join("\n\n---\n\n");

  return { contextText, citations };
}

/**
 * Extracts unique inline citation numbers like [1], [2] from an LLM response.
 */
export function extractUsedCitationIndices(
  responseText: string,
  maxIndex: number
): number[] {
  const found = new Set<number>();
  const regex = /\[(\d+)\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(responseText)) !== null) {
    const num = Number.parseInt(match[1], 10);
    if (num >= 1 && num <= maxIndex) {
      found.add(num);
    }
  }
  return Array.from(found).sort((a, b) => a - b);
}

/**
 * Runs hybrid search (vector + keyword FTS merged via RRF).
 * Falls back cleanly to dense-only RPC if the new migration isn't applied yet.
 */
export async function retrieveHybridContext(options: {
  query: string;
  userRole: UserRole;
  conferenceId?: string | null;
  matchCount?: number;
  minVectorSim?: number;
}): Promise<HybridSearchResult> {
  const startedAt = Date.now();
  const key = getValidGeminiKey();
  const matchCount = options.matchCount ?? 5;

  if (!key) {
    return {
      chunks: [],
      citations: [],
      contextText: "",
      retrievalMode: "fallback",
      latencyMs: Date.now() - startedAt,
    };
  }

  const queryEmbedding = await generateEmbedding(
    options.query,
    "RETRIEVAL_QUERY",
    key
  );

  // 1. Primary path: Hybrid Search (dense + keyword FTS via RRF)
  const { data: hybridDocs, error: hybridError } = await supabaseServer.rpc(
    "hybrid_search_chatbot_documents",
    {
      query_text: options.query,
      query_embedding: queryEmbedding,
      user_role: options.userRole,
      filter_conf_id: options.conferenceId ?? null,
      match_count: matchCount,
      rrf_k: 60,
      min_vector_sim: options.minVectorSim ?? 0.3,
    }
  );

  if (!hybridError && Array.isArray(hybridDocs)) {
    const chunks = hybridDocs as RetrievedChunk[];
    const { contextText, citations } = formatContextWithCitations(chunks);
    return {
      chunks,
      citations,
      contextText,
      retrievalMode: "hybrid_rrf",
      latencyMs: Date.now() - startedAt,
    };
  }

  if (hybridError) {
    console.warn(
      "[chatbot/rag] hybrid_search_chatbot_documents failed, falling back to dense:",
      hybridError.message
    );
  }

  // 2. Fallback path: legacy dense-only RPC
  const { data: denseDocs } = await supabaseServer.rpc(
    "match_chatbot_documents",
    {
      query_embedding: queryEmbedding,
      match_threshold: 0.45,
      match_count: matchCount,
    }
  );

  const chunks: RetrievedChunk[] = (denseDocs ?? []).map(
    (d: {
      id: string;
      content: string;
      metadata?: RetrievedChunk["metadata"];
      similarity?: number;
    }) => ({
      id: d.id,
      content: d.content,
      metadata: d.metadata ?? {},
      source_type: d.metadata?.type ?? "faq",
      conference_id: null,
      vector_score: d.similarity ?? 0,
      keyword_score: 0,
      rrf_score: d.similarity ?? 0,
    })
  );

  const { contextText, citations } = formatContextWithCitations(chunks);
  return {
    chunks,
    citations,
    contextText,
    retrievalMode: "dense_only",
    latencyMs: Date.now() - startedAt,
  };
}

/**
 * Non-fatal query log writer for observability & RAG evaluation.
 */
export async function logChatbotQuery(entry: {
  sessionId: string | null;
  userId: string | null;
  userRole: UserRole;
  conferenceId?: string | null;
  query: string;
  retrievalMode: "hybrid_rrf" | "dense_only" | "fallback";
  citations: Citation[];
  citationsUsed: number[];
  abstained: boolean;
  retrievalLatencyMs: number;
  generationLatencyMs: number;
  totalLatencyMs: number;
  model: string;
}): Promise<string | null> {
  try {
    const payload = {
      session_id: entry.sessionId,
      user_id: entry.userId,
      user_role: entry.userRole,
      conference_id: entry.conferenceId ?? null,
      query: entry.query,
      retrieval_mode: entry.retrievalMode,
      retrieved_doc_ids: entry.citations.map((c) => c.documentId),
      retrieval_scores: entry.citations.map((c) => ({
        index: c.index,
        vector_score: c.vectorScore,
        keyword_score: c.keywordScore,
        rrf_score: c.rrfScore,
      })),
      citations_offered: entry.citations,
      citations_used: entry.citationsUsed,
      abstained: entry.abstained,
      retrieval_latency_ms: entry.retrievalLatencyMs,
      generation_latency_ms: entry.generationLatencyMs,
      total_latency_ms: entry.totalLatencyMs,
      model: entry.model,
    };

    let { data, error } = await supabaseServer
      .from("chatbot_query_logs")
      .insert(payload)
      .select("id")
      .single();

    // Retry without session_id if stale FK caused 23503
    if (error?.code === "23503" && payload.session_id) {
      ({ data, error } = await supabaseServer
        .from("chatbot_query_logs")
        .insert({ ...payload, session_id: null })
        .select("id")
        .single());
    }

    if (error) {
      console.warn("[chatbot/rag] Failed to log query (non-fatal):", error.message);
      return null;
    }
    return (data?.id as string) ?? null;
  } catch (err) {
    console.warn("[chatbot/rag] Failed to log query (non-fatal):", err);
    return null;
  }
}
