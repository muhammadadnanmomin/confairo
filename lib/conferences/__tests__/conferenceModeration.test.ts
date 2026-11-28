/**
 * Confairo — Phase 2: Conference Moderation & Publication Workflow Security Tests
 *
 * Automated staging tests covering:
 *  1. Baseline conference creation & default draft status
 *  2. Direct client updates to moderation_status blocked by database triggers
 *  3. Publication gating (cannot publish unapproved conferences via API or database)
 *  4. Organizer submission workflow (POST /api/organizer/conferences/submit-review)
 *  5. Administrator authentication & forged role claims protection
 *  6. Anti-self-approval enforcement (API + Database Trigger)
 *  7. Administrator rejection workflow with mandatory feedback
 *  8. Administrator approval & publication workflow
 *  9. Material edit re-review invalidation (all material fields + fee categories)
 * 10. Non-material edit preservation
 * 11. Internal moderation notes privacy & RLS isolation
 * 12. Moderation audit log immutability & tenant isolation
 *
 * Run:
 *   npx tsx --env-file=.env.staging.local lib/conferences/__tests__/conferenceModeration.test.ts
 */

import { NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";

function assertStagingTarget() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim();
  const testEmail = process.env.CONFERENCE_SECURITY_TEST_EMAIL?.trim();
  const expectedProjectRef =
    process.env.CONFERENCE_SECURITY_TEST_STAGING_PROJECT_REF?.trim();
  const placeholderPattern = /^(?:<.*>|your[-_ ].*|replace[-_ ].*|not[-_ ]set)$/i;

  if (process.env.CONFERENCE_SECURITY_TEST_TARGET !== "staging") {
    throw new Error(
      "Refusing to run mutating tests: CONFERENCE_SECURITY_TEST_TARGET must be explicitly set to staging."
    );
  }

  if (!expectedProjectRef || placeholderPattern.test(expectedProjectRef)) {
    throw new Error(
      "Refusing to run mutating tests: CONFERENCE_SECURITY_TEST_STAGING_PROJECT_REF must contain the staging ref."
    );
  }

  if (expectedProjectRef === "vhxkhmsydnegjwadjqke") {
    throw new Error(
      "Refusing to run mutating tests: vhxkhmsydnegjwadjqke is the production project reference, NOT staging."
    );
  }

  if (!supabaseUrl || !serviceKey || !anonKey || !testEmail) {
    throw new Error(
      "Refusing to run mutating tests: URL, service key, anon key, and test email must all be configured."
    );
  }

  return { supabaseUrl, serviceKey, anonKey, testEmail };
}

