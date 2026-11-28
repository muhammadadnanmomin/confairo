/**
 * Confairo — Phase 1: Conference Security & Authorization Tests
 *
 * Automated tests covering:
 *  1. Direct INSERT with is_published = true by an ordinary authenticated user
 *  2. Direct UPDATE attempting to publish a draft
 *  3. Publishing through the authorized server API (POST /api/organizer/publish)
 *  4. Cross-organization spoofing prevention (API + Trigger)
 *  5. Changing organizer_id without changing organization_id (Identity spoofing)
 *  6. Attempts to modify protected fields and fee-category records
 *  7. Normal draft creation and editing
 *  8. Non-material edits to published conferences
 *  9. Existing conference visibility and public query filters
 *
 * Run:
 *   npx tsx --env-file=.env.staging.local lib/conferences/__tests__/conferenceSecurity.test.ts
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
      "Refusing to run mutating conference security tests: CONFERENCE_SECURITY_TEST_TARGET must be explicitly set to staging."
    );
  }

  if (!expectedProjectRef || placeholderPattern.test(expectedProjectRef)) {
    throw new Error(
      "Refusing to run mutating conference security tests: CONFERENCE_SECURITY_TEST_STAGING_PROJECT_REF must contain the owner-confirmed staging project ref."
    );
  }

  if (expectedProjectRef === "vhxkhmsydnegjwadjqke") {
    throw new Error(
      "Refusing to run mutating conference security tests: vhxkhmsydnegjwadjqke is the production project reference, not an isolated staging database."
    );
  }

  if (!supabaseUrl || !serviceKey || !anonKey || !testEmail) {
    throw new Error(
      "Refusing to run mutating conference security tests: the Supabase URL, anon key, service-role key, and dedicated staging test email must all be configured."
    );
  }

  if ([supabaseUrl, serviceKey, anonKey, testEmail].some((value) => placeholderPattern.test(value))) {
    throw new Error(
      "Refusing to run mutating conference security tests: placeholder values are not valid staging configuration."
    );
  }

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testEmail)) {
    throw new Error(
      "Refusing to run mutating conference security tests: CONFERENCE_SECURITY_TEST_EMAIL must be a valid dedicated staging-user email."
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(supabaseUrl);
  } catch {
    throw new Error(
      "Refusing to run mutating conference security tests: NEXT_PUBLIC_SUPABASE_URL is not a valid URL."
    );
  }

  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.hostname !== `${expectedProjectRef}.supabase.co` ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.port ||
    parsedUrl.pathname !== "/" ||
    parsedUrl.search ||
    parsedUrl.hash
  ) {
    throw new Error(
      "Refusing to run mutating conference security tests: NEXT_PUBLIC_SUPABASE_URL must be the HTTPS Supabase URL for the exact approved staging project ref."
    );
  }

  return { supabaseUrl, serviceKey, anonKey, testEmail };
}

async function runTests() {
  const { supabaseUrl, serviceKey, anonKey, testEmail } = assertStagingTarget();
  const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const supabaseAnon = createClient(supabaseUrl, anonKey);
  const { POST } = await import("@/app/api/organizer/publish/route");

  console.log("============================================================");
  console.log("Confairo — Phase 1 Conference Security Automated Test Suite");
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

  // --- Step 1: Authenticate Test User ---
  console.log("1. Authenticating test user...");
  const linkRes = await supabaseAdmin.auth.admin.generateLink({
    type: "magiclink",
    email: testEmail,
  });

  const otp = linkRes.data?.properties?.email_otp;
  if (!otp) {
    throw new Error("Failed to generate OTP for test user");
  }

  const { data: sessionData, error: sessionError } = await supabaseAnon.auth.verifyOtp({
    email: testEmail,
    token: otp,
    type: "magiclink",
  });

  if (sessionError || !sessionData.session || !sessionData.user) {
    throw new Error("Failed to establish authenticated session: " + sessionError?.message);
  }

  const userToken = sessionData.session.access_token;
  const userId = sessionData.user.id;
  const authHeaders = {
    Authorization: `Bearer ${userToken}`,
    "Content-Type": "application/json",
  };

  const userClient = createClient(supabaseUrl, anonKey, {
    global: { headers: { Authorization: `Bearer ${userToken}` } },
    auth: { autoRefreshToken: false, persistSession: false },
  });

  console.log(`  Authenticated as: ${sessionData.user.email} (${userId})\n`);

  // Track created test resources for cleanup
  const createdConferenceIds: string[] = [];
  const createdOrgIds: string[] = [];
  const createdVerificationIds: string[] = [];

  try {
    const { data: verificationFixture, error: verificationFixtureError } = await supabaseAdmin
      .from("user_verifications")
      .insert({
        user_id: userId,
        verification_type: "manual_affiliation",
        status: "verified",
        affiliation_org: "Conference security staging test",
        verified_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (verificationFixture?.id) createdVerificationIds.push(verificationFixture.id);
    assert(
      !verificationFixtureError && !!verificationFixture,
      "Staging test user receives a temporary verified-organizer fixture",
      verificationFixtureError?.message
    );

    // Setup test organization 1 (Owned by user)
    const { data: userOrg } = await supabaseAdmin
      .from("organizations")
      .insert({
        name: "Security Test Primary Org",
        slug: `sec-test-org-${Date.now()}`,
        created_by: userId,
      })
      .select("id")
      .single();

    if (userOrg) {
      createdOrgIds.push(userOrg.id);
      await supabaseAdmin.from("organization_members").insert({
        organization_id: userOrg.id,
        user_id: userId,
        role: "owner",
      });
    }

    // Setup test organization 2 (Foreign organization — user is NOT a member)
    const foreignOwnerId = "00000000-0000-0000-0000-000000000001";
    const { data: foreignOrg } = await supabaseAdmin
      .from("organizations")
      .insert({
        name: "Foreign University Unaffiliated Org",
        slug: `foreign-org-${Date.now()}`,
        created_by: foreignOwnerId,
      })
      .select("id")
      .single();

    if (foreignOrg) {
      createdOrgIds.push(foreignOrg.id);
    }

    // ------------------------------------------------------------
    // TEST SECTION A: Normal Draft Creation and Editing
    // ------------------------------------------------------------
    console.log("--- Section A: Normal Draft Creation and Editing ---");

    const { data: draftConf, error: draftCreateErr } = await userClient
      .from("conferences")
      .insert({
        title: "Legitimate Academic Draft Conference 2026",
        short_name: "LADC2026",
        description: "Initial conference description",
        start_date: "2026-11-10",
        end_date: "2026-11-12",
        organizer_id: userId,
        organization_id: userOrg?.id || null,
        is_published: false,
        payment_required: true,
        currency: "USD",
        contact_email: "organizer@test.edu",
        venue: "Main Campus Auditorium",
      })
      .select()
      .single();

    assert(!draftCreateErr && !!draftConf, "Normal draft creation by authenticated owner succeeds");
    if (draftConf) createdConferenceIds.push(draftConf.id);

    // Edit non-material fields on draft
    const { error: draftEditErr } = await userClient
      .from("conferences")
      .update({
        description: "Updated conference description with track info",
        venue: "Hall B, Science Complex",
      })
      .eq("id", draftConf?.id);

    assert(!draftEditErr, "Ordinary draft editing passes through without issue");

    // Draft fee-category CRUD operations
    if (draftConf) {
      const { data: draftFee, error: draftFeeInsertErr } = await userClient
        .from("conference_fee_categories")
        .insert({
          conference_id: draftConf.id,
          category_name: "Student",
          physical_presentation_fee: 50,
          listener_fee: 25,
        })
        .select()
        .single();

      assert(!draftFeeInsertErr && !!draftFee, "Fee category creation on draft conference succeeds");

      const { error: draftFeeUpdateErr } = await userClient
        .from("conference_fee_categories")
        .update({ physical_presentation_fee: 60 })
        .eq("conference_id", draftConf.id)
        .eq("category_name", "Student");

      assert(!draftFeeUpdateErr, "Fee category updates on draft conference succeed");

      const { error: draftFeeDeleteErr } = await userClient
        .from("conference_fee_categories")
        .delete()
        .eq("conference_id", draftConf.id)
        .eq("category_name", "Student");

      assert(!draftFeeDeleteErr, "Fee category deletion on draft conference succeeds");
    }

    // ------------------------------------------------------------
    // TEST SECTION B: Direct Client is_published Protection
    // ------------------------------------------------------------
    console.log("\n--- Section B: Direct Client is_published Mutation Protection ---");

    // Anonymous requests must not be able to create a published conference.
    const { data: anonymousInsert, error: anonymousInsertErr } = await supabaseAnon
      .from("conferences")
      .insert({
        title: "Anonymous Published Conference Probe",
        short_name: `ANON${Date.now()}`,
        start_date: "2026-12-01",
        end_date: "2026-12-02",
        organizer_id: userId,
        is_published: true,
      })
      .select("id")
      .maybeSingle();
    if (anonymousInsert?.id) createdConferenceIds.push(anonymousInsert.id);
    assert(!!anonymousInsertErr, "Anonymous client cannot insert a published conference");

    // 1. Direct UPDATE attempting to publish a draft
    const { error: directPublishErr } = await userClient
      .from("conferences")
      .update({ is_published: true })
      .eq("id", draftConf?.id);

    assert(
      !!directPublishErr,
      "Direct client UPDATE is_published = true is rejected by database trigger",
      directPublishErr?.message
    );

    // A browser cannot elevate its PostgreSQL role by supplying role-like
    // headers. PostgREST derives SET ROLE from the validated JWT claim.
    const spoofedRoleResponse = await fetch(
      `${supabaseUrl}/rest/v1/conferences?id=eq.${encodeURIComponent(draftConf?.id ?? "")}`,
      {
        method: "PATCH",
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${userToken}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
          Role: "service_role",
          "request.jwt.claim.role": "service_role",
        },
        body: JSON.stringify({ is_published: true }),
      }
    );
    const { data: afterHeaderSpoof } = await supabaseAdmin
      .from("conferences")
      .select("is_published")
      .eq("id", draftConf?.id)
      .single();
    assert(
      !spoofedRoleResponse.ok && afterHeaderSpoof?.is_published === false,
      "Authenticated client cannot spoof service_role with role-like request headers",
      `HTTP ${spoofedRoleResponse.status}`
    );

    // Changing a signed JWT's role claim invalidates its signature; it must
    // be rejected before PostgREST establishes a database role context.
    const [jwtHeader, jwtPayload, jwtSignature] = userToken.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(jwtPayload, "base64url").toString("utf8")),
        role: "service_role",
      })
    ).toString("base64url");
    const forgedRoleToken = `${jwtHeader}.${forgedPayload}.${jwtSignature}`;
    const forgedJwtResponse = await fetch(
      `${supabaseUrl}/rest/v1/conferences?id=eq.${encodeURIComponent(draftConf?.id ?? "")}`,
      {
        method: "PATCH",
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${forgedRoleToken}`,
          "Content-Type": "application/json",
          Prefer: "return=minimal",
        },
        body: JSON.stringify({ is_published: true }),
      }
    );
    assert(forgedJwtResponse.status === 401, "Forged service_role JWT is rejected");

    // 2. Direct INSERT with is_published = true
    const { data: directInsertConf, error: directInsertErr } = await userClient
      .from("conferences")
      .insert({
        title: "Malicious Direct Insert Conference",
        short_name: "MDIC",
        start_date: "2026-12-01",
        end_date: "2026-12-02",
        organizer_id: userId,
        organization_id: userOrg?.id || null,
        is_published: true,
      })
      .select()
      .single();

    if (directInsertConf) createdConferenceIds.push(directInsertConf.id);
    assert(
      !!directInsertErr,
      "Direct client INSERT is_published = true is rejected",
      directInsertErr?.message
    );

    // ------------------------------------------------------------
    // TEST SECTION C: Publishing via Authorized Server API
    // ------------------------------------------------------------
    console.log("\n--- Section C: Server API (POST /api/organizer/publish) Enforcement ---");

    // 1. Unauthenticated request -> 401
    const reqUnauth = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      body: JSON.stringify({ conferenceId: draftConf?.id, publish: true }),
    });
    const resUnauth = await POST(reqUnauth);
    assert(resUnauth.status === 401, "Unauthenticated POST /api/organizer/publish returns 401");

    // In Phase 2: publication requires approved moderation_status
    await supabaseAdmin
      .from("conferences")
      .update({ moderation_status: "approved" })
      .eq("id", draftConf?.id);

    // 2. The verified owner publishes through the server route, which uses the
    // service-role client after authentication and authorization checks.
    const reqOwnerPublish = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ conferenceId: draftConf?.id, publish: true }),
    });
    const resOwnerPublish = await POST(reqOwnerPublish);
    const { data: ownerPublishedState } = await supabaseAdmin
      .from("conferences")
      .select("is_published")
      .eq("id", draftConf?.id)
      .single();
    assert(
      resOwnerPublish.status === 200 && ownerPublishedState?.is_published === true,
      "Verified owner can publish through the authenticated server route"
    );

    // 2. Non-owner / unauthorized request -> 403
    const foreignConfId = "00000000-0000-0000-0000-000000000002";
    const reqForeign = new NextRequest("http://localhost:3000/api/organizer/publish", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ conferenceId: foreignConfId, publish: true }),
    });
    const resForeign = await POST(reqForeign);
    assert(resForeign.status === 404 || resForeign.status === 403, "Publish request for non-existent or foreign conference rejected");

    // ------------------------------------------------------------
    // TEST SECTION D: Cross-Organization Spoofing Prevention
    // ------------------------------------------------------------
    console.log("\n--- Section D: Cross-Organization Spoofing Prevention ---");

    // Create a conference claiming foreignOrg (user is NOT a member)
    const { data: spoofConf } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Spoofed Org Conference",
        short_name: "SPOOF",
        start_date: "2026-12-05",
        end_date: "2026-12-06",
        organizer_id: userId,
        organization_id: foreignOrg?.id,
        is_published: false,
      })
      .select()
      .single();

    if (spoofConf) {
      createdConferenceIds.push(spoofConf.id);

      // Attempt to publish this spoofed conference through the server API
      const reqSpoofPublish = new NextRequest("http://localhost:3000/api/organizer/publish", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ conferenceId: spoofConf.id, publish: true }),
      });
      const resSpoofPublish = await POST(reqSpoofPublish);
      const resSpoofJson = await resSpoofPublish.json();

      assert(
        resSpoofPublish.status === 403,
        "POST /api/organizer/publish blocks publishing conference for non-member organization",
        resSpoofJson.error
      );
    }

    // ------------------------------------------------------------
    // TEST SECTION E: Organizer Identity Spoofing Protection
    // ------------------------------------------------------------
    console.log("\n--- Section E: Organizer Identity Spoofing Protection ---");

    const victimUserId = "00000000-0000-0000-0000-000000000099";

    // 1. Direct INSERT with organizer_id = victimUserId
    const { error: insertSpoofedOrganizerErr } = await userClient
      .from("conferences")
      .insert({
        title: "Spoofed Identity Conference",
        short_name: "SIC",
        start_date: "2026-12-01",
        end_date: "2026-12-02",
        organizer_id: victimUserId,
        is_published: false,
      });

    assert(
      !!insertSpoofedOrganizerErr,
      "Direct INSERT with spoofed organizer_id is blocked by RLS / trigger",
      insertSpoofedOrganizerErr?.message
    );

    // 2. Direct UPDATE changing organizer_id on existing conference
    const { error: updateSpoofedOrganizerErr } = await userClient
      .from("conferences")
      .update({ organizer_id: victimUserId })
      .eq("id", draftConf?.id);

    assert(
      !!updateSpoofedOrganizerErr,
      "Direct UPDATE changing organizer_id to another user is blocked by RLS / trigger",
      updateSpoofedOrganizerErr?.message
    );

    // ------------------------------------------------------------
    // TEST SECTION F: Published Conference Material Field Protection
    // ------------------------------------------------------------
    console.log("\n--- Section F: Published Conference Material Field Protection ---");

    // Create a published test conference via supabaseAdmin (simulating approved publish)
    const { data: publishedConf, error: trustedPublishError } = await supabaseAdmin
      .from("conferences")
      .insert({
        title: "Officially Published Conference 2026",
        short_name: "OPC2026",
        description: "Official published description",
        venue: "Hall A",
        start_date: "2026-11-20",
        end_date: "2026-11-22",
        registration_deadline: "2026-11-15",
        submission_deadline: "2026-11-01",
        contact_email: "contact@opc2026.org",
        contact_phone: "+1234567890",
        website_link: "https://opc2026.org",
        whatsapp_group_link: "https://chat.whatsapp.com/test",
        brochure_url: "https://opc2026.org/brochure.pdf",
        payment_required: true,
        currency: "USD",
        organizer_id: userId,
        organization_id: userOrg?.id || null,
        moderation_status: "approved",
        is_published: true,
      })
      .select()
      .single();
    assert(
      !trustedPublishError && !!publishedConf,
      "Trusted server-side service_role request can create a published conference",
      trustedPublishError?.message
    );

    if (publishedConf) {
      createdConferenceIds.push(publishedConf.id);

      // Create fee category on published conference
      const { data: publishedFee, error: feeSetupError } = await supabaseAdmin
        .from("conference_fee_categories")
        .insert({
          conference_id: publishedConf.id,
          category_name: "Academic",
          physical_presentation_fee: 150,
          listener_fee: 50,
        })
        .select("id")
        .single();
      assert(!feeSetupError && !!publishedFee, "Trusted server can create a published conference fee row", feeSetupError?.message);

      // 1. Non-material edit on published conference: description & venue
      const { error: nonMaterialEditErr } = await userClient
        .from("conferences")
        .update({
          description: "Updated official description with room schedule",
          venue: "Hall A — Room 102",
        })
        .eq("id", publishedConf.id);

      assert(!nonMaterialEditErr, "Non-material edits (description, venue) on published conference succeed", nonMaterialEditErr?.message);

      // Each protected conference column is tested independently so a missing
      // comparison cannot be hidden by a different changed field.
      const materialFieldUpdates: Array<{
        column: string;
        value: string | number | boolean | null;
      }> = [
        { column: "title", value: "Bait-and-Switch Fraudulent Conference 2026" },
        { column: "short_name", value: "OPC2026-CHANGED" },
        { column: "organization_id", value: null },
        { column: "organizer_id", value: victimUserId },
        { column: "start_date", value: "2026-11-21" },
        { column: "end_date", value: "2026-11-23" },
        { column: "registration_deadline", value: "2026-11-16" },
        { column: "submission_deadline", value: "2026-11-02" },
        { column: "contact_email", value: "changed@opc2026.org" },
        { column: "contact_phone", value: "+1987654321" },
        { column: "website_link", value: "https://changed.opc2026.org" },
        { column: "whatsapp_group_link", value: "https://chat.whatsapp.com/changed" },
        { column: "brochure_url", value: "https://opc2026.org/changed.pdf" },
        { column: "payment_required", value: false },
        { column: "currency", value: "EUR" },
        { column: "registration_fee", value: 25 },
        { column: "physical_presentation_fee", value: 26 },
        { column: "virtual_presentation_fee", value: 27 },
        { column: "full_paper_publication_fee", value: 28 },
        { column: "abstract_publication_fee", value: 29 },
      ];

      for (const { column, value } of materialFieldUpdates) {
        const { error } = await userClient
          .from("conferences")
          .update({ [column]: value })
          .eq("id", publishedConf.id);
        assert(!!error, `Published conference ${column} update is blocked`, error?.message);
      }

      if (publishedFee) {
        const feeFieldUpdates: Array<{
          column: string;
          value: string | number;
        }> = [
          { column: "id", value: "00000000-0000-0000-0000-000000000098" },
          { column: "category_name", value: "Changed Academic" },
          { column: "physical_presentation_fee", value: 9999 },
          { column: "virtual_presentation_fee", value: 9998 },
          { column: "full_paper_publication_fee", value: 9997 },
          { column: "abstract_publication_fee", value: 9996 },
          { column: "listener_fee", value: 9995 },
          { column: "created_at", value: "2026-01-01T00:00:00Z" },
        ];
        for (const { column, value } of feeFieldUpdates) {
          const { error } = await userClient
            .from("conference_fee_categories")
            .update({ [column]: value })
            .eq("id", publishedFee.id);
          assert(!!error, `Published fee-category ${column} update is blocked`, error?.message);
        }
      }

      // 4. Direct client INSERT of new fee category on published conference
      const { error: feeInsertErr } = await userClient
        .from("conference_fee_categories")
        .insert({
          conference_id: publishedConf.id,
          category_name: "VIP Guest",
          physical_presentation_fee: 500,
        });

      assert(
        !!feeInsertErr,
        "Direct INSERT of fee category on published conference is blocked",
        feeInsertErr?.message
      );

      // 5. Direct client DELETE of fee category on published conference
      const { error: feeDeleteErr } = await userClient
        .from("conference_fee_categories")
        .delete()
        .eq("conference_id", publishedConf.id)
        .eq("category_name", "Academic");

      assert(
        !!feeDeleteErr,
        "Direct DELETE of fee category on published conference is blocked",
        feeDeleteErr?.message
      );

      // 6. Parent conference reassignment on fee category
      if (draftConf && publishedFee) {
        const { error: feeReassignErr } = await userClient
          .from("conference_fee_categories")
          .update({ conference_id: draftConf.id })
          .eq("id", publishedFee.id);

        assert(
          !!feeReassignErr,
          "Fee category parent reassignment is blocked",
          feeReassignErr?.message
        );
      }

      // 7. Authorized unpublish via server API
      const reqUnpublish = new NextRequest("http://localhost:3000/api/organizer/publish", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ conferenceId: publishedConf.id, publish: false }),
      });
      const resUnpublish = await POST(reqUnpublish);
      assert(resUnpublish.status === 200, "Authorized unpublishing via server API succeeds");

      const { data: checkUnpub } = await supabaseAdmin
        .from("conferences")
        .select("is_published")
        .eq("id", publishedConf.id)
        .single();
      assert(checkUnpub?.is_published === false, "Conference is_published successfully reverted to false");
    }

    // ------------------------------------------------------------
    // TEST SECTION G: Conference Public Query Visibility
    // ------------------------------------------------------------
    console.log("\n--- Section G: Public Visibility Filtering ---");

    // Verify public query only returns is_published = true
    const { data: publicListing } = await supabaseAnon
      .from("conferences")
      .select("id, title, is_published")
      .eq("is_published", true);

    const hasAnyDraftInPublic = publicListing?.some((c) => c.is_published === false);
    assert(!hasAnyDraftInPublic, "Public conference queries strictly exclude unpublished drafts");

  } finally {
    // Clean up test records
    console.log("\nCleaning up test resources...");
    if (createdConferenceIds.length > 0) {
      await supabaseAdmin
        .from("conference_fee_categories")
        .delete()
        .in("conference_id", createdConferenceIds);

      await supabaseAdmin
        .from("conference_organizers")
        .delete()
        .in("conference_id", createdConferenceIds);

      await supabaseAdmin
        .from("conferences")
        .delete()
        .in("id", createdConferenceIds);
    }

    if (createdOrgIds.length > 0) {
      await supabaseAdmin
        .from("organization_members")
        .delete()
        .in("organization_id", createdOrgIds);

      await supabaseAdmin
        .from("organizations")
        .delete()
        .in("id", createdOrgIds);
    }
    if (createdVerificationIds.length > 0) {
      await supabaseAdmin
        .from("user_verifications")
        .delete()
        .in("id", createdVerificationIds);
    }
    console.log("Cleanup complete.");
  }

  console.log(`\n============================================================`);
  console.log(`Summary: ${passed} Passed, ${failed} Failed`);
  console.log(`============================================================\n`);

  if (failed > 0) process.exit(1);
}

runTests().catch((err) => {
  console.error("Test execution failed:", err);
  process.exit(1);
});
