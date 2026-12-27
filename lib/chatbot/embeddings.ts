// ============================================================
// Confairo Chatbot — Shared Embedding Helper
// Always pins outputDimensionality to 768 to match pgvector(768)
// in public.chatbot_documents.
// ============================================================
import { GoogleGenAI } from "@google/genai";

export const EMBEDDING_MODEL = "gemini-embedding-001";
export const EMBEDDING_DIMENSION = 768;
const MAX_EMBED_CHARS = 8000;

export type EmbeddingTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export function getValidGeminiKey(): string | null {
  const key = process.env.GEMINI_API_KEY ?? "";
  if (!key || key === "your-gemini-api-key-here" || key.length < 20) {
    return null;
  }
  return key;
}

/**
 * Generates a 768-dim normalized embedding vector using Gemini.
 * Using distinct task types for documents vs queries improves retrieval quality.
 */
export async function generateEmbedding(
  text: string,
  taskType: EmbeddingTask,
  apiKey?: string
): Promise<number[]> {
  const key = apiKey ?? getValidGeminiKey();
  if (!key) {
    throw new Error("GEMINI_API_KEY is missing or invalid");
  }

  const cleaned = text.replace(/\s+/g, " ").trim().slice(0, MAX_EMBED_CHARS);
  if (!cleaned) {
    throw new Error("Cannot embed empty text");
  }

  const genAI = new GoogleGenAI({ apiKey: key });
  const result = await genAI.models.embedContent({
    model: EMBEDDING_MODEL,
    contents: cleaned,
    config: {
      outputDimensionality: EMBEDDING_DIMENSION,
      taskType,
    },
  });

  const values = result.embeddings?.[0]?.values;
  if (!values || values.length !== EMBEDDING_DIMENSION) {
    throw new Error(
      `Unexpected embedding dimension: got ${values?.length ?? 0}, expected ${EMBEDDING_DIMENSION}`
    );
  }

  return values;
}
