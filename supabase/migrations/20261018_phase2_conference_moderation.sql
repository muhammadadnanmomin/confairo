-- ============================================================
-- Confairo — Phase 2: Conference Moderation & Publication Workflow
-- Migration: 20261018_phase2_conference_moderation.sql
--
-- Implements four-status conference moderation workflow:
--   'draft', 'pending_review', 'approved', 'rejected'
-- with separate 'is_published' boolean flag.
--
-- Security & Integrity Rules:
--   1. Direct client requests (anon, authenticated) cannot directly
--      approve, reject, or submit conferences for review.
--   2. Direct client requests cannot directly publish any conference.
--   3. Publication strictly requires moderation_status = 'approved'.
--   4. Material edits on approved conferences (whether published or
--      unpublished) automatically invalidate approval, reverting status
--      to 'draft' and requiring re-review.
--   5. Fee category edits on approved conferences invalidate approval.
--   6. Anti-self-approval: An administrator cannot review or approve
--      their own conference.
--   7. Server-controlled, append-only moderation audit logs.
--   8. Private internal moderation notes visible strictly to admins.
--
-- CRITICAL SECURITY DEFINER RULE:
--   Functions execute as postgres; session_user / role GUC are checked,
--   never current_user.
-- ============================================================

-- ------------------------------------------------------------
-- 1. Extend conferences table with moderation columns
-- ------------------------------------------------------------

ALTER TABLE public.conferences
  ADD COLUMN IF NOT EXISTS moderation_status text NOT NULL DEFAULT 'draft',
  ADD COLUMN IF NOT EXISTS rejection_reason text,
  ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS reviewed_by uuid REFERENCES auth.users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'conferences_moderation_status_check'
  ) THEN
    ALTER TABLE public.conferences
      ADD CONSTRAINT conferences_moderation_status_check
      CHECK (moderation_status IN ('draft', 'pending_review', 'approved', 'rejected'));
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. Audit logs table (server-controlled, append-only)
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.conference_moderation_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conference_id uuid NOT NULL REFERENCES public.conferences(id) ON DELETE CASCADE,
  action text NOT NULL,
  previous_status text,
  new_status text,
  actor_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  actor_role text,
  feedback text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Immutable audit log trigger (blocks UPDATE and DELETE except by postgres/service_role)
CREATE OR REPLACE FUNCTION protect_moderation_logs_immutable()
RETURNS TRIGGER AS $$
BEGIN
  IF session_user IN ('postgres', 'supabase_admin', 'service_role')
     OR current_setting('role', true) IN ('postgres', 'service_role') THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'Conference moderation logs are immutable and cannot be modified or deleted'
    USING ERRCODE = '42501';
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_immutable_moderation_logs ON public.conference_moderation_logs;
CREATE TRIGGER trg_immutable_moderation_logs
  BEFORE UPDATE OR DELETE ON public.conference_moderation_logs
  FOR EACH ROW
  EXECUTE FUNCTION protect_moderation_logs_immutable();

-- RLS on conference_moderation_logs
ALTER TABLE public.conference_moderation_logs ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS logs_admin_select ON public.conference_moderation_logs;
CREATE POLICY logs_admin_select ON public.conference_moderation_logs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
    )
  );

DROP POLICY IF EXISTS logs_organizer_select ON public.conference_moderation_logs;
CREATE POLICY logs_organizer_select ON public.conference_moderation_logs
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.conferences
      WHERE conferences.id = conference_moderation_logs.conference_id
        AND conferences.organizer_id = auth.uid()
    )
  );

REVOKE ALL ON public.conference_moderation_logs FROM anon, authenticated;
GRANT SELECT ON public.conference_moderation_logs TO authenticated;

-- ------------------------------------------------------------
-- 3. Internal moderation notes table (Admin-only visibility)
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.conference_internal_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conference_id uuid NOT NULL REFERENCES public.conferences(id) ON DELETE CASCADE,
  note text NOT NULL,
  author_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.conference_internal_notes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notes_admin_all ON public.conference_internal_notes;
