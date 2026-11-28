-- ============================================================
-- Confairo — Phase 1: Conference Security Foundations
-- Migration: 20261015_phase1_conference_security.sql
--
-- Closes four critical security gaps identified in the
-- conference moderation audit and subsequent security review:
--
--   1. INSERT bypass: trg_protect_conference_publish only
--      fired on UPDATE, allowing direct browser-client
--      INSERT with is_published=true to bypass verification.
--
--   2. Cross-tenant organization spoofing & organizer hijacking:
--      No validation that organizer_id is a member of the
--      organization_id, and no validation if organizer_id
--      is swapped on an existing conference.
--
--   3. Post-publication field protection on conferences:
--      Published conferences could have material fields (title,
--      short name, dates, deadlines, contact info, external links,
--      payment settings, currency, and flat fees) changed by
--      direct client UPDATE without re-review.
--
--   4. Published conference fee categories protection & parent
--      reassignment:
--      The conference_fee_categories table is separate from
--      conferences and could be modified by direct client
--      INSERT, UPDATE, DELETE, or parent conference reassignment.
--
-- CRITICAL SECURITY DEFINER RULE:
--   Trigger functions declared with SECURITY DEFINER execute as
--   the function owner (postgres).
--   DO NOT check `current_user` for authorization! In a SECURITY
--   DEFINER function, `current_user` is ALWAYS `postgres`, which
--   would falsely allow ordinary authenticated callers to bypass
--   all trigger protections.
--   The request.jwt.claim.* GUCs are request metadata, not a privilege
--   boundary. In particular, never trust request.jwt.claim.role here.
--   The `role` GUC reflects PostgreSQL's actual SET ROLE context; changing
--   it to service_role requires PostgreSQL membership in that role.
--
-- SAFETY & COMPATIBILITY:
--   - Existing published conferences are NOT modified or reset.
--   - Draft creation, editing, and fee management are unrestricted.
--   - Unpublishing (is_published: true -> false) remains available
--     to authorized owners.
--   - Non-material edits on published conferences (description,
--     venue, tracks, paper limits, file types, logo, banner,
--     proceedings, templates, signatures) remain possible.
--   - Legitimate personal conferences (organization_id IS NULL)
--     are preserved.
--   - Uses CREATE OR REPLACE FUNCTION and DROP TRIGGER IF EXISTS
--     for fully idempotent application.
--
-- Depends on:
--   - conferences table (pre-existing)
--   - organization_members table (pre-existing)
--   - conference_fee_categories table (pre-existing)
--   - 20260930_secure_conference_publish.sql (original trigger)
-- ============================================================


-- ============================================================
-- 1. Fix: Extend publish protection to INSERT + UPDATE
--
-- The original trigger only fired BEFORE UPDATE, allowing
-- a crafted browser-client INSERT with is_published=true
-- to bypass all server-side verification checks.
--
-- This replacement:
--   - Fires on BEFORE INSERT OR UPDATE ON conferences
--   - On INSERT: blocks is_published=true from non-privileged roles
--   - On UPDATE: blocks false->true transition from non-privileged roles
--   - Unpublish (true->false) remains allowed for authorized users
--   - Privileged roles (service_role, postgres, supabase_admin)
--     are allowed only through the actual PostgreSQL role context
-- ============================================================

CREATE OR REPLACE FUNCTION protect_conference_publish()
RETURNS TRIGGER AS $$
BEGIN
  -- Determine if this is a publish attempt:
  --   INSERT with is_published = true, OR
  --   UPDATE changing is_published from false/NULL to true
  IF (TG_OP = 'INSERT' AND NEW.is_published IS TRUE)
     OR (TG_OP = 'UPDATE' AND OLD.is_published IS NOT TRUE AND NEW.is_published IS TRUE)
  THEN
    -- Allow service-role / postgres / supabase_admin to perform the publish.
    -- NOTE: Do NOT check current_user here, as SECURITY DEFINER makes current_user
    -- the function owner (postgres), which would grant unprivileged callers a bypass.
    IF session_user IN ('postgres', 'supabase_admin', 'service_role')
       OR current_setting('role', true) IN ('postgres', 'service_role') THEN
      RETURN NEW;
    END IF;

    -- Block browser roles from directly publishing
    RAISE EXCEPTION 'Conference publishing must go through the server API'
      USING HINT = 'Use POST /api/organizer/publish instead of direct insert/update',
            ERRCODE = '42501';
  END IF;

  -- All other operations (drafts, unpublish, non-publish edits) pass through
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Drop and recreate the trigger to change its event from UPDATE to INSERT OR UPDATE
DROP TRIGGER IF EXISTS trg_protect_conference_publish ON conferences;

