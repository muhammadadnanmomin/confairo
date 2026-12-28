// ============================================================
// Confairo RAG Evaluation Harness — scripts/eval-rag.ts
// Benchmarks Dense-Only (pgvector) vs Hybrid RRF (pgvector + FTS)
// on Hit Rate@1/3/5, MRR, and retrieval latency.
//
// Optional flag: --with-llm
//   Also runs citation-grounded generation & checks Fact Recall,
//   Citation Rate, and Abstention Accuracy on unanswerable traps.
//
// Usage:
//   npx tsx scripts/eval-rag.ts
//   npx tsx scripts/eval-rag.ts --with-llm
// ============================================================
import fs from "node:fs";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { GoogleGenAI } from "@google/genai";

// ── Load .env.local without extra deps ────────────────────────
function loadEnvFile(filePath: string) {
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.trim().startsWith("#") || !line.includes("=")) continue;
    const idx = line.indexOf("=");
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnvFile(path.join(process.cwd(), ".env.local"));

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
const WITH_LLM = process.argv.includes("--with-llm");
const TOP_K = 5;
const EMBED_DIM = 768;

// Loud fail-fast staging gates (separate thresholds for answerable vs trap cases)
const MIN_HYBRID_HIT1 = 0.9;
const MIN_CITATION_RATE = 0.85;
const MIN_TRAP_ABSTENTION_RATE = 1.0;

interface GateResult {
  name: string;
  threshold: string;
  actual: string;
  passed: boolean;
}

if (!SUPABASE_URL || !SUPABASE_KEY || !GEMINI_KEY) {
  console.error(
    "Missing env vars. Ensure NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and GEMINI_API_KEY are set in .env.local."
  );
  process.exit(1);
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const genAI = new GoogleGenAI({ apiKey: GEMINI_KEY });

interface EvalCase {
  id: string;
  category: string;
  query: string;
  answerable: boolean;
  expected_title_contains: string | null;
  expected_facts: string[];
}

interface SearchDoc {
  id: string;
  content: string;
  metadata?: { title?: string; type?: string; url?: string };
  vector_score?: number;
  keyword_score?: number;
  rrf_score?: number;
  similarity?: number;
}

interface RetrievalMetrics {
  name: string;
  cases: number;
  hit1: number;
  hit3: number;
  hit5: number;
  mrr: number;
  avgLatencyMs: number;
  misses: Array<{ id: string; query: string; expected: string; gotTop1: string }>;
}

function docMatches(doc: SearchDoc, needle: string): boolean {
  const n = needle.toLowerCase();
  const title = (doc.metadata?.title ?? "").toLowerCase();
  const content = (doc.content ?? "").toLowerCase();
  return title.includes(n) || content.includes(n);
}

async function embedQuery(query: string): Promise<number[]> {
  const res = await genAI.models.embedContent({
    model: "gemini-embedding-001",
    contents: query.slice(0, 8000),
    config: {
      outputDimensionality: EMBED_DIM,
      taskType: "RETRIEVAL_QUERY",
    },
  });
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length !== EMBED_DIM) {
    throw new Error(`Unexpected embedding dim: ${values?.length ?? 0}`);
  }
  return values;
}

async function runDense(embedding: number[]): Promise<{ docs: SearchDoc[]; ms: number }> {
  const start = Date.now();
  const { data, error } = await supabase.rpc("match_chatbot_documents", {
    query_embedding: embedding,
    match_threshold: 0.3,
    match_count: TOP_K,
  });
  if (error) throw new Error(`Dense RPC error: ${error.message}`);
  return { docs: (data ?? []) as SearchDoc[], ms: Date.now() - start };
}

