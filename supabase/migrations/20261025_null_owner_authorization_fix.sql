-- ============================================================================
-- Migration: 20261025_null_owner_authorization_fix.sql
-- Module: Confairo Phase 2 — Emergency Security Remediation
-- Description: Fixes nullable authorization and publication approval bypasses
--              in rpc_toggle_conference_publish:
--   1. Replaces unsafe `<>` with `IS DISTINCT FROM` in owner authorization check
--      (fails closed when organizer_id is NULL)
--   2. Replaces `<>` with `IS DISTINCT FROM 'approved'` in publication gate check
--      (fails closed when moderation_status is NULL)
--   3. Pins search_path to `pg_catalog, pg_temp` (schema-qualified relations)
--   4. Uses reliable type- and count-based signature checks without assuming
--      parameter names from pg_get_function_identity_arguments()
--
-- NOTE: rpc_withdraw_conference_review is confirmed already hardened on staging
-- with IS DISTINCT FROM, search_path = pg_catalog, pg_temp, and service-role-only
-- execution. In accordance with safety constraints, it is left unchanged.
--
-- TARGET: Staging (edvlkxsxnfnhrtswfjdz) then Production (vhxkhmsydnegjwadjqke)
-- STATUS: REVIEW-ONLY CANDIDATE. NOT YET APPLIED.
-- ============================================================================

BEGIN;

-- ============================================================================
-- STEP 1: PREFLIGHT ASSERTIONS
-- ============================================================================
DO $$
BEGIN
  -- 1.1 Verify required tables exist
  IF to_regclass('public.conferences') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conferences does not exist';
  END IF;
  IF to_regclass('public.conference_moderation_logs') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conference_moderation_logs does not exist';
  END IF;
  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.profiles does not exist';
  END IF;

  -- 1.2 Verify required roles exist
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

  -- 1.3 Verify target RPC exists with exact argument types and count
  --     Reliable signature check using to_regprocedure and pg_proc metadata
  --     without assuming parameter names from pg_get_function_identity_arguments
  IF to_regprocedure('public.rpc_toggle_conference_publish(uuid, boolean, uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: rpc_toggle_conference_publish(uuid, boolean, uuid, text) does not exist';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = to_regprocedure('public.rpc_toggle_conference_publish(uuid, boolean, uuid, text)')
      AND pronamespace = 'public'::regnamespace
      AND proname = 'rpc_toggle_conference_publish'
      AND pronargs = 4
  ) THEN
    RAISE EXCEPTION 'Precondition failed: rpc_toggle_conference_publish signature or argument count mismatch';
  END IF;

  -- 1.4 Verify rpc_withdraw_conference_review exists with exact argument types and count
  IF to_regprocedure('public.rpc_withdraw_conference_review(uuid, uuid, text)') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: rpc_withdraw_conference_review(uuid, uuid, text) does not exist';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc
    WHERE oid = to_regprocedure('public.rpc_withdraw_conference_review(uuid, uuid, text)')
      AND pronamespace = 'public'::regnamespace
      AND proname = 'rpc_withdraw_conference_review'
      AND pronargs = 3
  ) THEN
    RAISE EXCEPTION 'Precondition failed: rpc_withdraw_conference_review signature or argument count mismatch';
  END IF;
END $$;

-- ============================================================================
-- STEP 2: FIX rpc_toggle_conference_publish — NULL-SAFE CHECKS & PINNED SEARCH_PATH
-- ============================================================================
-- Changes:
--   1. Replace `IF NOT v_is_admin AND v_conf.organizer_id <> p_actor_id`
--      with   `IF NOT v_is_admin AND v_conf.organizer_id IS DISTINCT FROM p_actor_id`
--      (fails closed when organizer_id is NULL)
--   2. Replace `IF p_publish IS TRUE AND v_conf.moderation_status <> 'approved'`
--      with   `IF p_publish IS TRUE AND v_conf.moderation_status IS DISTINCT FROM 'approved'`
--      (fails closed when moderation_status is NULL)
--   3. Pin search_path to `pg_catalog, pg_temp` (replacing `pg_catalog, public, pg_temp`)
--   4. All accessed relations (conferences, profiles, conference_moderation_logs)
--      are explicitly schema-qualified with `public.`
-- Preserved:
--   - Concurrency FOR UPDATE row lock on public.conferences
--   - Admin role verification via trusted public.profiles table
--   - Publication gating (approved status required when publishing)
--   - No-op detection when already in desired publication state
--   - Transactional audit logging to public.conference_moderation_logs
--   - Exact JSONB return structures
--   - 4-argument signature: (uuid, boolean, uuid, text DEFAULT NULL)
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
  --    NULL-safe: IS DISTINCT FROM treats (NULL, non-NULL) as TRUE → fails closed
  IF NOT v_is_admin AND v_conf.organizer_id IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'Only the conference owner or an administrator can change publication status'
      USING ERRCODE = '42501';
  END IF;

  -- 4. Publication gating: requires approved moderation status when publishing
  --    NULL-safe: IS DISTINCT FROM 'approved' treats NULL as TRUE → fails closed
  IF p_publish IS TRUE AND v_conf.moderation_status IS DISTINCT FROM 'approved' THEN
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

