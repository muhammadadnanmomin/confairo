// ============================================================
// Confairo AI Plagiarism Risk Detector — /api/plagiarism-check
// ZERO-FAILURE: Always returns a usable result.
// Flow: cooldown → cache → structural + AI → heuristic
// ============================================================
import { NextRequest, NextResponse } from "next/server";
import { createServerSupabaseClient, supabaseServer } from "@/lib/supabase/server";
import {
  callAI,
  extractTextFromBuffer,
  safeParseJSON,
  chunkTextWithOverlap,
  checkCooldown,
  recordRequest,
  getPlagiarismHeuristicFallback,
} from "@/lib/ai/provider";
import { checkAICredits, consumeAICredit, getAIUsage } from "@/lib/ai/credits";
import {
  callPlagiarismService,
  getPlagiarismServiceUrl,
  type FastAPICorpusDocument,
} from "@/lib/ai/plagiarismService";

// ── Constants ─────────────────────────────────────────────────
const MODEL_VERSION = "plagiarism-v3.0";
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_SUSPICIOUS_SECTIONS = 5;
const MAX_TEXT_CHARS = 200_000;
const STRUCTURAL_WEIGHT = 0.5;
const LLM_WEIGHT = 0.5;
const CACHE_TTL_MS = 48 * 60 * 60 * 1000;
const FALLBACK_CACHE_TTL_MS = 10 * 60 * 1000; // 10min for fallback

// ══════════════════════════════════════════════════════════════
// STRUCTURAL SIMILARITY ANALYSIS (runs 100% locally)
// ══════════════════════════════════════════════════════════════

function generateNgrams(text: string, n: number): Map<string, number> {
  const words = text.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter(Boolean);
  const ngrams = new Map<string, number>();
  for (let i = 0; i <= words.length - n; i++) {
    const gram = words.slice(i, i + n).join(" ");
    ngrams.set(gram, (ngrams.get(gram) || 0) + 1);
  }
  return ngrams;
}

function computeCosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0, nA = 0, nB = 0;
  for (const [key, valA] of a) { nA += valA * valA; dot += valA * (b.get(key) || 0); }
  for (const [, valB] of b) { nB += valB * valB; }
  const denom = Math.sqrt(nA) * Math.sqrt(nB);
  return denom === 0 ? 0 : dot / denom;
}

interface StructuralAnalysis {
  score: number;
  repetition_ratio: number;
  vocabulary_diversity: number;
  avg_chunk_similarity: number;
  template_phrase_count: number;
}

function analyzeStructural(text: string, chunks: string[]): StructuralAnalysis {
  // Repetition ratio
  const trigrams = generateNgrams(text, 3);
  let repeated = 0, total = 0;
  for (const [, count] of trigrams) { total++; if (count > 2) repeated++; }
  const repetitionRatio = total > 0 ? repeated / total : 0;

  // Vocabulary diversity
  const words = text.toLowerCase().replace(/[^\w\s]/g, "").split(/\s+/).filter(Boolean);
  const unique = new Set(words);
  const expectedTTR = Math.min(1, 0.05 + 0.95 / Math.sqrt(words.length / 100));
  const rawTTR = words.length > 0 ? unique.size / words.length : 1;
  const vocabDiv = Math.min(1, rawTTR / expectedTTR);

  // Inter-chunk cosine similarity
  let totalSim = 0, comparisons = 0;
  if (chunks.length >= 2) {
    const chunkNgrams = chunks.map((c) => generateNgrams(c, 3));
    for (let i = 0; i < chunkNgrams.length; i++)
      for (let j = i + 1; j < chunkNgrams.length; j++) {
        totalSim += computeCosineSimilarity(chunkNgrams[i], chunkNgrams[j]);
        comparisons++;
      }
  }
  const avgChunkSim = comparisons > 0 ? totalSim / comparisons : 0;

  // Template phrase detection
  const templates = [
    "it is worth noting", "it should be noted", "in this paper we",
    "the results show that", "in conclusion", "as mentioned above",
    "as shown in", "it can be seen", "on the other hand", "in order to",
    "it is important to note", "the purpose of this study",
    "the aim of this paper", "further research is needed",
    "the findings suggest", "based on the above", "as a result",
    "in the present study", "to the best of our knowledge",
    "plays an important role", "it is evident that", "in light of",
    "it has been shown", "according to the results",
  ];
  const lower = text.toLowerCase();
  let templateCount = 0;
  for (const p of templates) {
    const m = lower.match(new RegExp(p.replace(/\s+/g, "\\s+"), "gi"));
    if (m) templateCount += m.length;
  }
  const templateDensity = words.length > 0 ? (templateCount / words.length) * 1000 : 0;

  // Deterministic score formula
  const repScore = Math.min(100, repetitionRatio * 400);
  const vocScore = Math.max(0, (1 - vocabDiv) * 100);
  const simScore = Math.min(100, avgChunkSim * 200);
  const tmpScore = Math.min(100, templateDensity * 8);
  const score = Math.round(repScore * 0.25 + vocScore * 0.25 + simScore * 0.25 + tmpScore * 0.25);

  return {
    score: Math.max(0, Math.min(100, score)),
    repetition_ratio: Math.round(repetitionRatio * 100) / 100,
    vocabulary_diversity: Math.round(vocabDiv * 100) / 100,
    avg_chunk_similarity: Math.round(avgChunkSim * 100) / 100,
    template_phrase_count: templateCount,
  };
}