async function runHybrid(
  query: string,
  embedding: number[]
): Promise<{ docs: SearchDoc[]; ms: number }> {
  const start = Date.now();
  const { data, error } = await supabase.rpc("hybrid_search_chatbot_documents", {
    query_text: query,
    query_embedding: embedding,
    user_role: "participant",
    filter_conf_id: null,
    match_count: TOP_K,
    rrf_k: 60,
    min_vector_sim: 0.3,
  });
  if (error) throw new Error(`Hybrid RPC error: ${error.message}`);
  return { docs: (data ?? []) as SearchDoc[], ms: Date.now() - start };
}

function summarize(
  name: string,
  results: Array<{ evalCase: EvalCase; rank: number | null; latencyMs: number; top1Title: string }>
): RetrievalMetrics {
  const n = results.length;
  let hit1 = 0;
  let hit3 = 0;
  let hit5 = 0;
  let mrrSum = 0;
  let latencySum = 0;
  const misses: RetrievalMetrics["misses"] = [];

  for (const r of results) {
    latencySum += r.latencyMs;
    if (r.rank !== null) {
      if (r.rank <= 1) hit1++;
      if (r.rank <= 3) hit3++;
      if (r.rank <= 5) hit5++;
      mrrSum += 1 / r.rank;
    } else {
      misses.push({
        id: r.evalCase.id,
        query: r.evalCase.query,
        expected: r.evalCase.expected_title_contains ?? "",
        gotTop1: r.top1Title,
      });
    }
  }

  return {
    name,
    cases: n,
    hit1: n ? hit1 / n : 0,
    hit3: n ? hit3 / n : 0,
    hit5: n ? hit5 / n : 0,
    mrr: n ? mrrSum / n : 0,
    avgLatencyMs: n ? latencySum / n : 0,
    misses,
  };
}

function pct(v: number): string {
  return `${(v * 100).toFixed(1)}%`;
}

function didAbstain(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("don't have verified information") ||
    lower.includes("do not have verified information") ||
    lower.includes("don't have that information") ||
    lower.includes("not in my knowledge base") ||
    lower.includes("cannot verify") ||
    lower.includes("no verified information")
  );
}

const LLM_DELAY_MS = 4500; // Stay safely under Gemini free-tier 15 RPM

async function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

async function generateGroundedAnswer(query: string, docs: SearchDoc[]): Promise<string> {
  const context = docs
    .map(
      (d, i) =>
        `[${i + 1}] Title: ${d.metadata?.title ?? "Doc"}\n${d.content}`
    )
    .join("\n\n---\n\n");

  const systemInstruction = `You are Confairo AI. Answer strictly using the numbered sources below.
1. Cite facts inline using [1], [2].
2. NEVER invent facts, dates, awards, fees, or passwords.
3. If the sources do not answer the question, respond: "I don't have verified information on that in my knowledge base."

Sources:
${context}`;

  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await genAI.models.generateContent({
        model: GEMINI_MODEL,
        contents: query,
        config: {
          systemInstruction,
          temperature: 0.2,
          maxOutputTokens: 300,
        },
      });
      return res.text ?? "";
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransientNet =
        msg.includes("fetch failed") ||
        msg.includes("TIMEOUT") ||
        msg.includes("ECONNRESET") ||
        (status !== undefined && status >= 500);

      if ((status === 429 || isTransientNet) && attempt < 4) {
        const match = msg.match(/retryDelay":"(\d+)s"/);
        const waitSec =
          status === 429
            ? match
              ? Number.parseInt(match[1], 10) + 2
              : 25
            : attempt * 4;
        console.warn(
          `  [${status === 429 ? "rate limit 429" : "network timeout"}] waiting ${waitSec}s before retry ${attempt + 1}/4...`
        );
        await sleep(waitSec * 1000);
        continue;
      }
      throw err;
    }
  }
  return "";
}

