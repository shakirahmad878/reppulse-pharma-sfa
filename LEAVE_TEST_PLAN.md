# Leave Policy Staging & Mobile Integration Test Plan

**Target Environment:** Isolated Staging Project `bogihigosbasyeqtbyau` (`reppulse-pharma-staging`)  
**Safety Rule:** Synthetic staging employees only (`TEST-MR1`, `TEST-MR2`, `TEST-MGR1`, etc.). Never test against production `ibcyqtnpzdttwuhyhlra`.

---

## Test Category Execution Matrix

| Category | Automated Suite / Location | Current Execution Status |
| :--- | :--- | :--- |
| **1. JavaScript Unit Tests** | `tests/leave_policy_tests.mjs` (Tests 1–4) | **Executed & Passed** (local Node.js) |
| **2. Static Source Checks** | `tests/leave_policy_tests.mjs` (Tests 5–7) & `npx tsc --noEmit` | **Executed & Passed** (local static verification) |
| **3. PostgreSQL Integration Tests** | `tests/leave_policy_pg_integration.mjs` (Tests `PG-A`–`PG-D`) | **Not Executed** (blocked until `20261211_uniform_leave_policy.sql` is approved for staging) |
| **4. Authenticated PostgREST End-to-End Tests** | Staging PostgREST (`bogihigosbasyeqtbyau`) | **Not Executed** (awaiting staging migration deployment) |
| **5. Physical Android UI Tests** | RepPulse Android Dev Client | **Not Executed** (no APK build / device run in this stage) |

---

## 1. Entitlements, Onboarding, Reconciliation & Active/Inactive Filtering

| ID | Scenario | Action | Expected Assertion |
| :--- | :--- | :--- | :--- |
| **T1.1** | Uniform entitlement enforcement | Attempt `INSERT`/`UPDATE` on `leave_year_balances` with `casual_leave_total = 12`, `sick_leave_total = 8`, or `earned_leave_annual_credit = 20`. | Rejected by `CHECK` constraints. |
| **T1.2** | Employee onboarding provisioning | `INSERT INTO public.employees` with `is_active = true`. | `leave_year_balances` row created (`10/15/10`, `earned_leave_carry_forward=0`); 3 `OPENING_CREDIT` ledger entries; `leave_balances` projection created (`10/15/10`). |
| **T1.3** | Mid-year joiner full entitlement | Insert active employee mid-FY. | Receives full `CL=10, EL=15, SL=10` (no proration). |
| **T1.4** | Case-insensitive duplicate prevention | Attempt `INSERT` into `leave_balances` with `'test-mr1'` when `'TEST-MR1'` exists. | Rejected by `uq_leave_balances_employee_code_ci`. |
| **T1.5** | Partial existing-balance reconciliation (`EL total = 15`) | Reconcile active synthetic employee with `leave_balances` (`CL=7/10, EL=12/15, SL=8/10`). | `leave_year_balances` preserves `7/12/8` (`used = 3/3/2`, `earned_leave_carry_forward=0`); ledger records `OPENING_CREDIT` (`+10/+15/+10`) AND `HISTORICAL_USAGE_ADJUSTMENT` (`-3 CL`, `-3 EL`, `-2 SL`) summing to `7/12/8`. |
| **T1.6** | Existing EL carry-forward reconciliation (`EL total = 19` and `22`) | Reconcile active synthetic employees with `19/16` and `22/22`. | `19/16` -> `earned_leave_carry_forward=4`, `earned_leave_used=3`, `earned_leave_available=16`, ledger `CARRY_FORWARD +4`, `OPENING_CREDIT +15`, `HISTORICAL_USAGE_ADJUSTMENT -3`. `22/22` -> `earned_leave_carry_forward=7`, `earned_leave_available=22`. Zero double-counting. |
| **T1.7** | Invalid / inconsistent historical `leave_balances` | Seed active employee with `earned_leave_total = 24` or `available > total` or `casual_leave_total = 12` and run reconciliation. | Employee skipped (`HR VERIFICATION REQUIRED` notice); no silent truncation, reset, or fabricated row inserted. |
| **T1.8** | Active vs. inactive employees with existing `leave_balances` | Seed `TEST-ACT` (`is_active=true`) and `TEST-INACT` (`is_active=false`), both with `leave_balances` rows. | `TEST-ACT` reconciled; `TEST-INACT` excluded (`HR NOTICE` emitted), no new-FY credits created, existing `leave_balances` preserved. |

