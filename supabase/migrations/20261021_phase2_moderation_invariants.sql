-- ============================================================================
-- CANDIDATE MIGRATION ONLY — UNTESTED — NOT YET APPLIED
-- ============================================================================
-- Migration: 20261021_phase2_moderation_invariants.sql
-- Revision: 2 (Publication Approval Invariant, Fail-Closed Guards, Audit-Preserving Backfill, RESTRICT FK)
-- Module: Confairo Phase 2 — Migration 2
-- Description: Enforces database-level conference publication approval constraint,
--              backfills historical published conferences with full audit log provenance,
--              converts moderation log foreign key from CASCADE to RESTRICT, and deploys
--              atomic review submission RPC with strict service_role execution boundaries.
--
-- TARGET ENVIRONMENT: Staging (edvlkxsxnfnhrtswfjdz) / Production (vhxkhmsydnegjwadjqke)
-- CREATED: October 20, 2026
-- STATUS: REVIEW-ONLY CANDIDATE. STRICTLY NOT APPLIED TO ANY DATABASE.
--
-- ATOMICITY & SAFETY GUARANTEES:
-- 1. Wrapped in an explicit transaction block (BEGIN ... COMMIT).
-- 2. Preflight assertions verify:
--    - Required tables (conferences, conference_moderation_logs, conference_organizers, profiles) exist.
--    - Required database roles (postgres, anon, authenticated, service_role) exist.
--    - Zero orphaned records exist in conference_moderation_logs before foreign key alteration.
--    - Zero published conferences with 'rejected' or 'pending_review' moderation status exist.
-- 3. Deterministic legacy backfill:
--    - Scoped strictly to published conferences where moderation_status IS NULL OR 'draft'.
--    - Promotes status to 'approved' and populates reviewed_at.
--    - Does NOT write to or modify conferences.rejection_reason (remains NULL / untouched).
--    - Writes an immutable audit log to conference_moderation_logs preserving true original status.
--    - Does NOT introduce or reference speculative columns (e.g. legacy_pre_moderation).
--    - Preserves data integrity without fabricating reviewed_by identities.
-- 4. Publication gating check constraint:
--    - Enforces (is_published IS NOT TRUE OR moderation_status = 'approved') at table level.
-- 5. Audit log permanence:
--    - Converts conference_moderation_logs_conference_id_fkey to ON DELETE RESTRICT.
-- 6. Atomic review submission RPC:
--    - rpc_submit_conference_review(uuid, uuid, text) performs row lock (FOR UPDATE),
--      validates owner or co-organizer authorization, asserts valid transition,
--      updates status to pending_review, and writes audit log in a single atomic transaction.
--    - Pinned search_path = pg_catalog, pg_temp; owned by postgres.
--    - EXECUTE granted strictly to service_role; denied to PUBLIC, anon, and authenticated.
-- 7. Publish RPC compatibility:
--    - Re-affirms 4-argument signature rpc_toggle_conference_publish(uuid, boolean, uuid, text)
--      with approved-only publication gating, pinned search_path, and service_role grant.
-- 8. Comprehensive catalog postconditions fail closed if any constraint, rule, or grant is invalid.
-- ============================================================================

BEGIN;

-- ============================================================================
-- STEP 1: PREFLIGHT SCHEMA & INTEGRITY ASSERTIONS
-- ============================================================================
DO $$
DECLARE
  v_orphan_count bigint;
