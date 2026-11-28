import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import {
  requireVerifiedOrganizer,
} from "@/lib/verification/checkVerification";

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

async function authenticateUser(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return null;

  const {
    data: { user },
  } = await supabaseAdmin.auth.getUser(token);
  return user;
}

async function getConference(conferenceId: string) {
  const { data, error } = await supabaseAdmin
    .from("conferences")
    .select("id, organizer_id, is_published, title, organization_id, moderation_status")
    .eq("id", conferenceId)
    .single();
  return { data, error };
}

async function isOrgMember(
  userId: string,
  organizationId: string
): Promise<{ member: boolean; error: unknown }> {
  const { data, error } = await supabaseAdmin
    .from("organization_members")
    .select("id")
    .eq("user_id", userId)
    .eq("organization_id", organizationId)
    .maybeSingle();
  return { member: !error && !!data, error };
}

async function isAdmin(userId: string): Promise<{ admin: boolean; error: unknown }> {
  const { data, error } = await supabaseAdmin
    .from("profiles")
    .select("role")
    .eq("id", userId)
    .single();
  return { admin: !error && data?.role === "admin", error };
}

/* ------------------------------------------------------------------ */
/*  POST /api/organizer/publish                                        */
/*                                                                      */
/*  Body: { conferenceId: string, publish: boolean }                    */
/*                                                                      */
/*  PUBLISH (publish=true):                                             */
/*    - User must be authenticated                                      */
/*    - User must be conferences.organizer_id (owner) or admin          */
/*    - Owner must have valid organizer verification                    */
/*    - Sets is_published = true via service-role client                */
/*                                                                      */
/*  UNPUBLISH (publish=false):                                          */
/*    - User must be authenticated                                      */
/*    - User must be conferences.organizer_id (owner) OR admin          */
/*    - No verification required                                        */
/*    - Sets is_published = false via service-role client                */
/*                                                                      */
/*  ADMIN PUBLISH (publish=true, user is admin):                        */
/*    - Admin can publish any conference without verification            */
/*    - Preserves existing admin capability                              */
/* ------------------------------------------------------------------ */

export async function POST(req: NextRequest) {
  /* ---- 1. Parse body & runtime type validation ---- */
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

  const { conferenceId, publish } = body as Record<string, unknown>;

  if (!conferenceId || typeof conferenceId !== "string" || !UUID_REGEX.test(conferenceId)) {
    return NextResponse.json(
      { error: "conferenceId must be a valid UUID string" },
      { status: 400 }
    );
  }

  if (typeof publish !== "boolean") {
    return NextResponse.json(
      { error: "publish (boolean) is required" },
      { status: 400 }
    );
  }

  /* ---- 2. Authenticate ---- */
  const user = await authenticateUser(req);
  if (!user) {
    return NextResponse.json(
      { error: "Authentication required" },
      { status: 401 }
    );
  }

  /* ---- 3. Load conference ---- */
  const { data: conf, error: confError } = await getConference(conferenceId);
  if (confError && !conf) {
    // Distinguish DB failure from genuine not-found (PGRST116 = single row not found)
    if (typeof confError === "object" && confError !== null && "code" in confError && (confError as { code: string }).code === "PGRST116") {
      return NextResponse.json(
        { error: "Conference not found" },
        { status: 404 }
      );
    }
    console.error("Conference lookup error:", confError);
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

  /* ---- 4. Authorization ---- */
  // Explicit null-owner handling: null organizer_id is never equal to any user ID.
  // This fails closed — only admins can act on ownerless conferences.
  const userIsOwner = conf.organizer_id != null && conf.organizer_id === user.id;
  const { admin: userIsAdmin, error: adminError } = await isAdmin(user.id);

  // Fail closed: if admin lookup fails, deny access rather than silently granting/denying
  if (adminError) {
    console.error("Admin role lookup error:", adminError);
    return NextResponse.json(
      { error: "Failed to verify user permissions" },
      { status: 500 }
    );
  }

  // Must be owner or admin
  if (!userIsOwner && !userIsAdmin) {
    return NextResponse.json(
      { error: "Only the conference owner can change publication status" },
      { status: 403 }
    );
  }

  /* ---- 4b. Organization membership check (PUBLISH only, non-admin) ---- */
  if (publish && !userIsAdmin && conf.organization_id) {
    const { member: memberOfOrg, error: orgError } = await isOrgMember(user.id, conf.organization_id);
    if (orgError) {
      console.error("Organization membership lookup error:", orgError);
      return NextResponse.json(
        { error: "Failed to verify organization membership" },
        { status: 500 }
      );
    }
    if (!memberOfOrg) {
      return NextResponse.json(
        {
          error: "Organization membership required",
          detail:
            "You must be a member of the conference's organization to publish it.",
        },
        { status: 403 }
      );
    }
  }

  /* ---- 4c. Moderation status check (PUBLISH only) ---- */
  if (publish) {
    if (conf.moderation_status !== "approved") {
      return NextResponse.json(
        {
          error: "Moderation approval required",
          detail: `This conference cannot be published because its current moderation status is '${conf.moderation_status || "draft"}'. It must be reviewed and approved by an administrator before publication.`,
        },
        { status: 403 }
      );
    }
  }

  /* ---- 5. Verification check (PUBLISH only, non-admin only) ---- */
  if (publish && !userIsAdmin) {
    try {
      await requireVerifiedOrganizer(user.id);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : "Verification check failed";

      if (message.startsWith("Verification check failed:")) {
        return NextResponse.json(
          { error: "Unable to verify organizer status. Please try again later." },
          { status: 500 }
        );
      }

      return NextResponse.json(
        {
          error: "Organizer verification required",
          detail:
            "You must verify your institutional affiliation before publishing a conference.",
        },
        { status: 403 }
      );
    }
  }

  /* ---- 6. Already in desired state — no-op success ---- */
  if (conf.is_published === publish) {
    return NextResponse.json({
      success: true,
      conferenceId: conf.id,
      isPublished: conf.is_published,
      message: publish
        ? "Conference is already published"
        : "Conference is already unpublished",
    });
  }

  /* ---- 7. Atomic publish & audit log via database RPC ---- */
  const { data: rpcResult, error: rpcError } = await supabaseAdmin.rpc(
    "rpc_toggle_conference_publish",
    {
      p_conference_id: conferenceId,
      p_publish: publish,
      p_actor_id: user.id,
      p_actor_role: userIsAdmin ? "admin" : "organizer",
    }
  );

  if (rpcError) {
    const msg = rpcError.message || "";
    if (rpcError.code === "42501") {
      return NextResponse.json(
        { error: "Forbidden", detail: msg || "Not authorized to change publication status." },
        { status: 403 }
      );
    }
    if (rpcError.code === "P0002") {
      return NextResponse.json(
        { error: "Conference not found" },
        { status: 404 }
      );
    }
    if (rpcError.code === "22000") {
      return NextResponse.json(
        { error: "Invalid state transition", detail: msg },
        { status: 400 }
      );
    }

    console.error("Publish RPC error:", rpcError);
    return NextResponse.json(
      { error: "Failed to update conference publication status" },
      { status: 500 }
    );
  }

  /* ---- 8. Success ---- */
  return NextResponse.json({
    success: true,
    conferenceId: conf.id,
    isPublished: publish,
    message: publish
      ? "Conference published successfully"
      : "Conference unpublished successfully",
  });
}