---

## 2. Financial-Year Rollover, Premature Guard & Employee-Specific Rollover

| ID | Scenario | Action | Expected Assertion |
| :--- | :--- | :--- | :--- |
| **T2.1** | Premature rollover rejection | Call `fn_rollover_financial_year(2026)` when `Asia/Kolkata` date is before `2027-04-01`. | Rejected (`Cannot close financial year 2026 before its end date (2027-03-31)`). Transaction rolls back cleanly. |
| **T2.2** | Valid post-March-31 company rollover & CL/SL expiry | Seed past FY `2025` (`fy_end = 2026-03-31 < today IST`) with `CL=6, SL=4`; call `fn_rollover_financial_year(2025)`. | `2025` `is_closed = true`; `YEAR_END_EXPIRY` (`-6 CL`, `-4 SL`); `2026` opens with `CL=10, SL=10`. |
| **T2.3** | EL carry-forward below 7 (`4` days) | Closing FY `earned_leave_available = 4`. | `0` EL expired; `earned_leave_carry_forward = 4`; `CARRY_FORWARD +4` & `OPENING_CREDIT +15`; `earned_leave_available = 19`. |
| **T2.4** | EL carry-forward at 7 (`7` days) | Closing FY `earned_leave_available = 7`. | `0` EL expired; `earned_leave_carry_forward = 7`; `earned_leave_available = 22`. |
| **T2.5** | EL carry-forward above 7 (`12` days) | Closing FY `earned_leave_available = 12`. | `5` EL expired (`YEAR_END_EXPIRY -5`); `earned_leave_carry_forward = 7`; separate `OPENING_CREDIT +15`; `earned_leave_available = 22`. |
| **T2.6** | Repeated company rollover idempotency | Invoke `fn_rollover_financial_year(2025)` a second time. | `employees_closed = 0`, `employees_opened = 0`, `skipped_already_open` lists eligible employees, `errors = []`; zero duplicate ledger entries. |
| **T2.6b** | Company rollover partial-failure isolation & error reporting | Seed `emp_ok` (valid `2025` row) and `emp_bad` (e.g., inconsistent/corrupted state or missing `employees` FK / constraint failure during sub-block); invoke `fn_rollover_financial_year(2025)`. | `emp_bad` subtransaction rolls back and is recorded in `errors` (`employee_id`, `employee_code`, `error`, `sqlstate`); `emp_bad` is NOT counted in `employees_opened`; `emp_ok` still completes rollover safely in deterministic order. |
| **T2.7** | Historical application preservation | Employee has `APPROVED` and `REJECTED` rows in `2025` before rollover. | All `leave_applications` rows and reviewer metadata remain unchanged. |
| **T2.8** | Direct `fn_rollover_employee_financial_year()` — valid & isolated | Call `fn_rollover_employee_financial_year(emp1, 2025)` while `emp2` has open `2025` row. | `emp1` closes `2025` and opens `2026`; `emp2` remains untouched. |
| **T2.9** | Direct `fn_rollover_employee_financial_year()` — missing closing row | Call `fn_rollover_employee_financial_year(emp_missing, 2025)`. | Returns `status = 'MISSING_CLOSING_ROW'`, `closed = 0`, `opened = 0`. |
| **T2.10** | Direct `fn_rollover_employee_financial_year()` — already closed | Close `emp1` `2025` first, then call `fn_rollover_employee_financial_year(emp1, 2025)`. | `closed = 0` (no duplicate expiry); opens `2026` if missing and active. |
| **T2.11** | Direct `fn_rollover_employee_financial_year()` — inactive employee | Call `fn_rollover_employee_financial_year(emp_inact, 2025)`. | Closes `2025` (`closed = 1`), skips `2026` (`opened = 0`, `status = 'SKIPPED_INACTIVE'`). |
| **T2.12a** | Direct `fn_rollover_employee_financial_year()` — pre-existing opening row | With `2025` open and `2026` already existing, call `fn_rollover_employee_financial_year(emp1, 2025)`. | Closes `2025`, preserves existing `2026`, returns `closed = 1, opened = 0, status = 'SKIPPED_ALREADY_OPEN'`. |
| **T2.12b** | Direct `fn_rollover_employee_financial_year()` — repeated invocation | After completed rollover, call `fn_rollover_employee_financial_year(emp1, 2025)` again. | Returns `closed = 0, opened = 0` with zero duplicate ledger entries or balance changes. |
| **T2.13** | Direct `fn_rollover_employee_financial_year()` — rollback on failure | Call `fn_rollover_employee_financial_year(emp1, 2026)` (premature). | Raises exception and rolls back transaction cleanly. |

