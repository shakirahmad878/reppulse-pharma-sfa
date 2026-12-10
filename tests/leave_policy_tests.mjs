import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  calculateLeaveDays,
  formatFinancialYearLabel,
  getCurrentLeaveYearIST,
  getLeaveYearForDate,
  hasOverlappingActiveLeave,
  isClosedFinancialYearApplication,
  mapLeaveCategoryCode,
  validateLeaveApplication,
} from '../mobile/src/utils/leaveValidationUtils.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const MIGRATION_20261211 = fs.readFileSync(
  path.join(ROOT, 'supabase', 'migrations', '20261211_uniform_leave_policy.sql'),
  'utf8'
);
const MIGRATION_20261210 = fs.readFileSync(
  path.join(ROOT, 'supabase', 'migrations', '20261210_leave_applications.sql'),
  'utf8'
);
const SUPABASE_DB_SERVICE = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'services', 'supabase', 'supabaseDbService.ts'),
  'utf8'
);
const AUX_SCREENS = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'screens', 'auxiliary', 'AuxScreens.tsx'),
  'utf8'
);

test('1. Financial-year boundary calculation (April 1 to March 31)', () => {
  assert.equal(getLeaveYearForDate('2026-03-31'), 2025);
  assert.equal(getLeaveYearForDate('2026-04-01'), 2026);
  assert.equal(getLeaveYearForDate('2026-12-10'), 2026);
  assert.equal(getLeaveYearForDate('2027-03-31'), 2026);
  assert.equal(getLeaveYearForDate('2027-04-01'), 2027);
  assert.equal(formatFinancialYearLabel(2026), '2026-2027');

  // IST boundary: 2027-03-31 18:29:59 UTC == 2027-03-31 23:59:59 IST (FY 2026)
  assert.equal(getCurrentLeaveYearIST(new Date('2027-03-31T18:29:59Z')), 2026);
  // IST boundary: 2027-03-31 18:30:00 UTC == 2027-04-01 00:00:00 IST (FY 2027)
  assert.equal(getCurrentLeaveYearIST(new Date('2027-03-31T18:30:00Z')), 2027);
});

test('2. Inclusive calendar day calculation & category mapping', () => {
  assert.equal(calculateLeaveDays('2026-12-10', '2026-12-10'), 1);
  assert.equal(calculateLeaveDays('2026-12-10', '2026-12-12'), 3);
  assert.equal(calculateLeaveDays('2026-12-12', '2026-12-10'), 0);
  assert.equal(mapLeaveCategoryCode('Casual Leave(CL)'), 'CL');
  assert.equal(mapLeaveCategoryCode('Earn Leave(EL)'), 'EL');
  assert.equal(mapLeaveCategoryCode('Sick Leave(SL)'), 'SL');
});