// ── Prepare text for LLM ──────────────────────────────────────
function prepareTextForLLM(text: string): string {
  const cleaned = text.slice(0, MAX_TEXT_CHARS);
  if (cleaned.length <= 30_000) return cleaned;
  const head = cleaned.slice(0, 12_000);
  const mid = cleaned.slice(Math.floor((cleaned.length - 10_000) / 2), Math.floor((cleaned.length - 10_000) / 2) + 10_000);
  const tail = cleaned.slice(-8_000);
  return [head, "\n\n[--- MIDDLE ---]\n\n", mid, "\n\n[--- CONCLUSION ---]\n\n", tail].join("");
}

// ── Risk helpers ──────────────────────────────────────────────
function computeRiskLevel(score: number): string {
  if (score < 30) return "Low";
  if (score < 70) return "Medium";
  return "High";
}

function getActionableMessage(level: string): string {
  if (level === "Low") return "✅ Low Risk — Minimal similarity patterns detected.";
  if (level === "Medium") return "⚠️ Medium Risk — Review highlighted sections carefully.";
  return "🚨 High Risk — Thorough manual review strongly recommended.";
}

// ── Cache helpers ─────────────────────────────────────────────
async function getCachedResult(submissionId: string) {
  try {
    const { data } = await supabaseServer
      .from("ai_plagiarism_checks")
      .select("result_data, model_used, model_version, created_at")
      .eq("submission_id", submissionId)
      .single();

    if (!data) return null;
    if (data.model_version !== MODEL_VERSION) return null;

    const age = Date.now() - new Date(data.created_at).getTime();
    const isFallback = data.model_used === "structural-only";
    if (age > (isFallback ? FALLBACK_CACHE_TTL_MS : CACHE_TTL_MS)) return null;

    return data;
  } catch { return null; }
}

async function cacheResult(submissionId: string, resultData: Record<string, any>, model: string) {
  try {
    await supabaseServer.from("ai_plagiarism_checks").upsert(
      {
        submission_id: submissionId,
        result_data: resultData,
        model_used: model,
        model_version: MODEL_VERSION,
        created_at: new Date().toISOString(),
      },
      { onConflict: "submission_id" }
    );
  } catch (err) { console.warn("Failed to cache plagiarism result:", err); }
}