---

## 3. Privilege Model, HR Backfill Trust Model & Late Recovery

| ID | Scenario | Action | Expected Assertion |
| :--- | :--- | :--- | :--- |
| **T3.1** | PostgreSQL privilege inspection (`has_function_privilege`) | Inspect `PUBLIC`, `anon`, `authenticated`, `service_role` on all migration functions. | `fn_backfill_verified_fy_balance`: `authenticated` only (NOT `service_role`, `anon`, `PUBLIC`). `fn_rollover_financial_year` & `fn_rollover_employee_financial_year`: `service_role` only. Internal helpers/triggers: no direct grants. |
| **T3.2** | `service_role` permission denial on HR backfill | Attempt to invoke `fn_backfill_verified_fy_balance()` as `service_role` (or `anon`). | Denied at PostgreSQL privilege layer (`permission denied for function`) because `service_role` and `anon` lack `EXECUTE`. |
| **T3.3** | Internal `SUPER_ADMIN` & identity validation (authenticated JWT sessions) | Invoke `fn_backfill_verified_fy_balance()` with authenticated JWT sessions for: (a) unresolved `fn_current_employee_id()`, (b) `MEDICAL_REP`, (c) `REGIONAL_MANAGER`, (d) inactive `SUPER_ADMIN`, (e) active `SUPER_ADMIN` (`NLCL-0001`). | (a)–(d) fail closed inside the function; (e) succeeds and records `actor_employee_id = 'usr-nlcl-0001'` and `operator_context = 'VERIFIED_ADMIN_SESSION:...'` on every ledger entry; repeat call fails with `already exists`. |
| **T3.4** | Employee-specific late HR verification & recovery (two-employee isolation) | Seed `TEST-MR1` (already rolled into `2026` with `2025` closed) and `TEST-LATE` (no `2025` or `2026` or `leave_balances` row); active `SUPER_ADMIN` runs `fn_backfill_verified_fy_balance('TEST-LATE', '2025', 1, 5, 0, 'Late HR verification')`. Then test the inverse where `TEST-OTHER` has `2025` open (`is_closed=false`) and no `2026` row while `TEST-LATE2` is backfilled for `2025`. | Every check (`employee_id = v_emp.id`) is strictly isolated: `TEST-LATE` `2025` is backfilled, closed (`YEAR_END_EXPIRY -3 EL`), and rolled into `2026` (`10/22/10`) regardless of `TEST-MR1`/`TEST-OTHER` state; `TEST-MR1` and `TEST-OTHER` remain untouched with zero duplicate credits. |
| **T3.4b** | Closed current-FY recovery rejection | Employee `TEST-CLOSED` already has a current-FY row (`2026`) with `is_closed = true`; active `SUPER_ADMIN` runs `fn_backfill_verified_fy_balance('TEST-CLOSED', '2025', 1, 2, 0, 'Closed current FY')`. | Raises exception (`does not have an open active FY ... missing or is_closed = true`) and rolls back the entire backfill transaction. |
| **T3.4c** | Missing / unexpected intermediate-FY recovery rejection | Backfill `2024` when `current_fy = 2026` and intermediate `2025` row is pre-existing (`SKIPPED_ALREADY_OPEN`), unexpectedly closed, or missing (`MISSING_CLOSING_ROW`). | Fails closed with explicit exception identifying employee and intermediate FY. |
| **T3.4d** | Full transaction rollback after recovery failure | Inspect `leave_year_balances`, `leave_balance_ledger`, and `leave_balances` after `T3.4b` or `T3.4c` fails. | Zero partial historical `leave_year_balances` rows, zero `OPENING_CREDIT`/`HISTORICAL_USAGE_ADJUSTMENT` ledger rows, zero intermediate rollover rows, and zero projection changes remain. |
| **T3.5** | HR backfill rejects existing `leave_balances` projection | Seed `TEST-PROJ` (including inconsistent skipped projection) with existing `leave_balances` row; call `fn_backfill_verified_fy_balance()` as active `SUPER_ADMIN`. | Rejected before any writes; original `leave_balances` unchanged; zero partial `leave_year_balances` or ledger inserts. |
| **T3.6** | HR backfill rejects inactive employee | Call `fn_backfill_verified_fy_balance()` for `is_active = false` employee as active `SUPER_ADMIN`. | Rejected before any writes; zero `leave_year_balances`, `leave_balances`, or ledger rows created. |