CREATE TRIGGER trg_protect_conference_publish
  BEFORE INSERT OR UPDATE ON conferences
  FOR EACH ROW
  EXECUTE FUNCTION protect_conference_publish();


-- ============================================================
-- 2. Organization membership validation trigger
--
-- Prevents a user from creating or updating a conference
-- with an organization_id they are not a member of, or
-- hijacking organizer_id.
--
-- Rules:
--   - If organization_id is NULL, allow (personal conferences)
--   - If the role is service_role, postgres, or supabase_admin, allow
--   - On UPDATE: block direct changes to organizer_id by client roles
--   - On UPDATE: only validate membership if organization_id or
--     organizer_id actually changed
--   - Check membership: organizer_id must be a member of organization_id
--     in organization_members
--   - Executes as SECURITY DEFINER so that RLS on organization_members
--     does not cause false-negative validation failures.
--   - Checks session_user / role GUCs (NOT current_user).
-- ============================================================

CREATE OR REPLACE FUNCTION validate_conference_org_membership()
RETURNS TRIGGER AS $$
DECLARE
  is_member boolean;
BEGIN
  -- Allow only actual service/admin database roles; JWT role metadata is not trusted.
  -- NOTE: Do NOT check current_user here, as SECURITY DEFINER makes current_user the function owner.
  IF session_user IN ('postgres', 'supabase_admin', 'service_role')
     OR current_setting('role', true) IN ('postgres', 'service_role') THEN
    RETURN NEW;
  END IF;

  -- On INSERT, bind organizer identity to the authenticated JWT subject.
  -- auth.uid() reads the subject from PostgREST's validated JWT context.
  IF TG_OP = 'INSERT' AND NEW.organizer_id IS DISTINCT FROM auth.uid() THEN
    RAISE EXCEPTION 'Conference organizer_id must match the authenticated user'
      USING HINT = 'Personal and organization conferences must be created by their organizer',
            ERRCODE = '42501';
  END IF;

  -- Block changing organizer_id on existing conferences by non-privileged roles
  IF TG_OP = 'UPDATE' AND OLD.organizer_id IS DISTINCT FROM NEW.organizer_id THEN
    RAISE EXCEPTION 'Cannot transfer or change conference organizer_id directly'
      USING HINT = 'Conference ownership transfer requires administrative intervention',
            ERRCODE = '42501';
  END IF;

  -- Skip validation when organization_id is NULL (personal conference)
  IF NEW.organization_id IS NULL THEN
    RETURN NEW;
  END IF;

  -- On UPDATE: only validate if organization_id or organizer_id actually changed
  IF TG_OP = 'UPDATE'
     AND OLD.organization_id IS NOT DISTINCT FROM NEW.organization_id
     AND OLD.organizer_id IS NOT DISTINCT FROM NEW.organizer_id THEN
    RETURN NEW;
  END IF;

  -- Check membership: organizer_id must be an existing member of organization_id
  SELECT EXISTS(
    SELECT 1
    FROM public.organization_members
    WHERE organization_id = NEW.organization_id
      AND user_id = NEW.organizer_id
  ) INTO is_member;

  IF NOT is_member THEN
    RAISE EXCEPTION 'Conference organizer must be a member of the specified organization'
      USING HINT = 'The organizer_id is not a member of organization_id',
            ERRCODE = '42501'; -- insufficient_privilege
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_validate_conference_org_membership ON conferences;

CREATE TRIGGER trg_validate_conference_org_membership
  BEFORE INSERT OR UPDATE ON conferences
  FOR EACH ROW
  EXECUTE FUNCTION validate_conference_org_membership();


-- ============================================================
-- 3. Protect material fields on published conferences
--
-- When a conference is published (is_published = true), block
-- direct browser-client changes to material fields that could
-- enable bait-and-switch fraud.
--
-- Material fields protected when OLD.is_published IS TRUE
-- AND NEW.is_published IS TRUE:
--   - Identity: title, short_name, organization_id, organizer_id
--   - Dates & Deadlines: start_date, end_date, registration_deadline,
--     submission_deadline
--   - Contact Information: contact_email, contact_phone
--   - External Links: website_link, whatsapp_group_link, brochure_url
--   - Payment Settings & Currency: payment_required, currency,
--     registration_fee, physical_presentation_fee,
--     virtual_presentation_fee, full_paper_publication_fee,
--     abstract_publication_fee
--
-- Organizers CAN still edit non-material fields on published
-- conferences (description, venue details, tracks, paper limits,
-- allowed file types, logo, banner, sample paper format,
-- proceedings, signatures, etc.) directly.
--
-- Unpublishing (is_published: true -> false) is always permitted.
-- ============================================================

