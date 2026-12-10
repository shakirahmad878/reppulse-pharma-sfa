/**
 * RepPulse Leave Policy — Executable PostgreSQL Integration Test Suite
 *
 * Target: Isolated Staging Project ONLY (bogihigosbasyeqtbyau).
 * Usage (only after staging migration 20261211_uniform_leave_policy.sql is approved & applied):
 *   $env:STAGING_DB_URL="postgresql://postgres:<PASSWORD>@db.bogihigosbasyeqtbyau.supabase.co:5432/postgres"
 *   node --test tests/leave_policy_pg_integration.mjs
 *
 * Safety: Refuses to run if STAGING_DB_URL is unset or references production (ibcyqtnpzdttwuhyhlra).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const STAGING_DB_URL = process.env.STAGING_DB_URL || '';
if (STAGING_DB_URL.includes('ibcyqtnpzdttwuhyhlra')) {
  throw new Error('ABORT: Production project ref detected in STAGING_DB_URL.');
}

const SKIP_REASON = STAGING_DB_URL
  ? false
  : 'STAGING_DB_URL not set; live PostgreSQL integration tests require approved staging migration.';

function runPsql(sql) {
  return execFileSync('psql', [STAGING_DB_URL, '-v', 'ON_ERROR_STOP=1', '-tAc', sql], {
    encoding: 'utf8',
  }).trim();
}

function parseJsonMarker(output, marker = '__PG_JSON__:') {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const matched = [...lines].reverse().find((line) => line.startsWith(marker));
  assert.ok(matched, `Expected ${marker} line in psql output, got:\n${output}`);
  return JSON.parse(matched.slice(marker.length));
}

// NOTE: PG-A uses SET LOCAL ROLE service_role and is strictly a privileged database-trigger
// integration test (it does NOT prove authenticated manager RLS/session authorization; see PG-E).
test('PG-A (Privileged service_role trigger test): Approval deduction, projection sync, insufficient-balance rollback, reject/cancel & duplicate guard', { skip: SKIP_REASON }, () => {
  const out = runPsql(`
    BEGIN;

    INSERT INTO public.employees (id, employee_code, name, role, phone, territory, headquarter, is_active)
    VALUES
      ('usr-pg-mr1', 'PG-MR1', 'PG Test MR', 'MEDICAL_REP', '+910000000101', 'Silchar', 'Silchar', true),
      ('usr-pg-mgr1', 'PG-MGR1', 'PG Test Mgr', 'REGIONAL_MANAGER', '+910000000102', 'Silchar', 'Silchar', true);

    INSERT INTO public.leave_applications (
      id, employee_id, employee_code, employee_name,
      leave_category, leave_type_label, start_date, end_date, total_days, reason, status
    ) VALUES
      ('app-pg-a1', 'usr-pg-mr1', 'PG-MR1', 'PG Test MR', 'CL', 'Casual Leave(CL)', '2026-12-15', '2026-12-17', 3, 'PG approval test', 'PENDING'),
      ('app-pg-a2', 'usr-pg-mr1', 'PG-MR1', 'PG Test MR', 'CL', 'Casual Leave(CL)', '2026-12-20', '2026-12-27', 8, 'PG insufficient balance test', 'PENDING'),
      ('app-pg-a3', 'usr-pg-mr1', 'PG-MR1', 'PG Test MR', 'SL', 'Sick Leave(SL)', '2026-12-28', '2026-12-29', 2, 'PG reject test', 'PENDING'),
      ('app-pg-a4', 'usr-pg-mr1', 'PG-MR1', 'PG Test MR', 'EL', 'Earned Leave(EL)', '2027-01-04', '2027-01-05', 2, 'PG cancel test', 'PENDING');

    SET LOCAL ROLE service_role;

    -- 1. Approve app-pg-a1 (3 CL days) -> CL available becomes 7
    UPDATE public.leave_applications
       SET status = 'APPROVED', reviewed_by_employee_id = 'usr-pg-mgr1'
     WHERE id = 'app-pg-a1';

    -- 2. Insufficient balance rollback: 8 CL days > 7 available must fail & roll back
    DO $$
    DECLARE v_err TEXT;
    BEGIN
      BEGIN
        UPDATE public.leave_applications
           SET status = 'APPROVED', reviewed_by_employee_id = 'usr-pg-mgr1'
         WHERE id = 'app-pg-a2';
        RAISE EXCEPTION 'PG-A failed: insufficient balance approval did not fail';
      EXCEPTION WHEN OTHERS THEN
        v_err := SQLERRM;
      END;
      IF v_err NOT LIKE '%Insufficient CL leave balance%' THEN
        RAISE EXCEPTION 'PG-A failed: unexpected insufficient-balance error: %', v_err;
      END IF;
    END;
    $$;

    -- 3. Reject app-pg-a3 (SL) -> no deduction
    UPDATE public.leave_applications
       SET status = 'REJECTED', reviewed_by_employee_id = 'usr-pg-mgr1'
     WHERE id = 'app-pg-a3';

    -- 4. Cancel app-pg-a4 (EL) -> no deduction
    UPDATE public.leave_applications
       SET status = 'CANCELLED'
     WHERE id = 'app-pg-a4';

    -- 5. Duplicate/terminal-state approval guard on app-pg-a1
    DO $$
    DECLARE v_err TEXT;
    BEGIN
      BEGIN
        UPDATE public.leave_applications
           SET status = 'APPROVED', reviewed_by_employee_id = 'usr-pg-mgr1'
         WHERE id = 'app-pg-a1';
        RAISE EXCEPTION 'PG-A failed: duplicate approval was not blocked';
      EXCEPTION WHEN OTHERS THEN
        v_err := SQLERRM;
      END;
      IF v_err NOT LIKE '%already in status APPROVED%' THEN
        RAISE EXCEPTION 'PG-A failed: unexpected duplicate-approval error: %', v_err;
      END IF;
    END;
    $$;

    RESET ROLE;

    SELECT '__PG_JSON__:' || json_build_object(
      'lyb_cl_avail', (SELECT casual_leave_available FROM public.leave_year_balances WHERE employee_id = 'usr-pg-mr1' AND leave_year = public.fn_current_leave_year()),
      'lb_cl_avail', (SELECT casual_leave_available FROM public.leave_balances WHERE employee_code = 'PG-MR1'),
      'lyb_sl_avail', (SELECT sick_leave_available FROM public.leave_year_balances WHERE employee_id = 'usr-pg-mr1' AND leave_year = public.fn_current_leave_year()),
      'lyb_el_avail', (SELECT earned_leave_available FROM public.leave_year_balances WHERE employee_id = 'usr-pg-mr1' AND leave_year = public.fn_current_leave_year()),
      'a2_status', (SELECT status FROM public.leave_applications WHERE id = 'app-pg-a2'),
      'a3_status', (SELECT status FROM public.leave_applications WHERE id = 'app-pg-a3'),
      'a4_status', (SELECT status FROM public.leave_applications WHERE id = 'app-pg-a4'),
      'a1_ledger_cnt', (SELECT COUNT(*) FROM public.leave_balance_ledger WHERE reference_application_id = 'app-pg-a1' AND transaction_type = 'APPROVAL_DEDUCTION' AND quantity = -3),
      'total_deduction_cnt', (SELECT COUNT(*) FROM public.leave_balance_ledger WHERE employee_id = 'usr-pg-mr1' AND transaction_type = 'APPROVAL_DEDUCTION')
    )::text;

    ROLLBACK;
  `);

  const parsed = parseJsonMarker(out);
  assert.equal(parsed.lyb_cl_avail, 7);
  assert.equal(parsed.lb_cl_avail, 7);
  assert.equal(parsed.lyb_sl_avail, 10);
  assert.equal(parsed.lyb_el_avail, 15);
  assert.equal(parsed.a2_status, 'PENDING');
  assert.equal(parsed.a3_status, 'REJECTED');
  assert.equal(parsed.a4_status, 'CANCELLED');
  assert.equal(parsed.a1_ledger_cnt, 1);
  assert.equal(parsed.total_deduction_cnt, 1);
});

test('PG-B: Financial-year recovery, PG-B1 historical recovery & PG-B2 closed current-FY rollback', { skip: SKIP_REASON }, () => {
  runPsql(`
    BEGIN;

    -- ------------------------------------------------------------
    -- Fixture setup: create employees without automatic provisioning
    -- ------------------------------------------------------------

    ALTER TABLE public.employees
      DISABLE TRIGGER trg_employees_provision_leave_balance;

    INSERT INTO public.employees
      (id, employee_code, name, role, phone, territory, headquarter, auth_user_id, is_active)
    VALUES
      ('usr-pg-admin', 'PG-ADM1', 'PG Integration Admin', 'SUPER_ADMIN', '+910000000201', 'Silchar', 'Silchar', '00000000-0000-0000-0000-000000000001'::uuid, true),
      ('usr-pg-rec-ok', 'PG-RECOK', 'PG Recovery Success', 'MEDICAL_REP', '+910000000202', 'Silchar', 'Silchar', NULL, true),
      ('usr-pg-rec-closed', 'PG-RECCL', 'PG Recovery Closed', 'MEDICAL_REP', '+910000000203', 'Silchar', 'Silchar', NULL, true);

    ALTER TABLE public.employees
      ENABLE TRIGGER trg_employees_provision_leave_balance;

    -- These assertions are essential:
    -- The employees must be active, but must not have been automatically
    -- provisioned with either an authoritative or projection balance.

    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1
          FROM public.leave_year_balances
         WHERE employee_id IN ('usr-pg-admin', 'usr-pg-rec-ok', 'usr-pg-rec-closed')
      ) THEN
        RAISE EXCEPTION 'Invalid PG-B fixture: unexpected automatic leave_year_balances provisioning.';
      END IF;

      IF EXISTS (
        SELECT 1
          FROM public.leave_balances
         WHERE UPPER(employee_code) IN ('PG-ADM1', 'PG-RECOK', 'PG-RECCL')
      ) THEN
        RAISE EXCEPTION 'Invalid PG-B fixture: unexpected automatic leave_balances projection.';
      END IF;
    END;
    $$;

    -- ------------------------------------------------------------
    -- Authenticate as the synthetic SUPER_ADMIN
    -- ------------------------------------------------------------

    SET LOCAL ROLE authenticated;

    SELECT set_config(
      'request.jwt.claims',
      json_build_object(
        'role', 'authenticated',
        'sub', '00000000-0000-0000-0000-000000000001'
      )::text,
      true
    );

    -- Verify the real helper resolves the expected administrator via auth.uid() -> employees.auth_user_id.
    DO $$
    BEGIN
      IF public.fn_current_employee_id() IS DISTINCT FROM 'usr-pg-admin' THEN
        RAISE EXCEPTION
          'PG-B fixture authentication mismatch. fn_current_employee_id() returned %, expected usr-pg-admin. Inspect the deployed helper claim mapping.',
          public.fn_current_employee_id();
      END IF;
    END;
    $$;

    -- ------------------------------------------------------------
    -- PG-B1: successful historical recovery
    -- ------------------------------------------------------------

    SELECT public.fn_backfill_verified_fy_balance(
      'PG-RECOK',
      (public.fn_current_leave_year() - 1)::text,
      2,
      3,
      1,
      'PG-B1 synthetic integration test: verified historical usage'
    );

    DO $$
    DECLARE
      v_current_fy INTEGER := public.fn_current_leave_year();
      v_historical_fy INTEGER := public.fn_current_leave_year() - 1;
    BEGIN
      -- Historical row must exist and preserve verified usage.
      IF NOT EXISTS (
        SELECT 1
          FROM public.leave_year_balances
         WHERE employee_id = 'usr-pg-rec-ok'
           AND leave_year = v_historical_fy
           AND casual_leave_used = 2
           AND earned_leave_used = 3
           AND sick_leave_used = 1
           AND is_closed = true
      ) THEN
        RAISE EXCEPTION 'PG-B1 failed: historical balance missing, incorrect, or not closed.';
      END IF;

      -- Current FY must have been created through the rollover path (15 + 7 EL CF = 22).
      IF NOT EXISTS (
        SELECT 1
          FROM public.leave_year_balances
         WHERE employee_id = 'usr-pg-rec-ok'
           AND leave_year = v_current_fy
           AND is_closed = false
           AND casual_leave_available = 10
           AND sick_leave_available = 10
           AND earned_leave_carry_forward = 7
           AND earned_leave_available = 22
      ) THEN
        RAISE EXCEPTION 'PG-B1 failed: active current-FY balance was not correctly created.';
      END IF;

      -- The active projection must agree with the authoritative balance.
      IF NOT EXISTS (
        SELECT 1
          FROM public.leave_year_balances lyb
          JOIN public.leave_balances lb
            ON UPPER(lb.employee_code) = UPPER(lyb.employee_code)
         WHERE lyb.employee_id = 'usr-pg-rec-ok'
           AND lyb.leave_year = v_current_fy
           AND lb.casual_leave_available = lyb.casual_leave_available
           AND lb.earned_leave_available = lyb.earned_leave_available
           AND lb.earned_leave_total =
               lyb.earned_leave_annual_credit + lyb.earned_leave_carry_forward
           AND lb.sick_leave_available = lyb.sick_leave_available
      ) THEN
        RAISE EXCEPTION 'PG-B1 failed: active projection does not match authoritative balance.';
      END IF;

      -- Opening credits, historical usage, and year-end expiry in historical FY must all be auditable.
      IF (
        SELECT COUNT(*)
          FROM public.leave_balance_ledger
         WHERE employee_id = 'usr-pg-rec-ok'
           AND leave_year = v_historical_fy
           AND transaction_type IN ('OPENING_CREDIT', 'HISTORICAL_USAGE_ADJUSTMENT')
      ) <> 6 THEN
        RAISE EXCEPTION 'PG-B1 failed: expected three opening credits and three historical usage entries.';
      END IF;

      IF (
        SELECT COUNT(*)
          FROM public.leave_balance_ledger
         WHERE employee_id = 'usr-pg-rec-ok'
           AND leave_year = v_historical_fy
           AND transaction_type = 'YEAR_END_EXPIRY'
      ) <> 3 THEN
        RAISE EXCEPTION 'PG-B1 failed: expected three YEAR_END_EXPIRY entries in historical FY.';
      END IF;

      -- Current FY must have CARRY_FORWARD (EL +7) and 3 OPENING_CREDIT entries.
      IF (
        SELECT COUNT(*)
          FROM public.leave_balance_ledger
         WHERE employee_id = 'usr-pg-rec-ok'
           AND leave_year = v_current_fy
           AND transaction_type IN ('CARRY_FORWARD', 'OPENING_CREDIT')
      ) <> 4 THEN
        RAISE EXCEPTION 'PG-B1 failed: expected CARRY_FORWARD + 3 OPENING_CREDIT entries in current FY.';
      END IF;
    END;
    $$;

    -- ------------------------------------------------------------
    -- PG-B2: closed current-FY balance must reject recovery
    -- ------------------------------------------------------------

    -- Switch back to privileged owner role to seed the closed current-FY fixture
    RESET ROLE;

    -- Create an existing closed current-FY row for the second employee.
    -- Deliberately do not create a leave_balances projection.
    DO $$
    DECLARE
      v_current_fy INTEGER := public.fn_current_leave_year();
      v_start DATE;
      v_end DATE;
    BEGIN
      SELECT fy_start, fy_end
        INTO STRICT v_start, v_end
        FROM public.fn_leave_year_bounds(v_current_fy);

      INSERT INTO public.leave_year_balances (
        employee_id, employee_code, leave_year, fy_start, fy_end,
        casual_leave_total, casual_leave_used, casual_leave_available,
        earned_leave_annual_credit, earned_leave_carry_forward,
        earned_leave_used, earned_leave_available,
        sick_leave_total, sick_leave_used, sick_leave_available,
        is_closed, closed_at
      )
      VALUES (
        'usr-pg-rec-closed', 'PG-RECCL', v_current_fy, v_start, v_end,
        10, 0, 10,
        15, 0, 0, 15,
        10, 0, 10,
        true, now()
      );
    END;
    $$;

    SET LOCAL ROLE authenticated;

    SELECT set_config(
      'request.jwt.claims',
      json_build_object(
        'role', 'authenticated',
        'sub', '00000000-0000-0000-0000-000000000001'
      )::text,
      true
    );

    -- Confirm that the closed-current-FY fixture is valid and has no projection.
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
          FROM public.leave_year_balances
         WHERE employee_id = 'usr-pg-rec-closed'
           AND leave_year = public.fn_current_leave_year()
           AND is_closed = true
      ) THEN
        RAISE EXCEPTION 'PG-B2 fixture setup failed: closed current-FY row missing.';
      END IF;

      IF EXISTS (
        SELECT 1
          FROM public.leave_balances
         WHERE UPPER(employee_code) = 'PG-RECCL'
      ) THEN
        RAISE EXCEPTION 'PG-B2 fixture setup failed: projection unexpectedly exists.';
      END IF;
    END;
    $$;

    -- Catch the expected error in a PL/pgSQL subtransaction.
    -- All writes performed inside the failed backfill call must roll back.
    DO $$
    DECLARE
      v_error TEXT;
      v_expected_fy INTEGER := public.fn_current_leave_year() - 1;
    BEGIN
      BEGIN
        PERFORM public.fn_backfill_verified_fy_balance(
          'PG-RECCL',
          v_expected_fy::text,
          1,
          2,
          0,
          'PG-B2 synthetic integration test: closed current-FY rejection'
        );

        RAISE EXCEPTION 'PG-B2 failed: expected backfill rejection did not occur.';
      EXCEPTION
        WHEN OTHERS THEN
          v_error := SQLERRM;
      END;

      IF v_error NOT LIKE '%Recovery failed:%open active FY%' THEN
        RAISE EXCEPTION
          'PG-B2 failed: unexpected error. Expected closed-current-FY recovery rejection; received: %',
          v_error;
      END IF;
    END;
    $$;

    -- ------------------------------------------------------------
    -- PG-B2 rollback assertions
    -- ------------------------------------------------------------

    DO $$
    DECLARE
      v_current_fy INTEGER := public.fn_current_leave_year();
      v_historical_fy INTEGER := public.fn_current_leave_year() - 1;
    BEGIN
      IF EXISTS (
        SELECT 1
          FROM public.leave_year_balances
         WHERE employee_id = 'usr-pg-rec-closed'
           AND leave_year = v_historical_fy
      ) THEN
        RAISE EXCEPTION 'PG-B2 failed: historical balance insert was not rolled back.';
      END IF;

      IF EXISTS (
        SELECT 1
          FROM public.leave_balance_ledger
         WHERE employee_id = 'usr-pg-rec-closed'
           AND leave_year = v_historical_fy
      ) THEN
        RAISE EXCEPTION 'PG-B2 failed: historical ledger entries were not rolled back.';
      END IF;

      IF NOT EXISTS (
        SELECT 1
          FROM public.leave_year_balances
         WHERE employee_id = 'usr-pg-rec-closed'
           AND leave_year = v_current_fy
           AND is_closed = true
      ) THEN
        RAISE EXCEPTION 'PG-B2 failed: original closed current-FY row was changed.';
      END IF;

      IF EXISTS (
        SELECT 1
          FROM public.leave_balances
         WHERE UPPER(employee_code) = 'PG-RECCL'
      ) THEN
        RAISE EXCEPTION 'PG-B2 failed: projection was unexpectedly created.';
      END IF;
    END;
    $$;

    RESET ROLE;

    ROLLBACK;
  `);
});

test('PG-C: Company rollover genuine per-employee error isolation & partial-failure reporting', { skip: SKIP_REASON }, () => {
  const out = runPsql(`
    BEGIN;

    ALTER TABLE public.employees
      DISABLE TRIGGER trg_employees_provision_leave_balance;

    INSERT INTO public.employees (id, employee_code, name, role, phone, territory, headquarter, is_active)
    VALUES
      ('usr-pg-ok', 'PG-OK1', 'PG Roll OK', 'MEDICAL_REP', '+910000000301', 'Silchar', 'Silchar', true),
      ('usr-pg-err', 'PG-ERR1', 'PG Roll Error', 'MEDICAL_REP', '+910000000302', 'Silchar', 'Silchar', true);

    ALTER TABLE public.employees
      ENABLE TRIGGER trg_employees_provision_leave_balance;

    -- Seed FY 2025 closing balances for both employees
    INSERT INTO public.leave_year_balances (
      employee_id, employee_code, leave_year, fy_start, fy_end,
      casual_leave_total, casual_leave_used, casual_leave_available,
      earned_leave_annual_credit, earned_leave_carry_forward, earned_leave_used, earned_leave_available,
      sick_leave_total, sick_leave_used, sick_leave_available
    ) VALUES
      ('usr-pg-ok', 'PG-OK1', 2025, '2025-04-01', '2026-03-31', 10, 4, 6, 15, 0, 5, 10, 10, 6, 4),
      ('usr-pg-err', 'PG-ERR1', 2025, '2025-04-01', '2026-03-31', 10, 0, 10, 15, 0, 0, 15, 10, 0, 10);

    -- Create a conflicting leave_balances primary key ('lb-pg-err1') under a different employee_code
    -- so fn_sync_active_leave_balance_projection('PG-ERR1', 2026) fails with 23505 (unique_violation),
    -- proving per-employee isolation: PG-OK1 must still succeed while PG-ERR1 rolls back and reports in errors.
    INSERT INTO public.leave_balances (
      id, employee_code,
      casual_leave_available, casual_leave_total,
      earned_leave_available, earned_leave_total,
      sick_leave_available, sick_leave_total
    ) VALUES (
      'lb-pg-err1', 'PG-CONFLICT-ONLY',
      10, 10, 15, 15, 10, 10
    );

    SET LOCAL ROLE service_role;
    CREATE TEMP TABLE pg_c_tmp ON COMMIT DROP AS
    SELECT public.fn_rollover_financial_year(2025) AS rollover;

    SELECT '__PG_JSON__:' || json_build_object(
      'rollover', (SELECT rollover FROM pg_c_tmp),
      'ok_2025_closed', (SELECT is_closed FROM public.leave_year_balances WHERE employee_id = 'usr-pg-ok' AND leave_year = 2025),
      'ok_2026_exists', EXISTS(SELECT 1 FROM public.leave_year_balances WHERE employee_id = 'usr-pg-ok' AND leave_year = 2026),
      'err_2025_closed', (SELECT is_closed FROM public.leave_year_balances WHERE employee_id = 'usr-pg-err' AND leave_year = 2025),
      'err_2026_exists', EXISTS(SELECT 1 FROM public.leave_year_balances WHERE employee_id = 'usr-pg-err' AND leave_year = 2026)
    )::text;
    RESET ROLE;

    ROLLBACK;
  `);

  const parsed = parseJsonMarker(out);
  const res = parsed.rollover;
  assert.equal(res.closing_fy, 2025);
  assert.equal(res.opening_fy, 2026);
  assert.equal(parsed.ok_2025_closed, true);
  assert.equal(parsed.ok_2026_exists, true);
  assert.equal(parsed.err_2025_closed, false);
  assert.equal(parsed.err_2026_exists, false);
  const errEntry = res.errors.find((e) => e.employee_id === 'usr-pg-err');
  assert.ok(errEntry, 'Expected usr-pg-err to be recorded in rollover.errors');
  assert.equal(errEntry.sqlstate, '23505');
});

test('PG-D: Privilege inspection & negative non-SUPER_ADMIN authorization enforcement', { skip: SKIP_REASON }, () => {
  const out = runPsql(`
    BEGIN;

    ALTER TABLE public.employees
      DISABLE TRIGGER trg_employees_provision_leave_balance;

    INSERT INTO public.employees (id, employee_code, name, role, phone, territory, headquarter, auth_user_id, is_active)
    VALUES (
      'usr-pg-nonadmin', 'PG-NONADM', 'PG Non Admin', 'REGIONAL_MANAGER',
      '+910000000401', 'Silchar', 'Silchar',
      '00000000-0000-0000-0000-000000000002'::uuid, true
    );

    ALTER TABLE public.employees
      ENABLE TRIGGER trg_employees_provision_leave_balance;

    SET LOCAL ROLE authenticated;

    SELECT set_config(
      'request.jwt.claims',
      json_build_object(
        'role', 'authenticated',
        'sub', '00000000-0000-0000-0000-000000000002'
      )::text,
      true
    );

    DO $$
    DECLARE
      v_err TEXT;
      v_hist_fy TEXT := (public.fn_current_leave_year() - 1)::text;
    BEGIN
      IF public.fn_current_employee_id() IS DISTINCT FROM 'usr-pg-nonadmin' THEN
        RAISE EXCEPTION 'PG-D auth mismatch: expected usr-pg-nonadmin, got %', public.fn_current_employee_id();
      END IF;

      BEGIN
        PERFORM public.fn_backfill_verified_fy_balance(
          'PG-NONADM',
          v_hist_fy,
          0,
          0,
          0,
          'PG-D negative authorization test'
        );
        RAISE EXCEPTION 'PG-D failed: non-SUPER_ADMIN backfill was not rejected.';
      EXCEPTION WHEN OTHERS THEN
        v_err := SQLERRM;
      END;

      IF v_err NOT LIKE '%not an active SUPER_ADMIN administrator%' THEN
        RAISE EXCEPTION 'PG-D failed: expected non-SUPER_ADMIN rejection, got: %', v_err;
      END IF;
    END;
    $$;

    RESET ROLE;

    SELECT '__PG_JSON__:' || json_build_object(
      'sr_backfill', has_function_privilege('service_role', 'public.fn_backfill_verified_fy_balance(text,text,integer,integer,integer,text)', 'EXECUTE'),
      'auth_backfill', has_function_privilege('authenticated', 'public.fn_backfill_verified_fy_balance(text,text,integer,integer,integer,text)', 'EXECUTE'),
      'anon_backfill', has_function_privilege('anon', 'public.fn_backfill_verified_fy_balance(text,text,integer,integer,integer,text)', 'EXECUTE'),
      'auth_rollover', has_function_privilege('authenticated', 'public.fn_rollover_financial_year(integer)', 'EXECUTE'),
      'sr_rollover', has_function_privilege('service_role', 'public.fn_rollover_financial_year(integer)', 'EXECUTE'),
      'lyb_cnt', (SELECT COUNT(*) FROM public.leave_year_balances WHERE employee_id = 'usr-pg-nonadmin'),
      'lbl_cnt', (SELECT COUNT(*) FROM public.leave_balance_ledger WHERE employee_id = 'usr-pg-nonadmin'),
      'lb_cnt', (SELECT COUNT(*) FROM public.leave_balances WHERE UPPER(employee_code) = 'PG-NONADM')
    )::text;

    ROLLBACK;
  `);
  const res = parseJsonMarker(out);
  assert.equal(res.sr_backfill, false);
  assert.equal(res.auth_backfill, true);
  assert.equal(res.anon_backfill, false);
  assert.equal(res.auth_rollover, false);
  assert.equal(res.sr_rollover, true);
  assert.equal(res.lyb_cnt, 0);
  assert.equal(res.lbl_cnt, 0);
  assert.equal(res.lb_cnt, 0);
});

test('PG-E (Authenticated manager RLS & update guard): Manager review approval, impersonation rejection & atomic deduction', { skip: SKIP_REASON }, () => {
  const out = runPsql(`
    BEGIN;

    INSERT INTO public.employees (id, employee_code, name, role, phone, territory, headquarter, auth_user_id, is_active)
    VALUES
      ('usr-pg-mr2', 'PG-MR2', 'PG Auth MR', 'MEDICAL_REP', '+910000000501', 'Silchar', 'Silchar', NULL, true),
      ('usr-pg-mgr2', 'PG-MGR2', 'PG Auth Mgr', 'REGIONAL_MANAGER', '+910000000502', 'Silchar', 'Silchar', '00000000-0000-0000-0000-000000000003'::uuid, true);

    DO $$
    DECLARE v_fy_start DATE;
    BEGIN
      SELECT fy_start INTO STRICT v_fy_start
        FROM public.fn_leave_year_bounds(public.fn_current_leave_year());

      INSERT INTO public.leave_applications (
        id, employee_id, employee_code, employee_name,
        leave_category, leave_type_label, start_date, end_date, total_days, reason, status
      ) VALUES (
        'app-pg-e1', 'usr-pg-mr2', 'PG-MR2', 'PG Auth MR',
        'CL', 'Casual Leave(CL)', v_fy_start + 10, v_fy_start + 11, 2, 'PG-E auth manager review test', 'PENDING'
      );
    END;
    $$;

    SET LOCAL ROLE authenticated;

    SELECT set_config(
      'request.jwt.claims',
      json_build_object(
        'role', 'authenticated',
        'sub', '00000000-0000-0000-0000-000000000003'
      )::text,
      true
    );

    DO $$
    DECLARE v_err TEXT;
    BEGIN
      IF public.fn_current_employee_id() IS DISTINCT FROM 'usr-pg-mgr2' THEN
        RAISE EXCEPTION 'PG-E auth mismatch: expected usr-pg-mgr2, got %', public.fn_current_employee_id();
      END IF;

      -- Impersonation attempt must fail
      BEGIN
        UPDATE public.leave_applications
           SET status = 'APPROVED', reviewed_by_employee_id = 'usr-pg-mr2'
         WHERE id = 'app-pg-e1';
        RAISE EXCEPTION 'PG-E failed: reviewer impersonation was not blocked.';
      EXCEPTION WHEN OTHERS THEN
        v_err := SQLERRM;
      END;

      IF v_err NOT LIKE '%Reviewer impersonation is not permitted%' THEN
        RAISE EXCEPTION 'PG-E failed: unexpected impersonation error: %', v_err;
      END IF;
    END;
    $$;

    -- Legitimate authenticated manager approval via RLS & update guard
    UPDATE public.leave_applications
       SET status = 'APPROVED'
     WHERE id = 'app-pg-e1';

    RESET ROLE;

    SELECT '__PG_JSON__:' || json_build_object(
      'status', (SELECT status FROM public.leave_applications WHERE id = 'app-pg-e1'),
      'reviewer_id', (SELECT reviewed_by_employee_id FROM public.leave_applications WHERE id = 'app-pg-e1'),
      'reviewer_name', (SELECT reviewed_by_name FROM public.leave_applications WHERE id = 'app-pg-e1'),
      'lyb_cl_avail', (SELECT casual_leave_available FROM public.leave_year_balances WHERE employee_id = 'usr-pg-mr2' AND leave_year = public.fn_current_leave_year()),
      'lb_cl_avail', (SELECT casual_leave_available FROM public.leave_balances WHERE employee_code = 'PG-MR2'),
      'ledger_cnt', (SELECT COUNT(*) FROM public.leave_balance_ledger WHERE reference_application_id = 'app-pg-e1' AND transaction_type = 'APPROVAL_DEDUCTION' AND quantity = -2)
    )::text;

    ROLLBACK;
  `);

  const res = parseJsonMarker(out);
  assert.equal(res.status, 'APPROVED');
  assert.equal(res.reviewer_id, 'usr-pg-mgr2');
  assert.equal(res.reviewer_name, 'PG Auth Mgr');
  assert.equal(res.lyb_cl_avail, 8);
  assert.equal(res.lb_cl_avail, 8);
  assert.equal(res.ledger_cnt, 1);
});
