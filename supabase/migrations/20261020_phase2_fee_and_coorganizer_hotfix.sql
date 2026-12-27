-- ============================================================================
-- CANDIDATE MIGRATION ONLY — UNTESTED — NOT YET APPLIED
-- ============================================================================
-- Migration: 20261020_phase2_fee_and_coorganizer_hotfix.sql
-- Revision: 3 (Strict Postgres Owner Check, Fail-Closed Catalog ACL & Dependency Verification)
-- Module: Confairo Phase 2 — Migration 1 Hotfix
-- Description: Coordinated remediation of conference_fee_categories RLS data leak
--              and hardening of is_conference_co_organizer helper function.
--
-- TARGET ENVIRONMENT: Staging (edvlkxsxnfnhrtswfjdz) / Production (vhxkhmsydnegjwadjqke)
-- CREATED: October 20, 2026
-- REVISED: October 20, 2026 (Revision 3)
-- STATUS: REVIEW-ONLY CANDIDATE. STRICTLY NOT APPLIED TO ANY DATABASE.
--
-- ATOMICITY & SAFETY GUARANTEES:
-- 1. Wrapped in an explicit transaction block (BEGIN ... COMMIT).
-- 2. Preflight assertions verify:
--    - Target tables, columns, and fee protection triggers exist and are active.
--    - Required roles (postgres, anon, authenticated, service_role) exist.
--    - No unexpected objects in pg_depend depend on the legacy 2-arg helper.
-- 3. Drops dependent policy 'conferences_co_organizer_read' before dropping
--    the 2-argument helper to prevent PostgreSQL dependency error 2BP01.
-- 4. Replaces 2-argument helper with hardened 1-argument helper using auth.uid().
--    search_path is strictly pinned to 'pg_catalog, pg_temp' (public is omitted).
--    All referenced non-system objects are explicitly schema-qualified.
-- 5. Recreates 'conferences_co_organizer_read' with 1-argument call.
-- 6. Atomically drops leaky 'Anyone can read fee categories' (USING true)
--    and obsolete 'Organizer can manage fee categories'.
-- 7. Deploys least-privilege SELECT policies (public, staff, admin) on fee categories.
-- 8. Deploys staff & admin management policy with explicit matching USING and WITH CHECK.
-- 9. Comprehensive catalog-native postcondition assertions verify:
--    - Helper function is SECURITY DEFINER, STABLE, search_path is pinned.
--    - Strict fail-closed verification that helper owner is 'postgres' (fails if role missing).
--    - Catalog ACL asserts proacl is non-null and aclexplode confirms PUBLIC has no EXECUTE.
--    - Effective EXECUTE privilege is false for anon, and true for authenticated & service_role.
--    - pg_depend binds conferences_co_organizer_read to the new 1-argument helper OID.
--    - Table conference_fee_categories has relrowsecurity = true and exactly 4 policies.
--    - Whitelist exclusion prevents any unexpected permissive policy from surviving.
--    - Obsolete policies and permissive SELECT policies with qual = true are confirmed absent.
-- ============================================================================

BEGIN;

-- ============================================================================
-- STEP 1: PREFLIGHT SCHEMA & DEPENDENCY ASSERTIONS
-- ============================================================================
DO $$
DECLARE
  v_dep_count integer;
