// ============================================================
// Confairo Chatbot — /api/chatbot/feedback
// POST: Records thumbs up (1) / thumbs down (-1) feedback on
// a logged RAG response in public.chatbot_query_logs.
// ============================================================
import { NextRequest, NextResponse } from "next/server";
import { supabaseServer } from "@/lib/supabase/server";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        { error: "Invalid request body" },
        { status: 400 }
      );
    }

    const { queryLogId, feedback, note } = body as {
      queryLogId?: unknown;
      feedback?: unknown;
      note?: unknown;
    };

    if (typeof queryLogId !== "string" || !UUID_REGEX.test(queryLogId)) {
      return NextResponse.json(
        { error: "queryLogId must be a valid UUID" },
        { status: 400 }
      );
    }

    if (feedback !== 1 && feedback !== -1) {
      return NextResponse.json(
        { error: "feedback must be 1 or -1" },
        { status: 400 }
      );
    }

    if (note !== undefined && note !== null) {
      if (typeof note !== "string" || note.length > 1000) {
        return NextResponse.json(
          { error: "note must be a string up to 1000 characters" },
          { status: 400 }
        );
      }
    }

    const { data, error } = await supabaseServer
      .from("chatbot_query_logs")
      .update({
        user_feedback: feedback,
        feedback_note: typeof note === "string" ? note.trim() || null : null,
      })
      .eq("id", queryLogId)
      .select("id, user_feedback")
      .single();

    if (error) {
      if (error.code === "PGRST116") {
        return NextResponse.json(
          { error: "Query log entry not found" },
          { status: 404 }
        );
      }
      console.error("[chatbot/feedback]", error);
      return NextResponse.json(
        { error: "Failed to save feedback" },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      queryLogId: data.id,
      feedback: data.user_feedback,
    });
  } catch (err) {
    console.error("[chatbot/feedback POST]", err);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