BEGIN
  -- 1.1 Verify required tables exist
  IF to_regclass('public.conferences') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conferences does not exist';
  END IF;
  IF to_regclass('public.conference_moderation_logs') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conference_moderation_logs does not exist';
  END IF;
  IF to_regclass('public.conference_organizers') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conference_organizers does not exist';
  END IF;
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.profiles does not exist';
  END IF;

  -- 1.2 Verify required database roles exist
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    RAISE EXCEPTION 'Precondition failed: role postgres does not exist';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE EXCEPTION 'Precondition failed: role anon does not exist';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RAISE EXCEPTION 'Precondition failed: role authenticated does not exist';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'Precondition failed: role service_role does not exist';
  END IF;

  -- 1.3 Verify zero orphaned records in conference_moderation_logs
  SELECT count(*) INTO v_orphan_count
  FROM public.conference_moderation_logs l
  LEFT JOIN public.conferences c ON l.conference_id = c.id
  WHERE c.id IS NULL;

  IF v_orphan_count > 0 THEN
    RAISE EXCEPTION 'Precondition failed: detected % orphaned records in conference_moderation_logs', v_orphan_count;
  END IF;

  -- 1.4 Verify zero published conferences with rejected moderation status
  IF EXISTS (
    SELECT 1 FROM public.conferences
    WHERE is_published IS TRUE AND moderation_status = 'rejected'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: detected published conference(s) with rejected status. Manual unpublish or review required.'
      USING ERRCODE = 'P0001';
  END IF;

  -- 1.5 Verify zero published conferences with pending_review moderation status
  IF EXISTS (
    SELECT 1 FROM public.conferences
    WHERE is_published IS TRUE AND moderation_status = 'pending_review'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: detected published conference(s) with pending_review status. Manual review or resolution required.'
      USING ERRCODE = 'P0001';
  END IF;
END $$;

-- ============================================================================
-- STEP 2: DETERMINISTIC BACKFILL & AUDIT LOGGING FOR LEGACY PUBLISHED CONFERENCES
-- ============================================================================
-- Conferences published prior to the Phase 2 moderation system must be
-- recognized as approved so they are not blocked by the publication constraint.
-- Targets only conferences that were published prior to the moderation system
-- (where moderation_status IS NULL or moderation_status = 'draft').
-- Sets moderation_status to 'approved' and reviewed_at to created_at/clock_timestamp().
-- conferences.rejection_reason is left completely untouched (remains NULL).
-- Inserts an immutable audit log into conference_moderation_logs capturing the
-- exact pre-update status ('draft' or NULL) and system attribution.
DO $$
DECLARE
  v_rec record;
BEGIN
  FOR v_rec IN
    SELECT id, moderation_status, created_at, reviewed_at
    FROM public.conferences
    WHERE is_published IS TRUE
      AND (moderation_status IS NULL OR moderation_status = 'draft')
    FOR UPDATE
  LOOP
    -- 2.1 Update conference to approved without touching rejection_reason
    UPDATE public.conferences
    SET moderation_status = 'approved',
        reviewed_at = COALESCE(v_rec.reviewed_at, v_rec.created_at, clock_timestamp())
    WHERE id = v_rec.id;

    -- 2.2 Record audit event preserving true original status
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
      v_rec.id,
      'legacy_grandfather',
      v_rec.moderation_status,  -- Preserves NULL if NULL, 'draft' if 'draft'
      'approved',
      NULL,                      -- System automated migration action
      'system',
      'Grandfathered legacy published conference pre-moderation',
      jsonb_build_object(
        'migration', '20261021_phase2_moderation_invariants',
        'backfill', true,
        'original_status', v_rec.moderation_status
      )
    );
  END LOOP;
END $$;

-- ============================================================================
-- STEP 3: ENFORCE PUBLICATION APPROVAL CHECK CONSTRAINT
-- ============================================================================
-- Enforces that a conference cannot be marked published unless moderation_status = 'approved'.
-- Applied after backfill so no existing published records are blocked.
ALTER TABLE public.conferences
  DROP CONSTRAINT IF EXISTS chk_conferences_publication_approval;

ALTER TABLE public.conferences
  ADD CONSTRAINT chk_conferences_publication_approval
  CHECK (is_published IS NOT TRUE OR moderation_status = 'approved');

-- ============================================================================
-- STEP 4: MIGRATE MODERATION LOG FOREIGN KEY FROM CASCADE TO RESTRICT
-- ============================================================================
-- Prevents deletion of conferences from silently deleting historical audit logs.
-- Any attempt to delete an audited conference will abort with a foreign key violation.
ALTER TABLE public.conference_moderation_logs
  DROP CONSTRAINT IF EXISTS conference_moderation_logs_conference_id_fkey;

ALTER TABLE public.conference_moderation_logs
  ADD CONSTRAINT conference_moderation_logs_conference_id_fkey
  FOREIGN KEY (conference_id) REFERENCES public.conferences(id) ON DELETE RESTRICT;

-- ============================================================================
-- STEP 5: CREATE ATOMIC REVIEW SUBMISSION RPC
-- ============================================================================
-- Eliminates split .update() and .insert() race conditions in submit-review/route.ts.
-- Locks the conference row, validates owner/co-organizer status, checks state,
-- transitions to pending_review, and inserts an audit log entry in one transaction.
CREATE OR REPLACE FUNCTION public.rpc_submit_conference_review(
  p_conference_id uuid,
  p_actor_id uuid,
  p_notes text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_conf record;
  v_now timestamptz := clock_timestamp();
  v_is_co_org boolean := false;
BEGIN
  -- 1. Input parameter validation
  IF p_conference_id IS NULL OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'conference_id and actor_id are required' USING ERRCODE = '22023';
  END IF;

  -- 2. Concurrency Lock: FOR UPDATE prevents double-submission or state races
  SELECT id, title, organizer_id, organization_id, moderation_status, start_date, end_date
  INTO v_conf
  FROM public.conferences
  WHERE id = p_conference_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conference not found' USING ERRCODE = 'P0002';
  END IF;

  -- 3. Authorization Assertion: Actor must be primary owner or assigned co-organizer
  --    NULL-safe: organizer_id IS NULL fails closed (rejects all non-co-organizers)
  IF v_conf.organizer_id IS NULL OR v_conf.organizer_id <> p_actor_id THEN
    SELECT EXISTS (
      SELECT 1 FROM public.conference_organizers co
      WHERE co.conference_id = p_conference_id
        AND co.user_id = p_actor_id
    ) INTO v_is_co_org;

    IF NOT v_is_co_org THEN
      RAISE EXCEPTION 'Only the conference owner or co-organizer can submit it for review'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  -- 4. State Invariant Assertions
  IF v_conf.moderation_status = 'pending_review' THEN
    RAISE EXCEPTION 'Conference is already pending review' USING ERRCODE = '22000';
  END IF;

  IF v_conf.moderation_status = 'approved' THEN
    RAISE EXCEPTION 'Conference is already approved and ready for publication' USING ERRCODE = '22000';
  END IF;

  -- 5. Field Completeness Validation
  IF v_conf.title IS NULL OR trim(v_conf.title) = '' THEN
    RAISE EXCEPTION 'Conference title is required for review submission' USING ERRCODE = '22023';
  END IF;

  IF v_conf.start_date IS NULL OR v_conf.end_date IS NULL THEN
    RAISE EXCEPTION 'Conference start and end dates are required for review submission' USING ERRCODE = '22023';
  END IF;

  -- 6. Atomic Mutation Block
  UPDATE public.conferences
  SET moderation_status = 'pending_review',
      submitted_at = v_now,
      rejection_reason = NULL
  WHERE id = p_conference_id;

  INSERT INTO public.conference_moderation_logs (
    conference_id, action, previous_status, new_status, actor_id, actor_role, feedback
  ) VALUES (
    p_conference_id, 'submit_for_review', v_conf.moderation_status, 'pending_review',
    p_actor_id, (CASE WHEN v_conf.organizer_id = p_actor_id THEN 'organizer' ELSE 'co_organizer' END),
    trim(p_notes)
  );

  RETURN jsonb_build_object(
    'success', true,
    'conference_id', p_conference_id,
    'moderation_status', 'pending_review',
    'submitted_at', v_now
  );
END;
$$;

-- Secure function ownership and execution permissions
ALTER FUNCTION public.rpc_submit_conference_review(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rpc_submit_conference_review(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_submit_conference_review(uuid, uuid, text) TO service_role;

-- ============================================================================
-- STEP 6: AFFIRM 4-ARGUMENT PUBLISH RPC CONTRACT
-- ============================================================================
-- Guarantees the 4-argument signature matches app/api/organizer/publish/route.ts.
-- Checks publication gating, locks conference row, updates is_published, and writes audit log.
CREATE OR REPLACE FUNCTION public.rpc_toggle_conference_publish(
  p_conference_id uuid,
  p_publish boolean,
  p_actor_id uuid,
  p_actor_role text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_conf record;
  v_action text;
  v_is_admin boolean := false;
  v_actor_role text;
BEGIN
  IF p_conference_id IS NULL OR p_actor_id IS NULL OR p_publish IS NULL THEN
    RAISE EXCEPTION 'conference_id, publish flag, and actor_id are required' USING ERRCODE = '22023';
  END IF;

  -- 1. Validate administrator status from trusted profiles table
  SELECT (role = 'admin') INTO v_is_admin
  FROM public.profiles
  WHERE id = p_actor_id;

  v_is_admin := COALESCE(v_is_admin, false);
  v_actor_role := CASE WHEN v_is_admin THEN 'admin' ELSE 'organizer' END;

  -- 2. Concurrency row lock
  SELECT id, title, organizer_id, moderation_status, is_published
  INTO v_conf
  FROM public.conferences
  WHERE id = p_conference_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Conference not found' USING ERRCODE = 'P0002';
  END IF;

  -- 3. Authorization check: actor must be conference owner or admin
  --    NULL-safe: organizer_id IS NULL fails closed (rejects all non-admin actors)
  IF NOT v_is_admin AND (v_conf.organizer_id IS NULL OR v_conf.organizer_id <> p_actor_id) THEN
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
$$;

-- Secure function ownership and execution permissions
ALTER FUNCTION public.rpc_toggle_conference_publish(uuid, boolean, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rpc_toggle_conference_publish(uuid, boolean, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_toggle_conference_publish(uuid, boolean, uuid, text) TO service_role;

-- ============================================================================
-- STEP 7: POSTCONDITION CATALOG ASSERTIONS
-- ============================================================================
DO $$
DECLARE
  v_con_def text;
  v_fk_del_type text;
  v_unapproved_pub_count bigint;
  v_proc_rec record;
BEGIN
  -- 7.1 Verify zero published conferences with unapproved moderation status
  SELECT count(*) INTO v_unapproved_pub_count
  FROM public.conferences
  WHERE is_published IS TRUE
    AND (moderation_status IS NULL OR moderation_status <> 'approved');

  IF v_unapproved_pub_count > 0 THEN
    RAISE EXCEPTION 'Postcondition failed: detected % published conferences with unapproved status', v_unapproved_pub_count;
  END IF;

  -- 7.2 Verify check constraint chk_conferences_publication_approval exists and is valid
  SELECT pg_get_constraintdef(oid) INTO v_con_def
  FROM pg_constraint
  WHERE conrelid = 'public.conferences'::regclass
    AND conname = 'chk_conferences_publication_approval';

  IF v_con_def IS NULL OR v_con_def NOT ILIKE '%is_published%' OR v_con_def NOT ILIKE '%approved%' THEN
    RAISE EXCEPTION 'Postcondition failed: check constraint chk_conferences_publication_approval is missing or malformed';
  END IF;

  -- 7.3 Verify foreign key constraint is ON DELETE RESTRICT (confdeltype = 'r')
  SELECT confdeltype INTO v_fk_del_type
  FROM pg_constraint
  WHERE conrelid = 'public.conference_moderation_logs'::regclass
    AND conname = 'conference_moderation_logs_conference_id_fkey';

  IF v_fk_del_type IS NULL OR v_fk_del_type <> 'r' THEN
    RAISE EXCEPTION 'Postcondition failed: foreign key is not ON DELETE RESTRICT (confdeltype = %)', COALESCE(v_fk_del_type, 'NULL');
  END IF;

  -- 7.4 Verify rpc_submit_conference_review metadata & privileges
  SELECT oid, prosecdef, provolatile, proconfig INTO v_proc_rec
  FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace
    AND proname = 'rpc_submit_conference_review'
    AND pg_get_function_identity_arguments(oid) = 'p_conference_id uuid, p_actor_id uuid, p_notes text';

  IF v_proc_rec.oid IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: function rpc_submit_conference_review(uuid, uuid, text) does not exist';
  END IF;
  IF NOT v_proc_rec.prosecdef THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_submit_conference_review is not SECURITY DEFINER';
  END IF;
  IF v_proc_rec.proconfig IS NULL OR NOT ('search_path=pg_catalog, pg_temp' = ANY(v_proc_rec.proconfig)) THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_submit_conference_review search_path is not pinned to pg_catalog, pg_temp';
  END IF;

  -- Verify fail-closed privileges: anon and authenticated must be false; service_role true
  IF has_function_privilege('anon', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: anon role has EXECUTE on rpc_submit_conference_review';
  END IF;
  IF has_function_privilege('authenticated', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: authenticated role has EXECUTE on rpc_submit_conference_review';
  END IF;
  IF NOT has_function_privilege('service_role', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: service_role lacks EXECUTE on rpc_submit_conference_review';
  END IF;

  -- 7.5 Verify rpc_toggle_conference_publish metadata & privileges
  SELECT oid, prosecdef, proconfig INTO v_proc_rec
  FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace
    AND proname = 'rpc_toggle_conference_publish'
    AND pg_get_function_identity_arguments(oid) = 'p_conference_id uuid, p_publish boolean, p_actor_id uuid, p_actor_role text';

  IF v_proc_rec.oid IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: function rpc_toggle_conference_publish(uuid, boolean, uuid, text) does not exist';
  END IF;
  IF NOT v_proc_rec.prosecdef THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_toggle_conference_publish is not SECURITY DEFINER';
  END IF;
  IF v_proc_rec.proconfig IS NULL OR
     NOT ('search_path=pg_catalog, pg_temp' = ANY(v_proc_rec.proconfig)) THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_toggle_conference_publish search_path is not pinned to pg_catalog, pg_temp';
  END IF;
  IF has_function_privilege('anon', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: anon role has EXECUTE on rpc_toggle_conference_publish';
  END IF;
  IF has_function_privilege('authenticated', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: authenticated role has EXECUTE on rpc_toggle_conference_publish';
  END IF;
  IF NOT has_function_privilege('service_role', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: service_role lacks EXECUTE on rpc_toggle_conference_publish';
  END IF;
END $$;

COMMIT;