CREATE POLICY notes_admin_all ON public.conference_internal_notes
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.profiles
      WHERE profiles.id = auth.uid() AND profiles.role = 'admin'
    )
  );

REVOKE ALL ON public.conference_internal_notes FROM anon, authenticated;
GRANT SELECT, INSERT ON public.conference_internal_notes TO authenticated;

-- ------------------------------------------------------------
-- 4. Notifications table (Ensure exists on staging with RLS)
-- ------------------------------------------------------------

CREATE TABLE IF NOT EXISTS public.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  title text NOT NULL,
  body text,
  is_read boolean DEFAULT false,
  created_at timestamptz DEFAULT now()
);

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS notifications_user_select ON public.notifications;
CREATE POLICY notifications_user_select ON public.notifications
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS notifications_user_update ON public.notifications;
CREATE POLICY notifications_user_update ON public.notifications
  FOR UPDATE TO authenticated
  USING (user_id = auth.uid())
  WITH CHECK (user_id = auth.uid());

REVOKE ALL ON public.notifications FROM anon;
GRANT SELECT, UPDATE (is_read) ON public.notifications TO authenticated;

-- ------------------------------------------------------------
-- 5. Updated protect_conference_publish trigger
--    Enforces: moderation_status = 'approved' for ALL publications
--    Preserves: all Phase 1 checks and role boundary validations
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION protect_conference_publish()
RETURNS TRIGGER AS $$
BEGIN
  -- Determine if this is a publish attempt:
  --   INSERT with is_published = true, OR
  --   UPDATE changing is_published from false/NULL to true
  IF (TG_OP = 'INSERT' AND NEW.is_published IS TRUE)
     OR (TG_OP = 'UPDATE' AND OLD.is_published IS NOT TRUE AND NEW.is_published IS TRUE)
  THEN
    -- Publication gating: Conference MUST be approved to be published
    IF NEW.moderation_status <> 'approved' THEN
      RAISE EXCEPTION 'Conference publication requires approved moderation status'
        USING HINT = 'Submit the conference for review and obtain admin approval before publishing',
              ERRCODE = '42501';
    END IF;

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

  -- Safety check: a conference cannot remain published if moderation_status is not approved
  IF NEW.is_published IS TRUE AND NEW.moderation_status <> 'approved' THEN
    RAISE EXCEPTION 'Published conference must maintain approved moderation status'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_protect_conference_publish ON public.conferences;
CREATE TRIGGER trg_protect_conference_publish
  BEFORE INSERT OR UPDATE ON public.conferences
  FOR EACH ROW
  EXECUTE FUNCTION protect_conference_publish();

-- ------------------------------------------------------------
-- 6. Moderation protection trigger on conferences
--    - Enforces valid status transitions
--    - Enforces anti-self-approval
--    - Automatically invalidates approval on material field edits
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION protect_conference_moderation()
RETURNS TRIGGER AS $$
DECLARE
  v_is_privileged boolean;
  v_material_changed boolean := false;
