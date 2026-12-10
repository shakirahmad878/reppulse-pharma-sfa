-- RepPulse Pharma SFA — Leave Applications Persistence, RLS & Transactional Accounting Migration
-- Hardened for atomic row-locked balance deduction/restoration, strict state transitions,
-- immutable submission fields, overlap serialization, and trusted search_path.

CREATE TABLE IF NOT EXISTS public.leave_applications (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  employee_id TEXT NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  employee_code TEXT NOT NULL,
  employee_name TEXT,
  leave_category TEXT NOT NULL CHECK (leave_category IN ('CL', 'SL', 'EL')),
  leave_type_label TEXT NOT NULL,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  total_days INTEGER NOT NULL CHECK (total_days >= 1),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  reviewed_by_employee_id TEXT REFERENCES public.employees(id) ON DELETE SET NULL,
  reviewed_by_name TEXT,
  reviewed_at TIMESTAMPTZ,
  review_remarks TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_leave_dates CHECK (end_date >= start_date),
  CONSTRAINT chk_leave_days CHECK (total_days = (end_date - start_date) + 1)
);

CREATE INDEX IF NOT EXISTS idx_leave_applications_employee_id
  ON public.leave_applications (employee_id, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_leave_applications_status
  ON public.leave_applications (status, submitted_at DESC);

CREATE INDEX IF NOT EXISTS idx_leave_applications_dates
  ON public.leave_applications (employee_id, start_date, end_date);

-- Prevent duplicate active (PENDING/APPROVED) leave applications for identical employee/category/dates
CREATE UNIQUE INDEX IF NOT EXISTS idx_leave_applications_no_dup_active
  ON public.leave_applications (employee_id, leave_category, start_date, end_date)
  WHERE status IN ('PENDING', 'APPROVED');

-- 1. Updated timestamp trigger (trusted search_path)
CREATE OR REPLACE FUNCTION public.fn_touch_leave_application_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_applications_updated_at ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_updated_at
  BEFORE UPDATE ON public.leave_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_touch_leave_application_updated_at();

-- 2. Transaction-safe overlap guard for active (PENDING/APPROVED) applications
-- Uses transaction-scoped advisory lock per (employee_id, leave_category) so concurrent
-- submissions cannot bypass overlap checks.
CREATE OR REPLACE FUNCTION public.fn_guard_leave_application_overlap()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF NEW.status IN ('PENDING', 'APPROVED') THEN
    PERFORM pg_advisory_xact_lock(
      hashtext('reppulse_leave_overlap:' || COALESCE(NEW.employee_id, '') || ':' || COALESCE(NEW.leave_category, ''))
    );

    IF EXISTS (
      SELECT 1
        FROM public.leave_applications la
       WHERE la.employee_id = NEW.employee_id
         AND la.leave_category = NEW.leave_category
         AND la.id IS DISTINCT FROM NEW.id
         AND la.status IN ('PENDING', 'APPROVED')
         AND la.start_date <= NEW.end_date
         AND la.end_date >= NEW.start_date
    ) THEN
      RAISE EXCEPTION 'Overlapping active % leave application already exists for % to %',
        NEW.leave_category, NEW.start_date, NEW.end_date;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_applications_overlap_guard ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_overlap_guard
  BEFORE INSERT OR UPDATE OF employee_id, leave_category, start_date, end_date, status
  ON public.leave_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_leave_application_overlap();

-- 3. Strict state transition, trusted reviewer identity, & immutable-field guard
-- Initial release state machine: PENDING -> APPROVED | REJECTED | CANCELLED.
-- APPROVED, REJECTED, and CANCELLED are terminal states.
-- (Future post-approval reversal requires a separate, explicitly audited operation.)
CREATE OR REPLACE FUNCTION public.fn_guard_leave_application_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_current_emp_id TEXT;
  v_reviewer_name TEXT;
BEGIN
  -- Protect core submission identity, category, dates, days, reason, and timestamps
  IF (
    NEW.id IS DISTINCT FROM OLD.id OR
    NEW.employee_id IS DISTINCT FROM OLD.employee_id OR
    UPPER(NEW.employee_code) IS DISTINCT FROM UPPER(OLD.employee_code) OR
    NEW.employee_name IS DISTINCT FROM OLD.employee_name OR
    NEW.leave_category IS DISTINCT FROM OLD.leave_category OR
    NEW.leave_type_label IS DISTINCT FROM OLD.leave_type_label OR
    NEW.start_date IS DISTINCT FROM OLD.start_date OR
    NEW.end_date IS DISTINCT FROM OLD.end_date OR
    NEW.total_days IS DISTINCT FROM OLD.total_days OR
    NEW.reason IS DISTINCT FROM OLD.reason OR
    NEW.submitted_at IS DISTINCT FROM OLD.submitted_at OR
    NEW.created_at IS DISTINCT FROM OLD.created_at
  ) THEN
    RAISE EXCEPTION 'Immutable leave application fields cannot be modified after submission';
  END IF;

  -- Reject no-op or invalid status transitions
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Leave application is already in status %', OLD.status;
  END IF;

  IF OLD.status <> 'PENDING' THEN
    -- APPROVED, REJECTED, and CANCELLED are terminal states
    RAISE EXCEPTION 'Cannot transition leave application from terminal status % to %', OLD.status, NEW.status;
  END IF;

  IF NEW.status NOT IN ('APPROVED', 'REJECTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'Unsupported leave status transition: % -> %', OLD.status, NEW.status;
  END IF;

  IF NEW.status = 'CANCELLED' THEN
    NEW.reviewed_by_employee_id := NULL;
    NEW.reviewed_by_name := NULL;
    NEW.reviewed_at := NULL;
    NEW.review_remarks := NULL;
  ELSIF NEW.status IN ('APPROVED', 'REJECTED') THEN
    IF auth.role() <> 'service_role' THEN
      v_current_emp_id := public.fn_current_employee_id();
      IF v_current_emp_id IS NULL THEN
        RAISE EXCEPTION 'Authenticated employee session required to review leave';
      END IF;
      IF NEW.reviewed_by_employee_id IS NOT NULL AND NEW.reviewed_by_employee_id IS DISTINCT FROM v_current_emp_id THEN
        RAISE EXCEPTION 'Reviewer impersonation is not permitted';
      END IF;
      IF public.fn_is_current_employee_ref(OLD.employee_id) THEN
        RAISE EXCEPTION 'Self-approval or self-review of leave application is not permitted';
      END IF;

      SELECT e.name
        INTO STRICT v_reviewer_name
        FROM public.employees e
       WHERE e.id::TEXT = v_current_emp_id;

      IF v_reviewer_name IS NULL OR length(trim(v_reviewer_name)) = 0 THEN
        RAISE EXCEPTION 'Reviewer employee % has no valid name', v_current_emp_id;
      END IF;

      NEW.reviewed_by_employee_id := v_current_emp_id;
      NEW.reviewed_by_name := v_reviewer_name;
    ELSE
      IF NEW.reviewed_by_employee_id IS NULL THEN
        RAISE EXCEPTION 'Reviewer identity (reviewed_by_employee_id) is required for %', NEW.status;
      END IF;
      SELECT e.name
        INTO STRICT v_reviewer_name
        FROM public.employees e
       WHERE e.id::TEXT = NEW.reviewed_by_employee_id;

      IF v_reviewer_name IS NULL OR length(trim(v_reviewer_name)) = 0 THEN
        RAISE EXCEPTION 'Reviewer employee % has no valid name', NEW.reviewed_by_employee_id;
      END IF;
      NEW.reviewed_by_name := v_reviewer_name;
    END IF;

    -- Always use authoritative database timestamp
    NEW.reviewed_at := now();
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_applications_update_guard ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_update_guard
  BEFORE UPDATE ON public.leave_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_leave_application_update();

-- 4. Atomic, row-locked leave balance accounting trigger
-- Deducts ONLY on PENDING -> APPROVED (rolling back if balance missing/duplicate/null/insufficient).
-- APPROVED, REJECTED, and CANCELLED are terminal; no balance restoration occurs on ordinary updates.
CREATE OR REPLACE FUNCTION public.fn_sync_leave_balance_on_review()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_lb RECORD;
  v_avail INTEGER;
  v_total INTEGER;
BEGIN
  IF (OLD.status = 'PENDING' AND NEW.status = 'APPROVED') THEN
    -- Lock exactly one leave_balances row; INTO STRICT fails on 0 or >1 rows
    SELECT id,
           casual_leave_available, casual_leave_total,
           sick_leave_available, sick_leave_total,
           earned_leave_available, earned_leave_total
      INTO STRICT v_lb
      FROM public.leave_balances
     WHERE UPPER(employee_code) = UPPER(NEW.employee_code)
     FOR UPDATE;

    IF NEW.leave_category = 'CL' THEN
      v_avail := v_lb.casual_leave_available;
      v_total := v_lb.casual_leave_total;
    ELSIF NEW.leave_category = 'SL' THEN
      v_avail := v_lb.sick_leave_available;
      v_total := v_lb.sick_leave_total;
    ELSIF NEW.leave_category = 'EL' THEN
      v_avail := v_lb.earned_leave_available;
      v_total := v_lb.earned_leave_total;
    ELSE
      RAISE EXCEPTION 'Unsupported leave category: %', NEW.leave_category;
    END IF;

    IF v_avail IS NULL OR v_total IS NULL THEN
      RAISE EXCEPTION 'Leave balance for employee % (%) contains NULL values', NEW.employee_code, NEW.leave_category;
    END IF;

    IF v_avail < NEW.total_days THEN
      RAISE EXCEPTION 'Insufficient % leave balance for %: available %, requested %',
        NEW.leave_category, NEW.employee_code, v_avail, NEW.total_days;
    END IF;

    IF NEW.leave_category = 'CL' THEN
      UPDATE public.leave_balances
         SET casual_leave_available = v_avail - NEW.total_days,
             updated_at = now()
       WHERE id = v_lb.id;
    ELSIF NEW.leave_category = 'SL' THEN
      UPDATE public.leave_balances
         SET sick_leave_available = v_avail - NEW.total_days,
             updated_at = now()
       WHERE id = v_lb.id;
    ELSIF NEW.leave_category = 'EL' THEN
      UPDATE public.leave_balances
         SET earned_leave_available = v_avail - NEW.total_days,
             updated_at = now()
       WHERE id = v_lb.id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.fn_touch_leave_application_updated_at() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_guard_leave_application_overlap() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_guard_leave_application_update() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_sync_leave_balance_on_review() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_leave_applications_balance_sync ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_balance_sync
  AFTER UPDATE OF status ON public.leave_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_leave_balance_on_review();

-- 5. Least-Privilege Table Grants (No anon access, no DELETE privilege)
REVOKE ALL ON TABLE public.leave_applications FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.leave_applications TO authenticated;
GRANT ALL ON TABLE public.leave_applications TO service_role;

-- 5. Hardened Row Level Security
ALTER TABLE public.leave_applications ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS leave_select_owner_or_manager ON public.leave_applications;
CREATE POLICY leave_select_owner_or_manager
  ON public.leave_applications
  FOR SELECT
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    OR public.fn_is_current_employee_ref(employee_id)
  );

DROP POLICY IF EXISTS leave_insert_owner_pending ON public.leave_applications;
CREATE POLICY leave_insert_owner_pending
  ON public.leave_applications
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.fn_is_current_employee_ref(employee_id)
    AND employee_id = public.fn_current_employee_id()
    AND UPPER(employee_code) = UPPER(public.fn_current_employee_code())
    AND status = 'PENDING'
    AND reviewed_by_employee_id IS NULL
    AND reviewed_at IS NULL
    AND review_remarks IS NULL
  );

DROP POLICY IF EXISTS leave_update_owner_cancel ON public.leave_applications;
CREATE POLICY leave_update_owner_cancel
  ON public.leave_applications
  FOR UPDATE
  TO authenticated
  USING (
    public.fn_is_current_employee_ref(employee_id)
    AND status = 'PENDING'
  )
  WITH CHECK (
    public.fn_is_current_employee_ref(employee_id)
    AND status = 'CANCELLED'
    AND reviewed_by_employee_id IS NULL
    AND reviewed_at IS NULL
  );

DROP POLICY IF EXISTS leave_update_manager_review ON public.leave_applications;
CREATE POLICY leave_update_manager_review
  ON public.leave_applications
  FOR UPDATE
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    AND NOT public.fn_is_current_employee_ref(employee_id)
    AND status = 'PENDING'
  )
  WITH CHECK (
    public.fn_is_manager_or_admin()
    AND NOT public.fn_is_current_employee_ref(employee_id)
    AND status IN ('APPROVED', 'REJECTED')
  );