test('3. Cross-FY and future-FY validation rules', () => {
  const dec2026 = new Date('2026-12-10T07:00:00Z');

  // Valid within FY 2026-2027
  const ok = validateLeaveApplication({
    startDate: '2026-12-15',
    endDate: '2026-12-17',
    reason: 'Family function',
    now: dec2026,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.totalDays, 3);

  // Cross-FY (March 30 -> April 2) rejected
  const crossFy = validateLeaveApplication({
    startDate: '2027-03-30',
    endDate: '2027-04-02',
    reason: 'Travel',
    now: dec2026,
  });
  assert.equal(crossFy.valid, false);
  assert.match(crossFy.endDateError || '', /cannot cross financial years/i);

  // Future-FY before April 1 rejected
  const futureFy = validateLeaveApplication({
    startDate: '2027-04-05',
    endDate: '2027-04-06',
    reason: 'Planned leave',
    now: dec2026,
  });
  assert.equal(futureFy.valid, false);
  assert.match(futureFy.startDateError || '', /future financial year 2027-2028/i);

  // Whitespace-only reason rejected
  const emptyReason = validateLeaveApplication({
    startDate: '2026-12-15',
    endDate: '2026-12-15',
    reason: '   ',
    now: dec2026,
  });
  assert.equal(emptyReason.valid, false);
  assert.ok(emptyReason.reasonError);
});

test('4. Closed-FY detection & overlapping active leave detection', () => {
  const apr2027 = new Date('2027-04-02T06:00:00Z');
  assert.equal(isClosedFinancialYearApplication('2027-03-28', apr2027), true);
  assert.equal(isClosedFinancialYearApplication('2027-04-02', apr2027), false);

  assert.equal(
    hasOverlappingActiveLeave(
      [{ start_date: '2026-12-10', end_date: '2026-12-12', status: 'PENDING' }],
      '2026-12-12',
      '2026-12-14'
    ),
    true
  );
  assert.equal(
    hasOverlappingActiveLeave(
      [{ start_date: '2026-12-10', end_date: '2026-12-12', status: 'REJECTED' }],
      '2026-12-11',
      '2026-12-11'
    ),
    false
  );
});

test('5. SQL migration static schema, signature & privilege verification', () => {
  // Verify Phase 3A & 3B required columns exist
  for (const col of [
    'casual_leave_total',
    'casual_leave_used',
    'casual_leave_available',
    'earned_leave_annual_credit',
    'earned_leave_carry_forward',
    'earned_leave_used',
    'earned_leave_available',
    'sick_leave_total',
    'sick_leave_used',
    'sick_leave_available',
  ]) {
    assert.match(MIGRATION_20261211, new RegExp(`\\b${col}\\b`), `Missing leave_year_balances column: ${col}`);
  }

  for (const col of [
    'category',
    'transaction_type',
    'quantity',
    'balance_after',
    'source',
    'reference_application_id',
    'idempotency_key',
    'actor_employee_id',
    'notes',
  ]) {
    assert.match(MIGRATION_20261211, new RegExp(`\\b${col}\\b`), `Missing leave_balance_ledger column: ${col}`);
  }

  // Verify Phase 5 exact privilege grants/revokes
  assert.match(
    MIGRATION_20261211,
    /REVOKE ALL ON FUNCTION public\.fn_backfill_verified_fy_balance\(TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT\) FROM PUBLIC, anon, service_role;\s*GRANT EXECUTE ON FUNCTION public\.fn_backfill_verified_fy_balance\(TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT\) TO authenticated;/
  );
  assert.match(
    MIGRATION_20261211,
    /REVOKE ALL ON FUNCTION public\.fn_rollover_financial_year\(INTEGER\) FROM PUBLIC, anon, authenticated;\s*GRANT EXECUTE ON FUNCTION public\.fn_rollover_financial_year\(INTEGER\) TO service_role;/
  );
  assert.match(
    MIGRATION_20261211,
    /REVOKE ALL ON FUNCTION public\.fn_rollover_employee_financial_year\(TEXT, INTEGER\) FROM PUBLIC, anon, authenticated;\s*GRANT EXECUTE ON FUNCTION public\.fn_rollover_employee_financial_year\(TEXT, INTEGER\) TO service_role;/
  );

  // Verify zero permissive USING (true) RLS policies on leave tables
  assert.doesNotMatch(MIGRATION_20261211, /USING\s*\(\s*true\s*\)/i);
  assert.doesNotMatch(MIGRATION_20261210, /USING\s*\(\s*true\s*\)/i);

  // Verify every SECURITY DEFINER function has SET search_path = pg_catalog, public
  const secDefMatches = [...MIGRATION_20261211.matchAll(/SECURITY DEFINER[\s\S]{0,120}?AS \$\$/g)];
  assert.ok(secDefMatches.length >= 6);
  for (const m of secDefMatches) {
    assert.match(m[0], /SET search_path = pg_catalog, public/);
  }
});

test('6. Approval trigger, past-FY guards, employee-scoped recovery & rollover error reporting', () => {
  // 1. Approval trigger reconciled cleanly with stable name and AFTER UPDATE OF status + PENDING -> APPROVED condition
  assert.match(
    MIGRATION_20261211,
    /DROP TRIGGER IF EXISTS trg_leave_applications_balance_sync ON public\.leave_applications;\s*CREATE TRIGGER trg_leave_applications_balance_sync\s*AFTER UPDATE OF status ON public\.leave_applications\s*FOR EACH ROW\s*WHEN \(OLD\.status = 'PENDING' AND NEW\.status = 'APPROVED'\)\s*EXECUTE FUNCTION public\.fn_sync_leave_balance_on_review\(\);/
  );

  // 2. Past-FY rejection in both fn_guard_leave_application_policy and fn_sync_leave_balance_on_review
  assert.match(MIGRATION_20261211, /IF v_start_fy < v_current_fy THEN[\s\S]*?past financial year/);
  assert.match(MIGRATION_20261211, /IF v_fy < v_current_fy THEN[\s\S]*?Cannot approve leave application for past financial year/);

  // 3. Employee-specific recovery queries in fn_backfill_verified_fy_balance must filter by employee_id = v_emp.id
  const backfillBody = MIGRATION_20261211.slice(
    MIGRATION_20261211.indexOf('CREATE OR REPLACE FUNCTION public.fn_backfill_verified_fy_balance'),
    MIGRATION_20261211.indexOf('-- 9. Least-Privilege Grants')
  );
  assert.match(backfillBody, /WHERE lyb\.employee_id = v_emp\.id\s+AND lyb\.leave_year = v_fy\s+AND lyb\.is_closed = true/);
  assert.match(backfillBody, /WHERE lyb\.employee_id = v_emp\.id\s+AND lyb\.leave_year = v_current_fy\s+AND lyb\.is_closed = false/);
  assert.match(backfillBody, /v_roll_status IN \('MISSING_CLOSING_ROW', 'SKIPPED_INACTIVE'\)/);
  assert.match(backfillBody, /v_roll_status = 'SKIPPED_ALREADY_OPEN'/);
  assert.doesNotMatch(backfillBody, /v_next_fy_exists/);

  // 4. Company-wide rollover has per-employee EXCEPTION sub-block populating v_errors
  const rolloverBody = MIGRATION_20261211.slice(
    MIGRATION_20261211.indexOf('CREATE OR REPLACE FUNCTION public.fn_rollover_financial_year('),
    MIGRATION_20261211.indexOf('-- 7. Leave Application Policy Guard')
  );
  assert.match(rolloverBody, /EXCEPTION WHEN OTHERS THEN/);
  assert.match(rolloverBody, /v_errors := v_errors \|\| jsonb_build_array/);
});

test('7. Mobile integration checks (no client writes to leave_balances, closed-FY UI, cancel action, approval refresh)', () => {
  // No direct POST/PATCH/DELETE to leave_balances or leave_year_balances or leave_balance_ledger in mobile
  assert.doesNotMatch(SUPABASE_DB_SERVICE, /\/rest\/v1\/leave_balances[^?]*['"`]\s*,\s*\{\s*method:\s*['"`](POST|PATCH|DELETE)/i);
  assert.doesNotMatch(SUPABASE_DB_SERVICE, /\/rest\/v1\/leave_year_balances/i);
  assert.doesNotMatch(SUPABASE_DB_SERVICE, /\/rest\/v1\/leave_balance_ledger/i);

  // Mobile reviewLeaveApplication does not fabricate reviewed_by_name or reviewed_at
  const reviewBlock = SUPABASE_DB_SERVICE.slice(
    SUPABASE_DB_SERVICE.indexOf('public static async reviewLeaveApplication'),
    SUPABASE_DB_SERVICE.indexOf('public static async cancelLeaveApplication')
  );
  assert.doesNotMatch(reviewBlock, /reviewed_by_name|reviewed_at/);

  // Mobile LeavesScreen displays balancesError, closed-FY explanation, Cancel Application button, and refreshes on approval
  assert.match(AUX_SCREENS, /balancesError/);
  assert.match(AUX_SCREENS, /isClosedFinancialYearApplication/);
  assert.match(AUX_SCREENS, /Cancel Application/);
  assert.match(AUX_SCREENS, /handleCancelApplication/);
  assert.match(AUX_SCREENS, /if \(res\.ok\) \{\s*await loadLeaveData\(\);/);
});
