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

  const { conferenceId, notes } = body as Record<string, unknown>;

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

  // Validate optional notes
  if (notes !== undefined && notes !== null) {
    if (typeof notes !== "string") {
      return NextResponse.json(
        { error: "notes must be a string" },
        { status: 400 }
      );
    }
    if (notes.length > 2000) {
      return NextResponse.json(
        { error: "notes exceeds maximum length of 2000 characters" },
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

  /* 3. Load conference for authorization & org validation */
  const { data: conf, error: fetchError } = await supabaseAdmin
    .from("conferences")
    .select("id, organizer_id, organization_id")
    .eq("id", conferenceId)
    .single();

  if (fetchError && !conf) {
    if (fetchError.code === "PGRST116") {
      return NextResponse.json(
        { error: "Conference not found" },
        { status: 404 }
      );
    }
    console.error("Conference lookup error:", fetchError);
    return NextResponse.json(
      { error: "Failed to load conference" },
      { status: 500 }
    );
  }
  if (!conf) {
    return NextResponse.json(
      { error: "Conference not found" },
      { status: 404 }
    );
  }

  /* 4. Authorization: user must be conference organizer or assigned co-organizer */
  // Explicit null-owner handling: null organizer_id is never equal to any user ID
  const isOwner = conf.organizer_id != null && conf.organizer_id === user.id;
  let isCoOrg = false;
  if (!isOwner) {
    const { data: coCheck, error: coError } = await supabaseAdmin
      .from("conference_organizers")
      .select("id")
      .eq("conference_id", conferenceId)
      .eq("user_id", user.id)
      .maybeSingle();
    if (coError) {
      console.error("Co-organizer lookup error:", coError);
      return NextResponse.json(
        { error: "Failed to verify organizer status" },
        { status: 500 }
      );
    }
    isCoOrg = !!coCheck;
  }

  if (!isOwner && !isCoOrg) {
    return NextResponse.json(
      { error: "Only the conference owner or co-organizer can submit it for review" },
      { status: 403 }
    );
  }

  /* 5. Organization membership check if organization_id is set */
  if (conf.organization_id) {
    const { data: memData, error: memError } = await supabaseAdmin
      .from("organization_members")
      .select("id")
      .eq("user_id", user.id)
      .eq("organization_id", conf.organization_id)
      .maybeSingle();
    if (memError) {
      console.error("Organization membership lookup error:", memError);
      return NextResponse.json(
        { error: "Failed to verify organization membership" },
        { status: 500 }
      );
    }
    if (!memData) {
      // Fallback: allow the organization creator if their membership row is missing
      const { data: orgData, error: orgError } = await supabaseAdmin
        .from("organizations")
        .select("created_by")
        .eq("id", conf.organization_id)
        .maybeSingle();
      if (orgError) {
        console.error("Organization lookup error:", orgError);
        return NextResponse.json(
          { error: "Failed to verify organization membership" },
          { status: 500 }
        );
      }
      const isOrgCreator =
        orgData?.created_by != null && orgData.created_by === user.id;
      if (!isOrgCreator) {
        return NextResponse.json(
          { error: "You must be a member of the conference organization to submit for review" },
          { status: 403 }
        );
      }
    }
  }

  /* 6. Atomic Review Submission via Database RPC */
  const normalizedNotes = (notes as string)?.trim() || null;
  const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
    "rpc_submit_conference_review",
    {
      p_conference_id: conferenceId,
      p_actor_id: user.id,
      p_notes: normalizedNotes,
    }
  );

  if (rpcError) {
    const code = rpcError.code;
    const msg = rpcError.message || "";

    if (code === "P0002") {
      return NextResponse.json(
        { error: "Conference not found" },
        { status: 404 }
      );
    }
    if (code === "42501") {
      return NextResponse.json(
        { error: msg || "Only the conference owner or co-organizer can submit it for review" },
        { status: 403 }
      );
    }
    if (code === "22000" || code === "22023") {
      return NextResponse.json(
        { error: msg || "Invalid conference state or metadata for review submission" },
        { status: 400 }
      );
    }

    console.error("Submit review RPC error:", rpcError);
    return NextResponse.json(
      { error: "Failed to submit conference for review" },
      { status: 500 }
    );
  }

  /* 7. Safely extract and validate RPC return payload */
  const resultObj = (
    Array.isArray(rpcResult) ? rpcResult[0] : rpcResult
  ) as Record<string, unknown> | null;

  if (!resultObj || typeof resultObj !== "object") {
    console.error("Submit review RPC returned unexpected payload:", rpcResult);
    return NextResponse.json(
      { error: "Failed to submit conference for review" },
      { status: 500 }
    );
  }

  const returnedConferenceId =
    (resultObj.conference_id as string) ||
    (resultObj.conferenceId as string) ||
    conferenceId;
  const returnedStatus =
    (resultObj.moderation_status as string) || "pending_review";

  return NextResponse.json({
    success: true,
    conferenceId: returnedConferenceId,
    moderation_status: returnedStatus,
    message: "Conference submitted for review successfully",
  });
}