BEGIN
  -- Assert prerequisite tables exist
  IF to_regclass('public.conferences') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conferences does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  IF to_regclass('public.conference_organizers') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conference_organizers does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  IF to_regclass('public.conference_fee_categories') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.conference_fee_categories does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  IF to_regclass('public.profiles') IS NULL THEN
    RAISE EXCEPTION 'Precondition failed: table public.profiles does not exist'
      USING ERRCODE = 'P0002';
  END IF;

  -- Assert required column conferences.moderation_status exists
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_schema = 'public' 
      AND table_name = 'conferences' 
      AND column_name = 'moderation_status'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: column conferences.moderation_status does not exist'
      USING ERRCODE = '42703';
  END IF;

  -- Assert required column conferences.is_published exists
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_schema = 'public' 
      AND table_name = 'conferences' 
      AND column_name = 'is_published'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: column conferences.is_published does not exist'
      USING ERRCODE = '42703';
  END IF;

  -- Assert required column profiles.role exists
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns 
    WHERE table_schema = 'public' 
      AND table_name = 'profiles' 
      AND column_name = 'role'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: column profiles.role does not exist'
      USING ERRCODE = '42703';
  END IF;

  -- Assert required database roles exist
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'postgres') THEN
    RAISE EXCEPTION 'Precondition failed: required role "postgres" does not exist'
      USING ERRCODE = '42704';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE EXCEPTION 'Precondition failed: required role "anon" does not exist'
      USING ERRCODE = '42704';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RAISE EXCEPTION 'Precondition failed: required role "authenticated" does not exist'
      USING ERRCODE = '42704';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'Precondition failed: required role "service_role" does not exist'
      USING ERRCODE = '42704';
  END IF;

  -- Assert prerequisite fee-category protection triggers exist
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.conference_fee_categories'::regclass
      AND tgname = 'trg_protect_pending_review_fee_categories'
      AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: active trigger trg_protect_pending_review_fee_categories is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.conference_fee_categories'::regclass
      AND tgname = 'trg_protect_published_fee_categories'
      AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: active trigger trg_protect_published_fee_categories is missing'
      USING ERRCODE = '55000';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.conference_fee_categories'::regclass
      AND tgname = 'trg_invalidate_conference_approval_on_fee_change'
      AND tgenabled = 'O'
  ) THEN
    RAISE EXCEPTION 'Precondition failed: active trigger trg_invalidate_conference_approval_on_fee_change is missing'
      USING ERRCODE = '55000';
  END IF;

  -- If legacy 2-argument helper exists, verify no other objects depend on it
  -- besides the known dependent policy conferences_co_organizer_read
  IF EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'is_conference_co_organizer'
      AND pronargs = 2
  ) THEN
    SELECT count(*) INTO v_dep_count
    FROM pg_depend d
    WHERE d.refclassid = 'pg_proc'::regclass
      AND d.refobjid = (
        SELECT oid FROM pg_proc
        WHERE pronamespace = 'public'::regnamespace
          AND proname = 'is_conference_co_organizer'
          AND pronargs = 2
      )
      AND d.deptype = 'n'
      AND NOT (
        d.classid = 'pg_policy'::regclass
        AND d.objid = (
          SELECT oid FROM pg_policy
          WHERE polrelid = 'public.conferences'::regclass
            AND polname = 'conferences_co_organizer_read'
        )
      );

    IF v_dep_count > 0 THEN
      RAISE EXCEPTION 'Precondition failed: unexpected database objects depend on legacy is_conference_co_organizer(uuid, uuid)'
        USING ERRCODE = '2BP01';
    END IF;
  END IF;
END $$;

-- ============================================================================
-- STEP 2: DROP DEPENDENT POLICY ON CONFERENCES
-- ============================================================================
-- Dropping this policy first is required to avoid PostgreSQL error 2BP01:
-- "cannot drop function is_conference_co_organizer(uuid, uuid) because other objects depend on it"
DROP POLICY IF EXISTS "conferences_co_organizer_read" ON public.conferences;

-- ============================================================================
-- STEP 3: DROP LEGACY 2-ARGUMENT HELPER FUNCTION
-- ============================================================================
-- Eliminates the legacy signature that accepted a caller-supplied p_user_id
DROP FUNCTION IF EXISTS public.is_conference_co_organizer(uuid, uuid);

