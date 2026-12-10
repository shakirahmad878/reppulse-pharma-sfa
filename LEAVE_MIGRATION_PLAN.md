# Leave Policy Migration Plan

**Migration File:** `supabase/migrations/20261211_uniform_leave_policy.sql`  
**Prerequisite:** `supabase/migrations/20261210_leave_applications.sql`

---

## 1. Safe Staging Execution Sequence (`bogihigosbasyeqtbyau`)

1. Confirm `20261210_leave_applications.sql` is applied in staging (`public.leave_applications` exists).
2. Apply `supabase/migrations/20261211_uniform_leave_policy.sql` in a single transaction.
3. Verify `pg_policies`, `information_schema.role_table_grants`, and `has_function_privilege` against the Phase 5 privilege matrix.
4. Execute `LEAVE_TEST_PLAN.md` using synthetic staging employees only.

---

## 2. Production Deployment & HR Verification Gate (`ibcyqtnpzdttwuhyhlra`, Future Approved Stage)

1. Deploy `20261210_leave_applications.sql` first, followed by `20261211_uniform_leave_policy.sql`.
2. `NLCL-0004` and `NLCL-0005` are reconciled automatically without double-crediting.
3. `NLCL-0001`, `NLCL-0002`, and `NLCL-0003` remain unprovisioned (`HR VERIFICATION REQUIRED` notice) until HR confirms verified FY `2026-2027` usage and an active `SUPER_ADMIN` invokes `fn_backfill_verified_fy_balance()`.

---

## 3. Rollback Considerations

- **Pre-live rollback:** Restore `fn_sync_leave_balance_on_review()` from `20261210_leave_applications.sql`, drop new triggers/functions, drop `leave_balance_ledger` and `leave_year_balances`, and drop new `CHECK` constraints / `uq_leave_balances_employee_code_ci` on `leave_balances`.
- **Post-live limitation:** Once live approvals or rollovers exist, export `leave_year_balances` and `leave_balance_ledger` before any rollback or fix forward via a corrective migration.
