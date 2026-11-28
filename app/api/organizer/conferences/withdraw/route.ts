import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function authenticateUser(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return null;

  const {
    data: { user },
  } = await supabaseAdmin.auth.getUser(token);
  return user;
}

export async function POST(req: NextRequest) {
  /* 1. Parse body & runtime type validation */
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: "Invalid request body: JSON payload expected" },
      { status: 400 }
    );
  }

  if (!body || typeof body !== "object") {
    return NextResponse.json(
      { error: "Invalid request body: object expected" },
      { status: 400 }
    );
  }

  const { conferenceId, reason } = body as Record<string, unknown>;

  if (
    !conferenceId ||
    typeof conferenceId !== "string" ||
    !UUID_REGEX.test(conferenceId)
  ) {
    return NextResponse.json(
      { error: "conferenceId must be a valid UUID string" },
      { status: 400 }
    );
  }

  if (reason !== undefined && reason !== null) {
    if (typeof reason !== "string") {
      return NextResponse.json(
        { error: "reason must be a string" },
        { status: 400 }
      );
    }
    if (reason.length > 2000) {
      return NextResponse.json(
        { error: "reason exceeds maximum length of 2000 characters" },
        { status: 400 }
      );
    }
  }

  /* 2. Authenticate */
  const user = await authenticateUser(req);
  if (!user) {
    return NextResponse.json(
      { error: "Authentication required" },
      { status: 401 }
    );
  }

  /* 3. Call atomic withdrawal RPC */
  const { data, error } = await supabaseAdmin.rpc(
    "rpc_withdraw_conference_review",
    {
      p_conference_id: conferenceId,
      p_actor_id: user.id,
      p_reason: (reason as string)?.trim() || null,
    }
  );

  if (error) {
    const msg = error.message || "";

    if (error.code === "42501" || msg.includes("Only the conference owner")) {
      return NextResponse.json(
        { error: "Forbidden: You are not authorized to withdraw this conference" },
        { status: 403 }
      );
    }

    if (error.code === "22000" || msg.includes("not pending review")) {
      return NextResponse.json(
        {
          error: "Invalid state transition",
          detail: msg || "Conference is not in pending_review status",
        },
        { status: 400 }
      );
    }

    if (error.code === "P0002" || msg.includes("not found")) {
      return NextResponse.json(
        { error: "Conference not found" },
        { status: 404 }
      );
    }

    console.error("Review withdrawal RPC error:", error);
    return NextResponse.json(
      { error: "Failed to withdraw review submission" },
      { status: 500 }
    );
  }

  return NextResponse.json({
    success: true,
    conferenceId,
    moderation_status: "draft",
    message: "Conference review submission withdrawn successfully",
  });
}