-- ============================================================================
-- STEP 4: CREATE HARDENED 1-ARGUMENT HELPER FUNCTION
-- ============================================================================
-- Checks co-organizer status strictly using auth.uid() from the session context.
-- Caller cannot supply an arbitrary user ID, completely eliminating the user
-- enumeration oracle and parameter tampering vulnerabilities.
--
-- Security hardening:
-- - search_path is strictly pinned to 'pg_catalog, pg_temp' (public is omitted).
-- - Table references are explicitly qualified as public.conference_organizers.
-- - Auth function is explicitly qualified as auth.uid().
CREATE OR REPLACE FUNCTION public.is_conference_co_organizer(p_conference_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Anonymous or unauthenticated callers fail closed immediately
  IF auth.uid() IS NULL THEN
    RETURN false;
  END IF;

  -- Check if session user is an assigned organizer/owner for this conference
  RETURN EXISTS (
    SELECT 1 FROM public.conference_organizers
    WHERE conference_id = p_conference_id
      AND user_id = auth.uid()
  );
END;
$$;

-- Secure function ownership and execution permissions
ALTER FUNCTION public.is_conference_co_organizer(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_conference_co_organizer(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.is_conference_co_organizer(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION public.is_conference_co_organizer(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.is_conference_co_organizer(uuid) TO service_role;

COMMENT ON FUNCTION public.is_conference_co_organizer(uuid) IS
  'Hardened RLS helper checking whether session user auth.uid() is an assigned co-organizer for the conference. STABLE, SECURITY DEFINER with fixed search_path = pg_catalog, pg_temp.';

-- ============================================================================
-- STEP 5: RECREATE CONFERENCES CO-ORGANIZER READ POLICY
-- ============================================================================
-- Re-establishes co-organizer read access to conferences using the 1-argument helper
CREATE POLICY "conferences_co_organizer_read" ON public.conferences
  FOR SELECT TO authenticated
  USING (public.is_conference_co_organizer(id));

-- ============================================================================
-- STEP 6: CLEAN UP OBSOLETE AND LEAKY POLICIES ON CONFERENCE_FEE_CATEGORIES
-- ============================================================================
-- Drop the leaky policy that allowed anyone to read all fee categories of draft conferences
DROP POLICY IF EXISTS "Anyone can read fee categories" ON public.conference_fee_categories;

-- Drop legacy published-only policy (replaced by fee_categories_public_select checking moderation_status = 'approved')
DROP POLICY IF EXISTS "Public can read published conference fees" ON public.conference_fee_categories;

-- Drop the old management policy to replace it with a comprehensive staff/admin policy
DROP POLICY IF EXISTS "Organizer can manage fee categories" ON public.conference_fee_categories;

-- Drop candidate policies if already present to ensure idempotency
DROP POLICY IF EXISTS "fee_categories_public_select" ON public.conference_fee_categories;
DROP POLICY IF EXISTS "fee_categories_staff_select" ON public.conference_fee_categories;
DROP POLICY IF EXISTS "fee_categories_admin_select" ON public.conference_fee_categories;
DROP POLICY IF EXISTS "fee_categories_staff_manage" ON public.conference_fee_categories;

-- Ensure RLS is enabled
ALTER TABLE public.conference_fee_categories ENABLE ROW LEVEL SECURITY;

-- ============================================================================
-- STEP 7: CREATE LEAST-PRIVILEGE SELECT POLICIES ON CONFERENCE_FEE_CATEGORIES
-- ============================================================================

-- Policy 7a: Public Read
-- Anonymous visitors and general users can only read fee categories for conferences
-- that are BOTH published and approved by administration.
CREATE POLICY "fee_categories_public_select" ON public.conference_fee_categories
  FOR SELECT TO public
  USING (
    EXISTS (
      SELECT 1 FROM public.conferences c
      WHERE c.id = conference_fee_categories.conference_id
        AND c.is_published IS TRUE
        AND c.moderation_status = 'approved'
    )
  );

-- Policy 7b: Staff Read
-- Primary conference owners and assigned co-organizers can view fee categories
-- for their own conferences at all times (including draft and pending review).
CREATE POLICY "fee_categories_staff_select" ON public.conference_fee_categories
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.conferences c
      WHERE c.id = conference_fee_categories.conference_id
        AND (
          c.organizer_id = auth.uid()
          OR public.is_conference_co_organizer(c.id)
        )
    )
  );

-- Policy 7c: Administrator Read
-- Platform administrators can view fee categories across all conferences.
CREATE POLICY "fee_categories_admin_select" ON public.conference_fee_categories
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.profiles p
      WHERE p.id = auth.uid()
        AND p.role = 'admin'
    )
  );

-- ============================================================================
-- STEP 8: CREATE MANAGEMENT POLICY ON CONFERENCE_FEE_CATEGORIES
-- ============================================================================
-- Conference owners, assigned co-organizers, and platform administrators can
-- INSERT, UPDATE, and DELETE fee categories.
-- Explicit matching USING and WITH CHECK clauses prevent unauthorized mutations
-- and prevent cross-conference tenant reassignments on UPDATE.
CREATE POLICY "fee_categories_staff_manage" ON public.conference_fee_categories
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.conferences c
      WHERE c.id = conference_fee_categories.conference_id
        AND (
          c.organizer_id = auth.uid()
          OR public.is_conference_co_organizer(c.id)
          OR EXISTS (
            SELECT 1 FROM public.profiles p
            WHERE p.id = auth.uid()
              AND p.role = 'admin'
          )
        )
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.conferences c
      WHERE c.id = conference_fee_categories.conference_id
        AND (
          c.organizer_id = auth.uid()
          OR public.is_conference_co_organizer(c.id)
          OR EXISTS (
            SELECT 1 FROM public.profiles p
            WHERE p.id = auth.uid()
              AND p.role = 'admin'
          )
        )
    )
  );