---

## 4. Application Rules, Guards, Atomicity, RLS & Mobile Integration

| ID | Scenario | Action | Expected Assertion |
| :--- | :--- | :--- | :--- |
| **T4.1** | Cross-FY, past-FY & future-FY submission rejection | Submit `leave_applications` crossing March 31 / April 1, starting in past FY `2025` (even when `2025.is_closed = false`), or starting in future FY `2027` before April 1. | Rejected by `trg_leave_applications_policy_guard` (`fn_guard_leave_application_policy()`) and by mobile `validateLeaveApplication()`. Current FY submission succeeds. |
| **T4.2** | Pending preserved & past/closed-FY approval blocked | Leave `PENDING` app in `2025`; attempt manager `APPROVED` update both before (`is_closed = false`) and after (`is_closed = true`) rollover. | `PENDING` preserved in history; approval rejected by `fn_sync_leave_balance_on_review()` in both cases (`v_fy < v_current_fy` and `v_lyb.is_closed`); mobile UI explains closed-FY rule and hides Approve. |
| **T4.3** | Post-submission mutation protection | Attempt `UPDATE` changing `employee_id`, `start_date`, `end_date`, `leave_category`, or `total_days`. | Rejected by prerequisite `trg_leave_applications_update_guard` -> `fn_guard_leave_application_update()` (`20261210_leave_applications.sql`) and `trg_leave_applications_policy_guard` (`20261211_uniform_leave_policy.sql`). |
| **T4.4** | Approval trigger (`trg_leave_applications_balance_sync`), atomic deduction, rollback & non-deduction | Verify `trg_leave_applications_balance_sync` (`AFTER UPDATE OF status`, `WHEN (OLD.status = 'PENDING' AND NEW.status = 'APPROVED')` -> `fn_sync_leave_balance_on_review()`): (1) `PENDING -> APPROVED` deducts inclusive days, updates `leave_year_balances` + `leave_balances` + writes 1 `APPROVAL_DEDUCTION` ledger row; (2) `PENDING -> REJECTED` and `PENDING -> CANCELLED` deduct `0`; (3) insufficient balance rolls back complete approval; (4) repeated/invalid transition cannot create a second deduction. | All 8 sub-assertions pass atomically inside the database transaction. |
| **T4.5** | Overlapping & concurrent submissions (2 PG sessions) | Submit overlapping `PENDING` apps for same employee & category in two concurrent sessions. | Advisory lock + overlap guard allows one and rejects the other. |
| **T4.6** | Self-approval, anti-impersonation & ledger immutability | Manager approves own app; caller spoofs `reviewed_by_employee_id`; user attempts `UPDATE`/`DELETE` on `leave_balance_ledger`. | All rejected. |
| **T4.7** | Reactivation protection | Reactivate inactive employee with existing `2026` row (`T4.7a`) or with preserved `leave_balances` & missing `2026` row (`T4.7b`). | `T4.7a`: no duplicate credits; `T4.7b`: raises reconciliation error without overwriting `leave_balances`. |
| **T4.8** | Mobile integration & RLS | Query/submit/cancel/review via `SupabaseDbService` & `LeavesScreen` as MR and Manager (`usr-` & non-prefixed codes, offline, 403). | Projection displays `10/15/10` (or `22` EL); errors surface clearly without fabricated balances. |