async function runModerationTests() {
  const { supabaseUrl, serviceKey, anonKey, testEmail } = assertStagingTarget();
  const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const supabaseAnon = createClient(supabaseUrl, anonKey);

  // Dynamic route imports
  const { POST: submitReviewRoute } = await import(
    "@/app/api/organizer/conferences/submit-review/route"
  );
  const { POST: withdrawRoute } = await import(
    "@/app/api/organizer/conferences/withdraw/route"
  );
  const { POST: adminReviewRoute } = await import(
    "@/app/api/admin/conferences/review/route"
  );
  const { POST: publishRoute } = await import(
    "@/app/api/organizer/publish/route"
  );

  console.log("============================================================");
  console.log("Confairo — Phase 2 Conference Moderation Automated Security Tests");
  console.log("============================================================\n");

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, desc: string, detail?: string) {
    if (condition) {
      console.log(`  ✓ PASS: ${desc}`);
      passed++;
    } else {
      console.log(`  ✗ FAIL: ${desc}${detail ? ` (${detail})` : ""}`);
      failed++;
    }
  }

  const createdConferenceIds: string[] = [];
  const createdOrgIds: string[] = [];
  const createdUserIds: string[] = [];

  try {
    // ------------------------------------------------------------
    // 0. Setup: Authenticate Organizer and Admin test users
    // ------------------------------------------------------------
    console.log("0. Setting up test users...");

    async function getSessionForUser(email: string, role = "user") {
      const { data: listData } = await supabaseAdmin.auth.admin.listUsers();
      let user = listData?.users.find((u) => u.email === email);
      const password = "StagingTestPassword123!";

      if (!user) {
        const { data: createData, error: createErr } = await supabaseAdmin.auth.admin.createUser({
          email,
          password,
          email_confirm: true,
        });
        if (createErr || !createData.user) {
          throw new Error(`Failed to create user ${email}: ${createErr?.message}`);
        }
        user = createData.user;
      } else {
        await supabaseAdmin.auth.admin.updateUserById(user.id, {
          password,
          email_confirm: true,
        });
      }

      await supabaseAdmin.from("profiles").upsert(
        {
          id: user.id,
          email: user.email,
          role: role,
        },
        { onConflict: "id" }
      );

      const { data: authData, error: authErr } = await supabaseAnon.auth.signInWithPassword({
        email,
        password,
      });

      if (authErr || !authData.session) {
        throw new Error(`Failed to sign in ${email}: ${authErr?.message}`);
      }

      return {
        user: authData.user,
        token: authData.session.access_token,
        client: createClient(supabaseUrl, anonKey, {
          global: { headers: { Authorization: `Bearer ${authData.session.access_token}` } },
        }),
        headers: {
          Authorization: `Bearer ${authData.session.access_token}`,
          "Content-Type": "application/json",
        },
      };
    }

    const { user: organizerUser, token: organizerToken, client: organizerClient, headers: organizerHeaders } =
      await getSessionForUser(testEmail, "user");

    // Ensure organizer verification fixture
    await supabaseAdmin
      .from("user_verifications")
      .delete()
      .eq("user_id", organizerUser.id);

    await supabaseAdmin
      .from("user_verifications")
      .insert({
        user_id: organizerUser.id,
        verification_type: "manual_affiliation",
        status: "verified",
        affiliation_org: "Staging Test Institute",
        institution_name: "Staging Test Institute",
        verified_at: new Date().toISOString(),
      });

    const adminEmail = "security-admin-staging@confairo-test.internal";
    const { user: adminUser, token: adminToken, client: adminClient, headers: adminHeaders } =
      await getSessionForUser(adminEmail, "admin");

    const foreignEmail = "foreign-organizer@confairo-test.internal";
    const { user: foreignUser, token: foreignToken, client: foreignClient, headers: foreignHeaders } =
      await getSessionForUser(foreignEmail, "user");

    console.log(`  Organizer: ${organizerUser.email} (${organizerUser.id})`);
    console.log(`  Admin:     ${adminUser.email} (${adminUser.id})`);
    console.log(`  Foreign:   ${foreignUser?.email} (${foreignUser?.id})\n`);

    // Setup Organizer's Organization
    const { data: userOrg } = await supabaseAdmin
      .from("organizations")
      .insert({
        name: "Security Moderation Test University",
        slug: `sec-mod-org-${Date.now()}`,
        created_by: organizerUser.id,
      })
      .select("id")
      .single();

    if (userOrg) {
      createdOrgIds.push(userOrg.id);
      await supabaseAdmin.from("organization_members").insert({
        organization_id: userOrg.id,
        user_id: organizerUser.id,
        role: "owner",
      });
    }

    // ------------------------------------------------------------
    // SECTION 1: Baseline Conference Creation & Default Draft Status
    // ------------------------------------------------------------
    console.log("--- Section 1: Baseline Creation & Default Status ---");

    // 1.1 Client inserts conference without status -> defaults to 'draft'
    const { data: c1, error: c1Err } = await organizerClient
      .from("conferences")
      .insert({
        title: "Moderation Test Conference 2026",
        short_name: "MTC2026",
        venue: "Academic Hall 1",
        start_date: "2026-11-20",
        end_date: "2026-11-22",
        contact_email: "test@mtc2026.org",
        organizer_id: organizerUser.id,
        organization_id: userOrg?.id,
      })
      .select()
      .single();

    assert(!c1Err && c1?.moderation_status === "draft", "Client conference creation defaults to 'draft' status");
    if (c1) createdConferenceIds.push(c1.id);

    // 1.2 Direct client INSERT with moderation_status = 'approved' -> BLOCKED
    const { error: insertApprovedErr } = await organizerClient
      .from("conferences")
      .insert({
        title: "Malicious Direct Approved Conference",
        short_name: "MDAC",
        venue: "Hall 2",
        start_date: "2026-11-20",
        end_date: "2026-11-22",
        organizer_id: organizerUser.id,
        moderation_status: "approved",
      });
    assert(!!insertApprovedErr, "Direct client INSERT with moderation_status='approved' is blocked by trigger", insertApprovedErr?.message);

    // 1.3 Direct client INSERT with moderation_status = 'pending_review' -> BLOCKED
    const { error: insertPendingErr } = await organizerClient
      .from("conferences")
      .insert({
        title: "Malicious Direct Pending Conference",
        short_name: "MDPC",
        venue: "Hall 3",
        start_date: "2026-11-20",
        end_date: "2026-11-22",
        organizer_id: organizerUser.id,
        moderation_status: "pending_review",
      });
    assert(!!insertPendingErr, "Direct client INSERT with moderation_status='pending_review' is blocked by trigger", insertPendingErr?.message);

    // 1.4 Direct client INSERT with reviewed_by set -> BLOCKED
    const { error: insertReviewMetaErr } = await organizerClient
      .from("conferences")
      .insert({
        title: "Malicious Metadata Conference",
        short_name: "MMC",
        venue: "Hall 4",
        start_date: "2026-11-20",
        end_date: "2026-11-22",
        organizer_id: organizerUser.id,
        reviewed_by: adminUser.id,
      });
    assert(!!insertReviewMetaErr, "Direct client INSERT with review metadata is blocked by trigger", insertReviewMetaErr?.message);

    // ------------------------------------------------------------
    // SECTION 2: Direct Database Updates Blocked
    // ------------------------------------------------------------
    console.log("\n--- Section 2: Direct Database Updates Blocked ---");

    // 2.1 Direct client UPDATE setting moderation_status = 'approved' -> BLOCKED
    const { error: updateApproveErr } = await organizerClient
      .from("conferences")
      .update({ moderation_status: "approved" })
      .eq("id", c1.id);
    assert(!!updateApproveErr, "Direct client UPDATE setting moderation_status='approved' is blocked by trigger", updateApproveErr?.message);

    // 2.2 Direct client UPDATE setting moderation_status = 'rejected' -> BLOCKED
    const { error: updateRejectErr } = await organizerClient
      .from("conferences")
      .update({ moderation_status: "rejected" })
      .eq("id", c1.id);
    assert(!!updateRejectErr, "Direct client UPDATE setting moderation_status='rejected' is blocked by trigger", updateRejectErr?.message);

    // 2.3 Direct client UPDATE setting moderation_status = 'pending_review' -> BLOCKED
    const { error: updatePendingErr } = await organizerClient
      .from("conferences")
      .update({ moderation_status: "pending_review" })
      .eq("id", c1.id);
    assert(!!updatePendingErr, "Direct client UPDATE setting moderation_status='pending_review' is blocked by trigger", updatePendingErr?.message);

    // 2.4 Direct client UPDATE tampering with reviewed_by -> BLOCKED
    const { error: updateReviewedByErr } = await organizerClient
      .from("conferences")
      .update({ reviewed_by: adminUser.id })
      .eq("id", c1.id);
    assert(!!updateReviewedByErr, "Direct client UPDATE tampering with reviewed_by is blocked by trigger", updateReviewedByErr?.message);

    // ------------------------------------------------------------
    // SECTION 3: Publication Gating (Unapproved cannot be published)
    // ------------------------------------------------------------
    console.log("\n--- Section 3: Publication Gating ---");

    // 3.1 Direct client UPDATE is_published = true on draft conference -> BLOCKED
    const { error: directPublishDraftErr } = await organizerClient
      .from("conferences")
      .update({ is_published: true })
      .eq("id", c1.id);
    assert(!!directPublishDraftErr, "Direct client UPDATE is_published=true on draft is blocked", directPublishDraftErr?.message);

    // 3.2 Server API POST /api/organizer/publish on draft conference -> 403 Forbidden
    const reqPubDraft = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: true }),
    });
    const resPubDraft = await publishRoute(reqPubDraft);
    const pubDraftJson = await resPubDraft.json();
    assert(resPubDraft.status === 403 && pubDraftJson.error === "Moderation approval required", "Server publish route blocks publishing unapproved conference (403)", pubDraftJson.error);

    // 3.3 Database trigger blocks service_role setting is_published=true if moderation_status <> 'approved'
    const { error: dbServicePublishErr } = await supabaseAdmin
      .from("conferences")
      .update({ is_published: true })
      .eq("id", c1.id);
    assert(
      !!dbServicePublishErr && dbServicePublishErr.message.includes("approved"),
      "Database trigger protect_conference_publish blocks service_role publishing draft conference",
      dbServicePublishErr?.message
    );

    // 3.4 Regression: Database trigger blocks service_role publishing conference when moderation_status is NULL
    // Schema note: public.conferences.moderation_status has a NOT NULL constraint, so persisted rows cannot be NULL.
    // However, when an update or insert attempts to publish while setting moderation_status to NULL,
    // the BEFORE trigger protect_conference_publish must intercept and fail-closed with 42501 before constraint evaluation.
    const nullPubShortName = `NSP${Date.now().toString().slice(-4)}`;
    const { data: cNullPub } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Null Status Publication Regression Fixture",
        short_name: nullPubShortName,
        venue: "Security Test Center",
        start_date: "2026-11-25",
        end_date: "2026-11-27",
        contact_email: "security-test@nullpub.internal",
        moderation_status: "draft",
        is_published: false,
      })
      .select()
      .single();

    if (cNullPub) {
      createdConferenceIds.push(cNullPub.id);

      // Attempt to publish while setting moderation_status to NULL via service_role
      const { error: dbPublishNullErr } = await supabaseAdmin
        .from("conferences")
        .update({ is_published: true, moderation_status: null })
        .eq("id", cNullPub.id);

      assert(
        !!dbPublishNullErr &&
          dbPublishNullErr.code === "42501" &&
          dbPublishNullErr.message.includes("Conference publication requires approved moderation status"),
        "Database trigger protect_conference_publish blocks service_role publishing when moderation_status is NULL",
        dbPublishNullErr?.message
      );

      // Verify the conference row remains unpublished and unchanged
      const { data: cNullPubCheck } = await supabaseAdmin
        .from("conferences")
        .select("is_published, moderation_status")
        .eq("id", cNullPub.id)
        .single();

      assert(
        cNullPubCheck?.is_published === false && cNullPubCheck?.moderation_status === "draft",
        "Conference remains unpublished and in draft status after rejected NULL publication attempt"
      );
    }

    // 3.5 Regression: Database trigger blocks transitioning a published conference to NULL moderation_status
    // Tests invariant: a published conference must maintain approved status (NEW.is_published IS TRUE AND NEW.moderation_status IS DISTINCT FROM 'approved')
    const pubNullShortName = `PNM${Date.now().toString().slice(-4)}`;
    const { data: cPublishedFixture } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Published Conference Null Transition Regression Fixture",
        short_name: pubNullShortName,
        venue: "Security Test Center",
        start_date: "2026-11-25",
        end_date: "2026-11-27",
        contact_email: "security-test@published-null.internal",
        moderation_status: "approved",
        is_published: true,
      })
      .select()
      .single();

    if (cPublishedFixture) {
      createdConferenceIds.push(cPublishedFixture.id);

      // Privileged service_role attempts to update moderation_status to NULL on the published conference
      const { error: dbTransitionNullErr } = await supabaseAdmin
        .from("conferences")
        .update({ moderation_status: null })
        .eq("id", cPublishedFixture.id);

      assert(
        !!dbTransitionNullErr &&
          dbTransitionNullErr.code === "42501" &&
          dbTransitionNullErr.message.includes("Published conference must maintain approved moderation status"),
        "Database trigger protect_conference_publish blocks setting moderation_status to NULL on published conference",
        dbTransitionNullErr?.message
      );

      // Verify the conference remains published and approved
      const { data: cPubCheck } = await supabaseAdmin
        .from("conferences")
        .select("is_published, moderation_status")
        .eq("id", cPublishedFixture.id)
        .single();

      assert(
        cPubCheck?.is_published === true && cPubCheck?.moderation_status === "approved",
        "Published conference remains published and approved after rejected NULL transition attempt"
      );
    }

    // ------------------------------------------------------------
    // SECTION 4: Organizer Submission Workflow
    // ------------------------------------------------------------
    console.log("\n--- Section 4: Organizer Submission Workflow ---");

    // 4.1 Unauthenticated POST /api/organizer/conferences/submit-review -> 401
    const reqSubmitUnauth = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ conferenceId: c1.id }),
    });
    const resSubmitUnauth = await submitReviewRoute(reqSubmitUnauth);
    assert(resSubmitUnauth.status === 401, "Unauthenticated review submission returns 401");

    // 4.2 Non-owner POST /api/organizer/conferences/submit-review -> 403
    const reqSubmitForeign = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: { Authorization: `Bearer ${foreignToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conferenceId: c1.id }),
    });
    const resSubmitForeign = await submitReviewRoute(reqSubmitForeign);
    assert(resSubmitForeign.status === 403, "Non-owner review submission returns 403");

    // 4.3 Legitimate owner submission -> succeeds (200), status becomes pending_review
    const reqSubmitValid = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, notes: "Please review our academic conference" }),
    });
    const resSubmitValid = await submitReviewRoute(reqSubmitValid);
    const { data: c1Submitted } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status, submitted_at")
      .eq("id", c1.id)
      .single();

    assert(
      resSubmitValid.status === 200 && c1Submitted?.moderation_status === "pending_review" && !!c1Submitted?.submitted_at,
      "Legitimate owner submission transitions status to 'pending_review' with submitted_at"
    );

    // 4.4 Resubmitting already pending conference -> returns 400
    const resSubmitDuplicate = await submitReviewRoute(reqSubmitValid);
    assert(resSubmitDuplicate.status === 400, "Submitting conference already pending review returns 400");

    // ------------------------------------------------------------
    // SECTION 5: Admin Authorization & Forged Role Claims
    // ------------------------------------------------------------
    console.log("\n--- Section 5: Admin Authorization & Forged Role Claims ---");

    // 5.1 Non-admin (organizer) calls admin review route -> 403 Forbidden
    const reqReviewByNonAdmin = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, action: "approve" }),
    });
    const resReviewByNonAdmin = await adminReviewRoute(reqReviewByNonAdmin);
    assert(resReviewByNonAdmin.status === 403, "Non-admin review attempt returns 403 Forbidden");

    // 5.2 Forged JWT role claim calling admin review route -> 403 Forbidden (verified against DB profiles)
    const [jwtHeader, jwtPayload, jwtSignature] = organizerToken.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(jwtPayload, "base64url").toString("utf8")),
        role: "admin",
      })
    ).toString("base64url");
    const forgedRoleToken = `${jwtHeader}.${forgedPayload}.${jwtSignature}`;

    const reqReviewForged = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: { Authorization: `Bearer ${forgedRoleToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ conferenceId: c1.id, action: "approve" }),
    });
    const resReviewForged = await adminReviewRoute(reqReviewForged);
    assert(resReviewForged.status === 401 || resReviewForged.status === 403, "Forged admin role claim is rejected (401/403)");

    // ------------------------------------------------------------
    // SECTION 6: Anti-Self-Approval Enforcement (Requirement 5)
    // ------------------------------------------------------------
    console.log("\n--- Section 6: Anti-Self-Approval Enforcement ---");

    // Create a conference where Admin is the organizer
    const { data: adminOwnedConf } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Admin Personal Conference 2026",
        short_name: "APC2026",
        venue: "University Hall A",
        start_date: "2026-11-25",
        end_date: "2026-11-27",
        contact_email: "admin@apc2026.org",
        organizer_id: adminUser.id,
        moderation_status: "pending_review",
      })
      .select()
      .single();

    if (adminOwnedConf) createdConferenceIds.push(adminOwnedConf.id);

    // 6.1 Admin tries to approve their own conference via API -> 403 Forbidden
    const reqSelfApprove = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ conferenceId: adminOwnedConf?.id, action: "approve" }),
    });
    const resSelfApprove = await adminReviewRoute(reqSelfApprove);
    const selfApproveJson = await resSelfApprove.json();
    assert(
      resSelfApprove.status === 403 && selfApproveJson.error.includes("Anti-self-approval"),
      "Admin cannot approve their own conference via review API (403 Forbidden)",
      selfApproveJson.error
    );

    // 6.2 Admin tries to reject their own conference via API -> 403 Forbidden
    const reqSelfReject = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ conferenceId: adminOwnedConf?.id, action: "reject", rejectionReason: "Self test" }),
    });
    const resSelfReject = await adminReviewRoute(reqSelfReject);
    assert(resSelfReject.status === 403, "Admin cannot reject their own conference via review API (403 Forbidden)");

    // 6.3 Database trigger anti-self-approval check:
    // Update setting reviewed_by = organizer_id when approving -> BLOCKED by trigger
    const { error: dbSelfApproveErr } = await supabaseAdmin
      .from("conferences")
      .update({
        moderation_status: "approved",
        reviewed_by: adminOwnedConf?.organizer_id,
      })
      .eq("id", adminOwnedConf?.id);

    assert(
      !!dbSelfApproveErr && dbSelfApproveErr.message.includes("own conferences"),
      "Database trigger blocks self-approval when reviewed_by = organizer_id",
      dbSelfApproveErr?.message
    );

    // ------------------------------------------------------------
    // SECTION 7: Admin Rejection Flow & Resubmission
    // ------------------------------------------------------------
    console.log("\n--- Section 7: Admin Rejection Flow & Resubmission ---");

    // 7.1 Rejection without reason -> 400 Bad Request
    const reqRejectNoReason = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ conferenceId: c1.id, action: "reject" }),
    });
    const resRejectNoReason = await adminReviewRoute(reqRejectNoReason);
    assert(resRejectNoReason.status === 400, "Rejection without reason returns 400 Bad Request");

    // 7.2 Legitimate rejection with feedback -> succeeds, sets status rejected and feedback
    const reqRejectValid = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        conferenceId: c1.id,
        action: "reject",
        rejectionReason: "Please update the contact phone and clarify track details.",
        internalNotes: "Organizer has valid affiliation but submission lacks phone number.",
      }),
    });
    const resRejectValid = await adminReviewRoute(reqRejectValid);
    const { data: c1Rejected } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status, rejection_reason, reviewed_by")
      .eq("id", c1.id)
      .single();

    assert(
      resRejectValid.status === 200 &&
      c1Rejected?.moderation_status === "rejected" &&
      c1Rejected?.rejection_reason === "Please update the contact phone and clarify track details." &&
      c1Rejected?.reviewed_by === adminUser.id,
      "Legitimate rejection transitions status to 'rejected' and stores feedback"
    );

    // 7.3 Publishing a rejected conference -> blocked by API
    const reqPubRejected = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: true }),
    });
    const resPubRejected = await publishRoute(reqPubRejected);
    assert(resPubRejected.status === 403, "Publishing rejected conference is blocked (403)");

    // 7.4 Organizer corrects and resubmits rejected conference
    const reqResubmit = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, notes: "Updated phone number and added tracks" }),
    });
    const resResubmit = await submitReviewRoute(reqResubmit);
    const { data: c1Resubmitted } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status, rejection_reason")
      .eq("id", c1.id)
      .single();

    assert(
      resResubmit.status === 200 &&
      c1Resubmitted?.moderation_status === "pending_review" &&
      c1Resubmitted?.rejection_reason === null,
      "Organizer can resubmit rejected conference; rejection_reason cleared"
    );

    // ------------------------------------------------------------
    // SECTION 8: Admin Approval & Publication Workflow
    // ------------------------------------------------------------
    console.log("\n--- Section 8: Admin Approval & Publication Workflow ---");

    // 8.1 Legitimate Admin approval
    const reqApproveValid = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        conferenceId: c1.id,
        action: "approve",
        internalNotes: "Verified institutional affiliation and verified curriculum. Approved.",
      }),
    });
    const resApproveValid = await adminReviewRoute(reqApproveValid);
    const { data: c1Approved } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status, reviewed_by, reviewed_at, rejection_reason")
      .eq("id", c1.id)
      .single();

    assert(
      resApproveValid.status === 200 &&
      c1Approved?.moderation_status === "approved" &&
      c1Approved?.reviewed_by === adminUser.id &&
      !!c1Approved?.reviewed_at &&
      c1Approved?.rejection_reason === null,
      "Legitimate admin approval transitions status to 'approved' with review metadata"
    );

    // 8.2 Organizer publishes approved conference via server API
    const reqPubApproved = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: true }),
    });
    const resPubApproved = await publishRoute(reqPubApproved);
    const pubApprovedJson = await resPubApproved.json();
    const { data: c1Published } = await supabaseAdmin
      .from("conferences")
      .select("is_published, moderation_status")
      .eq("id", c1.id)
      .single();

    assert(
      resPubApproved.status === 200 && c1Published?.is_published === true && c1Published?.moderation_status === "approved",
      "Approved conference successfully publishes via server publish route",
      `HTTP ${resPubApproved.status}: ${JSON.stringify(pubApprovedJson)}`
    );

    // ------------------------------------------------------------
    // SECTION 9: Material Edit Re-Review Invalidation (Requirement 3)
    // ------------------------------------------------------------
    console.log("\n--- Section 9: Material Edit Re-Review Invalidation ---");

    // 9.1 While conference is published, direct client material edits are blocked
    const { error: editWhilePublishedErr } = await organizerClient
      .from("conferences")
      .update({ start_date: "2026-12-15" })
      .eq("id", c1.id);
    assert(!!editWhilePublishedErr, "Direct material edit while published is blocked by Phase 1 trigger", editWhilePublishedErr?.message);

    // 9.2 Organizer unpublishes conference via server API
    const reqUnpub = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: false }),
    });
    const resUnpub = await publishRoute(reqUnpub);
    const { data: c1Unpublished } = await supabaseAdmin
      .from("conferences")
      .select("is_published, moderation_status")
      .eq("id", c1.id)
      .single();

    assert(resUnpub.status === 200 && c1Unpublished?.is_published === false && c1Unpublished?.moderation_status === "approved", "Unpublishing succeeds and preserves 'approved' status");

    // 9.3 Material Edit on unpublished approved conference: change start_date
    // Must automatically invalidate approval and revert moderation_status to 'draft'!
    const { error: editStartDateErr } = await organizerClient
      .from("conferences")
      .update({ start_date: "2026-12-20" })
      .eq("id", c1.id);

    const { data: c1AfterStartDateEdit } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status, reviewed_at, reviewed_by, rejection_reason")
      .eq("id", c1.id)
      .single();

    assert(
      !editStartDateErr &&
      c1AfterStartDateEdit?.moderation_status === "draft" &&
      c1AfterStartDateEdit?.reviewed_at === null &&
      c1AfterStartDateEdit?.reviewed_by === null,
      "Material edit (start_date) on unpublished approved conference invalidates approval to 'draft'",
      c1AfterStartDateEdit?.moderation_status
    );

    // 9.4 Publication of invalidated conference is gated
    const reqPubInvalidated = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: true }),
    });
    const resPubInvalidated = await publishRoute(reqPubInvalidated);
    assert(resPubInvalidated.status === 403, "Publishing conference after material invalidation is blocked (403)");

    // 9.5 Test all other protected material fields individually on a second approved fixture
    const { data: c2 } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Comprehensive Field Invalidation Conference 2026",
        short_name: "CFIC2026",
        venue: "Hall B",
        start_date: "2026-11-20",
        end_date: "2026-11-22",
        contact_email: "test@cfic.org",
        organizer_id: organizerUser.id,
        moderation_status: "approved",
        is_published: false,
      })
      .select()
      .single();

    if (c2) createdConferenceIds.push(c2.id);

    const fieldsToTest: Array<{ field: string; value: any }> = [
      { field: "title", value: "New Title 2026" },
      { field: "short_name", value: "NEWSHORT" },
      { field: "registration_fee", value: 100 },
      { field: "payment_required", value: true },
      { field: "currency", value: "EUR" },
      { field: "contact_email", value: "newcontact@cfic.org" },
      { field: "contact_phone", value: "+1122334455" },
      { field: "website_link", value: "https://newwebsite.cfic.org" },
      { field: "whatsapp_group_link", value: "https://chat.whatsapp.com/newlink" },
      { field: "brochure_url", value: "https://newwebsite.cfic.org/brochure.pdf" },
      { field: "registration_deadline", value: "2026-11-10" },
      { field: "submission_deadline", value: "2026-11-01" },
    ];

    let allMaterialFieldsInvalidated = true;
    for (const testCase of fieldsToTest) {
      // Re-approve c2 via admin
      await supabaseAdmin
        .from("conferences")
        .update({ moderation_status: "approved" })
        .eq("id", c2.id);

      // Perform material edit as organizer
      const { error: fieldEditErr } = await organizerClient
        .from("conferences")
        .update({ [testCase.field]: testCase.value })
        .eq("id", c2.id);

      const { data: checkState } = await supabaseAdmin
        .from("conferences")
        .select("moderation_status")
        .eq("id", c2.id)
        .single();

      if (fieldEditErr || checkState?.moderation_status !== "draft") {
        allMaterialFieldsInvalidated = false;
        console.log(`    Failed invalidation on field: ${testCase.field} (error: ${fieldEditErr?.message}, status: ${checkState?.moderation_status})`);
      }
    }
    assert(allMaterialFieldsInvalidated, "All 12 material fields individually tested invalidate approval to 'draft'");

    // 9.6 Non-material edit preserves 'approved' status
    await supabaseAdmin
      .from("conferences")
      .update({ moderation_status: "approved" })
      .eq("id", c2.id);

    const { error: nonMaterialErr } = await organizerClient
      .from("conferences")
      .update({
        description: "Updated non-material description with talk schedules",
        venue: "Hall B — Room 303",
      })
      .eq("id", c2.id);

    const { data: c2AfterNonMaterial } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status")
      .eq("id", c2.id)
      .single();

    assert(
      !nonMaterialErr && c2AfterNonMaterial?.moderation_status === "approved",
      "Non-material edit (description, venue) preserves 'approved' moderation status"
    );

    // 9.7 Fee category modification invalidates approval on unpublished conference
    // A) Insert fee category on approved conference
    const { data: addedFee, error: addFeeErr } = await organizerClient
      .from("conference_fee_categories")
      .insert({
        conference_id: c2.id,
        category_name: "Postdoc",
        physical_presentation_fee: 75,
      })
      .select("id")
      .single();

    const { data: c2AfterFeeInsert } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status")
      .eq("id", c2.id)
      .single();

    assert(
      !addFeeErr && c2AfterFeeInsert?.moderation_status === "draft",
      "Adding fee category to unpublished approved conference invalidates approval to 'draft'",
      addFeeErr?.message || `Current status: ${c2AfterFeeInsert?.moderation_status}`
    );

    // B) Re-approve, then update fee category
    await supabaseAdmin
      .from("conferences")
      .update({ moderation_status: "approved" })
      .eq("id", c2.id);

    const { error: feeUpdateErr } = await organizerClient
      .from("conference_fee_categories")
      .update({ physical_presentation_fee: 85 })
      .eq("id", addedFee?.id);

    const { data: c2AfterFeeUpdate } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status")
      .eq("id", c2.id)
      .single();

    assert(
      !feeUpdateErr && c2AfterFeeUpdate?.moderation_status === "draft",
      "Updating fee category on unpublished approved conference invalidates approval to 'draft'",
      feeUpdateErr?.message || `Current status: ${c2AfterFeeUpdate?.moderation_status}`
    );

    // C) Re-approve, then delete fee category
    await supabaseAdmin
      .from("conferences")
      .update({ moderation_status: "approved" })
      .eq("id", c2.id);

    const { error: feeDeleteErr } = await organizerClient
      .from("conference_fee_categories")
      .delete()
      .eq("id", addedFee?.id);

    const { data: c2AfterFeeDelete } = await supabaseAdmin
      .from("conferences")
      .select("moderation_status")
      .eq("id", c2.id)
      .single();

    assert(
      !feeDeleteErr && c2AfterFeeDelete?.moderation_status === "draft",
      "Deleting fee category on unpublished approved conference invalidates approval to 'draft'",
      feeDeleteErr?.message || `Current status: ${c2AfterFeeDelete?.moderation_status}`
    );

    // ------------------------------------------------------------
    // SECTION 10: Internal Moderation Notes Privacy (RLS Isolation)
    // ------------------------------------------------------------
    console.log("\n--- Section 10: Internal Moderation Notes Privacy ---");

    // Insert internal note via admin
    const { data: noteRow, error: noteInsertErr } = await adminClient
      .from("conference_internal_notes")
      .insert({
        conference_id: c1.id,
        note: "Confidential moderator assessment: verify organizer affiliation again next semester.",
        author_id: adminUser.id,
      })
      .select("id, note")
      .single();

    assert(!noteInsertErr && !!noteRow, "Admin can insert and read internal moderation notes");

    // 10.1 Admin can read internal notes
    const { data: adminNotes } = await adminClient
      .from("conference_internal_notes")
      .select("id, note")
      .eq("conference_id", c1.id);
    assert((adminNotes?.length ?? 0) > 0, "Admin can query internal moderation notes");

    // 10.2 Conference Organizer client querying internal notes -> gets 0 rows
    const { data: organizerNotes, error: organizerNoteErr } = await organizerClient
      .from("conference_internal_notes")
      .select("id, note")
      .eq("conference_id", c1.id);
    assert(
      (organizerNotes?.length ?? 0) === 0,
      "Conference Organizer client receives 0 rows when querying internal moderation notes (RLS isolated)"
    );

    // 10.3 Anonymous client querying internal notes -> gets 0 rows / error
    const { data: anonNotes } = await supabaseAnon
      .from("conference_internal_notes")
      .select("id, note")
      .eq("conference_id", c1.id);
    assert((anonNotes?.length ?? 0) === 0, "Anonymous client receives 0 rows when querying internal notes");

    // 10.4 Organizer client direct insert into internal notes -> blocked
    const { error: organizerNoteInsertErr } = await organizerClient
      .from("conference_internal_notes")
      .insert({
        conference_id: c1.id,
        note: "Forged internal note by organizer",
        author_id: organizerUser.id,
      });
    assert(!!organizerNoteInsertErr, "Organizer client cannot insert into conference_internal_notes (RLS enforced)", organizerNoteInsertErr?.message);

    // ------------------------------------------------------------
    // SECTION 11: Moderation Audit Log Immutability & Access Control
    // ------------------------------------------------------------
    console.log("\n--- Section 11: Moderation Audit Log Immutability ---");

    // 11.1 Organizer can read audit logs for their own conference
    const { data: organizerLogs, error: organizerLogsErr } = await organizerClient
      .from("conference_moderation_logs")
      .select("id, action, previous_status, new_status, feedback")
      .eq("conference_id", c1.id);

    assert(
      !organizerLogsErr && (organizerLogs?.length ?? 0) >= 3,
      "Organizer can read audit logs for their own conference",
      `Found ${organizerLogs?.length} logs`
    );

    // 11.2 Foreign organizer cannot read logs for c1
    const { data: foreignLogs } = await foreignClient
      .from("conference_moderation_logs")
      .select("id")
      .eq("conference_id", c1.id);
    assert((foreignLogs?.length ?? 0) === 0, "Foreign organizer receives 0 rows for another organizer's conference audit logs");

    // 11.3 Direct client INSERT into audit logs -> BLOCKED by RLS
    const { error: clientInsertLogErr } = await organizerClient
      .from("conference_moderation_logs")
      .insert({
        conference_id: c1.id,
        action: "forged_approve",
        actor_id: organizerUser.id,
      });
    assert(!!clientInsertLogErr, "Ordinary client cannot directly insert into conference_moderation_logs", clientInsertLogErr?.message);

    // 11.4 Direct client UPDATE on audit logs -> BLOCKED by RLS / trigger
    if (organizerLogs && organizerLogs.length > 0) {
      const targetLogId = organizerLogs[0].id;
      const { error: clientUpdateLogErr } = await organizerClient
        .from("conference_moderation_logs")
        .update({ feedback: "Tampered feedback" })
        .eq("id", targetLogId);
      assert(!!clientUpdateLogErr, "Ordinary client cannot update conference_moderation_logs", clientUpdateLogErr?.message);

      // 11.5 Direct client DELETE on audit logs -> BLOCKED by RLS / trigger
      const { error: clientDeleteLogErr } = await organizerClient
        .from("conference_moderation_logs")
        .delete()
        .eq("id", targetLogId);
      assert(!!clientDeleteLogErr, "Ordinary client cannot delete conference_moderation_logs", clientDeleteLogErr?.message);
    }

    // ============================================================
    // Section 12: Remediation H1 — Conference RLS Data Leakage Prevention
    // ============================================================
    console.log("\n--- Section 12: Remediation H1 — Conference RLS Data Leakage ---");

    // 12.1 Create an isolated draft conference owned by organizerUser
    const { data: privDraft, error: privDraftErr } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Confidential Draft Conference 2026",
        organizer_id: organizerUser.id,
        moderation_status: "draft",
        is_published: false,
      })
      .select()
      .single();
    assert(!privDraftErr && !!privDraft, "Created private draft conference fixture", privDraftErr?.message);
    if (privDraft) createdConferenceIds.push(privDraft.id);

    // 12.2 Create a rejected conference with confidential rejection feedback
    const { data: privRejected, error: privRejErr } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Confidential Rejected Conference 2026",
        organizer_id: organizerUser.id,
        moderation_status: "rejected",
        rejection_reason: "Internal reviewer feedback: Financial discrepancy in ticket pricing.",
        is_published: false,
      })
      .select()
      .single();
    assert(!privRejErr && !!privRejected, "Created private rejected conference fixture", privRejErr?.message);
    if (privRejected) createdConferenceIds.push(privRejected.id);

    // 12.3 Authenticated non-owner (foreignClient) query for other organizer's draft
    if (privDraft) {
      const { data: nonOwnerDraftQuery } = await foreignClient
        .from("conferences")
        .select("id, title")
        .eq("id", privDraft.id);
      assert((nonOwnerDraftQuery?.length ?? 0) === 0, "Authenticated non-owner receives 0 rows for other organizer's draft conference");

      // 12.4 Anonymous visitor query for draft
      const { data: anonDraftQuery } = await supabaseAnon
        .from("conferences")
        .select("id, title")
        .eq("id", privDraft.id);
      assert((anonDraftQuery?.length ?? 0) === 0, "Anonymous visitor receives 0 rows for draft conference");

      // 12.5 Conference Owner can read their own draft
      const { data: ownerDraftQuery } = await organizerClient
        .from("conferences")
        .select("id, title")
        .eq("id", privDraft.id);
      assert((ownerDraftQuery?.length ?? 0) === 1, "Conference owner can read their own draft conference");

      // 12.6 Administrator can read draft for queue management
      const { data: adminDraftQuery } = await adminClient
        .from("conferences")
        .select("id, title")
        .eq("id", privDraft.id);
      assert((adminDraftQuery?.length ?? 0) === 1, "Administrator can read draft conference for moderation management");
    }

    // 12.7 Authenticated non-owner query for rejected conference & rejection feedback
    if (privRejected) {
      const { data: nonOwnerRejQuery } = await foreignClient
        .from("conferences")
        .select("id, title, rejection_reason")
        .eq("id", privRejected.id);
      assert((nonOwnerRejQuery?.length ?? 0) === 0, "Authenticated non-owner receives 0 rows for other organizer's rejected conference (rejection feedback protected)");

      // 12.8 Owner can read their own rejected conference with feedback
      const { data: ownerRejQuery } = await organizerClient
        .from("conferences")
        .select("id, title, rejection_reason")
        .eq("id", privRejected.id)
        .single();
      assert(
        ownerRejQuery?.rejection_reason === "Internal reviewer feedback: Financial discrepancy in ticket pricing.",
        "Conference owner can read their own rejection feedback"
      );
    }

    // 12.9 Co-organizer access: When assigned as co-organizer, foreign user can read the conference
    if (privDraft) {
      const { error: coOrgInsertErr } = await supabaseAdmin
        .from("conference_organizers")
        .insert({
          conference_id: privDraft.id,
          user_id: foreignUser.id,
          role: "organizer",
        });
      assert(!coOrgInsertErr, "Assigned co-organizer fixture in conference_organizers", coOrgInsertErr?.message);

      const { data: coOrgDraftQuery } = await foreignClient
        .from("conferences")
        .select("id, title")
        .eq("id", privDraft.id);
      assert((coOrgDraftQuery?.length ?? 0) === 1, "Explicitly assigned co-organizer can read conference");
    }

    // ============================================================
    // Section 13: Remediation H2 & M3 — Protection of Conferences Pending Review
    // ============================================================
    console.log("\n--- Section 13: Remediation H2 & M3 — Pending Review Protections ---");

    // 13.1 Create a conference in pending_review
    const { data: pendingConf, error: pendingErr } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Locked In-Review Academic Conference 2026",
        organizer_id: organizerUser.id,
        moderation_status: "pending_review",
        submitted_at: new Date().toISOString(),
        is_published: false,
        start_date: "2026-11-01",
        end_date: "2026-11-03",
        registration_fee: 100,
        description: "Initial legitimate description",
      })
      .select()
      .single();
    assert(!pendingErr && !!pendingConf, "Created conference in pending_review status", pendingErr?.message);
    if (pendingConf) createdConferenceIds.push(pendingConf.id);

    if (pendingConf) {
      // 13.2 Material field edit on pending conference (start_date) -> BLOCKED
      const { error: editDateErr } = await organizerClient
        .from("conferences")
        .update({ start_date: "2026-12-01" })
        .eq("id", pendingConf.id);
      assert(!!editDateErr, "Material edit (start_date) on pending_review conference is blocked by trigger", editDateErr?.message);

      // 13.3 Material field edit on pending conference (registration_fee) -> BLOCKED
      const { error: editFeeErr } = await organizerClient
        .from("conferences")
        .update({ registration_fee: 999 })
        .eq("id", pendingConf.id);
      assert(!!editFeeErr, "Material edit (registration_fee) on pending_review conference is blocked by trigger", editFeeErr?.message);

      // 13.4 Non-material edit on pending conference (description) -> SUCCEEDS
      const { error: editDescErr } = await organizerClient
        .from("conferences")
        .update({ description: "Updated venue and logistical details" })
        .eq("id", pendingConf.id);
      assert(!editDescErr, "Non-material edit (description) on pending_review conference succeeds", editDescErr?.message);

      // 13.5 Fee category INSERT on pending conference -> BLOCKED
      const { error: insertFeeCatErr } = await organizerClient
        .from("conference_fee_categories")
        .insert({
          conference_id: pendingConf.id,
          category_name: "Sneaky Author Fee",
          physical_presentation_fee: 500,
        });
      assert(!!insertFeeCatErr, "Fee category INSERT on pending_review conference is blocked by trigger", insertFeeCatErr?.message);

      // 13.6 Direct client UPDATE setting moderation_status='draft' -> BLOCKED (Finding M3)
      const { error: directDraftErr } = await organizerClient
        .from("conferences")
        .update({ moderation_status: "draft" })
        .eq("id", pendingConf.id);
      assert(!!directDraftErr, "Direct client update from pending_review to draft is blocked (must use withdrawal route)", directDraftErr?.message);
    }

    // ============================================================
    // Section 14: Remediation M4 — Review Withdrawal Endpoint
    // ============================================================
    console.log("\n--- Section 14: Remediation M4 — Review Withdrawal Endpoint ---");

    if (pendingConf) {
      // 14.1 Unauthenticated withdrawal request -> 401
      const unauthWithdrawReq = new NextRequest("http://localhost:3000/api/organizer/conferences/withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conferenceId: pendingConf.id }),
      });
      const unauthWithdrawRes = await withdrawRoute(unauthWithdrawReq);
      assert(unauthWithdrawRes.status === 401, "Unauthenticated review withdrawal returns 401");

      // 14.2 Non-owner withdrawal request -> 403
      const foreignWithdrawReq = new NextRequest("http://localhost:3000/api/organizer/conferences/withdraw", {
        method: "POST",
        headers: foreignHeaders,
        body: JSON.stringify({ conferenceId: pendingConf.id }),
      });
      const foreignWithdrawRes = await withdrawRoute(foreignWithdrawReq);
      assert(foreignWithdrawRes.status === 403, "Non-owner review withdrawal returns 403");

      // 14.3 Authorized owner withdrawal request -> 200 SUCCESS
      const ownerWithdrawReq = new NextRequest("http://localhost:3000/api/organizer/conferences/withdraw", {
        method: "POST",
        headers: organizerHeaders,
        body: JSON.stringify({
          conferenceId: pendingConf.id,
          reason: "Need to update submission deadlines and keynote list",
        }),
      });
      const ownerWithdrawRes = await withdrawRoute(ownerWithdrawReq);
      const ownerWithdrawData = await ownerWithdrawRes.json();
      assert(
        ownerWithdrawRes.status === 200 && ownerWithdrawData.moderation_status === "draft",
        "Authorized owner withdrawal transitions status to draft",
        JSON.stringify(ownerWithdrawData)
      );

      // Verify database state: status is draft, submitted_at is NULL
      const { data: dbWithdrawn } = await supabaseAdmin
        .from("conferences")
        .select("moderation_status, submitted_at")
        .eq("id", pendingConf.id)
        .single();
      assert(
        dbWithdrawn?.moderation_status === "draft" && dbWithdrawn?.submitted_at === null,
        "Database state confirmed: moderation_status='draft' and submitted_at is cleared"
      );

      // Verify audit log has 'withdraw' entry
      const { data: withdrawLogs } = await supabaseAdmin
        .from("conference_moderation_logs")
        .select("action, previous_status, new_status, feedback")
        .eq("conference_id", pendingConf.id)
        .eq("action", "withdraw");
      assert(
        (withdrawLogs?.length ?? 0) > 0 && withdrawLogs?.[0].new_status === "draft",
        "Audit log records 'withdraw' action with previous and new status"
      );

      // 14.4 Duplicate withdrawal on already-draft conference -> 400
      const dupWithdrawReq = new NextRequest("http://localhost:3000/api/organizer/conferences/withdraw", {
        method: "POST",
        headers: organizerHeaders,
        body: JSON.stringify({ conferenceId: pendingConf.id }),
      });
      const dupWithdrawRes = await withdrawRoute(dupWithdrawReq);
      assert(dupWithdrawRes.status === 400, "Duplicate withdrawal on already-draft conference returns 400");
    }

    // ============================================================
    // Section 15: Remediation M5 — Expanded Anti-Self-Approval
    // ============================================================
    console.log("\n--- Section 15: Remediation M5 — Expanded Anti-Self-Approval ---");

    // 15.1 Co-organizer anti-self-approval
    // Create a conference owned by foreignUser, submitted for review
    const { data: foreignConf, error: fConfErr } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Foreign User Conference with Admin Co-Organizer",
        organizer_id: foreignUser.id,
        moderation_status: "pending_review",
        submitted_at: new Date().toISOString(),
        is_published: false,
        start_date: "2026-11-10",
        end_date: "2026-11-12",
      })
      .select()
      .single();
    assert(!fConfErr && !!foreignConf, "Created foreign user conference fixture", fConfErr?.message);
    if (foreignConf) createdConferenceIds.push(foreignConf.id);

    if (foreignConf) {
      // Add adminUser as co-organizer in conference_organizers
      const { error: coOrgAdminErr } = await supabaseAdmin
        .from("conference_organizers")
        .insert({
          conference_id: foreignConf.id,
          user_id: adminUser.id,
          role: "organizer",
        });
      assert(!coOrgAdminErr, "Added admin user as co-organizer in conference_organizers", coOrgAdminErr?.message);

      // Admin tries to approve via review API -> BLOCKED (403)
      const coOrgReviewReq = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({
          conferenceId: foreignConf.id,
          action: "approve",
        }),
      });
      const coOrgReviewRes = await adminReviewRoute(coOrgReviewReq);
      assert(coOrgReviewRes.status === 403, "Admin cannot approve conference where they are a co-organizer (403 Forbidden)");
    }

    // 15.2 Organization Owner/Admin anti-self-approval
    // Create an organization where adminUser is 'owner'
    const { data: testOrgAdmin, error: orgAdminErr } = await supabaseAdmin
      .from("organizations")
      .insert({
        name: "Admin Affiliated University Org",
        slug: `admin-org-${Date.now()}`,
      })
      .select()
      .single();
    assert(!orgAdminErr && !!testOrgAdmin, "Created organization fixture for admin", orgAdminErr?.message);
    if (testOrgAdmin) createdOrgIds.push(testOrgAdmin.id);

    if (testOrgAdmin) {
      // Add adminUser as owner in organization_members
      await supabaseAdmin.from("organization_members").insert({
        organization_id: testOrgAdmin.id,
        user_id: adminUser.id,
        role: "owner",
      });

      // Create a conference under this organization, with foreignUser as organizer_id
      const { data: orgConf, error: orgConfErr } = await supabaseAdmin
        .from("conferences")
        .insert({
          title: "Organization Conference Administered by Reviewer",
          organizer_id: foreignUser.id,
          organization_id: testOrgAdmin.id,
          moderation_status: "pending_review",
          submitted_at: new Date().toISOString(),
          is_published: false,
          start_date: "2026-11-15",
          end_date: "2026-11-17",
        })
        .select()
        .single();
      assert(!orgConfErr && !!orgConf, "Created organization conference fixture", orgConfErr?.message);
      if (orgConf) createdConferenceIds.push(orgConf.id);

      if (orgConf) {
        // Admin tries to approve their organization's conference -> BLOCKED (403)
        const orgReviewReq = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
          method: "POST",
          headers: adminHeaders,
          body: JSON.stringify({
            conferenceId: orgConf.id,
            action: "approve",
          }),
        });
        const orgReviewRes = await adminReviewRoute(orgReviewReq);
        assert(orgReviewRes.status === 403, "Admin cannot approve conference of an organization they administer (403 Forbidden)");
      }
    }

    // ============================================================
    // Section 16: Remediation M6 & L7 — Atomic Operations & Deletion Guard
    // ============================================================
    console.log("\n--- Section 16: Remediation M6 & L7 — Atomic Operations & Deletion Guard ---");

    // 16.1 Stale/concurrent review attempt -> BLOCKED (400)
    // Attempting to approve c1 which is already approved
    const staleReviewReq = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        conferenceId: c1.id,
        action: "approve",
      }),
    });
    const staleReviewRes = await adminReviewRoute(staleReviewReq);
    assert(staleReviewRes.status === 400, "Stale review attempt on already-approved conference returns 400 (concurrency protection)");

    // 16.2 Audited Conference Deletion Guard (Finding L7)
    // Create an audited conference fixture with a log entry
    const { data: auditedConf, error: audConfErr } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Audited Conference with Historical Moderation Logs",
        organizer_id: organizerUser.id,
        moderation_status: "draft",
        is_published: false,
      })
      .select()
      .single();
    assert(!audConfErr && !!auditedConf, "Created audited conference fixture", audConfErr?.message);
    if (auditedConf) createdConferenceIds.push(auditedConf.id);

    if (auditedConf) {
      // Insert a historical moderation log entry
      await supabaseAdmin.from("conference_moderation_logs").insert({
        conference_id: auditedConf.id,
        action: "submit_for_review",
        previous_status: "draft",
        new_status: "pending_review",
        actor_id: organizerUser.id,
        actor_role: "organizer",
      });

      // Ordinary organizer tries to delete the conference -> BLOCKED with custom error
      const { error: deleteAuditedErr } = await organizerClient
        .from("conferences")
        .delete()
        .eq("id", auditedConf.id);
      assert(
        !!deleteAuditedErr && (deleteAuditedErr.message.includes("moderation history") || deleteAuditedErr.code === "42501"),
        "Deleting conference with moderation history is blocked by trigger (Finding L7)",
        deleteAuditedErr?.message
      );

      // Verify audit logs remain intact
      const { data: intactLogs } = await supabaseAdmin
        .from("conference_moderation_logs")
        .select("id")
        .eq("conference_id", auditedConf.id);
      assert((intactLogs?.length ?? 0) > 0, "Audit logs remain intact and preserved after deletion rejection");
    }


    // ============================================================
    // Section 17: Runtime Validation and Advanced Attack Vectors
    // ============================================================
    console.log("\n--- Section 17: Runtime Validation and Advanced Attack Vectors ---");

    // 17.1 Runtime Input Validation: Malformed UUIDs -> HTTP 400
    const malformedPublishReq = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: "not-a-valid-uuid", publish: true }),
    });
    const malformedPublishRes = await publishRoute(malformedPublishReq);
    assert(malformedPublishRes.status === 400, "Publish route rejects malformed conferenceId with 400");

    const malformedReviewReq = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ conferenceId: "not-a-valid-uuid", action: "approve" }),
    });
    const malformedReviewRes = await adminReviewRoute(malformedReviewReq);
    assert(malformedReviewRes.status === 400, "Review route rejects malformed conferenceId with 400");

    const malformedWithdrawReq = new NextRequest("http://localhost:3000/api/organizer/conferences/withdraw", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: "not-a-valid-uuid" }),
    });
    const malformedWithdrawRes = await withdrawRoute(malformedWithdrawReq);
    assert(malformedWithdrawRes.status === 400, "Withdraw route rejects malformed conferenceId with 400");

    const malformedSubmitReq = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: "not-a-valid-uuid" }),
    });
    const malformedSubmitRes = await submitReviewRoute(malformedSubmitReq);
    assert(malformedSubmitRes.status === 400, "Submit-review route rejects malformed conferenceId with 400");

    const missingSubmitIdReq = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ notes: "Valid note without conferenceId" }),
    });
    const missingSubmitIdRes = await submitReviewRoute(missingSubmitIdReq);
    assert(missingSubmitIdRes.status === 400, "Submit-review route rejects missing conferenceId with 400");

    // 17.2 Runtime Input Validation: Non-string optional parameters -> HTTP 400
    const nonStringRejectReasonReq = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ conferenceId: c1.id, action: "reject", rejectionReason: 12345 }),
    });
    const nonStringRejectReasonRes = await adminReviewRoute(nonStringRejectReasonReq);
    assert(nonStringRejectReasonRes.status === 400, "Review route rejects non-string rejectionReason with 400");

    const nonStringInternalNotesReq = new NextRequest("http://localhost:3000/api/admin/conferences/review", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ conferenceId: c1.id, action: "approve", internalNotes: { note: "invalid object" } }),
    });
    const nonStringInternalNotesRes = await adminReviewRoute(nonStringInternalNotesReq);
    assert(nonStringInternalNotesRes.status === 400, "Review route rejects non-string internalNotes with 400");

    const nonStringWithdrawReasonReq = new NextRequest("http://localhost:3000/api/organizer/conferences/withdraw", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, reason: false }),
    });
    const nonStringWithdrawReasonRes = await withdrawRoute(nonStringWithdrawReasonReq);
    assert(nonStringWithdrawReasonRes.status === 400, "Withdraw route rejects non-string reason with 400");

    const nonStringSubmitNotesReq = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, notes: 99999 }),
    });
    const nonStringSubmitNotesRes = await submitReviewRoute(nonStringSubmitNotesReq);
    assert(nonStringSubmitNotesRes.status === 400, "Submit-review route rejects non-string notes with 400");

    const excessiveSubmitNotesReq = new NextRequest("http://localhost:3000/api/organizer/conferences/submit-review", {
      method: "POST",
      headers: organizerHeaders,
      body: JSON.stringify({ conferenceId: c1.id, notes: "A".repeat(2001) }),
    });
    const excessiveSubmitNotesRes = await submitReviewRoute(excessiveSubmitNotesReq);
    assert(excessiveSubmitNotesRes.status === 400, "Submit-review route rejects notes exceeding 2000 characters with 400");

    // 17.3 Unrelated user cannot publish or unpublish another user's conference
    const foreignPublishReq = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: true }),
    });
    const foreignPublishRes = await publishRoute(foreignPublishReq);
    assert(foreignPublishRes.status === 403, "Foreign user cannot publish another user's conference via API route (403)");

    const foreignUnpublishReq = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: foreignHeaders,
      body: JSON.stringify({ conferenceId: c1.id, publish: false }),
    });
    const foreignUnpublishRes = await publishRoute(foreignUnpublishReq);
    assert(foreignUnpublishRes.status === 403, "Foreign user cannot unpublish another user's conference via API route (403)");

    // 17.4 Non-admin cannot spoof admin role through RPC parameters
    // Foreign user directly calling rpc_toggle_conference_publish with forged p_actor_role: 'admin'
    const { error: spoofRpcError } = await supabaseAdmin.rpc("rpc_toggle_conference_publish", {
      p_conference_id: c1.id,
      p_publish: true,
      p_actor_id: foreignUser.id,
      p_actor_role: "admin",
    });
    assert(
      !!spoofRpcError && (spoofRpcError.code === "42501" || spoofRpcError.message.includes("Only the conference owner")),
      "Non-admin cannot spoof admin role via p_actor_role RPC parameter (database checks profiles)",
      spoofRpcError?.message
    );

    // 17.5 Non-admin directly invoking rpc_perform_conference_review -> BLOCKED
    const { error: nonAdminReviewRpcErr } = await supabaseAdmin.rpc("rpc_perform_conference_review", {
      p_conference_id: c1.id,
      p_action: "approve",
      p_reviewer_id: foreignUser.id,
    });
    assert(
      !!nonAdminReviewRpcErr && (nonAdminReviewRpcErr.code === "42501" || nonAdminReviewRpcErr.message.includes("administrator role")),
      "Non-admin directly calling rpc_perform_conference_review is blocked by database role check",
      nonAdminReviewRpcErr?.message
    );

    // 17.6 Fee-category Reassignment across Conferences Invalidation
    const { data: cReassignA } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Fee Reassignment Conference A 2026",
        short_name: "FRCA",
        organizer_id: organizerUser.id,
        moderation_status: "approved",
        is_published: false,
      })
      .select()
      .single();
    if (cReassignA) createdConferenceIds.push(cReassignA.id);

    const { data: cReassignB } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Fee Reassignment Conference B 2026",
        short_name: "FRCB",
        organizer_id: organizerUser.id,
        moderation_status: "approved",
        is_published: false,
      })
      .select()
      .single();
    if (cReassignB) createdConferenceIds.push(cReassignB.id);

    if (cReassignA && cReassignB) {
      // Insert fee row on Conference A
      const { data: reassignFeeRow } = await supabaseAdmin
        .from("conference_fee_categories")
        .insert({
          conference_id: cReassignA.id,
          category_name: "Initial Student",
          physical_presentation_fee: 50,
        })
        .select()
        .single();

      // Re-approve both conferences to set up test state
      await supabaseAdmin.from("conferences").update({ moderation_status: "approved" }).eq("id", cReassignA.id);
      await supabaseAdmin.from("conferences").update({ moderation_status: "approved" }).eq("id", cReassignB.id);

      // Direct client reassignment across conferences is blocked by Phase 1 trigger
      const { error: clientReassignErr } = await organizerClient
        .from("conference_fee_categories")
        .update({ conference_id: cReassignB.id })
        .eq("id", reassignFeeRow!.id);
      assert(
        !!clientReassignErr && clientReassignErr.message.includes("Cannot reassign fee category"),
        "Direct client fee-category reassignment is blocked by database trigger"
      );

      // Privileged reassignment invalidates approval on both parent conferences!
      const { error: reassignErr } = await supabaseAdmin
        .from("conference_fee_categories")
        .update({ conference_id: cReassignB.id })
        .eq("id", reassignFeeRow!.id);
      assert(!reassignErr, "Privileged fee category reassignment executes cleanly", reassignErr?.message);

      // Verify BOTH Conference A and Conference B had their approvals invalidated to draft!
      const { data: checkReassignA } = await supabaseAdmin.from("conferences").select("moderation_status").eq("id", cReassignA.id).single();
      const { data: checkReassignB } = await supabaseAdmin.from("conferences").select("moderation_status").eq("id", cReassignB.id).single();

      assert(
        checkReassignA?.moderation_status === "draft" && checkReassignB?.moderation_status === "draft",
        "Reassigning fee category between approved conferences invalidates approval to 'draft' on both",
        `A=${checkReassignA?.moderation_status}, B=${checkReassignB?.moderation_status}`
      );

      // 17.7 Fee Category Reassignment involving Pending Review conference is BLOCKED
      // Set cReassignA to pending_review
      await supabaseAdmin.from("conferences").update({ moderation_status: "pending_review" }).eq("id", cReassignA.id);

      // Attempt to reassign fee from B back to A (which is in pending_review) -> BLOCKED
      const { error: reassignPendingErr } = await organizerClient
        .from("conference_fee_categories")
        .update({ conference_id: cReassignA.id })
        .eq("id", reassignFeeRow!.id);
      assert(
        !!reassignPendingErr,
        "Reassigning fee category to a pending_review conference is blocked by trigger",
        reassignPendingErr?.message
      );
    }

  } finally {
    // ------------------------------------------------------------
    // Cleanup staging test fixtures
    // ------------------------------------------------------------
    console.log("\nCleaning up staging test fixtures...");
    for (const confId of createdConferenceIds) {
      await supabaseAdmin.from("conference_organizers").delete().eq("conference_id", confId);
      await supabaseAdmin.from("conference_fee_categories").delete().eq("conference_id", confId);
      await supabaseAdmin.from("conference_internal_notes").delete().eq("conference_id", confId);
      await supabaseAdmin.from("conference_moderation_logs").delete().eq("conference_id", confId);
      await supabaseAdmin.from("conferences").delete().eq("id", confId);
    }
    for (const orgId of createdOrgIds) {
      await supabaseAdmin.from("organization_members").delete().eq("organization_id", orgId);
      await supabaseAdmin.from("organizations").delete().eq("id", orgId);
    }
    // Delete notifications created during test
    await supabaseAdmin.from("notifications").delete().eq("user_id", testEmail);
    console.log("Cleanup complete.");
  }

  console.log("\n============================================================");
  console.log(`Summary: ${passed} Passed, ${failed} Failed`);
  console.log("============================================================\n");

  if (failed > 0) {
    process.exit(1);
  }
}

runModerationTests().catch((err) => {
  console.error("Test execution failed with fatal error:", err);
  process.exit(1);
});
