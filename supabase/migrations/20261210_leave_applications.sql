-- RepPulse Pharma SFA — Leave Applications Persistence & RLS Migration
-- Creates public.leave_applications with strict employee/manager RLS
-- and balance deduction/restoration ONLY upon APPROVED / REJECTED / CANCELLED transitions.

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

-- Updated timestamp trigger
CREATE OR REPLACE FUNCTION public.fn_touch_leave_application_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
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

-- Leave balance deduction on APPROVED and restoration on REJECTED/CANCELLED after approval.
-- Submitting a PENDING application NEVER deducts balance.
CREATE OR REPLACE FUNCTION public.fn_sync_leave_balance_on_review()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
BEGIN
  IF (OLD.status = 'PENDING' AND NEW.status = 'APPROVED') THEN
    IF NEW.leave_category = 'CL' THEN
      UPDATE public.leave_balances
         SET casual_leave_available = GREATEST(0, casual_leave_available - NEW.total_days),
             updated_at = now()
       WHERE UPPER(employee_code) = UPPER(NEW.employee_code);
    ELSIF NEW.leave_category = 'SL' THEN
      UPDATE public.leave_balances
         SET sick_leave_available = GREATEST(0, sick_leave_available - NEW.total_days),
             updated_at = now()
       WHERE UPPER(employee_code) = UPPER(NEW.employee_code);
    ELSIF NEW.leave_category = 'EL' THEN
      UPDATE public.leave_balances
         SET earned_leave_available = GREATEST(0, earned_leave_available - NEW.total_days),
             updated_at = now()
       WHERE UPPER(employee_code) = UPPER(NEW.employee_code);
    END IF;
  ELSIF (OLD.status = 'APPROVED' AND NEW.status IN ('REJECTED', 'CANCELLED')) THEN
    IF NEW.leave_category = 'CL' THEN
      UPDATE public.leave_balances
         SET casual_leave_available = LEAST(casual_leave_total, casual_leave_available + NEW.total_days),
             updated_at = now()
       WHERE UPPER(employee_code) = UPPER(NEW.employee_code);
    ELSIF NEW.leave_category = 'SL' THEN
      UPDATE public.leave_balances
         SET sick_leave_available = LEAST(sick_leave_total, sick_leave_available + NEW.total_days),
             updated_at = now()
       WHERE UPPER(employee_code) = UPPER(NEW.employee_code);
    ELSIF NEW.leave_category = 'EL' THEN
      UPDATE public.leave_balances
         SET earned_leave_available = LEAST(earned_leave_total, earned_leave_available + NEW.total_days),
             updated_at = now()
       WHERE UPPER(employee_code) = UPPER(NEW.employee_code);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_applications_balance_sync ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_balance_sync
  AFTER UPDATE OF status ON public.leave_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_sync_leave_balance_on_review();

-- Row Level Security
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
  )
  WITH CHECK (
    public.fn_is_manager_or_admin()
    AND NOT public.fn_is_current_employee_ref(employee_id)
    AND status IN ('APPROVED', 'REJECTED')
  );