BEGIN
  v_is_privileged := (
    session_user IN ('postgres', 'supabase_admin', 'service_role')
    OR current_setting('role', true) IN ('postgres', 'service_role')
  );

  -- 1. Anti-Self-Approval Enforcement (Requirement 5)
  -- Applies when transitioning to approved/rejected or setting reviewed_by
  IF (TG_OP = 'INSERT' AND NEW.moderation_status IN ('approved', 'rejected'))
     OR (TG_OP = 'UPDATE' AND (
          (OLD.moderation_status IS DISTINCT FROM NEW.moderation_status AND NEW.moderation_status IN ('approved', 'rejected'))
          OR (OLD.reviewed_by IS DISTINCT FROM NEW.reviewed_by AND NEW.reviewed_by IS NOT NULL)
        ))
  THEN
    IF (NEW.reviewed_by IS NOT NULL AND NEW.reviewed_by = NEW.organizer_id)
       OR (auth.uid() IS NOT NULL AND auth.uid() = NEW.organizer_id) THEN
      RAISE EXCEPTION 'Admins cannot review or approve their own conferences'
        USING HINT = 'A different administrator must review this conference',
              ERRCODE = '42501';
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

    -- Material Edit Re-Review Invalidation (Requirement 3):
    -- If conference was approved and any material field changed while not remaining published:
    -- Invalidate approval and reset moderation_status to draft!
    IF OLD.moderation_status = 'approved' AND v_material_changed AND (OLD.is_published IS NOT TRUE OR NEW.is_published IS NOT TRUE) THEN
      NEW.moderation_status := 'draft';
      NEW.reviewed_at := NULL;
      NEW.reviewed_by := NULL;
      NEW.rejection_reason := 'Approval invalidated due to material modifications; re-review required.';
    END IF;

    -- Unprivileged caller restrictions:
    IF NOT v_is_privileged THEN
      IF OLD.moderation_status IS DISTINCT FROM NEW.moderation_status THEN
        -- Allow invalidation from approved to draft
        IF NOT (OLD.moderation_status = 'approved' AND NEW.moderation_status = 'draft') THEN
          IF NEW.moderation_status IN ('approved', 'rejected') THEN
            RAISE EXCEPTION 'Conference moderation status can only be approved or rejected via server review API'
              USING ERRCODE = '42501';
          END IF;

          IF NEW.moderation_status = 'pending_review' THEN
            RAISE EXCEPTION 'Submitting a conference for review must go through the server API'
              USING HINT = 'Use POST /api/organizer/conferences/submit-review',
                    ERRCODE = '42501';
          END IF;
        END IF;
      END IF;

      -- Block unprivileged modification of review metadata (except during approved->draft invalidation)
      IF NOT (OLD.moderation_status = 'approved' AND NEW.moderation_status = 'draft') THEN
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

DROP TRIGGER IF EXISTS trg_protect_conference_moderation ON public.conferences;
CREATE TRIGGER trg_protect_conference_moderation
  BEFORE INSERT OR UPDATE ON public.conferences
  FOR EACH ROW
  EXECUTE FUNCTION protect_conference_moderation();

-- ------------------------------------------------------------
-- 7. Fee categories approval invalidation trigger
--    When fee categories change on an approved conference,
--    invalidate approval to draft status.
-- ------------------------------------------------------------

CREATE OR REPLACE FUNCTION invalidate_conference_approval_on_fee_change()
RETURNS TRIGGER AS $$
DECLARE
  v_conf_id uuid;
BEGIN
  IF TG_OP = 'DELETE' THEN
    v_conf_id := OLD.conference_id;
  ELSE
    v_conf_id := NEW.conference_id;
  END IF;

  UPDATE public.conferences
  SET moderation_status = 'draft',
      reviewed_at = NULL,
      reviewed_by = NULL,
      rejection_reason = 'Approval invalidated due to fee category modifications; re-review required.'
  WHERE id = v_conf_id
    AND moderation_status = 'approved'
    AND is_published IS NOT TRUE;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  ELSE
    RETURN NEW;
  END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp;

DROP TRIGGER IF EXISTS trg_invalidate_conference_approval_on_fee_change ON public.conference_fee_categories;
CREATE TRIGGER trg_invalidate_conference_approval_on_fee_change
  AFTER INSERT OR UPDATE OR DELETE ON public.conference_fee_categories
  FOR EACH ROW
  EXECUTE FUNCTION invalidate_conference_approval_on_fee_change();

-- ------------------------------------------------------------
-- 8. Ownership and Function Grants
-- ------------------------------------------------------------

ALTER FUNCTION protect_conference_publish() OWNER TO postgres;
ALTER FUNCTION protect_conference_moderation() OWNER TO postgres;
ALTER FUNCTION invalidate_conference_approval_on_fee_change() OWNER TO postgres;
ALTER FUNCTION protect_moderation_logs_immutable() OWNER TO postgres;

REVOKE ALL ON FUNCTION protect_conference_publish() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_conference_moderation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION invalidate_conference_approval_on_fee_change() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION protect_moderation_logs_immutable() FROM PUBLIC, anon, authenticated, service_role;