-- ============================================================================
-- STEP 9: DEEP POSTCONDITION CATALOG ASSERTIONS
-- ============================================================================
DO $$
DECLARE
  v_proc record;
  v_conf_pol record;
  v_fee_pol record;
  v_relrowsecurity boolean;
  v_fee_policy_count integer;
  v_postgres_oid oid;
BEGIN
  -- --------------------------------------------------------------------------
  -- 1. ASSERT LEGACY 2-ARGUMENT HELPER IS GONE
  -- --------------------------------------------------------------------------
  IF EXISTS (
    SELECT 1 FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace
      AND proname = 'is_conference_co_organizer'
      AND pronargs = 2
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: legacy 2-argument is_conference_co_organizer still exists';
  END IF;

  -- --------------------------------------------------------------------------
  -- 2. ASSERT 1-ARGUMENT HELPER PROPERTIES (SECURITY DEFINER, STABLE, SEARCH_PATH, OWNER)
  -- --------------------------------------------------------------------------
  SELECT oid, proowner, prosecdef, provolatile, proconfig, proacl INTO v_proc
  FROM pg_proc
  WHERE pronamespace = 'public'::regnamespace
    AND proname = 'is_conference_co_organizer'
    AND pronargs = 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Postcondition failed: 1-argument is_conference_co_organizer does not exist';
  END IF;

  -- Verify owner is postgres role (fail closed if role missing or mismatch)
  SELECT oid INTO v_postgres_oid FROM pg_roles WHERE rolname = 'postgres';
  IF v_postgres_oid IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: expected role "postgres" does not exist in pg_roles';
  END IF;

  IF v_proc.proowner <> v_postgres_oid THEN
    RAISE EXCEPTION 'Postcondition failed: is_conference_co_organizer owner must be postgres (found owner OID %)', v_proc.proowner;
  END IF;

  IF v_proc.prosecdef IS NOT TRUE THEN
    RAISE EXCEPTION 'Postcondition failed: is_conference_co_organizer must be SECURITY DEFINER';
  END IF;

  IF v_proc.provolatile <> 's' THEN
    RAISE EXCEPTION 'Postcondition failed: is_conference_co_organizer must be STABLE';
  END IF;

  IF NOT ('search_path=pg_catalog, pg_temp' = ANY(v_proc.proconfig)) THEN
    RAISE EXCEPTION 'Postcondition failed: is_conference_co_organizer search_path must be pg_catalog, pg_temp';
  END IF;

  -- --------------------------------------------------------------------------
  -- 3. ASSERT CATALOG ACL & EFFECTIVE ROUTINE PRIVILEGES
  -- --------------------------------------------------------------------------
  -- In PostgreSQL, pg_proc.proacl is NULL when default privileges apply.
  -- By default in PostgreSQL, functions grant EXECUTE to PUBLIC.
  -- Because this migration explicitly executes REVOKE ALL ... FROM PUBLIC and
  -- GRANT EXECUTE ... TO authenticated, service_role, proacl MUST be populated
  -- with an explicit ACL. If proacl is NULL, default privileges apply and our
  -- explicit revocations failed to record.
  IF v_proc.proacl IS NULL THEN
    RAISE EXCEPTION 'Postcondition failed: is_conference_co_organizer proacl is NULL (default privileges apply, granting EXECUTE to PUBLIC)';
  END IF;

  -- Using aclexplode, verify that grantee = 0 (PUBLIC) has NO EXECUTE grant.
  -- COALESCE with acldefault('f', proowner) defensively accounts for default ACL evaluation.
  IF EXISTS (
    SELECT 1 FROM aclexplode(COALESCE(v_proc.proacl, acldefault('f'::"char", v_proc.proowner)))
    WHERE grantee = 0 AND privilege_type = 'EXECUTE'
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: EXECUTE on is_conference_co_organizer is granted to PUBLIC in catalog ACL';
  END IF;

  -- Verify role "anon" exists and CANNOT execute
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    RAISE EXCEPTION 'Postcondition failed: expected role "anon" does not exist in pg_roles';
  END IF;
  IF has_function_privilege('anon', v_proc.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: effective EXECUTE on is_conference_co_organizer is granted to anon';
  END IF;

  -- Verify role "authenticated" exists and CAN execute
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    RAISE EXCEPTION 'Postcondition failed: expected role "authenticated" does not exist in pg_roles';
  END IF;
  IF NOT has_function_privilege('authenticated', v_proc.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: effective EXECUTE on is_conference_co_organizer is missing for authenticated';
  END IF;

  -- Verify role "service_role" exists and CAN execute
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
    RAISE EXCEPTION 'Postcondition failed: expected role "service_role" does not exist in pg_roles';
  END IF;
  IF NOT has_function_privilege('service_role', v_proc.oid, 'EXECUTE') THEN
    RAISE EXCEPTION 'Postcondition failed: effective EXECUTE on is_conference_co_organizer is missing for service_role';
  END IF;

  -- --------------------------------------------------------------------------
  -- 4. ASSERT CONFERENCES CO-ORGANIZER READ POLICY INTEGRITY
  -- --------------------------------------------------------------------------
  SELECT qual, cmd, roles, permissive INTO v_conf_pol
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'conferences'
    AND policyname = 'conferences_co_organizer_read';

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Postcondition failed: policy "conferences_co_organizer_read" on conferences does not exist';
  END IF;

  IF v_conf_pol.cmd <> 'SELECT' THEN
    RAISE EXCEPTION 'Postcondition failed: conferences_co_organizer_read must be FOR SELECT';
  END IF;

  IF v_conf_pol.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'Postcondition failed: conferences_co_organizer_read must be PERMISSIVE';
  END IF;

  IF NOT ('authenticated' = ANY(v_conf_pol.roles)) THEN
    RAISE EXCEPTION 'Postcondition failed: conferences_co_organizer_read must apply to authenticated';
  END IF;

  IF 'anon' = ANY(v_conf_pol.roles) THEN
    RAISE EXCEPTION 'Postcondition failed: conferences_co_organizer_read must NOT apply to anon';
  END IF;

  -- Verify catalog dependency in pg_depend binds conferences_co_organizer_read to the 1-arg helper
  IF NOT EXISTS (
    SELECT 1 FROM pg_depend d
    JOIN pg_policy p ON p.oid = d.objid
    WHERE d.classid = 'pg_policy'::regclass
      AND p.polrelid = 'public.conferences'::regclass
      AND p.polname = 'conferences_co_organizer_read'
      AND d.refclassid = 'pg_proc'::regclass
      AND d.refobjid = v_proc.oid
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: conferences_co_organizer_read does not record catalog dependency on 1-argument is_conference_co_organizer';
  END IF;

  -- Verify it calls the 1-arg helper and does NOT pass auth.uid() as a second parameter
  IF (v_conf_pol.qual NOT ILIKE '%is_conference_co_organizer(id)%'
      AND v_conf_pol.qual NOT ILIKE '%is_conference_co_organizer(conferences.id)%')
     OR v_conf_pol.qual ILIKE '%auth.uid()%' THEN
    RAISE EXCEPTION 'Postcondition failed: conferences_co_organizer_read does not call 1-argument helper is_conference_co_organizer(id)';
  END IF;

  -- --------------------------------------------------------------------------
  -- 5. ASSERT TABLE-LEVEL RLS STATUS ON CONFERENCE_FEE_CATEGORIES
  -- --------------------------------------------------------------------------
  SELECT relrowsecurity INTO v_relrowsecurity
  FROM pg_class
  WHERE oid = 'public.conference_fee_categories'::regclass;

  IF v_relrowsecurity IS NOT TRUE THEN
    RAISE EXCEPTION 'Postcondition failed: Row Level Security is NOT enabled on public.conference_fee_categories';
  END IF;

  -- --------------------------------------------------------------------------
  -- 6. ASSERT EXACT POLICY INVENTORY ON CONFERENCE_FEE_CATEGORIES
  -- --------------------------------------------------------------------------
  -- Assert that EXACTLY 4 policies exist on conference_fee_categories (no extra or rogue policies)
  SELECT count(*) INTO v_fee_policy_count
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'conference_fee_categories';

  IF v_fee_policy_count <> 4 THEN
    RAISE EXCEPTION 'Postcondition failed: expected exactly 4 policies on conference_fee_categories, found %', v_fee_policy_count;
  END IF;

  -- Assert that no policy other than the 4 expected names exists
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'conference_fee_categories'
      AND policyname NOT IN (
        'fee_categories_public_select',
        'fee_categories_staff_select',
        'fee_categories_admin_select',
        'fee_categories_staff_manage'
      )
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: unexpected policy detected on conference_fee_categories';
  END IF;

  -- Explicit check: leaky policy is absent
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'conference_fee_categories'
      AND policyname = 'Anyone can read fee categories'
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: leaky policy "Anyone can read fee categories" still exists';
  END IF;

  -- Explicit check: obsolete management policy is absent
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'conference_fee_categories'
      AND policyname = 'Organizer can manage fee categories'
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: obsolete policy "Organizer can manage fee categories" still exists';
  END IF;

  -- Explicit check: no permissive SELECT policy with qual = true survives
  IF EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'conference_fee_categories'
      AND cmd = 'SELECT'
      AND trim(qual) = 'true'
  ) THEN
    RAISE EXCEPTION 'Postcondition failed: a permissive SELECT policy with qual = true still exists on conference_fee_categories';
  END IF;

  -- --------------------------------------------------------------------------
  -- 7. ASSERT PUBLIC SELECT POLICY (fee_categories_public_select)
  -- --------------------------------------------------------------------------
  SELECT qual, with_check, cmd, roles, permissive INTO v_fee_pol
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'conference_fee_categories'
    AND policyname = 'fee_categories_public_select';

  IF v_fee_pol.cmd <> 'SELECT' OR v_fee_pol.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_public_select must be PERMISSIVE FOR SELECT';
  END IF;

  IF NOT ('public' = ANY(v_fee_pol.roles)) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_public_select must apply to public';
  END IF;

  IF v_fee_pol.with_check IS NOT NULL THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_public_select must not have a WITH CHECK clause';
  END IF;

  -- Conservative catalog AST expression token check:
  -- Verifies presence of is_published and approved in deparsed qual expression.
  -- (Note: Full boolean semantic security must be verified via behavioral integration tests).
  IF v_fee_pol.qual NOT ILIKE '%is_published%' OR v_fee_pol.qual NOT ILIKE '%approved%' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_public_select does not reference is_published and approved';
  END IF;

  -- --------------------------------------------------------------------------
  -- 8. ASSERT STAFF SELECT POLICY (fee_categories_staff_select)
  -- --------------------------------------------------------------------------
  SELECT qual, with_check, cmd, roles, permissive INTO v_fee_pol
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'conference_fee_categories'
    AND policyname = 'fee_categories_staff_select';

  IF v_fee_pol.cmd <> 'SELECT' OR v_fee_pol.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_select must be PERMISSIVE FOR SELECT';
  END IF;

  IF NOT ('authenticated' = ANY(v_fee_pol.roles)) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_select must apply to authenticated';
  END IF;

  IF 'anon' = ANY(v_fee_pol.roles) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_select must NOT apply to anon';
  END IF;

  IF v_fee_pol.with_check IS NOT NULL THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_select must not have a WITH CHECK clause';
  END IF;

  -- Conservative catalog AST expression token check:
  -- Verifies presence of organizer_id and co-organizer helper in deparsed qual expression.
  IF v_fee_pol.qual NOT ILIKE '%organizer_id%' OR v_fee_pol.qual NOT ILIKE '%is_conference_co_organizer%' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_select does not reference organizer_id or co-organizer helper';
  END IF;

  -- --------------------------------------------------------------------------
  -- 9. ASSERT ADMIN SELECT POLICY (fee_categories_admin_select)
  -- --------------------------------------------------------------------------
  SELECT qual, with_check, cmd, roles, permissive INTO v_fee_pol
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'conference_fee_categories'
    AND policyname = 'fee_categories_admin_select';

  IF v_fee_pol.cmd <> 'SELECT' OR v_fee_pol.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_admin_select must be PERMISSIVE FOR SELECT';
  END IF;

  IF NOT ('authenticated' = ANY(v_fee_pol.roles)) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_admin_select must apply to authenticated';
  END IF;

  IF 'anon' = ANY(v_fee_pol.roles) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_admin_select must NOT apply to anon';
  END IF;

  IF v_fee_pol.with_check IS NOT NULL THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_admin_select must not have a WITH CHECK clause';
  END IF;

  -- Conservative catalog AST expression token check:
  -- Verifies presence of admin role and profiles reference in deparsed qual expression.
  IF v_fee_pol.qual NOT ILIKE '%admin%' OR v_fee_pol.qual NOT ILIKE '%profiles%' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_admin_select does not reference admin role in profiles';
  END IF;

  -- --------------------------------------------------------------------------
  -- 10. ASSERT STAFF & ADMIN MANAGEMENT POLICY (fee_categories_staff_manage)
  -- --------------------------------------------------------------------------
  SELECT qual, with_check, cmd, roles, permissive INTO v_fee_pol
  FROM pg_policies
  WHERE schemaname = 'public'
    AND tablename = 'conference_fee_categories'
    AND policyname = 'fee_categories_staff_manage';

  IF v_fee_pol.cmd <> 'ALL' OR v_fee_pol.permissive <> 'PERMISSIVE' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_manage must be PERMISSIVE FOR ALL';
  END IF;

  IF NOT ('authenticated' = ANY(v_fee_pol.roles)) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_manage must apply to authenticated';
  END IF;

  IF 'anon' = ANY(v_fee_pol.roles) THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_manage must NOT apply to anon';
  END IF;

  IF v_fee_pol.with_check IS NULL OR trim(v_fee_pol.with_check) = '' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_manage must define an explicit WITH CHECK clause';
  END IF;

  -- Conservative catalog AST expression token check:
  -- Verifies presence of organizer_id, co-organizer helper, and admin in USING clause.
  IF v_fee_pol.qual NOT ILIKE '%organizer_id%'
     OR v_fee_pol.qual NOT ILIKE '%is_conference_co_organizer%'
     OR v_fee_pol.qual NOT ILIKE '%admin%' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_manage USING clause is missing required authorization conditions';
  END IF;

  -- Conservative catalog AST expression token check:
  -- Verifies presence of organizer_id, co-organizer helper, and admin in WITH CHECK clause.
  IF v_fee_pol.with_check NOT ILIKE '%organizer_id%'
     OR v_fee_pol.with_check NOT ILIKE '%is_conference_co_organizer%'
     OR v_fee_pol.with_check NOT ILIKE '%admin%' THEN
    RAISE EXCEPTION 'Postcondition failed: fee_categories_staff_manage WITH CHECK clause is missing required authorization conditions';
  END IF;
END $$;

COMMIT;
