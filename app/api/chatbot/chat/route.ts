// ============================================================
// Confairo Chatbot — /api/chatbot/chat
// POST: SSE streaming chat with Hybrid RAG (vector + FTS RRF),
// inline source citations, abstention guard, and query logging.
// ============================================================
import { NextRequest, NextResponse } from "next/server";
import { GoogleGenAI } from "@google/genai";
import { supabaseServer, createServerSupabaseClient } from "@/lib/supabase/server";
import { getValidGeminiKey } from "@/lib/chatbot/embeddings";
import {
  extractUsedCitationIndices,
  logChatbotQuery,
  retrieveHybridContext,
} from "@/lib/chatbot/rag";
import type { Citation, UserRole } from "@/lib/chatbot/types";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ── Rate Limiter (in-memory, per-IP) ─────────────────────────
const rateLimitMap = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_RPM = parseInt(process.env.CHATBOT_RATE_LIMIT_RPM ?? "20");

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(ip);
  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(ip, { count: 1, resetAt: now + 60_000 });
    return true;
  }
  if (entry.count >= RATE_LIMIT_RPM) return false;
  entry.count++;
  return true;
}

// ── Input Sanitizer ───────────────────────────────────────────
function sanitize(input: string): string {
  return input
    .replace(/<[^>]*>/g, "")
    .replace(/[^\p{L}\p{N}\s.,!?'"@#$%&*()\-+=:;/\\[\]{}]/gu, "")
    .trim()
    .slice(0, 2000);
}

// ── Citation-Grounded System Prompt ───────────────────────────
function buildSystemPrompt(userRole: UserRole, ragContext: string): string {
  const roleContext =
    ({
      organizer:
        "The user is a conference ORGANIZER. They manage conferences, review workflows, submissions, and program committees. Help them with organizing tasks, setting up conferences, managing reviewers, and handling submissions.",
      reviewer:
        "The user is a REVIEWER. They evaluate paper submissions. Help them understand the review process, deadlines, and how to submit reviews on Confairo.",
      admin:
        "The user is a platform ADMIN. They have full access to Confairo. Help them with platform management, settings, and troubleshooting.",
      participant:
        "The user is a PARTICIPANT/RESEARCHER. They submit papers and attend conferences. Help them with submissions, deadlines, registration, and conference discovery.",
      guest:
        "The user is not logged in. Provide general guidance about Confairo and encourage them to sign up for personalized features.",
    } as Record<string, string>)[userRole] ?? "The user is a guest visitor.";

  const groundingBlock = ragContext
    ? `\n## Retrieved Knowledge Base Sources\nUse these numbered sources as your ONLY source of truth for specific conferences, dates, fees, and policies:\n\n${ragContext}\n`
    : `\n## Retrieved Knowledge Base Sources\nNo relevant documents were retrieved for this query.\n`;

  return `You are Confairo AI, an intelligent assistant for Confairo — an academic conference management platform.

Your role: ${roleContext}
${groundingBlock}
## Grounding & Citation Rules
1. Whenever you state a fact, deadline, fee, or instruction from the sources above, cite it inline using square brackets, e.g. [1] or [1][2].
2. ONLY cite source numbers that actually appear in the Retrieved Knowledge Base Sources section above.
3. NEVER invent or guess conference names, deadlines, fees, URLs, or policies.
4. If the retrieved sources do not contain enough information to answer a specific factual question (e.g., an exact deadline or fee not listed), explicitly say: "I don't have verified information on that in my knowledge base" and direct the user to the relevant Confairo dashboard page or the conference page.
5. For navigation, refer to specific Dashboard sections: Dashboard → Participant, Dashboard → Organizer, Dashboard → Reviewer, or Dashboard → Billing.
6. Keep responses concise (under 350 words), clear, and formatted with Markdown.
7. End with a helpful follow-up question or next step when appropriate.`;
}

// ── Abstention Detector (for observability) ───────────────────
function didAbstain(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes("don't have verified information") ||
    lower.includes("do not have verified information") ||
    lower.includes("don't have that information") ||
    lower.includes("not in my knowledge base")
  );
}

// ── Rule-based Fallback (when no Gemini key) ──────────────────
function getFallbackResponse(message: string): string {
  const lower = message.toLowerCase();
  if (lower.includes("submit") || lower.includes("paper") || lower.includes("upload")) {
    return "**Submitting a Paper on Confairo:**\n\n1. Go to **Dashboard → Participant**\n2. Click **Submit Paper**\n3. Select your target conference\n4. Fill in title, abstract, and keywords\n5. Upload your PDF (max 15MB)\n6. Add co-authors if needed\n7. Click **Submit**\n\nYou'll receive a confirmation email immediately. Is there a specific step you need help with?";
  }
  if (lower.includes("deadline") || lower.includes("due date")) {
    return "**Checking Deadlines:**\n\nGo to **Dashboard → Participant → My Submissions** to see all deadlines for your submitted papers.\n\nFor browsing all conference deadlines, visit the **Conferences** page and use the deadline filter.\n\nWould you like help finding a specific conference?";
  }
  if (lower.includes("conference") || lower.includes("find") || lower.includes("discover")) {
    return "**Discovering Conferences:**\n\nVisit the **Conferences** page (no login required) to browse all available conferences. You can filter by:\n- Research topic / keywords\n- Submission deadline\n- Conference date\n- Location / country\n\nWould you like to know more about a specific research area?";
  }
  if (lower.includes("review") || lower.includes("reviewer")) {
    return "**Review Process:**\n\nConfairo uses a **double-blind peer review** process. As a reviewer:\n1. Accept your invitation via email\n2. Go to **Dashboard → Reviewer**\n3. View assigned papers\n4. Submit reviews by the deadline\n\nEach paper typically receives 3 independent reviews. Is there something specific about the review process you'd like to know?";
  }
  if (lower.includes("register") || lower.includes("payment") || lower.includes("fee")) {
    return "**Registration & Payment:**\n\nRegistration fees are set by the conference organizer. To register:\n1. Go to **Dashboard → Billing**\n2. Select your conference\n3. Pay via Razorpay (cards, UPI, net banking)\n\nYou can download your invoice from the Billing section. Need help with a specific payment?";
  }
  if (lower.includes("hello") || lower.includes("hi") || lower.includes("hey")) {
    return "Hello! I'm **Confairo AI**, your conference management assistant.\n\nI can help you with:\n- Paper submission guidance\n- Conference discovery & deadlines\n- Submission status tracking\n- Platform FAQs & navigation\n\nWhat would you like to know?";
  }
  return "I'm here to help with Confairo — the academic conference management platform. I can assist with **paper submissions**, **conference discovery**, **deadlines**, **review processes**, and **platform navigation**.\n\nCould you be more specific about what you need help with?";
}

// ── Main POST Handler ─────────────────────────────────────────
export async function POST(req: NextRequest) {
  const requestStart = Date.now();

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0] ??
    req.headers.get("x-real-ip") ??
    "unknown";
  if (!checkRateLimit(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please slow down." },
      { status: 429 }
    );
  }

  try {
    const body = await req.json();
    const rawMessage: string = body.message ?? "";
    const sessionId: string | null = body.sessionId ?? null;
    const conferenceId: string | null =
      typeof body.conferenceId === "string" && UUID_REGEX.test(body.conferenceId)
        ? body.conferenceId
        : null;

    const message = sanitize(rawMessage);
    if (!message) {
      return NextResponse.json({ error: "Message is required" }, { status: 400 });
    }

    // ── Get user context ──────────────────────────────────────
    let userId: string | null = null;
    let userRole: UserRole = "guest";

    try {
      const supabase = await createServerSupabaseClient();
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (user) {
        userId = user.id;
        const { data: profile } = await supabase
          .from("profiles")
          .select("role")
          .eq("id", user.id)
          .single();
        if (profile?.role) userRole = profile.role as UserRole;
      }
    } catch {
      // Guest
    }

    // ── Ensure session exists in this database ────────────────
    let activeSessionId: string | null =
      typeof sessionId === "string" && UUID_REGEX.test(sessionId)
        ? sessionId
        : null;

    if (activeSessionId) {
      const { data: existingSession } = await supabaseServer
        .from("chatbot_sessions")
        .select("id")
        .eq("id", activeSessionId)
        .maybeSingle();
      if (!existingSession) {
        activeSessionId = null;
      }
    }

    if (!activeSessionId) {
      const { data: session } = await supabaseServer
        .from("chatbot_sessions")
        .insert({ user_id: userId, user_role: userRole })
        .select("id")
        .single();
      activeSessionId = session?.id ?? null;
    }

    // ── Fetch conversation history (last 10 messages) ─────────
    const conversationHistory: Array<{ role: string; content: string }> = [];
    if (activeSessionId) {
      const { data: history } = await supabaseServer
        .from("chatbot_messages")
        .select("role, content")
        .eq("session_id", activeSessionId)
        .order("created_at", { ascending: false })
        .limit(10);

      if (history) {
        conversationHistory.push(...history.reverse());
      }
    }

    // ── Save user message to DB (non-fatal) ──────────────────
    if (activeSessionId) {
      try {
        await supabaseServer.from("chatbot_messages").insert({
          session_id: activeSessionId,
          role: "user",
          content: message,
        });
      } catch {
        // Non-fatal
      }
    }

    const geminiKey = getValidGeminiKey();

    // ── Hybrid RAG Retrieval (dense + keyword FTS via RRF) ────
    let ragContext = "";
    let citations: Citation[] = [];
    let retrievalMode: "hybrid_rrf" | "dense_only" | "fallback" = "fallback";
    let retrievalLatencyMs = 0;

    if (geminiKey) {
      try {
        const ragResult = await retrieveHybridContext({
          query: message,
          userRole,
          conferenceId,
          matchCount: 5,
          minVectorSim: 0.3,
        });
        ragContext = ragResult.contextText;
        citations = ragResult.citations;
        retrievalMode = ragResult.retrievalMode;
        retrievalLatencyMs = ragResult.latencyMs;
      } catch (ragErr) {
        console.warn("Hybrid RAG search failed, continuing without context:", ragErr);
      }
    }

    // ── No valid Gemini key → rule-based fallback ─────────────
    if (!geminiKey) {
      const fallback = getFallbackResponse(message);

      if (activeSessionId) {
        void (async () => {
          try {
            await supabaseServer.from("chatbot_messages").insert({
              session_id: activeSessionId,
              role: "assistant",
              content: fallback,
            });
          } catch {
            // Non-fatal
          }
        })();
      }

      void logChatbotQuery({
        sessionId: activeSessionId,
        userId,
        userRole,
        conferenceId,
        query: message,
        retrievalMode: "fallback",
        citations: [],
        citationsUsed: [],
        abstained: false,
        retrievalLatencyMs: 0,
        generationLatencyMs: 0,
        totalLatencyMs: Date.now() - requestStart,
        model: "rule-fallback",
      });

      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        async start(controller) {
          const words = fallback.split(" ");
          for (const word of words) {
            const data = JSON.stringify({ type: "token", content: word + " " });
            controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            await new Promise((r) => setTimeout(r, 15));
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        },
      });

      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    // ── Gemini streaming with grounded citations ──────────────
    const modelName = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
    const genAI = new GoogleGenAI({ apiKey: geminiKey });

    const geminiHistory = conversationHistory
      .filter((m) => m.role === "user" || m.role === "assistant")
      .map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));

    const chat = genAI.chats.create({
      model: modelName,
      config: {
        systemInstruction: buildSystemPrompt(userRole, ragContext),
        maxOutputTokens: 1024,
        temperature: 0.3, // Lower temp for factual, citation-grounded answers
      },
      history: geminiHistory,
    });

    const encoder = new TextEncoder();
    let fullResponse = "";
    const genStart = Date.now();

    const stream = new ReadableStream({
      async start(controller) {
        try {
          const result = await chat.sendMessageStream({
            message,
          });

          for await (const chunk of result) {
            const token = chunk.text ?? "";
            if (token) {
              fullResponse += token;
              const data = JSON.stringify({ type: "token", content: token });
              controller.enqueue(encoder.encode(`data: ${data}\n\n`));
            }
          }

          const generationLatencyMs = Date.now() - genStart;
          const citationsUsed = extractUsedCitationIndices(
            fullResponse,
            citations.length
          );
          const referencedCitations = citations.filter((c) =>
            citationsUsed.includes(c.index)
          );

          // Emit structured citations metadata before [DONE]
          if (referencedCitations.length > 0) {
            const citePayload = JSON.stringify({
              type: "citations",
              citations: referencedCitations,
            });
            controller.enqueue(encoder.encode(`data: ${citePayload}\n\n`));
          }

          // Save assistant message & query log non-fatally
          if (activeSessionId && fullResponse) {
            void (async () => {
              try {
                await supabaseServer.from("chatbot_messages").insert({
                  session_id: activeSessionId,
                  role: "assistant",
                  content: fullResponse,
                });
              } catch {
                // Non-fatal
              }
            })();
          }

          const queryLogId = await logChatbotQuery({
            sessionId: activeSessionId,
            userId,
            userRole,
            conferenceId,
            query: message,
            retrievalMode,
            citations,
            citationsUsed,
            abstained: didAbstain(fullResponse),
            retrievalLatencyMs,
            generationLatencyMs,
            totalLatencyMs: Date.now() - requestStart,
            model: modelName,
          });

          if (queryLogId) {
            const metaPayload = JSON.stringify({
              type: "meta",
              queryLogId,
            });
            controller.enqueue(encoder.encode(`data: ${metaPayload}\n\n`));
          }

          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        } catch (err) {
          console.error("Gemini stream error:", err);
          const fallback = fullResponse || getFallbackResponse(message);
          if (!fullResponse) {
            const data = JSON.stringify({ type: "token", content: fallback });
            controller.enqueue(encoder.encode(`data: ${data}\n\n`));
          }
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Session-Id": activeSessionId ?? "",
      },
    });
  } catch (err: unknown) {
    console.error("[chatbot/chat POST]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
