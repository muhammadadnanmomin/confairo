-- ============================================================
-- Confairo — Phase 2: Conference Moderation Security Remediation
-- Migration: 20261019_phase2_security_remediation.sql
--
-- Remediates findings from the independent Phase 2 security audit:
--   - Finding H1: Fix conference RLS policy data leakage (drop overly
--                 permissive policy, scope participant/co-organizer access)
--   - Finding H2: Block material field edits & fee category changes while
--                 conference is in 'pending_review' status
--   - Finding M3: Prevent direct unprivileged client updates from setting
--                 moderation_status to 'draft'
--   - Finding M4: Review withdrawal endpoint and database RPC
--   - Finding M5: Expand anti-self-approval to co-organizers and org owners/admins
--   - Finding M6: Atomic RPC operations for review, withdrawal, and publication
--   - Finding L7: Human-actionable guard against deleting audited conferences
-- ============================================================

-- ------------------------------------------------------------
-- 1. Remediation for Finding H1: Conference RLS Data Leakage
-- ------------------------------------------------------------

-- Drop the overly permissive policy that allowed ANY authenticated user to SELECT all conferences
DROP POLICY IF EXISTS "Participants can read conferences" ON public.conferences;

-- Helper to check co-organizer membership without RLS recursion
CREATE OR REPLACE FUNCTION public.is_conference_co_organizer(p_conference_id uuid, p_user_id uuid)
RETURNS boolean AS $$
BEGIN
  RETURN EXISTS (
    SELECT 1 FROM public.conference_organizers
    WHERE conference_id = p_conference_id AND user_id = p_user_id
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

ALTER FUNCTION public.is_conference_co_organizer(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_conference_co_organizer(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_conference_co_organizer(uuid, uuid) TO authenticated, service_role;

-- Ensure co-organizers can read conferences they are assigned to
DROP POLICY IF EXISTS "conferences_co_organizer_read" ON public.conferences;
CREATE POLICY "conferences_co_organizer_read" ON public.conferences
  FOR SELECT TO authenticated
  USING (public.is_conference_co_organizer(id, auth.uid()));

-- ------------------------------------------------------------
-- 2. Remediation for Findings H2, M3, M5: Enhanced Moderation Trigger
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION protect_conference_moderation()
RETURNS TRIGGER AS $$
DECLARE
  v_is_privileged boolean;
  v_material_changed boolean := false;
BEGIN
  -- Check for service-role / postgres session privilege.
  -- NOTE: Do NOT check current_user, because in a SECURITY DEFINER function
  -- current_user is ALWAYS postgres (the function owner), which would erroneously
  -- grant unprivileged client callers a bypass!
  v_is_privileged := (
    session_user IN ('postgres', 'supabase_admin', 'service_role')
    OR current_setting('role', true) IN ('postgres', 'service_role')
  );

  -- 1. Anti-Self-Approval Enforcement (Finding M5 & Requirement 5)
  -- Applies when transitioning to approved/rejected or setting reviewed_by
  IF (TG_OP = 'INSERT' AND NEW.moderation_status IN ('approved', 'rejected'))
     OR (TG_OP = 'UPDATE' AND (
          (OLD.moderation_status IS DISTINCT FROM NEW.moderation_status AND NEW.moderation_status IN ('approved', 'rejected'))
          OR (OLD.reviewed_by IS DISTINCT FROM NEW.reviewed_by AND NEW.reviewed_by IS NOT NULL)
        ))
  THEN
    IF NEW.reviewed_by IS NOT NULL THEN
      -- 1a. Primary owner check
      IF NEW.reviewed_by = NEW.organizer_id THEN
        RAISE EXCEPTION 'Admins cannot review or approve their own conferences'
          USING HINT = 'A different administrator must review this conference',
                ERRCODE = '42501';
      END IF;

      -- 1b. Co-organizer check (Finding M5)
      IF EXISTS (
        SELECT 1 FROM public.conference_organizers co
        WHERE co.conference_id = NEW.id AND co.user_id = NEW.reviewed_by
      ) THEN
        RAISE EXCEPTION 'Admins cannot review or approve conferences where they are a co-organizer'
          USING HINT = 'A different administrator must review this conference',
                ERRCODE = '42501';
      END IF;

      -- 1c. Organization Owner/Admin check (Finding M5)
      IF NEW.organization_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.organization_members om
        WHERE om.organization_id = NEW.organization_id
          AND om.user_id = NEW.reviewed_by
          AND om.role IN ('owner', 'admin')
      ) THEN
        RAISE EXCEPTION 'Admins cannot review or approve conferences belonging to an organization they administer'
          USING HINT = 'A different administrator must review this conference',
                ERRCODE = '42501';
      END IF;
    END IF;
  END IF;

  -- 2. INSERT Operations
  IF TG_OP = 'INSERT' THEN
    IF NOT v_is_privileged THEN
      IF NEW.moderation_status IS DISTINCT FROM 'draft' THEN
        RAISE EXCEPTION 'New conferences must start in draft moderation status'
          USING HINT = 'Submit the conference for review via the review API after creation',
                ERRCODE = '42501';
      END IF;

      IF NEW.rejection_reason IS NOT NULL THEN
        RAISE EXCEPTION 'rejection_reason cannot be set on new conference'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.reviewed_at IS NOT NULL OR NEW.reviewed_by IS NOT NULL THEN
        RAISE EXCEPTION 'Review metadata cannot be set on new conference'
          USING ERRCODE = '42501';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  -- 3. UPDATE Operations
  IF TG_OP = 'UPDATE' THEN
    -- Check for changes to any material field
    IF OLD.title IS DISTINCT FROM NEW.title
       OR OLD.short_name IS DISTINCT FROM NEW.short_name
       OR OLD.organization_id IS DISTINCT FROM NEW.organization_id
       OR OLD.organizer_id IS DISTINCT FROM NEW.organizer_id
       OR OLD.start_date IS DISTINCT FROM NEW.start_date
       OR OLD.end_date IS DISTINCT FROM NEW.end_date
       OR OLD.registration_deadline IS DISTINCT FROM NEW.registration_deadline
       OR OLD.submission_deadline IS DISTINCT FROM NEW.submission_deadline
       OR OLD.abstract_deadline IS DISTINCT FROM NEW.abstract_deadline
       OR OLD.review_deadline IS DISTINCT FROM NEW.review_deadline
       OR OLD.camera_ready_deadline IS DISTINCT FROM NEW.camera_ready_deadline
       OR OLD.contact_email IS DISTINCT FROM NEW.contact_email
       OR OLD.contact_phone IS DISTINCT FROM NEW.contact_phone
       OR OLD.website_link IS DISTINCT FROM NEW.website_link
       OR OLD.whatsapp_group_link IS DISTINCT FROM NEW.whatsapp_group_link
       OR OLD.brochure_url IS DISTINCT FROM NEW.brochure_url
       OR OLD.payment_required IS DISTINCT FROM NEW.payment_required
       OR OLD.currency IS DISTINCT FROM NEW.currency
       OR OLD.registration_fee IS DISTINCT FROM NEW.registration_fee
       OR OLD.physical_presentation_fee IS DISTINCT FROM NEW.physical_presentation_fee
       OR OLD.virtual_presentation_fee IS DISTINCT FROM NEW.virtual_presentation_fee
       OR OLD.full_paper_publication_fee IS DISTINCT FROM NEW.full_paper_publication_fee
       OR OLD.abstract_publication_fee IS DISTINCT FROM NEW.abstract_publication_fee
    THEN
      v_material_changed := true;
    END IF;

    -- Finding H2: Block material changes while in pending_review
    IF OLD.moderation_status = 'pending_review' AND v_material_changed AND NOT v_is_privileged THEN
      RAISE EXCEPTION 'Cannot modify material fields while conference is pending review'
        USING HINT = 'Withdraw the conference submission via the withdraw API before making material edits',
              ERRCODE = '42501';
    END IF;

    -- Material Edit Re-Review Invalidation (Requirement 3):
    -- If conference was approved and any material field changed while not remaining published:
    -- Invalidate approval and reset moderation_status to draft!
    IF OLD.moderation_status = 'approved' AND v_material_changed AND (OLD.is_published IS NOT TRUE OR NEW.is_published IS NOT TRUE) THEN
      NEW.moderation_status := 'draft';
      NEW.reviewed_at := NULL;
      NEW.reviewed_by := NULL;
      NEW.rejection_reason := 'Approval invalidated due to material modifications; re-review required.';
    END IF;

    -- Unprivileged caller restrictions (Finding M3):
    IF NOT v_is_privileged THEN
      IF OLD.moderation_status IS DISTINCT FROM NEW.moderation_status THEN
        -- Allow invalidation from approved to draft when material fields changed OR fee categories modified
        IF NOT (OLD.moderation_status = 'approved' AND NEW.moderation_status = 'draft' AND (v_material_changed OR NEW.rejection_reason LIKE '%fee category%')) THEN
          RAISE EXCEPTION 'Direct client moderation status transitions are not permitted'
            USING HINT = 'Use the appropriate server endpoint for review submission, withdrawal, or moderation',
                  ERRCODE = '42501';
        END IF;
      END IF;

      -- Block unprivileged modification of review metadata (except during approved->draft invalidation)
      IF NOT (OLD.moderation_status = 'approved' AND NEW.moderation_status = 'draft' AND (v_material_changed OR NEW.rejection_reason LIKE '%fee category%')) THEN
        IF OLD.reviewed_at IS DISTINCT FROM NEW.reviewed_at
           OR OLD.reviewed_by IS DISTINCT FROM NEW.reviewed_by
        THEN
          RAISE EXCEPTION 'Moderation review metadata cannot be modified directly'
            USING ERRCODE = '42501';
        END IF;

        IF OLD.rejection_reason IS DISTINCT FROM NEW.rejection_reason THEN
          RAISE EXCEPTION 'Rejection reason cannot be modified directly'
            USING ERRCODE = '42501';
        END IF;
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ------------------------------------------------------------
-- 3. Remediation for Finding H2: Fee Category Invalidation & Pending Review Protection
-- ------------------------------------------------------------

-- Invalidate conference approval when fee categories are inserted, updated, deleted, or reassigned
CREATE OR REPLACE FUNCTION invalidate_conference_approval_on_fee_change()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE public.conferences
    SET moderation_status = 'draft',
        reviewed_at = NULL,
        reviewed_by = NULL,
        rejection_reason = 'Approval invalidated due to fee category modifications; re-review required.'
    WHERE id = OLD.conference_id
      AND moderation_status = 'approved'
      AND is_published IS NOT TRUE;

    RETURN OLD;

  ELSIF TG_OP = 'INSERT' THEN
    UPDATE public.conferences
    SET moderation_status = 'draft',
        reviewed_at = NULL,
        reviewed_by = NULL,
        rejection_reason = 'Approval invalidated due to fee category modifications; re-review required.'
    WHERE id = NEW.conference_id
      AND moderation_status = 'approved'
      AND is_published IS NOT TRUE;

    RETURN NEW;

  ELSIF TG_OP = 'UPDATE' THEN
    -- Invalidate the target conference
    UPDATE public.conferences
    SET moderation_status = 'draft',
        reviewed_at = NULL,
        reviewed_by = NULL,
        rejection_reason = 'Approval invalidated due to fee category modifications; re-review required.'
    WHERE id = NEW.conference_id
      AND moderation_status = 'approved'
      AND is_published IS NOT TRUE;

    -- If reassigned to a different conference, invalidate the previous conference as well
    IF OLD.conference_id IS DISTINCT FROM NEW.conference_id THEN
      UPDATE public.conferences
      SET moderation_status = 'draft',
          reviewed_at = NULL,
          reviewed_by = NULL,
          rejection_reason = 'Approval invalidated due to fee category modifications; re-review required.'
      WHERE id = OLD.conference_id
        AND moderation_status = 'approved'
        AND is_published IS NOT TRUE;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_invalidate_conference_approval_on_fee_change ON public.conference_fee_categories;
CREATE TRIGGER trg_invalidate_conference_approval_on_fee_change
  AFTER INSERT OR UPDATE OR DELETE ON public.conference_fee_categories
  FOR EACH ROW
  EXECUTE FUNCTION invalidate_conference_approval_on_fee_change();

-- Protect fee categories while conference is pending review
CREATE OR REPLACE FUNCTION protect_pending_review_fee_categories()
RETURNS TRIGGER AS $$
DECLARE
  v_conf_status text;
  v_is_privileged boolean;
BEGIN
  v_is_privileged := (
    session_user IN ('postgres', 'supabase_admin', 'service_role')
    OR current_setting('role', true) IN ('postgres', 'service_role')
  );

  IF v_is_privileged THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    SELECT moderation_status INTO v_conf_status
    FROM public.conferences
    WHERE id = OLD.conference_id;

    IF v_conf_status = 'pending_review' THEN
      RAISE EXCEPTION 'Cannot modify fee categories while conference is pending review'
        USING HINT = 'Withdraw the conference submission before modifying fee categories',
              ERRCODE = '42501';
    END IF;

    RETURN OLD;

  ELSIF TG_OP = 'INSERT' THEN
    SELECT moderation_status INTO v_conf_status
    FROM public.conferences
    WHERE id = NEW.conference_id;

    IF v_conf_status = 'pending_review' THEN
      RAISE EXCEPTION 'Cannot modify fee categories while conference is pending review'
        USING HINT = 'Withdraw the conference submission before modifying fee categories',
              ERRCODE = '42501';
    END IF;

    RETURN NEW;

  ELSIF TG_OP = 'UPDATE' THEN
    -- Check old conference
    SELECT moderation_status INTO v_conf_status
    FROM public.conferences
    WHERE id = OLD.conference_id;

    IF v_conf_status = 'pending_review' THEN
      RAISE EXCEPTION 'Cannot modify fee categories while conference is pending review'
        USING HINT = 'Withdraw the conference submission before modifying fee categories',
              ERRCODE = '42501';
    END IF;

    -- If reassigned to a different conference, check new conference too
    IF OLD.conference_id IS DISTINCT FROM NEW.conference_id THEN
      SELECT moderation_status INTO v_conf_status
      FROM public.conferences
      WHERE id = NEW.conference_id;

      IF v_conf_status = 'pending_review' THEN
        RAISE EXCEPTION 'Cannot reassign fee category to a conference that is pending review'
          USING HINT = 'Withdraw the conference submission before modifying fee categories',
                ERRCODE = '42501';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  RETURN NULL;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_protect_pending_review_fee_categories ON public.conference_fee_categories;
CREATE TRIGGER trg_protect_pending_review_fee_categories
  BEFORE INSERT OR UPDATE OR DELETE ON public.conference_fee_categories
  FOR EACH ROW
  EXECUTE FUNCTION protect_pending_review_fee_categories();

-- ------------------------------------------------------------
-- 4. Remediation for Finding M6: Atomic RPC Operations
-- ------------------------------------------------------------

-- Atomic Moderation Review RPC (Approve or Reject with Audit Log)
CREATE OR REPLACE FUNCTION rpc_perform_conference_review(
  p_conference_id uuid,
  p_action text,
  p_reviewer_id uuid,
  p_rejection_reason text DEFAULT NULL,
  p_internal_notes text DEFAULT NULL
)
RETURNS jsonb AS $$
DECLARE
  v_conf record;
  v_new_status text;
  v_final_reason text;
BEGIN
  -- 1. Validate action
  IF p_action NOT IN ('approve', 'reject') THEN
    RAISE EXCEPTION 'Invalid review action: must be approve or reject'
      USING ERRCODE = '22023';
  END IF;

  -- 2. Validate administrator identity from trusted profiles table
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_reviewer_id AND role = 'admin'
  ) THEN
    RAISE EXCEPTION 'Reviewer must have administrator role'
      USING ERRCODE = '42501';
  END IF;

  -- 3. Lock conference row for update to prevent concurrent review races
  SELECT id, title, organizer_id, organization_id, moderation_status, is_published
  INTO v_conf
  FROM public.conferences
  WHERE id = p_conference_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conference not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- 4. Verify prior state
  IF v_conf.moderation_status <> 'pending_review' THEN
    RAISE EXCEPTION 'Conference is not pending review. Current status is %', v_conf.moderation_status
      USING ERRCODE = '22000';
  END IF;

  -- 5. Anti-Self-Approval
  IF p_reviewer_id = v_conf.organizer_id THEN
    RAISE EXCEPTION 'Anti-self-approval violation: Reviewer is conference owner'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.conference_organizers co
    WHERE co.conference_id = p_conference_id AND co.user_id = p_reviewer_id
  ) THEN
    RAISE EXCEPTION 'Anti-self-approval violation: Reviewer is a co-organizer'
      USING ERRCODE = '42501';
  END IF;

  IF v_conf.organization_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.organization_members om
    WHERE om.organization_id = v_conf.organization_id
      AND om.user_id = p_reviewer_id
      AND om.role IN ('owner', 'admin')
  ) THEN
    RAISE EXCEPTION 'Anti-self-approval violation: Reviewer administers conference organization'
      USING ERRCODE = '42501';
  END IF;

  -- 6. Rejection reason requirement
  IF p_action = 'reject' THEN
    IF p_rejection_reason IS NULL OR trim(p_rejection_reason) = '' THEN
      RAISE EXCEPTION 'Rejection reason is required when rejecting a conference'
        USING ERRCODE = '22023';
    END IF;
    v_new_status := 'rejected';
    v_final_reason := trim(p_rejection_reason);
  ELSE
    v_new_status := 'approved';
    v_final_reason := NULL;
  END IF;

  -- 7. Atomic Update
  UPDATE public.conferences
  SET moderation_status = v_new_status,
      reviewed_at = now(),
      reviewed_by = p_reviewer_id,
      rejection_reason = v_final_reason
  WHERE id = p_conference_id AND moderation_status = 'pending_review';

  -- 8. Internal Notes (if provided)
  IF p_internal_notes IS NOT NULL AND trim(p_internal_notes) <> '' THEN
    INSERT INTO public.conference_internal_notes (conference_id, note, author_id)
    VALUES (p_conference_id, trim(p_internal_notes), p_reviewer_id);
  END IF;

  -- 9. Audit Log
  INSERT INTO public.conference_moderation_logs (
    conference_id,
    action,
    previous_status,
    new_status,
    actor_id,
    actor_role,
    feedback,
    metadata
  ) VALUES (
    p_conference_id,
    p_action,
    'pending_review',
    v_new_status,
    p_reviewer_id,
    'admin',
    v_final_reason,
    jsonb_build_object('has_internal_notes', (p_internal_notes IS NOT NULL AND trim(p_internal_notes) <> ''))
  );

  RETURN jsonb_build_object(
    'success', true,
    'conference_id', p_conference_id,
    'moderation_status', v_new_status,
    'title', v_conf.title,
    'organizer_id', v_conf.organizer_id,
    'rejection_reason', v_final_reason
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Atomic Review Withdrawal RPC (Withdraw pending_review back to draft)
CREATE OR REPLACE FUNCTION rpc_withdraw_conference_review(
  p_conference_id uuid,
  p_actor_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb AS $$
DECLARE
  v_conf record;
BEGIN
  -- Lock conference row
  SELECT id, title, organizer_id, organization_id, moderation_status
  INTO v_conf
  FROM public.conferences
  WHERE id = p_conference_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conference not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- Authorization check: caller must be organizer or co-organizer
  IF v_conf.organizer_id <> p_actor_id AND NOT EXISTS (
    SELECT 1 FROM public.conference_organizers co
    WHERE co.conference_id = p_conference_id AND co.user_id = p_actor_id
  ) THEN
    RAISE EXCEPTION 'Only the conference owner or co-organizer can withdraw review submission'
      USING ERRCODE = '42501';
  END IF;

  -- State check
  IF v_conf.moderation_status <> 'pending_review' THEN
    RAISE EXCEPTION 'Conference is not pending review. Current status is %', v_conf.moderation_status
      USING ERRCODE = '22000';
  END IF;

  -- Atomic update
  UPDATE public.conferences
  SET moderation_status = 'draft',
      submitted_at = NULL,
      rejection_reason = NULL
  WHERE id = p_conference_id AND moderation_status = 'pending_review';

  -- Audit Log
  INSERT INTO public.conference_moderation_logs (
    conference_id,
    action,
    previous_status,
    new_status,
    actor_id,
    actor_role,
    feedback,
    metadata
  ) VALUES (
    p_conference_id,
    'withdraw',
    'pending_review',
    'draft',
    p_actor_id,
    'organizer',
    trim(p_reason),
    '{}'::jsonb
  );

  RETURN jsonb_build_object(
    'success', true,
    'conference_id', p_conference_id,
    'moderation_status', 'draft',
    'title', v_conf.title
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- Atomic Publish/Unpublish RPC
CREATE OR REPLACE FUNCTION rpc_toggle_conference_publish(
  p_conference_id uuid,
  p_publish boolean,
  p_actor_id uuid,
  p_actor_role text DEFAULT NULL
)
RETURNS jsonb AS $$
DECLARE
  v_conf record;
  v_action text;
  v_is_admin boolean := false;
  v_actor_role text;
BEGIN
  -- 1. Validate administrator status from trusted profiles table
  SELECT (role = 'admin') INTO v_is_admin
  FROM public.profiles
  WHERE id = p_actor_id;

  v_is_admin := COALESCE(v_is_admin, false);
  v_actor_role := CASE WHEN v_is_admin THEN 'admin' ELSE 'organizer' END;

  -- 2. Lock conference row
  SELECT id, title, organizer_id, moderation_status, is_published
  INTO v_conf
  FROM public.conferences
  WHERE id = p_conference_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conference not found'
      USING ERRCODE = 'P0002';
  END IF;

  -- 3. Authorization check: actor must be conference owner or admin
  IF NOT v_is_admin AND v_conf.organizer_id <> p_actor_id THEN
    RAISE EXCEPTION 'Only the conference owner or an administrator can change publication status'
      USING ERRCODE = '42501';
  END IF;

  -- 4. Publication gating: requires approved moderation status when publishing
  IF p_publish IS TRUE AND v_conf.moderation_status <> 'approved' THEN
    RAISE EXCEPTION 'Conference publication requires approved moderation status'
      USING ERRCODE = '42501';
  END IF;

  -- 5. No-op if already in desired state
  IF v_conf.is_published = p_publish THEN
    RETURN jsonb_build_object(
      'success', true,
      'conference_id', p_conference_id,
      'is_published', v_conf.is_published,
      'no_op', true
    );
  END IF;

  -- 6. Atomic update
  UPDATE public.conferences
  SET is_published = p_publish
  WHERE id = p_conference_id;

  v_action := (CASE WHEN p_publish THEN 'publish' ELSE 'unpublish' END);

  -- 7. Audit Log in same transaction using verified role
  INSERT INTO public.conference_moderation_logs (
    conference_id,
    action,
    previous_status,
    new_status,
    actor_id,
    actor_role,
    feedback,
    metadata
  ) VALUES (
    p_conference_id,
    v_action,
    v_conf.moderation_status,
    v_conf.moderation_status,
    p_actor_id,
    v_actor_role,
    (CASE WHEN p_publish THEN 'Conference published' ELSE 'Conference unpublished' END),
    jsonb_build_object('is_published', p_publish)
  );

  RETURN jsonb_build_object(
    'success', true,
    'conference_id', p_conference_id,
    'is_published', p_publish,
    'moderation_status', v_conf.moderation_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

-- ------------------------------------------------------------
-- 5. Remediation for Finding L7: Human-Actionable Deletion Guard
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION protect_audited_conference_deletion()
RETURNS TRIGGER AS $$
DECLARE
  v_is_privileged boolean;
BEGIN
  v_is_privileged := (
    session_user IN ('postgres', 'supabase_admin', 'service_role')
    OR current_setting('role', true) IN ('postgres', 'service_role')
  );

  IF v_is_privileged THEN
    RETURN OLD;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.conference_moderation_logs
    WHERE conference_id = OLD.id
  ) THEN
    RAISE EXCEPTION 'Conferences with moderation history cannot be permanently deleted. Moderation audit records must be preserved.'
      USING HINT = 'To cancel a submission, use the withdraw review endpoint instead',
            ERRCODE = '42501';
  END IF;

  RETURN OLD;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_protect_audited_conference_deletion ON public.conferences;
CREATE TRIGGER trg_protect_audited_conference_deletion
  BEFORE DELETE ON public.conferences
  FOR EACH ROW
  EXECUTE FUNCTION protect_audited_conference_deletion();

-- ------------------------------------------------------------
-- 6. Ownership & Grants
-- ------------------------------------------------------------

ALTER FUNCTION invalidate_conference_approval_on_fee_change() OWNER TO postgres;
ALTER FUNCTION protect_conference_moderation() OWNER TO postgres;
ALTER FUNCTION protect_pending_review_fee_categories() OWNER TO postgres;
ALTER FUNCTION protect_audited_conference_deletion() OWNER TO postgres;
ALTER FUNCTION rpc_perform_conference_review(uuid, text, uuid, text, text) OWNER TO postgres;
ALTER FUNCTION rpc_withdraw_conference_review(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION rpc_toggle_conference_publish(uuid, boolean, uuid, text) OWNER TO postgres;

REVOKE ALL ON FUNCTION invalidate_conference_approval_on_fee_change() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_conference_moderation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_pending_review_fee_categories() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_audited_conference_deletion() FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION rpc_perform_conference_review(uuid, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION rpc_perform_conference_review(uuid, text, uuid, text, text) TO service_role;

REVOKE ALL ON FUNCTION rpc_withdraw_conference_review(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION rpc_withdraw_conference_review(uuid, uuid, text) TO service_role;

REVOKE ALL ON FUNCTION rpc_toggle_conference_publish(uuid, boolean, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION rpc_toggle_conference_publish(uuid, boolean, uuid, text) TO service_role;
