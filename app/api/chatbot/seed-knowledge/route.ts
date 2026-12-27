// ============================================================
// Confairo Chatbot — /api/chatbot/seed-knowledge
// POST: Admin — ingest RAG knowledge base with 768-dim Gemini embeddings
// Supports live published/approved conferences + FAQ/guides + custom docs.
// ============================================================
import { NextRequest, NextResponse } from "next/server";
import { supabaseServer, createServerSupabaseClient } from "@/lib/supabase/server";
import { buildKnowledgeDocuments } from "@/lib/chatbot/mockData";
import { generateEmbedding, getValidGeminiKey } from "@/lib/chatbot/embeddings";
import { DEFAULT_ALLOWED_ROLES } from "@/lib/chatbot/rag";
import {
  buildLiveConferenceDocuments,
  type KnowledgeDocInput,
} from "@/lib/chatbot/ingestConferences";

// ── POST /api/chatbot/seed-knowledge ─────────────────────────
export async function POST(req: NextRequest) {
  try {
    // Verify admin
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: profile } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profile?.role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    const geminiKey = getValidGeminiKey();
    if (!geminiKey) {
      return NextResponse.json(
        { error: "GEMINI_API_KEY not configured — cannot generate embeddings" },
        { status: 503 }
      );
    }

    let body: {
      documents?: Array<{
        content: string;
        metadata: KnowledgeDocInput["metadata"];
        sourceId?: string;
        conferenceId?: string | null;
        allowedRoles?: KnowledgeDocInput["allowedRoles"];
      }>;
      includeLiveConferences?: boolean;
      includeMock?: boolean;
      replaceExisting?: boolean;
    } = {};

    try {
      body = (await req.json()) ?? {};
    } catch {
      body = {};
    }

    const includeLiveConferences = body.includeLiveConferences ?? true;
    const includeMock = body.includeMock ?? true;
    const replaceExisting = body.replaceExisting ?? false;

    const docsToIngest: KnowledgeDocInput[] = [];

    if (body.documents?.length) {
      body.documents.forEach((doc, idx) => {
        const type = doc.metadata?.type ?? "faq";
        docsToIngest.push({
          content: doc.content,
          sourceType: type,
          sourceId: doc.sourceId ?? `custom:${idx}:${doc.metadata?.title ?? "doc"}`,
          conferenceId: doc.conferenceId ?? null,
          allowedRoles: doc.allowedRoles ?? DEFAULT_ALLOWED_ROLES,
          metadata: {
            type,
            title: doc.metadata?.title ?? "Custom Document",
            source: doc.metadata?.source ?? "custom",
            url: doc.metadata?.url,
            tags: doc.metadata?.tags,
          },
        });
      });
    } else {
      if (includeLiveConferences) {
        const liveDocs = await buildLiveConferenceDocuments();
        docsToIngest.push(...liveDocs);
      }

      if (includeMock) {
        const mockDocs = buildKnowledgeDocuments();
        mockDocs.forEach((doc, idx) => {
          const type = doc.metadata?.type ?? "faq";
          docsToIngest.push({
            content: doc.content,
            sourceType: type,
            sourceId: `mock:${type}:${idx}`,
            conferenceId: null,
            allowedRoles: DEFAULT_ALLOWED_ROLES,
            metadata: {
              type,
              title: doc.metadata?.title ?? "Confairo Guide",
              source: doc.metadata?.source ?? "platform_docs",
              tags: doc.metadata?.tags,
            },
          });
        });
      }
    }

    if (replaceExisting) {
      await supabaseServer
        .from("chatbot_documents")
        .delete()
        .neq("id", "00000000-0000-0000-0000-000000000000");
    }

    let inserted = 0;
    let failed = 0;
    const errors: Array<{ title: string; error: string }> = [];

    for (const doc of docsToIngest) {
      try {
        const embedding = await generateEmbedding(
          `${doc.metadata.title}\n${doc.content}`,
          "RETRIEVAL_DOCUMENT",
          geminiKey
        );

        // Remove previous version of same source_id so re-seeding is idempotent
        if (!replaceExisting && doc.sourceId) {
          await supabaseServer
            .from("chatbot_documents")
            .delete()
            .eq("source_id", doc.sourceId);
        }

        const { error } = await supabaseServer.from("chatbot_documents").insert({
          content: doc.content,
          embedding,
          source_type: doc.sourceType,
          source_id: doc.sourceId,
          conference_id: doc.conferenceId,
          allowed_roles: doc.allowedRoles,
          metadata: doc.metadata,
        });

        if (error) {
          failed++;
          errors.push({ title: doc.metadata.title, error: error.message });
        } else {
          inserted++;
        }

        await new Promise((r) => setTimeout(r, 100));
      } catch (err) {
        failed++;
        errors.push({
          title: doc.metadata.title,
          error: err instanceof Error ? err.message : "Unknown error",
        });
      }
    }

    return NextResponse.json({
      success: true,
      inserted,
      failed,
      total: docsToIngest.length,
      errors: errors.slice(0, 10),
    });
  } catch (err: unknown) {
    console.error("[seed-knowledge]", err);
    return NextResponse.json(
      { error: "Failed to seed knowledge base" },
      { status: 500 }
    );
  }
}

// ── DELETE /api/chatbot/seed-knowledge ───────────────────────
export async function DELETE() {
  try {
    const supabase = await createServerSupabaseClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const { data: profile } = await supabase
      .from("profiles")
      .select("role")
      .eq("id", user.id)
      .single();

    if (profile?.role !== "admin") {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }

    await supabaseServer
      .from("chatbot_documents")
      .delete()
      .neq("id", "00000000-0000-0000-0000-000000000000");

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[seed-knowledge DELETE]", err);
    return NextResponse.json({ error: "Failed to clear" }, { status: 500 });
  }
}
