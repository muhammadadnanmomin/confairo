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

async function getAdminProfile(userId: string) {
  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("id, role, full_name, email")
    .eq("id", userId)
    .single();
  return { data, error };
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

  const { conferenceId, action, rejectionReason, internalNotes } =
    body as Record<string, unknown>;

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

  if (action !== "approve" && action !== "reject") {
    return NextResponse.json(
      { error: "action must be either 'approve' or 'reject'" },
      { status: 400 }
    );
  }

  // Validate optional rejectionReason
  if (rejectionReason !== undefined && rejectionReason !== null) {
    if (typeof rejectionReason !== "string") {
      return NextResponse.json(
        { error: "rejectionReason must be a string" },
        { status: 400 }
      );
    }
    if (rejectionReason.length > 2000) {
      return NextResponse.json(
        { error: "rejectionReason exceeds maximum length of 2000 characters" },
        { status: 400 }
      );
    }
  }

  // Validate optional internalNotes
  if (internalNotes !== undefined && internalNotes !== null) {
    if (typeof internalNotes !== "string") {
      return NextResponse.json(
        { error: "internalNotes must be a string" },
        { status: 400 }
      );
    }
    if (internalNotes.length > 5000) {
      return NextResponse.json(
        { error: "internalNotes exceeds maximum length of 5000 characters" },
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

  /* 3. Authorize: Verify admin role from database profiles */
  const { data: profile, error: profileError } = await getAdminProfile(user.id);
  if (profileError) {
    // Fail closed: if we can't verify the role, deny access
    console.error("Admin profile lookup error:", profileError);
    return NextResponse.json(
      { error: "Failed to verify administrator status" },
      { status: 500 }
    );
  }
  if (!profile || profile.role !== "admin") {
    return NextResponse.json(
      { error: "Forbidden: Administrator role required" },
      { status: 403 }
    );
  }

  /* 4. Validate rejection reason requirement on reject */
  if (action === "reject") {
    if (!rejectionReason || !(rejectionReason as string).trim()) {
      return NextResponse.json(
        {
          error: "Rejection reason required",
          detail:
            "A clear rejection reason must be provided to guide the organizer on required corrections.",
        },
        { status: 400 }
      );
    }
  }

  /* 5. Perform atomic review transaction via database RPC */
  const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
    "rpc_perform_conference_review",
    {
      p_conference_id: conferenceId,
      p_action: action,
      p_reviewer_id: user.id,
      p_rejection_reason:
        action === "reject"
          ? (rejectionReason as string)?.trim() || null
          : null,
      p_internal_notes: (internalNotes as string)?.trim() || null,
    }
  );

  if (rpcError) {
    const msg = rpcError.message || "";

    if (
      rpcError.code === "42501" ||
      msg.includes("Anti-self-approval violation") ||
      msg.includes("cannot review")
    ) {
      return NextResponse.json(
        {
          error: "Anti-self-approval violation",
          detail:
            msg ||
            "Administrators cannot review, approve, or reject conferences they own, co-organize, or administer.",
        },
        { status: 403 }
      );
    }

    if (rpcError.code === "22000" || msg.includes("not pending review")) {
      return NextResponse.json(
        {
          error: "Invalid state transition",
          detail: msg || "Conference is not in pending_review status.",
        },
        { status: 400 }
      );
    }

    if (rpcError.code === "P0002" || msg.includes("not found")) {
      return NextResponse.json(
        { error: "Conference not found" },
        { status: 404 }
      );
    }

    console.error("Moderation review RPC error:", rpcError);
    return NextResponse.json(
      { error: "Failed to update conference moderation status" },
      { status: 500 }
    );
  }

  /* 6. Send in-app notification to organizer (best-effort, non-fatal) */
  if (rpcResult?.organizer_id) {
    try {
      const { error: notifErr } = await supabaseAdmin.from("notifications").insert({
        user_id: rpcResult.organizer_id,
        title:
          action === "approve"
            ? "Conference Approved"
            : "Conference Revisions Requested",
        body:
          action === "approve"
            ? `Your conference "${rpcResult.title || "Conference"}" was approved by an administrator and is now ready for publication.`
            : `Your conference "${rpcResult.title || "Conference"}" was reviewed and requires revisions: ${rpcResult.rejection_reason || ""}`,
      });
      if (notifErr) {
        console.warn("Notification insert error (non-fatal):", notifErr.message);
      }
    } catch (notifErr) {
      console.warn("Notification insert caught error (non-fatal):", notifErr);
    }
  }

  const newStatus = action === "approve" ? "approved" : "rejected";

  return NextResponse.json({
    success: true,
    conferenceId,
    moderation_status: newStatus,
    message:
      action === "approve"
        ? "Conference approved successfully"
        : "Conference rejected with feedback successfully",
  });
}
