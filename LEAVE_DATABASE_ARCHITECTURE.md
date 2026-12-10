# Leave Management Database Architecture

**Migration:** `supabase/migrations/20261211_uniform_leave_policy.sql`  
**Prerequisite:** `supabase/migrations/20261210_leave_applications.sql` (preserved untouched)

---

## 1. Tables & Constraints

### A. `public.leave_year_balances` (Authoritative Per-FY Table)
- Columns: `id`, `employee_id`, `employee_code`, `leave_year` (`INTEGER`, e.g., `2026`), `fy_start`, `fy_end`, `casual_leave_total` (`=10`), `casual_leave_used`, `casual_leave_available`, `earned_leave_annual_credit` (`=15`), `earned_leave_carry_forward` (`0..7`), `earned_leave_used`, `earned_leave_available` (`0..22`), `sick_leave_total` (`=10`), `sick_leave_used`, `sick_leave_available`, `is_closed`, `closed_at`, `created_at`, `updated_at`.
- Enforces `used + available = entitlement` equations, `UNIQUE (employee_id, leave_year)`, and case-insensitive `UNIQUE (UPPER(employee_code), leave_year)`.

### B. `public.leave_balance_ledger` (Append-Only Audit Ledger)
- Columns: `id`, `employee_id`, `employee_code`, `leave_year`, `category` (`CL`/`SL`/`EL`), `transaction_type` (`OPENING_CREDIT`, `CARRY_FORWARD`, `YEAR_END_EXPIRY`, `APPROVAL_DEDUCTION`, `HISTORICAL_USAGE_ADJUSTMENT`, `MANUAL_ADJUSTMENT`), `quantity`, `balance_after`, `source`, `reference_application_id`, `idempotency_key` (`UNIQUE`), `actor_employee_id`, `operator_context`, `notes`, `created_at`.
- `BEFORE UPDATE OR DELETE` trigger (`trg_leave_balance_ledger_immutable`) enforces append-only immutability.

### C. `public.leave_balances` (Active-FY Compatibility Projection)
- Synchronized automatically from `leave_year_balances` for `fn_current_leave_year()`.
- Defaults updated to `10/15/10`; `CHECK` constraints enforce `CL=10`, `SL=10`, `EL BETWEEN 15 AND 22`, and `0 <= available <= total`; case-insensitive unique index `uq_leave_balances_employee_code_ci`.
- Permissive `"Allow full access for leave_balances"` policy removed; `SELECT`-only RLS for owner & manager.

---

## 2. Database Functions & Privilege Model

| Function | `PUBLIC` | `anon` | `authenticated` | `service_role` | Notes |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `fn_backfill_verified_fy_balance(TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT)` | No | No | **Yes** | No | Enforces `auth.role() = 'authenticated'`, `fn_current_employee_id()`, active `SUPER_ADMIN`, active target employee, and no existing `leave_balances` projection. |
| `fn_rollover_financial_year(INTEGER)` | No | No | No | **Yes** | Company-wide rollover in deterministic `employee_id` order; returns counts, skipped lists, and errors. |
| `fn_rollover_employee_financial_year(TEXT, INTEGER)` | No | No | No | **Yes** | Employee-specific rollover with per-employee advisory lock & `FOR UPDATE` on closing/opening rows. |
| `fn_leave_year_for_date(DATE)`, `fn_leave_year_bounds(INTEGER)`, `fn_current_leave_year()` | No | No | **Yes** | **Yes** | Pure `Asia/Kolkata` April–March FY date helpers. |
| Internal helpers & trigger functions (`fn_provision_leave_balance_for_employee`, `fn_sync_active_leave_balance_projection`, `fn_parse_leave_year_text`, `fn_guard_*`, `fn_sync_leave_balance_on_review`, `fn_trg_*`, `fn_touch_*`) | No | No | No | No | Executed only by triggers or `SECURITY DEFINER` parents with `SET search_path = pg_catalog, public`. |