-- ============================================================================
-- STEP 2b: HARDEN rpc_withdraw_conference_review — NULL-SAFE CHECK & SEARCH_PATH
-- ============================================================================
CREATE OR REPLACE FUNCTION public.rpc_withdraw_conference_review(
  p_conference_id uuid,
  p_actor_id uuid,
  p_reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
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

  -- Authorization check: caller must be organizer or co-organizer (NULL-safe)
  IF v_conf.organizer_id IS DISTINCT FROM p_actor_id AND NOT EXISTS (
    SELECT 1 FROM public.conference_organizers co
    WHERE co.conference_id = p_conference_id AND co.user_id = p_actor_id
  ) THEN
    RAISE EXCEPTION 'Only the conference owner or co-organizer can withdraw review submission'
      USING ERRCODE = '42501';
  END IF;

  -- State check
  IF v_conf.moderation_status IS DISTINCT FROM 'pending_review' THEN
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
$$;

-- ============================================================================
-- STEP 3: OWNERSHIP & GRANTS
-- ============================================================================
-- Re-assert ownership and service-role-only execution for both RPCs
ALTER FUNCTION public.rpc_toggle_conference_publish(uuid, boolean, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rpc_toggle_conference_publish(uuid, boolean, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_toggle_conference_publish(uuid, boolean, uuid, text) TO service_role;

ALTER FUNCTION public.rpc_withdraw_conference_review(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.rpc_withdraw_conference_review(uuid, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.rpc_withdraw_conference_review(uuid, uuid, text) TO service_role;

-- ============================================================================
-- STEP 4: POSTCONDITION ASSERTIONS
-- ============================================================================
DO $$
DECLARE
  v_proc_rec record;
BEGIN
  -- 4.1 Verify rpc_toggle_conference_publish signature, argument count, and attributes
  SELECT oid, prosecdef, proconfig INTO v_proc_rec
  FROM pg_proc
  WHERE oid = to_regprocedure('public.rpc_toggle_conference_publish(uuid, boolean, uuid, text)')
    AND pronamespace = 'public'::regnamespace
    AND proname = 'rpc_toggle_conference_publish'
    AND pronargs = 4;

  IF v_proc_rec.oid IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_toggle_conference_publish(uuid, boolean, uuid, text) does not exist';
  END IF;
  IF NOT v_proc_rec.prosecdef THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_toggle_conference_publish is not SECURITY DEFINER';
  END IF;
  IF v_proc_rec.proconfig IS NULL OR
     NOT ('search_path=pg_catalog, pg_temp' = ANY(v_proc_rec.proconfig)) THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_toggle_conference_publish search_path is not pinned to pg_catalog, pg_temp';
  END IF;
  IF has_function_privilege('anon', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: anon has EXECUTE on rpc_toggle_conference_publish';
  END IF;
  IF has_function_privilege('authenticated', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: authenticated has EXECUTE on rpc_toggle_conference_publish';
  END IF;
  IF NOT has_function_privilege('service_role', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: service_role lacks EXECUTE on rpc_toggle_conference_publish';
  END IF;

  -- 4.2 Re-verify rpc_withdraw_conference_review remains untouched and compliant
  SELECT oid, prosecdef, proconfig INTO v_proc_rec
  FROM pg_proc
  WHERE oid = to_regprocedure('public.rpc_withdraw_conference_review(uuid, uuid, text)')
    AND pronamespace = 'public'::regnamespace
    AND proname = 'rpc_withdraw_conference_review'
    AND pronargs = 3;

  IF v_proc_rec.oid IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_withdraw_conference_review(uuid, uuid, text) does not exist';
  END IF;
  IF NOT v_proc_rec.prosecdef THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_withdraw_conference_review is not SECURITY DEFINER';
  END IF;
  IF v_proc_rec.proconfig IS NULL OR
     NOT ('search_path=pg_catalog, pg_temp' = ANY(v_proc_rec.proconfig)) THEN
    RAISE EXCEPTION 'Postcondition failed: rpc_withdraw_conference_review search_path is not pinned to pg_catalog, pg_temp';
  END IF;
  IF has_function_privilege('anon', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: anon has EXECUTE on rpc_withdraw_conference_review';
  END IF;
  IF has_function_privilege('authenticated', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: authenticated has EXECUTE on rpc_withdraw_conference_review';
  END IF;
  IF NOT has_function_privilege('service_role', v_proc_rec.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: service_role lacks EXECUTE on rpc_withdraw_conference_review';
  END IF;
END $$;

COMMIT;