CREATE OR REPLACE FUNCTION protect_published_conference_fields()
RETURNS TRIGGER AS $$
BEGIN
  -- Only guard UPDATE where the conference remains published
  IF TG_OP <> 'UPDATE' OR OLD.is_published IS NOT TRUE OR NEW.is_published IS NOT TRUE THEN
    RETURN NEW;
  END IF;

  -- Allow only actual service/admin database roles; JWT role metadata is not trusted.
  -- NOTE: Do NOT check current_user here, as SECURITY DEFINER makes current_user the function owner.
  IF session_user IN ('postgres', 'supabase_admin', 'service_role')
     OR current_setting('role', true) IN ('postgres', 'service_role') THEN
    RETURN NEW;
  END IF;

  -- 1. Identity & Organization
  IF OLD.title IS DISTINCT FROM NEW.title THEN
    RAISE EXCEPTION 'Cannot change title of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.short_name IS DISTINCT FROM NEW.short_name THEN
    RAISE EXCEPTION 'Cannot change short_name of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.organization_id IS DISTINCT FROM NEW.organization_id THEN
    RAISE EXCEPTION 'Cannot change organization of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.organizer_id IS DISTINCT FROM NEW.organizer_id THEN
    RAISE EXCEPTION 'Cannot change organizer_id of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  -- 2. Conference Dates & Deadlines
  IF OLD.start_date IS DISTINCT FROM NEW.start_date THEN
    RAISE EXCEPTION 'Cannot change start_date of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.end_date IS DISTINCT FROM NEW.end_date THEN
    RAISE EXCEPTION 'Cannot change end_date of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.registration_deadline IS DISTINCT FROM NEW.registration_deadline THEN
    RAISE EXCEPTION 'Cannot change registration_deadline of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.submission_deadline IS DISTINCT FROM NEW.submission_deadline THEN
    RAISE EXCEPTION 'Cannot change submission_deadline of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  -- 3. Contact Information
  IF OLD.contact_email IS DISTINCT FROM NEW.contact_email THEN
    RAISE EXCEPTION 'Cannot change contact_email of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.contact_phone IS DISTINCT FROM NEW.contact_phone THEN
    RAISE EXCEPTION 'Cannot change contact_phone of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  -- 4. Registration URLs and External Communication Links
  IF OLD.website_link IS DISTINCT FROM NEW.website_link THEN
    RAISE EXCEPTION 'Cannot change website_link of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.whatsapp_group_link IS DISTINCT FROM NEW.whatsapp_group_link THEN
    RAISE EXCEPTION 'Cannot change whatsapp_group_link of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.brochure_url IS DISTINCT FROM NEW.brochure_url THEN
    RAISE EXCEPTION 'Cannot change brochure_url of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  -- 5. Payment Settings & Flat Fee Columns
  IF OLD.payment_required IS DISTINCT FROM NEW.payment_required THEN
    RAISE EXCEPTION 'Cannot change payment_required of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.currency IS DISTINCT FROM NEW.currency THEN
    RAISE EXCEPTION 'Cannot change currency of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.registration_fee IS DISTINCT FROM NEW.registration_fee THEN
    RAISE EXCEPTION 'Cannot change registration_fee of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.physical_presentation_fee IS DISTINCT FROM NEW.physical_presentation_fee THEN
    RAISE EXCEPTION 'Cannot change physical_presentation_fee of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.virtual_presentation_fee IS DISTINCT FROM NEW.virtual_presentation_fee THEN
    RAISE EXCEPTION 'Cannot change virtual_presentation_fee of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.full_paper_publication_fee IS DISTINCT FROM NEW.full_paper_publication_fee THEN
    RAISE EXCEPTION 'Cannot change full_paper_publication_fee of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  IF OLD.abstract_publication_fee IS DISTINCT FROM NEW.abstract_publication_fee THEN
    RAISE EXCEPTION 'Cannot change abstract_publication_fee of a published conference via direct update'
      USING HINT = 'Material changes to published conferences require server API review',
            ERRCODE = '42501';
  END IF;

  -- All non-material changes pass through
  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_protect_published_conference_fields ON conferences;

CREATE TRIGGER trg_protect_published_conference_fields
  BEFORE UPDATE ON conferences
  FOR EACH ROW
  EXECUTE FUNCTION protect_published_conference_fields();