// ── Main POST Handler ─────────────────────────────────────────
export async function POST(req: NextRequest) {
  try {
    // 1. Auth — only get userId, do NOT use profiles.role for permission
    let userId: string | null = null;
    try {
      const supabase = await createServerSupabaseClient();
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return NextResponse.json({ error: "Authentication required" }, { status: 401 });
      userId = user.id;
    } catch {
      return NextResponse.json({ error: "Authentication failed" }, { status: 401 });
    }

    // 2. Parse
    const body = await req.json();
    const { submissionId, forceRegenerate } = body;
    if (!submissionId) return NextResponse.json({ error: "submissionId is required" }, { status: 400 });

    // 3. Server-side cooldown
    if (forceRegenerate && userId) {
      const cd = checkCooldown(userId, `plagiarism:${submissionId}`);
      if (cd.blocked) {
        return NextResponse.json({
          success: false,
          cooldown: true,
          waitSeconds: Math.ceil(cd.waitMs / 1000),
          message: `Please wait ${Math.ceil(cd.waitMs / 1000)} seconds before re-analyzing.`,
        });
      }
    }

    // 4. Fetch conference_id early (needed for usage in all responses)
    const { data: submission } = await supabaseServer
      .from("paper_submissions")
      .select("conference_id")
      .eq("id", submissionId)
      .single();
    const conferenceId = submission?.conference_id;

    // 4b. Cache check
    if (!forceRegenerate) {
      const cached = await getCachedResult(submissionId);
      if (cached) {
        const usage = conferenceId ? await getAIUsage(conferenceId) : null;
        return NextResponse.json({
          success: true,
          result: cached.result_data,
          model: cached.model_used,
          source: cached.model_used === "structural-only" ? "fallback" : "cache",
          cached: true,
          cachedAt: cached.created_at,
          fallback: cached.model_used === "structural-only",
          usage: usage ? { used: usage.used_credits, total: usage.total_credits } : null,
        });
      }
    }

    // 5. Fetch paper
    const { data: paper, error: paperErr } = await supabaseServer
      .from("paper_submissions")
      .select("id, file_url, title, reviewer_id, conference_id")
      .eq("id", submissionId)
      .single();

    if (paperErr || !paper) return NextResponse.json({ error: "Submission not found" }, { status: 404 });

    // 5b. AI credit check — block BEFORE downloading/processing the file
    const creditCheck = await checkAICredits(paper.conference_id);
    if (!creditCheck.allowed) {
      return NextResponse.json({
        success: false,
        error: creditCheck.error,
        message: creditCheck.message,
        usage: creditCheck.usage
          ? { used: creditCheck.usage.used_credits, total: creditCheck.usage.total_credits }
          : null,
      }, { status: 429 });
    }

    // 5c. Permission — use organization_members as single source of truth
    const isAssignedReviewer = paper.reviewer_id === userId;

    // Fetch conference → organization_id
    const { data: conference } = await supabaseServer
      .from("conferences")
      .select("organization_id")
      .eq("id", paper.conference_id)
      .single();

    // Fetch organization membership for this user
    const { data: membership } = conference?.organization_id
      ? await supabaseServer
        .from("organization_members")
        .select("role")
        .eq("user_id", userId!)
        .eq("organization_id", conference.organization_id)
        .maybeSingle()
      : { data: null };

    const orgRole = membership?.role ?? null;
    const isOwner = orgRole === "owner";
    const isAdmin = orgRole === "admin";
    const isStaff = orgRole === "staff";
    const isOrganizer = isOwner || isAdmin || isStaff;

    console.log("[plagiarism-check] Permission check:", { userId, orgRole, isOwner, isAdmin, isStaff, isOrganizer, isAssignedReviewer });

    if (!isOrganizer && !isAssignedReviewer) {
      return NextResponse.json({ error: "Access restricted. You don't have access to this action." }, { status: 403 });
    }
    if (!paper.file_url) return NextResponse.json({ error: "No paper file uploaded" }, { status: 400 });

    // 6. Download + extract
    const fileRes = await fetch(paper.file_url);
    if (!fileRes.ok) return NextResponse.json({ error: "Failed to download paper" }, { status: 500 });

    const fileBuffer = Buffer.from(await fileRes.arrayBuffer());
    if (fileBuffer.length > MAX_FILE_SIZE) return NextResponse.json({ error: "File exceeds 10MB" }, { status: 400 });

    const fileName = paper.file_url.split("/").pop() || "paper.pdf";
    let rawText: string;
    try { rawText = await extractTextFromBuffer(fileBuffer, fileName); }
    catch (err: any) { return NextResponse.json({ error: err.message || "Text extraction failed" }, { status: 400 }); }

    if (!rawText || rawText.trim().length < 100) {
      return NextResponse.json({ error: "Insufficient text extracted" }, { status: 400 });
    }

    const cleanedText = rawText.slice(0, MAX_TEXT_CHARS);

    // 7. Structural analysis (always runs — 100% local)
    const chunks = chunkTextWithOverlap(cleanedText, 1800, 200);
    const structural = analyzeStructural(cleanedText, chunks);

    // 8. Record cooldown
    if (userId) recordRequest(userId, `plagiarism:${submissionId}`);

    // 8b. Primary path: Python FastAPI Hybrid Plagiarism Service (if configured)
    if (getPlagiarismServiceUrl()) {
      let corpus: FastAPICorpusDocument[] = [];
      try {
        const { data: peers } = await supabaseServer
          .from("paper_submissions")
          .select("id, title, abstract")
          .eq("conference_id", paper.conference_id)
          .neq("id", submissionId)
          .limit(10);

        corpus = (peers ?? [])
          .filter((p) => typeof p.abstract === "string" && p.abstract.trim().length >= 40)
          .map((p) => ({
            id: p.id,
            title: p.title || "Conference Submission",
            text: p.abstract!.trim(),
            url: null,
          }));
      } catch {
        corpus = [];
      }

      const pyResult = await callPlagiarismService({
        submissionId,
        title: paper.title || "",
        text: cleanedText,
        corpus,
        checkExternalApis: true,
        maxExternalResults: 6,
        mode: "hybrid",
      });

      if (pyResult) {
        const sections = pyResult.matched_spans
          .slice(0, MAX_SUSPICIOUS_SECTIONS)
          .map((span) => ({
            text: span.query_span.slice(0, 150),
            reason: `${span.match_type.replace("_", " ")} (${Math.round(span.combined_score * 100)}% combined: lex ${Math.round(span.lexical_score * 100)}%, sem ${Math.round(span.semantic_score * 100)}%) — ${span.source_title}`,
            source_url: span.source_url,
            source_type: span.source_type,
          }));

        const riskLevel = pyResult.risk_level;
        const resultData = {
          risk_score: pyResult.risk_score,
          risk_level: riskLevel,
          actionable_message: getActionableMessage(riskLevel),
          suspicious_sections: sections,
          insights: pyResult.matched_spans.length
            ? `Checked ${pyResult.sources_checked} internal/external academic source(s) in ${pyResult.latency_ms}ms using ${pyResult.embedding_backend}. Found ${pyResult.matched_spans.length} overlapping span pair(s).`
            : `Checked ${pyResult.sources_checked} internal/external academic source(s) in ${pyResult.latency_ms}ms using ${pyResult.embedding_backend}. No significant span overlaps detected.`,
          writing_quality: `Vocabulary diversity: ${Math.round(pyResult.stylometrics.vocabulary_diversity * 100)}%, repetition ratio: ${pyResult.stylometrics.repetition_ratio}, stylometric AI-likeness: ${pyResult.stylometrics.ai_risk_score}/100.`,
          structural_analysis: structural,
          llm_score: pyResult.risk_score,
          matched_spans: pyResult.matched_spans,
          stylometrics: pyResult.stylometrics,
          sources_checked: pyResult.sources_checked,
          embedding_backend: pyResult.embedding_backend,
          service_latency_ms: pyResult.latency_ms,
        };

        const modelUsed = `fastapi-hybrid:${pyResult.embedding_backend}`;
        await cacheResult(submissionId, resultData, modelUsed);

        if (paper.conference_id) {
          await consumeAICredit(paper.conference_id);
        }
        const freshUsage = paper.conference_id ? await getAIUsage(paper.conference_id) : null;

        return NextResponse.json({
          success: true,
          result: resultData,
          model: modelUsed,
          source: "fastapi",
          provider: "fastapi",
          modelVersion: MODEL_VERSION,
          cached: false,
          fallback: false,
          usage: freshUsage ? { used: freshUsage.used_credits, total: freshUsage.total_credits } : null,
        });
      }
    }

    // 9. Fallback path: LLM analysis (NEVER throws — returns null on failure)
    const llmText = prepareTextForLLM(cleanedText);
    const plagiarismPrompt = `You are an academic integrity assistant. Identify similarity patterns in research papers:
- Repetitive phrasing or sentence structures
- Generic or template-like academic writing  
- AI-generated or heavily paraphrased sections
- Unusually uniform writing style

You are NOT a plagiarism detector. Use "similarity patterns", "possible reuse", "generic phrasing".
NEVER say "plagiarism detected" or "copied from".

Structural analysis preliminary score: ${structural.score}/100.

Respond ONLY in valid JSON:
{
  "risk_score": <0-100>,
  "risk_level": "<Low | Medium | High>",
  "suspicious_sections": [{ "text": "<excerpt max 150 chars>", "reason": "<why flagged>" }],
  "insights": "<2-3 sentences on patterns found>",
  "writing_quality": "<originality assessment>"
}

Max ${MAX_SUSPICIOUS_SECTIONS} suspicious_sections. ONLY the JSON object.

Paper:
"""
${llmText}
"""`;

    const aiResult = await callAI({
      prompt: plagiarismPrompt,
      maxTokens: 2000,
      preferProvider: "auto",
      textLength: llmText.length,
      dedupKey: `plagiarism:${submissionId}`,
    });

    // 10. Build result — AI or heuristic fallback
    let resultData: Record<string, any>;
    let modelUsed: string;
    let source: string;
    let isFallback = false;

    if (aiResult) {
      const llmResult = safeParseJSON(aiResult.text);

      if (llmResult) {
        // Hybrid score (50% structural + 50% LLM)
        const llmScore = Math.max(0, Math.min(100, Number(llmResult.risk_score) || 50));
        const hybridScore = Math.round(structural.score * STRUCTURAL_WEIGHT + llmScore * LLM_WEIGHT);
        const finalScore = Math.max(0, Math.min(100, hybridScore));
        const riskLevel = computeRiskLevel(finalScore);

        let sections = Array.isArray(llmResult.suspicious_sections)
          ? llmResult.suspicious_sections.slice(0, MAX_SUSPICIOUS_SECTIONS)
          : [];
        sections = sections.filter((s: any) => s.text?.length > 20 && s.reason?.length > 10);

        resultData = {
          risk_score: finalScore,
          risk_level: riskLevel,
          actionable_message: getActionableMessage(riskLevel),
          suspicious_sections: sections,
          insights: llmResult.insights || "No specific patterns identified.",
          writing_quality: llmResult.writing_quality || "",
          structural_analysis: structural,
          llm_score: llmScore,
        };
        modelUsed = aiResult.model;
        source = aiResult.provider;
      } else {
        // AI returned unparseable response → structural-only fallback
        const fb = getPlagiarismHeuristicFallback(structural);
        resultData = fb;
        modelUsed = "structural-only";
        source = "fallback";
        isFallback = true;
      }
    } else {
      // All providers failed → structural-only fallback
      const fb = getPlagiarismHeuristicFallback(structural);
      resultData = fb;
      modelUsed = "structural-only";
      source = "fallback";
      isFallback = true;
    }

    // 11. Cache
    await cacheResult(submissionId, resultData, modelUsed);

    // 12. Consume 1 credit for any successful analysis (AI or fallback)
    if (paper.conference_id) {
      await consumeAICredit(paper.conference_id);
    }

    // 13. Fetch fresh usage after consumption
    const freshUsage = paper.conference_id ? await getAIUsage(paper.conference_id) : null;

    return NextResponse.json({
      success: true,
      result: resultData,
      model: modelUsed,
      source,
      provider: source === "fallback" ? null : source,
      modelVersion: MODEL_VERSION,
      cached: false,
      fallback: isFallback,
      message: isFallback
        ? "AI temporarily unavailable. Showing structural analysis only."
        : undefined,
      usage: freshUsage ? { used: freshUsage.used_credits, total: freshUsage.total_credits } : null,
    });
  } catch (err: any) {
    console.error("[plagiarism-check POST]", err);
    return NextResponse.json({
      success: false,
      error: "An unexpected error occurred. Please try again.",
    }, { status: 200 });
  }
}
