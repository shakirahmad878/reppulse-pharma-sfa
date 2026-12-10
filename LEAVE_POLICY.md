# NLCL Uniform Leave Policy Specification

**Status:** Finalized Implementation Policy  
**Effective Scope:** All active and future NLCL employees across all roles (`MEDICAL_REP`, `AREA_MANAGER`, `REGIONAL_MANAGER`, `SUPER_ADMIN`)  
**Target System:** RepPulse Pharma SFA (Supabase PostgreSQL + React Native Android)

---

## 1. Official Approved Leave Policy

| Policy Dimension | Approved Rule |
| :--- | :--- |
| **Financial Year (FY)** | **April 1 to March 31** (`Asia/Kolkata`), represented by integer start year `YYYY` (e.g., `2026` = `2026-04-01` to `2027-03-31`). |
| **Casual Leave (`CL`)** | **10 days / FY** — identical for all employees. Unused `CL` **expires on March 31** (`0` carry-forward). |
| **Earned Leave (`EL`)** | **15 days / FY** — identical for all employees. Unused `EL` **carries forward, capped at 7 days**. |
| **Sick Leave (`SL`)** | **10 days / FY** — identical for all employees. Unused `SL` **expires on March 31** (`0` carry-forward). |
| **EL Carry-Forward Cap** | The **7-day cap applies strictly to the carried-forward component**. New annual `EL` credit (`15` days) is added separately (**max opening `EL` = 22 days**). |
| **Duration Calculation** | Inclusive calendar days: `(end_date - start_date) + 1`. |
| **Balance Deduction Timing** | Deducted **only** when a `PENDING` application is `APPROVED` (never on submission, rejection, or cancellation). |
| **Mid-Year Joiners** | Receive the **full annual entitlement** (`CL: 10`, `EL: 15`, `SL: 10`, `0` carry-forward) on onboarding — no proration. |
| **Cross-FY Applications** | **Rejected** in both mobile validation and PostgreSQL triggers; employee must submit two separate applications. |
| **Future-FY Applications** | **Blocked before April 1** until that financial year begins and its balance is opened. |
| **Pending Applications at Year-End** | **Preserved** in `leave_applications` history (never auto-cancelled). Once the FY is closed, **approval is blocked**; mobile UI explains why and directs the employee to submit a new application in the active FY. |
| **Inactive Employees (`is_active = false`)** | Excluded from new-FY entitlement credits during onboarding, initial reconciliation, and annual rollover. Historical records are preserved; reactivation never duplicates credits or overwrites preserved balances. |
| **Missing / Unverified Usage** | Never assumed to be zero automatically; requires explicit HR verification via `fn_backfill_verified_fy_balance()`. |

---

## 2. Production Baseline & Reconciliation Status (`ibcyqtnpzdttwuhyhlra`)

- **`NLCL-0004` (`Pranjal Malakar`, `MEDICAL_REP`, active):** Existing `lb-nlcl-0004` (`10/15/10`) reconciled automatically into `leave_year_balances` (`2026`) + `leave_balance_ledger`.
- **`NLCL-0005` (`Satyam Shil`, `MEDICAL_REP`, active):** Existing `lb-nlcl-0005` (`10/15/10`) reconciled automatically into `leave_year_balances` (`2026`) + `leave_balance_ledger`.
- **`NLCL-0001` (`Samsuj Sadiol`, `SUPER_ADMIN`):** Missing `leave_balances` row — **flagged & excluded** from automatic backfill until HR confirms verified FY `2026-2027` usage.
- **`NLCL-0002` (`Shakir Ahmad Barbhuiya`, `SUPER_ADMIN`):** Missing `leave_balances` row — **flagged & excluded** until HR confirms verified FY `2026-2027` usage.
- **`NLCL-0003` (`Bodrud Jaman Sadial`, `REGIONAL_MANAGER`):** Missing `leave_balances` row — **flagged & excluded** until HR confirms verified FY `2026-2027` usage.