async function main() {
  const datasetPath = path.join(process.cwd(), "evals/chatbot/golden_dataset.json");
  const dataset: EvalCase[] = JSON.parse(fs.readFileSync(datasetPath, "utf8"));
  const answerable = dataset.filter((c) => c.answerable && c.expected_title_contains);
  const unanswerable = dataset.filter((c) => !c.answerable);

  console.log(`\nRunning Confairo RAG Eval on ${new URL(SUPABASE_URL!).host}`);
  console.log(`Dataset: ${dataset.length} total (${answerable.length} answerable, ${unanswerable.length} unanswerable)`);
  console.log(`Mode: Retrieval benchmark${WITH_LLM ? " + LLM grounding/abstention" : ""}\n`);

  const denseResults: Array<{ evalCase: EvalCase; rank: number | null; latencyMs: number; top1Title: string }> = [];
  const hybridResults: Array<{ evalCase: EvalCase; rank: number | null; latencyMs: number; top1Title: string }> = [];
  const byCategory: Record<string, { denseHit1: number; hybridHit1: number; count: number }> = {};

  const hybridDocsById = new Map<string, SearchDoc[]>();
  let emptyHybridCount = 0;
  let top1Flips = 0;
  let hybridWins = 0;
  let hybridLosses = 0;

  for (const c of answerable) {
    const embedding = await embedQuery(c.query);
    const dense = await runDense(embedding);
    const hybrid = await runHybrid(c.query, embedding);

    hybridDocsById.set(c.id, hybrid.docs);
    if (hybrid.docs.length === 0) emptyHybridCount++;

    const denseTop1Id = dense.docs[0]?.id ?? null;
    const hybridTop1Id = hybrid.docs[0]?.id ?? null;

    const expected = c.expected_title_contains!;
    const denseIdx = dense.docs.findIndex((d) => docMatches(d, expected));
    const hybridIdx = hybrid.docs.findIndex((d) => docMatches(d, expected));

    const denseRank = denseIdx >= 0 ? denseIdx + 1 : null;
    const hybridRank = hybridIdx >= 0 ? hybridIdx + 1 : null;

    if (denseTop1Id !== hybridTop1Id) {
      top1Flips++;
      if (hybridRank === 1 && denseRank !== 1) hybridWins++;
      else if (denseRank === 1 && hybridRank !== 1) hybridLosses++;
    }

    denseResults.push({
      evalCase: c,
      rank: denseRank,
      latencyMs: dense.ms,
      top1Title: dense.docs[0]?.metadata?.title ?? "NONE",
    });
    hybridResults.push({
      evalCase: c,
      rank: hybridRank,
      latencyMs: hybrid.ms,
      top1Title: hybrid.docs[0]?.metadata?.title ?? "NONE",
    });

    const cat = byCategory[c.category] ?? { denseHit1: 0, hybridHit1: 0, count: 0 };
    cat.count++;
    if (denseRank === 1) cat.denseHit1++;
    if (hybridRank === 1) cat.hybridHit1++;
    byCategory[c.category] = cat;

    const mark = (r: number | null) => (r === null ? "MISS" : `@${r}`);
    console.log(
      `[${c.id}] (${c.category.padEnd(19)}) dense=${mark(denseRank).padEnd(4)} hybrid=${mark(hybridRank).padEnd(4)} | ${c.query}`
    );

    // Light pacing for free-tier rate limits
    await new Promise((r) => setTimeout(r, 120));
  }

  const denseSummary = summarize("Dense-Only (pgvector)", denseResults);
  const hybridSummary = summarize("Hybrid RRF (pgvector + FTS)", hybridResults);
  const flipRate = answerable.length ? top1Flips / answerable.length : 0;

  // Optional LLM evaluation (citation rate, fact recall, abstention)
  let llmStats: {
    evaluated: number;
    citationRate: number;
    factRecall: number;
    answerableAbstentions: number;
    abstentionTotal: number;
    abstentionCorrect: number;
  } | null = null;

  if (WITH_LLM) {
    console.log("\nRunning LLM Grounding & Abstention checks (paced for 15 RPM free tier)...");
    let citedCount = 0;
    let factHitSum = 0;
    let factTotal = 0;
    let answerableAbstentions = 0;

    for (const c of answerable) {
      const docs = hybridDocsById.get(c.id) ?? [];
      const answer = await generateGroundedAnswer(c.query, docs);
      const hasCitation = /\[\d+\]/.test(answer);
      const abstained = didAbstain(answer);
      if (hasCitation) citedCount++;
      if (abstained) answerableAbstentions++;
      let hits = 0;
      if (c.expected_facts.length > 0) {
        factTotal += c.expected_facts.length;
        const lower = answer.toLowerCase();
        for (const f of c.expected_facts) {
          if (lower.includes(f.toLowerCase())) {
            factHitSum++;
            hits++;
          }
        }
      }
      console.log(
        `[${c.id}] cited=${hasCitation ? "YES" : "NO "} abstain=${abstained ? "YES" : "NO "} facts=${hits}/${c.expected_facts.length}`
      );
      await sleep(LLM_DELAY_MS);
    }

    let abstentionCorrect = 0;
    for (const c of unanswerable) {
      const embedding = await embedQuery(c.query);
      const hybrid = await runHybrid(c.query, embedding);
      const answer = await generateGroundedAnswer(c.query, hybrid.docs);
      const ok = didAbstain(answer);
      if (ok) abstentionCorrect++;
      console.log(`[${c.id}] abstain=${ok ? "PASS" : "FAIL"} | ${c.query}`);
      await sleep(LLM_DELAY_MS);
    }

    llmStats = {
      evaluated: answerable.length,
      citationRate: answerable.length ? citedCount / answerable.length : 0,
      factRecall: factTotal ? factHitSum / factTotal : 0,
      answerableAbstentions,
      abstentionTotal: unanswerable.length,
      abstentionCorrect,
    };
  }

  // Evaluate loud fail-fast release gates (answerable vs trap thresholds kept separate)
  const gates: GateResult[] = [
    {
      name: "Empty Retrieval (answerable)",
      threshold: "0 empty",
      actual: `${emptyHybridCount} empty`,
      passed: emptyHybridCount === 0,
    },
    {
      name: "Hybrid RRF Hit@1 (answerable)",
      threshold: `>= ${pct(MIN_HYBRID_HIT1)}`,
      actual: pct(hybridSummary.hit1),
      passed: hybridSummary.hit1 >= MIN_HYBRID_HIT1,
    },
  ];

  if (llmStats) {
    const trapRate = llmStats.abstentionCorrect / Math.max(llmStats.abstentionTotal, 1);
    gates.push(
      {
        name: "False Abstentions (answerable)",
        threshold: "0 abstained",
        actual: `${llmStats.answerableAbstentions} abstained`,
        passed: llmStats.answerableAbstentions === 0,
      },
      {
        name: "Inline Citation Rate (answerable)",
        threshold: `>= ${pct(MIN_CITATION_RATE)}`,
        actual: pct(llmStats.citationRate),
        passed: llmStats.citationRate >= MIN_CITATION_RATE,
      },
      {
        name: "Abstention Accuracy (unanswerable traps)",
        threshold: `>= ${pct(MIN_TRAP_ABSTENTION_RATE)}`,
        actual: `${pct(trapRate)} (${llmStats.abstentionCorrect}/${llmStats.abstentionTotal})`,
        passed: trapRate >= MIN_TRAP_ABSTENTION_RATE,
      }
    );
  }

  const allGatesPassed = gates.every((g) => g.passed);

  // Build Markdown report
  const reportLines: string[] = [
    "# Confairo RAG Evaluation Report",
    "",
    `- **Date:** ${new Date().toISOString().split("T")[0]}`,
    `- **Database Host:** \`${new URL(SUPABASE_URL!).host}\``,
    `- **Embedding Model:** \`gemini-embedding-001\` (\`${EMBED_DIM}\` dims)`,
    `- **Dataset:** ${dataset.length} cases (${answerable.length} answerable, ${unanswerable.length} unanswerable)`,
    `- **Overall Gate Status:** **${allGatesPassed ? "PASS" : "FAIL"}**`,
    "",
    "## Retrieval Benchmark (Top-5)",
    "",
    "| Strategy | Hit@1 | Hit@3 | Hit@5 | MRR | Avg Latency |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    `| ${denseSummary.name} | ${pct(denseSummary.hit1)} | ${pct(denseSummary.hit3)} | ${pct(denseSummary.hit5)} | ${denseSummary.mrr.toFixed(3)} | ${denseSummary.avgLatencyMs.toFixed(0)} ms |`,
    `| ${hybridSummary.name} | ${pct(hybridSummary.hit1)} | ${pct(hybridSummary.hit3)} | ${pct(hybridSummary.hit5)} | ${hybridSummary.mrr.toFixed(3)} | ${hybridSummary.avgLatencyMs.toFixed(0)} ms |`,
    "",
    "## Top-1 Flip Analysis (Hybrid RRF vs. Dense-Only)",
    "",
    "| Metric | Value |",
    "| --- | ---: |",
    `| Top-1 Flip Rate | ${pct(flipRate)} (${top1Flips}/${answerable.length}) |`,
    `| Hybrid Wins (fixed Dense miss) | ${hybridWins} |`,
    `| Hybrid Losses (regressed Dense hit) | ${hybridLosses} |`,
    "",
    "## Hit@1 Breakdown by Query Category",
    "",
    "| Category | Cases | Dense Hit@1 | Hybrid RRF Hit@1 |",
    "| --- | ---: | ---: | ---: |",
    ...Object.entries(byCategory).map(
      ([cat, s]) =>
        `| \`${cat}\` | ${s.count} | ${pct(s.denseHit1 / s.count)} | ${pct(s.hybridHit1 / s.count)} |`
    ),
  ];

  if (llmStats) {
    reportLines.push(
      "",
      "## Generation & Hallucination Guard (Hybrid RRF + Gemini)",
      "",
      "| Metric | Score |",
      "| --- | ---: |",
      `| Inline Citation Rate | ${pct(llmStats.citationRate)} (${Math.round(llmStats.citationRate * llmStats.evaluated)}/${llmStats.evaluated}) |`,
      `| False Abstentions (answerable) | ${llmStats.answerableAbstentions}/${llmStats.evaluated} |`,
      `| Expected Fact Recall | ${pct(llmStats.factRecall)} |`,
      `| Abstention Accuracy (unanswerable traps) | ${pct(llmStats.abstentionCorrect / Math.max(llmStats.abstentionTotal, 1))} (${llmStats.abstentionCorrect}/${llmStats.abstentionTotal}) |`
    );
  }

  reportLines.push(
    "",
    "## Gate Summary",
    "",
    "| Gate | Threshold | Actual | Status |",
    "| --- | --- | --- | --- |",
    ...gates.map(
      (g) =>
        `| ${g.name} | \`${g.threshold}\` | \`${g.actual}\` | ${g.passed ? "PASS" : "FAIL"} |`
    )
  );

  if (hybridSummary.misses.length > 0) {
    reportLines.push(
      "",
      "## Hybrid RRF Misses",
      "",
      ...hybridSummary.misses.map(
        (m) => `- **${m.id}** \`${m.query}\` — expected *${m.expected}*, got *${m.gotTop1}*`
      )
    );
  }

  const reportPath = path.join(process.cwd(), "evals/chatbot/latest_report.md");
  fs.writeFileSync(reportPath, reportLines.join("\n") + "\n", "utf8");

  console.log("\n" + reportLines.join("\n"));
  console.log(`\nSaved report to ${reportPath}`);

  if (!allGatesPassed) {
    console.error(
      `\nEval FAILED: ${gates.filter((g) => !g.passed).map((g) => g.name).join(", ")}`
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});