-- ============================================================
-- 4. Protect fee categories on published conferences
--
-- The conference_fee_categories table is distinct from conferences.
-- When a conference is published, direct browser-client operations
-- (INSERT, UPDATE, DELETE) modifying category fees must be blocked
-- to prevent bait-and-switch fee inflation or payment fraud.
--
-- Parent reassignment protection:
--   On UPDATE, inspects both OLD.conference_id and NEW.conference_id.
--   Reassigning conference_id to another conference is strictly
--   forbidden to prevent moving fee categories between drafts and
--   published conferences.
-- ============================================================

CREATE OR REPLACE FUNCTION protect_published_fee_categories()
RETURNS TRIGGER AS $$
DECLARE
  v_old_published boolean := false;
  v_new_published boolean := false;
BEGIN
  -- Allow only actual service/admin database roles; JWT role metadata is not trusted.
  -- NOTE: Do NOT check current_user here, as SECURITY DEFINER makes current_user the function owner.
  IF session_user IN ('postgres', 'supabase_admin', 'service_role')
     OR current_setting('role', true) IN ('postgres', 'service_role') THEN
    IF TG_OP = 'DELETE' THEN
      RETURN OLD;
    ELSE
      RETURN NEW;
    END IF;
  END IF;

  -- 1. On INSERT: Check if target conference is published
  IF TG_OP = 'INSERT' THEN
    SELECT is_published INTO v_new_published
    FROM public.conferences
    WHERE id = NEW.conference_id;

    IF v_new_published IS TRUE THEN
      RAISE EXCEPTION 'Cannot add fee categories to a published conference via direct client'
        USING HINT = 'Material fee changes to published conferences require server API review',
              ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- 2. On DELETE: Check if parent conference is published
  IF TG_OP = 'DELETE' THEN
    SELECT is_published INTO v_old_published
    FROM public.conferences
    WHERE id = OLD.conference_id;

    IF v_old_published IS TRUE THEN
      RAISE EXCEPTION 'Cannot delete fee categories from a published conference via direct client'
        USING HINT = 'Material fee changes to published conferences require server API review',
              ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- 3. On UPDATE: Inspect both OLD and NEW parent conferences & all columns
  IF TG_OP = 'UPDATE' THEN
    -- Block parent conference reassignment
    IF OLD.conference_id IS DISTINCT FROM NEW.conference_id THEN
      RAISE EXCEPTION 'Cannot reassign fee category to another conference'
        USING HINT = 'Fee categories cannot be transferred between conferences',
              ERRCODE = '42501';
    END IF;

    -- Block primary key tampering
    IF OLD.id IS DISTINCT FROM NEW.id THEN
      RAISE EXCEPTION 'Cannot modify fee category id'
        USING ERRCODE = '42501';
    END IF;

    -- Look up publication status of the parent conference
    SELECT is_published INTO v_old_published
    FROM public.conferences
    WHERE id = OLD.conference_id;

    IF v_old_published IS TRUE THEN
      -- If any fee, category name, or created_at column is modified on published conference, block
      IF OLD.category_name IS DISTINCT FROM NEW.category_name
         OR OLD.physical_presentation_fee IS DISTINCT FROM NEW.physical_presentation_fee
         OR OLD.virtual_presentation_fee IS DISTINCT FROM NEW.virtual_presentation_fee
         OR OLD.full_paper_publication_fee IS DISTINCT FROM NEW.full_paper_publication_fee
         OR OLD.abstract_publication_fee IS DISTINCT FROM NEW.abstract_publication_fee
         OR OLD.listener_fee IS DISTINCT FROM NEW.listener_fee
         OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
        RAISE EXCEPTION 'Cannot modify fee categories of a published conference via direct client'
          USING HINT = 'Material fee changes to published conferences require server API review',
                ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_protect_published_fee_categories ON conference_fee_categories;

CREATE TRIGGER trg_protect_published_fee_categories
  BEFORE INSERT OR UPDATE OR DELETE ON conference_fee_categories
  FOR EACH ROW
  EXECUTE FUNCTION protect_published_fee_categories();

-- Keep trigger implementation details unavailable as RPC-callable functions.
-- PostgreSQL checks EXECUTE when CREATE TRIGGER is issued, not for each trigger
-- invocation; revoking these grants therefore does not disable the triggers.
ALTER FUNCTION protect_conference_publish() OWNER TO postgres;
ALTER FUNCTION validate_conference_org_membership() OWNER TO postgres;
ALTER FUNCTION protect_published_conference_fields() OWNER TO postgres;
ALTER FUNCTION protect_published_fee_categories() OWNER TO postgres;

REVOKE ALL ON FUNCTION protect_conference_publish() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION validate_conference_org_membership() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_published_conference_fields() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_published_fee_categories() FROM PUBLIC, anon, authenticated, service_role;
