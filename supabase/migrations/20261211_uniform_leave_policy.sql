-- RepPulse Pharma SFA — Uniform NLCL Leave Policy, Annual Balances, Audit Ledger & FY Rollover Migration
-- Prerequisite: supabase/migrations/20261210_leave_applications.sql (preserved untouched)
--
-- Official Policy:
--   - Financial Year: April 1 to March 31 (Asia/Kolkata), represented by integer start year (e.g., 2026 = FY 2026-2027)
--   - Uniform Annual Entitlement: CL = 10, EL = 15, SL = 10 (no role/seniority/mid-year proration exceptions)
--   - March 31 Expiry: Unused CL and SL expire
--   - EL Carry-Forward: Unused EL carries forward capped at 7 days; new annual 15-day EL credit added separately (max 22)
--   - Cross-FY applications rejected; future-FY submissions blocked before April 1; closed-FY approvals blocked
--   - Inactive employees excluded from new-FY credits; reactivation never creates duplicate credits or overwrites preserved balances

-- ============================================================================
-- 1. Financial-Year Helper Functions
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_leave_year_for_date(p_date DATE)
RETURNS INTEGER
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT CASE
    WHEN EXTRACT(MONTH FROM p_date)::INTEGER >= 4
      THEN EXTRACT(YEAR FROM p_date)::INTEGER
    ELSE
      EXTRACT(YEAR FROM p_date)::INTEGER - 1
  END;
$$;

CREATE OR REPLACE FUNCTION public.fn_leave_year_bounds(p_leave_year INTEGER)
RETURNS TABLE (fy_start DATE, fy_end DATE)
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF p_leave_year IS NULL OR p_leave_year < 2020 OR p_leave_year > 2100 THEN
    RAISE EXCEPTION 'Invalid leave_year "%". Expected integer year between 2020 and 2100.', p_leave_year;
  END IF;

  fy_start := make_date(p_leave_year, 4, 1);
  fy_end := make_date(p_leave_year + 1, 3, 31);
  RETURN NEXT;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_current_leave_year()
RETURNS INTEGER
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS $$
  SELECT public.fn_leave_year_for_date((now() AT TIME ZONE 'Asia/Kolkata')::DATE);
$$;

CREATE OR REPLACE FUNCTION public.fn_parse_leave_year_text(p_leave_year TEXT)
RETURNS INTEGER
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_start_year INTEGER;
  v_end_year INTEGER;
BEGIN
  IF p_leave_year IS NULL OR length(trim(p_leave_year)) = 0 THEN
    RAISE EXCEPTION 'Financial year is required.';
  END IF;

  IF trim(p_leave_year) ~ '^\d{4}$' THEN
    v_start_year := trim(p_leave_year)::INTEGER;
  ELSIF trim(p_leave_year) ~ '^\d{4}-\d{4}$' THEN
    v_start_year := split_part(trim(p_leave_year), '-', 1)::INTEGER;
    v_end_year := split_part(trim(p_leave_year), '-', 2)::INTEGER;
    IF v_end_year <> v_start_year + 1 THEN
      RAISE EXCEPTION 'Invalid leave_year span "%". End year must be start year + 1.', p_leave_year;
    END IF;
  ELSE
    RAISE EXCEPTION 'Invalid leave_year format "%". Expected YYYY or YYYY-YYYY.', p_leave_year;
  END IF;

  IF v_start_year < 2020 OR v_start_year > 2100 THEN
    RAISE EXCEPTION 'Leave year % out of supported range (2020..2100).', v_start_year;
  END IF;

  RETURN v_start_year;
END;
$$;

-- ============================================================================
-- 2. Authoritative Per-Financial-Year Balances (public.leave_year_balances)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.leave_year_balances (
  id TEXT PRIMARY KEY DEFAULT ('lyb-' || gen_random_uuid()::TEXT),
  employee_id TEXT NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  employee_code TEXT NOT NULL,
  leave_year INTEGER NOT NULL CHECK (leave_year BETWEEN 2020 AND 2100),
  fy_start DATE NOT NULL,
  fy_end DATE NOT NULL,

  casual_leave_total INTEGER NOT NULL DEFAULT 10 CHECK (casual_leave_total = 10),
  casual_leave_used INTEGER NOT NULL DEFAULT 0 CHECK (casual_leave_used >= 0 AND casual_leave_used <= 10),
  casual_leave_available INTEGER NOT NULL DEFAULT 10 CHECK (casual_leave_available >= 0 AND casual_leave_available <= 10),

  earned_leave_annual_credit INTEGER NOT NULL DEFAULT 15 CHECK (earned_leave_annual_credit = 15),
  earned_leave_carry_forward INTEGER NOT NULL DEFAULT 0 CHECK (earned_leave_carry_forward >= 0 AND earned_leave_carry_forward <= 7),
  earned_leave_used INTEGER NOT NULL DEFAULT 0 CHECK (earned_leave_used >= 0 AND earned_leave_used <= 22),
  earned_leave_available INTEGER NOT NULL DEFAULT 15 CHECK (earned_leave_available >= 0 AND earned_leave_available <= 22),

  sick_leave_total INTEGER NOT NULL DEFAULT 10 CHECK (sick_leave_total = 10),
  sick_leave_used INTEGER NOT NULL DEFAULT 0 CHECK (sick_leave_used >= 0 AND sick_leave_used <= 10),
  sick_leave_available INTEGER NOT NULL DEFAULT 10 CHECK (sick_leave_available >= 0 AND sick_leave_available <= 10),

  is_closed BOOLEAN NOT NULL DEFAULT false,
  closed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT chk_lyb_fy_bounds CHECK (fy_start = make_date(leave_year, 4, 1) AND fy_end = make_date(leave_year + 1, 3, 31)),
  CONSTRAINT chk_lyb_cl_equation CHECK (casual_leave_used + casual_leave_available = casual_leave_total),
  CONSTRAINT chk_lyb_sl_equation CHECK (sick_leave_used + sick_leave_available = sick_leave_total),
  CONSTRAINT chk_lyb_el_equation CHECK (earned_leave_used + earned_leave_available = earned_leave_annual_credit + earned_leave_carry_forward),
  CONSTRAINT uq_lyb_employee_year UNIQUE (employee_id, leave_year)
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_lyb_employee_code_year_ci
  ON public.leave_year_balances (UPPER(employee_code), leave_year);

CREATE INDEX IF NOT EXISTS idx_lyb_leave_year_open
  ON public.leave_year_balances (leave_year, is_closed);

CREATE OR REPLACE FUNCTION public.fn_touch_leave_year_balance_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_year_balances_updated_at ON public.leave_year_balances;
CREATE TRIGGER trg_leave_year_balances_updated_at
  BEFORE UPDATE ON public.leave_year_balances
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_touch_leave_year_balance_updated_at();

-- ============================================================================
-- 3. Append-Only Leave Balance Audit Ledger (public.leave_balance_ledger)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.leave_balance_ledger (
  id TEXT PRIMARY KEY DEFAULT ('lbl-' || gen_random_uuid()::TEXT),
  employee_id TEXT NOT NULL REFERENCES public.employees(id) ON DELETE RESTRICT,
  employee_code TEXT NOT NULL,
  leave_year INTEGER NOT NULL CHECK (leave_year BETWEEN 2020 AND 2100),
  category TEXT NOT NULL CHECK (category IN ('CL', 'SL', 'EL')),
  transaction_type TEXT NOT NULL CHECK (
    transaction_type IN (
      'OPENING_CREDIT',
      'CARRY_FORWARD',
      'YEAR_END_EXPIRY',
      'APPROVAL_DEDUCTION',
      'HISTORICAL_USAGE_ADJUSTMENT',
      'MANUAL_ADJUSTMENT'
    )
  ),
  quantity INTEGER NOT NULL,
  balance_after INTEGER NOT NULL CHECK (balance_after >= 0),
  source TEXT NOT NULL CHECK (length(trim(source)) > 0),
  reference_application_id TEXT REFERENCES public.leave_applications(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL UNIQUE,
  actor_employee_id TEXT REFERENCES public.employees(id) ON DELETE RESTRICT,
  operator_context TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_lbl_employee_year
  ON public.leave_balance_ledger (employee_id, leave_year, created_at DESC);

CREATE OR REPLACE FUNCTION public.fn_guard_leave_balance_ledger_immutable()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  RAISE EXCEPTION 'public.leave_balance_ledger is append-only; % operations are not permitted', TG_OP;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_balance_ledger_immutable ON public.leave_balance_ledger;
CREATE TRIGGER trg_leave_balance_ledger_immutable
  BEFORE UPDATE OR DELETE ON public.leave_balance_ledger
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_leave_balance_ledger_immutable();

-- ============================================================================
-- 4. Harden Existing public.leave_balances Projection Table
-- ============================================================================

DO $$
DECLARE
  v_dup_count INTEGER;
BEGIN
  SELECT COUNT(*)
    INTO v_dup_count
    FROM (
      SELECT UPPER(TRIM(employee_code))
        FROM public.leave_balances
       GROUP BY 1
      HAVING COUNT(*) > 1
    ) d;

  IF v_dup_count > 0 THEN
    RAISE EXCEPTION 'Case-insensitive duplicate employee_code rows detected in public.leave_balances (%). Resolve duplicates before migration.', v_dup_count;
  END IF;
END;
$$;

UPDATE public.leave_balances
   SET employee_code = UPPER(TRIM(employee_code))
 WHERE employee_code IS DISTINCT FROM UPPER(TRIM(employee_code));

ALTER TABLE public.leave_balances
  ALTER COLUMN casual_leave_available SET DEFAULT 10,
  ALTER COLUMN casual_leave_total SET DEFAULT 10,
  ALTER COLUMN earned_leave_available SET DEFAULT 15,
  ALTER COLUMN earned_leave_total SET DEFAULT 15,
  ALTER COLUMN sick_leave_available SET DEFAULT 10,
  ALTER COLUMN sick_leave_total SET DEFAULT 10;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_lb_cl_total') THEN
    ALTER TABLE public.leave_balances ADD CONSTRAINT chk_lb_cl_total CHECK (casual_leave_total = 10);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_lb_sl_total') THEN
    ALTER TABLE public.leave_balances ADD CONSTRAINT chk_lb_sl_total CHECK (sick_leave_total = 10);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_lb_el_total') THEN
    ALTER TABLE public.leave_balances ADD CONSTRAINT chk_lb_el_total CHECK (earned_leave_total BETWEEN 15 AND 22);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_lb_cl_avail') THEN
    ALTER TABLE public.leave_balances ADD CONSTRAINT chk_lb_cl_avail CHECK (casual_leave_available BETWEEN 0 AND casual_leave_total);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_lb_sl_avail') THEN
    ALTER TABLE public.leave_balances ADD CONSTRAINT chk_lb_sl_avail CHECK (sick_leave_available BETWEEN 0 AND sick_leave_total);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_lb_el_avail') THEN
    ALTER TABLE public.leave_balances ADD CONSTRAINT chk_lb_el_avail CHECK (earned_leave_available BETWEEN 0 AND earned_leave_total);
  END IF;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_leave_balances_employee_code_ci
  ON public.leave_balances (UPPER(employee_code));

-- ============================================================================
-- 5. Active-FY Projection Sync & Employee Provisioning / Reactivation
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_sync_active_leave_balance_projection(
  p_employee_code TEXT,
  p_leave_year INTEGER
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_lyb public.leave_year_balances%ROWTYPE;
BEGIN
  IF p_leave_year <> public.fn_current_leave_year() THEN
    RETURN;
  END IF;

  SELECT *
    INTO STRICT v_lyb
    FROM public.leave_year_balances
   WHERE UPPER(employee_code) = UPPER(TRIM(p_employee_code))
     AND leave_year = p_leave_year;

  INSERT INTO public.leave_balances (
    id,
    employee_code,
    casual_leave_available,
    casual_leave_total,
    earned_leave_available,
    earned_leave_total,
    sick_leave_available,
    sick_leave_total,
    updated_at
  )
  VALUES (
    'lb-' || LOWER(v_lyb.employee_code),
    UPPER(v_lyb.employee_code),
    v_lyb.casual_leave_available,
    v_lyb.casual_leave_total,
    v_lyb.earned_leave_available,
    v_lyb.earned_leave_annual_credit + v_lyb.earned_leave_carry_forward,
    v_lyb.sick_leave_available,
    v_lyb.sick_leave_total,
    now()
  )
  ON CONFLICT (UPPER(employee_code)) DO UPDATE SET
    casual_leave_available = EXCLUDED.casual_leave_available,
    casual_leave_total = EXCLUDED.casual_leave_total,
    earned_leave_available = EXCLUDED.earned_leave_available,
    earned_leave_total = EXCLUDED.earned_leave_total,
    sick_leave_available = EXCLUDED.sick_leave_available,
    sick_leave_total = EXCLUDED.sick_leave_total,
    updated_at = now();
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_provision_leave_balance_for_employee(
  p_employee_id TEXT,
  p_employee_code TEXT,
  p_source TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_fy INTEGER;
  v_fy_start DATE;
  v_fy_end DATE;
  v_code_norm TEXT;
  v_is_active BOOLEAN;
BEGIN
  v_code_norm := UPPER(TRIM(p_employee_code));
  v_fy := public.fn_current_leave_year();

  SELECT e.is_active
    INTO STRICT v_is_active
    FROM public.employees e
   WHERE e.id = p_employee_id;

  IF COALESCE(v_is_active, false) = false THEN
    RETURN;
  END IF;

  SELECT fy_start, fy_end
    INTO STRICT v_fy_start, v_fy_end
    FROM public.fn_leave_year_bounds(v_fy);

  -- On reactivation, fail closed if a preserved leave_balances row exists without an authoritative FY record
  IF p_source = 'REACTIVATION_TRIGGER'
     AND NOT EXISTS (
       SELECT 1 FROM public.leave_year_balances lyb
        WHERE lyb.employee_id = p_employee_id AND lyb.leave_year = v_fy
     )
     AND EXISTS (
       SELECT 1 FROM public.leave_balances lb WHERE UPPER(TRIM(lb.employee_code)) = v_code_norm
     )
  THEN
    RAISE EXCEPTION 'Cannot auto-provision FY % for reactivated employee %: preserved leave_balances row exists without a % leave_year_balances record. Complete HR reconciliation first.',
      v_fy, v_code_norm, v_fy;
  END IF;

  INSERT INTO public.leave_year_balances (
    employee_id, employee_code, leave_year, fy_start, fy_end,
    casual_leave_total, casual_leave_used, casual_leave_available,
    earned_leave_annual_credit, earned_leave_carry_forward, earned_leave_used, earned_leave_available,
    sick_leave_total, sick_leave_used, sick_leave_available
  )
  VALUES (
    p_employee_id, v_code_norm, v_fy, v_fy_start, v_fy_end,
    10, 0, 10,
    15, 0, 0, 15,
    10, 0, 10
  )
  ON CONFLICT (employee_id, leave_year) DO NOTHING;

  -- Only credit ledger & sync if a new FY row was actually provisioned
  IF FOUND THEN
    INSERT INTO public.leave_balance_ledger (
      employee_id, employee_code, leave_year, category,
      transaction_type, quantity, balance_after, source, idempotency_key, notes
    )
    VALUES
      (
        p_employee_id, v_code_norm, v_fy, 'CL',
        'OPENING_CREDIT', 10, 10, p_source, 'OPENING_CREDIT:' || p_employee_id || ':' || v_fy || ':CL',
        'Uniform annual entitlement'
      ),
      (
        p_employee_id, v_code_norm, v_fy, 'EL',
        'OPENING_CREDIT', 15, 15, p_source, 'OPENING_CREDIT:' || p_employee_id || ':' || v_fy || ':EL',
        'Uniform annual entitlement'
      ),
      (
        p_employee_id, v_code_norm, v_fy, 'SL',
        'OPENING_CREDIT', 10, 10, p_source, 'OPENING_CREDIT:' || p_employee_id || ':' || v_fy || ':SL',
        'Uniform annual entitlement'
      )
    ON CONFLICT (idempotency_key) DO NOTHING;

    PERFORM public.fn_sync_active_leave_balance_projection(v_code_norm, v_fy);
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_trg_provision_leave_balance_on_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF COALESCE(NEW.is_active, false) = true THEN
    PERFORM public.fn_provision_leave_balance_for_employee(NEW.id, NEW.employee_code, 'ONBOARDING_TRIGGER');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_employees_provision_leave_balance ON public.employees;
CREATE TRIGGER trg_employees_provision_leave_balance
  AFTER INSERT ON public.employees
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_trg_provision_leave_balance_on_insert();

CREATE OR REPLACE FUNCTION public.fn_trg_provision_leave_balance_on_reactivation()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
BEGIN
  IF COALESCE(OLD.is_active, false) = false AND COALESCE(NEW.is_active, false) = true THEN
    PERFORM public.fn_provision_leave_balance_for_employee(NEW.id, NEW.employee_code, 'REACTIVATION_TRIGGER');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_employees_reactivate_leave_balance ON public.employees;
CREATE TRIGGER trg_employees_reactivate_leave_balance
  AFTER UPDATE OF is_active ON public.employees
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_trg_provision_leave_balance_on_reactivation();

-- ============================================================================
-- 6. Employee-Specific & Company-Wide Idempotent FY Rollover
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_rollover_employee_financial_year(
  p_employee_id TEXT,
  p_closing_fy INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_today_ist DATE := (now() AT TIME ZONE 'Asia/Kolkata')::DATE;
  v_opening_fy INTEGER := p_closing_fy + 1;
  v_close_start DATE;
  v_close_end DATE;
  v_open_start DATE;
  v_open_end DATE;
  v_rec RECORD;
  v_open_exists BOOLEAN := false;
  v_el_cf INTEGER;
  v_el_expired INTEGER;
  v_closed_count INTEGER := 0;
  v_opened_count INTEGER := 0;
  v_status TEXT := 'PROCESSED';
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('reppulse_fn_rollover_employee_fy:' || COALESCE(p_employee_id, '')));

  SELECT fy_start, fy_end INTO STRICT v_close_start, v_close_end
    FROM public.fn_leave_year_bounds(p_closing_fy);

  SELECT fy_start, fy_end INTO STRICT v_open_start, v_open_end
    FROM public.fn_leave_year_bounds(v_opening_fy);

  IF v_today_ist <= v_close_end THEN
    RAISE EXCEPTION 'Cannot close financial year % before its end date (%). Current Asia/Kolkata date is %.',
      p_closing_fy, v_close_end, v_today_ist;
  END IF;

  IF v_open_start > v_today_ist THEN
    RAISE EXCEPTION 'Cannot open future financial year % before % (Asia/Kolkata).',
      v_opening_fy, v_open_start;
  END IF;

  -- Lock closing-year and (if present) opening-year rows in deterministic order
  SELECT lyb.*, e.is_active
    INTO v_rec
    FROM public.leave_year_balances lyb
    JOIN public.employees e ON e.id = lyb.employee_id
   WHERE lyb.employee_id = p_employee_id
     AND lyb.leave_year = p_closing_fy
     FOR UPDATE OF lyb;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'employee_id', p_employee_id,
      'closing_fy', p_closing_fy,
      'opening_fy', v_opening_fy,
      'closed', 0,
      'opened', 0,
      'status', 'MISSING_CLOSING_ROW'
    );
  END IF;

  PERFORM 1
     FROM public.leave_year_balances lyb_open
    WHERE lyb_open.employee_id = p_employee_id
      AND lyb_open.leave_year = v_opening_fy
      FOR UPDATE;
  v_open_exists := FOUND;

  v_el_cf := LEAST(7, GREATEST(0, v_rec.earned_leave_available));
  v_el_expired := GREATEST(0, v_rec.earned_leave_available - v_el_cf);

  IF NOT v_rec.is_closed THEN
    IF v_rec.casual_leave_available > 0 THEN
      INSERT INTO public.leave_balance_ledger (
        employee_id, employee_code, leave_year, category,
        transaction_type, quantity, balance_after, source, idempotency_key, operator_context, notes
      )
      VALUES (
        v_rec.employee_id, v_rec.employee_code, p_closing_fy, 'CL',
        'YEAR_END_EXPIRY', -v_rec.casual_leave_available, 0, 'FY_ROLLOVER',
        'YEAR_END_EXPIRY:' || v_rec.employee_id || ':' || p_closing_fy || ':CL',
        'SYSTEM:' || current_user, 'March 31 unused CL expiry'
      )
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;

    IF v_rec.sick_leave_available > 0 THEN
      INSERT INTO public.leave_balance_ledger (
        employee_id, employee_code, leave_year, category,
        transaction_type, quantity, balance_after, source, idempotency_key, operator_context, notes
      )
      VALUES (
        v_rec.employee_id, v_rec.employee_code, p_closing_fy, 'SL',
        'YEAR_END_EXPIRY', -v_rec.sick_leave_available, 0, 'FY_ROLLOVER',
        'YEAR_END_EXPIRY:' || v_rec.employee_id || ':' || p_closing_fy || ':SL',
        'SYSTEM:' || current_user, 'March 31 unused SL expiry'
      )
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;

    IF v_el_expired > 0 THEN
      INSERT INTO public.leave_balance_ledger (
        employee_id, employee_code, leave_year, category,
        transaction_type, quantity, balance_after, source, idempotency_key, operator_context, notes
      )
      VALUES (
        v_rec.employee_id, v_rec.employee_code, p_closing_fy, 'EL',
        'YEAR_END_EXPIRY', -v_el_expired, v_el_cf, 'FY_ROLLOVER',
        'YEAR_END_EXPIRY:' || v_rec.employee_id || ':' || p_closing_fy || ':EL',
        'SYSTEM:' || current_user, 'March 31 EL excess above 7-day carry-forward cap expired'
      )
      ON CONFLICT (idempotency_key) DO NOTHING;
    END IF;

    UPDATE public.leave_year_balances
       SET is_closed = true,
           closed_at = now(),
           updated_at = now()
     WHERE id = v_rec.id;

    v_closed_count := 1;
  END IF;

  -- Exclude inactive employees from new financial-year credits
  IF COALESCE(v_rec.is_active, false) = false THEN
    v_status := 'SKIPPED_INACTIVE';
  ELSIF v_open_exists THEN
    v_status := 'SKIPPED_ALREADY_OPEN';
  ELSE
    INSERT INTO public.leave_year_balances (
      employee_id, employee_code, leave_year, fy_start, fy_end,
      casual_leave_total, casual_leave_used, casual_leave_available,
      earned_leave_annual_credit, earned_leave_carry_forward, earned_leave_used, earned_leave_available,
      sick_leave_total, sick_leave_used, sick_leave_available
    )
    VALUES (
      v_rec.employee_id, v_rec.employee_code, v_opening_fy, v_open_start, v_open_end,
      10, 0, 10,
      15, v_el_cf, 0, 15 + v_el_cf,
      10, 0, 10
    )
    ON CONFLICT (employee_id, leave_year) DO NOTHING;

    IF FOUND THEN
      IF v_el_cf > 0 THEN
        INSERT INTO public.leave_balance_ledger (
          employee_id, employee_code, leave_year, category,
          transaction_type, quantity, balance_after, source, idempotency_key, operator_context, notes
        )
        VALUES (
          v_rec.employee_id, v_rec.employee_code, v_opening_fy, 'EL',
          'CARRY_FORWARD', v_el_cf, v_el_cf, 'FY_ROLLOVER',
          'CARRY_FORWARD:' || v_rec.employee_id || ':' || v_opening_fy || ':EL',
          'SYSTEM:' || current_user, 'EL carry-forward from FY ' || p_closing_fy || ' (capped at 7)'
        )
        ON CONFLICT (idempotency_key) DO NOTHING;
      END IF;

      INSERT INTO public.leave_balance_ledger (
        employee_id, employee_code, leave_year, category,
        transaction_type, quantity, balance_after, source, idempotency_key, operator_context, notes
      )
      VALUES
        (
          v_rec.employee_id, v_rec.employee_code, v_opening_fy, 'CL',
          'OPENING_CREDIT', 10, 10, 'FY_ROLLOVER',
          'OPENING_CREDIT:' || v_rec.employee_id || ':' || v_opening_fy || ':CL',
          'SYSTEM:' || current_user, 'Annual FY credit'
        ),
        (
          v_rec.employee_id, v_rec.employee_code, v_opening_fy, 'EL',
          'OPENING_CREDIT', 15, 15 + v_el_cf, 'FY_ROLLOVER',
          'OPENING_CREDIT:' || v_rec.employee_id || ':' || v_opening_fy || ':EL',
          'SYSTEM:' || current_user, 'Annual FY credit added to carry-forward'
        ),
        (
          v_rec.employee_id, v_rec.employee_code, v_opening_fy, 'SL',
          'OPENING_CREDIT', 10, 10, 'FY_ROLLOVER',
          'OPENING_CREDIT:' || v_rec.employee_id || ':' || v_opening_fy || ':SL',
          'SYSTEM:' || current_user, 'Annual FY credit'
        )
      ON CONFLICT (idempotency_key) DO NOTHING;

      PERFORM public.fn_sync_active_leave_balance_projection(v_rec.employee_code, v_opening_fy);
      v_opened_count := 1;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'employee_id', p_employee_id,
    'closing_fy', p_closing_fy,
    'opening_fy', v_opening_fy,
    'closed', v_closed_count,
    'opened', v_opened_count,
    'status', v_status
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.fn_rollover_financial_year(
  p_closing_fy INTEGER
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_today_ist DATE := (now() AT TIME ZONE 'Asia/Kolkata')::DATE;
  v_opening_fy INTEGER := p_closing_fy + 1;
  v_close_start DATE;
  v_close_end DATE;
  v_open_start DATE;
  v_open_end DATE;
  v_rec RECORD;
  v_res JSONB;
  v_closed_count INTEGER := 0;
  v_opened_count INTEGER := 0;
  v_skipped_inactive TEXT[] := ARRAY[]::TEXT[];
  v_skipped_already_open TEXT[] := ARRAY[]::TEXT[];
  v_errors JSONB := '[]'::JSONB;
BEGIN
  IF COALESCE(auth.role(), '') IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'Unauthorized: fn_rollover_financial_year requires privileged service_role execution.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('reppulse_fn_rollover_financial_year'));

  SELECT fy_start, fy_end INTO STRICT v_close_start, v_close_end
    FROM public.fn_leave_year_bounds(p_closing_fy);

  SELECT fy_start, fy_end INTO STRICT v_open_start, v_open_end
    FROM public.fn_leave_year_bounds(v_opening_fy);

  IF v_today_ist <= v_close_end THEN
    RAISE EXCEPTION 'Cannot close financial year % before its end date (%). Current Asia/Kolkata date is %.',
      p_closing_fy, v_close_end, v_today_ist;
  END IF;

  IF v_open_start > v_today_ist THEN
    RAISE EXCEPTION 'Cannot open future financial year % before % (Asia/Kolkata).',
      v_opening_fy, v_open_start;
  END IF;

  FOR v_rec IN
    SELECT lyb.employee_id, lyb.employee_code
      FROM public.leave_year_balances lyb
     WHERE lyb.leave_year = p_closing_fy
     ORDER BY lyb.employee_id
  LOOP
    BEGIN
      v_res := public.fn_rollover_employee_financial_year(v_rec.employee_id, p_closing_fy);
      v_closed_count := v_closed_count + COALESCE((v_res->>'closed')::INTEGER, 0);
      v_opened_count := v_opened_count + COALESCE((v_res->>'opened')::INTEGER, 0);
      IF (v_res->>'status') = 'SKIPPED_INACTIVE' THEN
        v_skipped_inactive := array_append(v_skipped_inactive, v_rec.employee_code);
      ELSIF (v_res->>'status') = 'SKIPPED_ALREADY_OPEN' THEN
        v_skipped_already_open := array_append(v_skipped_already_open, v_rec.employee_code);
      END IF;
    EXCEPTION WHEN OTHERS THEN
      v_errors := v_errors || jsonb_build_array(
        jsonb_build_object(
          'employee_id', v_rec.employee_id,
          'employee_code', v_rec.employee_code,
          'error', SQLERRM,
          'sqlstate', SQLSTATE
        )
      );
    END;
  END LOOP;

  RETURN jsonb_build_object(
    'closing_fy', p_closing_fy,
    'opening_fy', v_opening_fy,
    'employees_closed', v_closed_count,
    'employees_opened', v_opened_count,
    'skipped_inactive', to_jsonb(v_skipped_inactive),
    'skipped_already_open', to_jsonb(v_skipped_already_open),
    'errors', v_errors
  );
END;
$$;

-- ============================================================================
-- 7. Leave Application Policy Guard & Approval-Ledger Atomic Sync
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_guard_leave_application_policy()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_start_fy INTEGER;
  v_end_fy INTEGER;
  v_current_fy INTEGER;
  v_lyb_closed BOOLEAN;
BEGIN
  IF NEW.leave_category NOT IN ('CL', 'SL', 'EL') THEN
    RAISE EXCEPTION 'Unsupported leave category: %', NEW.leave_category;
  END IF;

  IF NEW.end_date < NEW.start_date THEN
    RAISE EXCEPTION 'End date (%) cannot be earlier than start date (%).', NEW.end_date, NEW.start_date;
  END IF;

  IF NEW.total_days <> ((NEW.end_date - NEW.start_date) + 1) THEN
    RAISE EXCEPTION 'total_days (%) must equal inclusive calendar days (%).', NEW.total_days, (NEW.end_date - NEW.start_date) + 1;
  END IF;

  v_start_fy := public.fn_leave_year_for_date(NEW.start_date);
  v_end_fy := public.fn_leave_year_for_date(NEW.end_date);
  v_current_fy := public.fn_current_leave_year();

  IF v_start_fy <> v_end_fy THEN
    RAISE EXCEPTION 'Leave application (% to %) cannot span financial years (% and %). Submit two separate applications.',
      NEW.start_date, NEW.end_date, v_start_fy, v_end_fy;
  END IF;

  IF v_start_fy < v_current_fy THEN
    RAISE EXCEPTION 'Leave applications for past financial year % cannot be submitted (current financial year is %).',
      v_start_fy, v_current_fy;
  END IF;

  IF v_start_fy > v_current_fy THEN
    RAISE EXCEPTION 'Leave applications for future financial year % cannot be submitted until April 1 when that year''s balance is opened.',
      v_start_fy;
  END IF;

  SELECT lyb.is_closed
    INTO v_lyb_closed
    FROM public.leave_year_balances lyb
   WHERE lyb.employee_id = NEW.employee_id
     AND lyb.leave_year = v_start_fy;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No leave balance has been opened for employee % in financial year %.',
      NEW.employee_code, v_start_fy;
  END IF;

  IF v_lyb_closed THEN
    RAISE EXCEPTION 'Cannot submit new leave application for closed financial year %.', v_start_fy;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_leave_applications_policy_guard ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_policy_guard
  BEFORE INSERT OR UPDATE OF employee_id, leave_category, start_date, end_date, total_days
  ON public.leave_applications
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_leave_application_policy();

CREATE OR REPLACE FUNCTION public.fn_sync_leave_balance_on_review()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_fy INTEGER;
  v_current_fy INTEGER := public.fn_current_leave_year();
  v_lyb public.leave_year_balances%ROWTYPE;
  v_lb_id TEXT;
  v_avail INTEGER;
  v_new_avail INTEGER;
BEGIN
  IF (OLD.status = 'PENDING' AND NEW.status = 'APPROVED') THEN
    v_fy := public.fn_leave_year_for_date(NEW.start_date);

    IF v_fy <> public.fn_leave_year_for_date(NEW.end_date) THEN
      RAISE EXCEPTION 'Cannot approve cross-financial-year leave application (% to %)', NEW.start_date, NEW.end_date;
    END IF;

    IF v_fy < v_current_fy THEN
      RAISE EXCEPTION 'Cannot approve leave application for past financial year % (current financial year is %). Employee must submit a new application in the active financial year.',
        v_fy, v_current_fy;
    END IF;

    IF v_fy > v_current_fy THEN
      RAISE EXCEPTION 'Cannot approve leave application for future financial year % before April 1.',
        v_fy;
    END IF;

    -- Lock authoritative FY balance first
    SELECT *
      INTO STRICT v_lyb
      FROM public.leave_year_balances
     WHERE employee_id = NEW.employee_id
       AND leave_year = v_fy
       FOR UPDATE;

    IF v_lyb.is_closed THEN
      RAISE EXCEPTION 'Cannot approve leave application for closed financial year %. Employee must submit a new application in the active financial year.',
        v_fy;
    END IF;

    -- Lock active projection row in deterministic order
    SELECT id
      INTO STRICT v_lb_id
      FROM public.leave_balances
     WHERE UPPER(employee_code) = UPPER(NEW.employee_code)
       FOR UPDATE;

    IF NEW.leave_category = 'CL' THEN
      v_avail := v_lyb.casual_leave_available;
    ELSIF NEW.leave_category = 'SL' THEN
      v_avail := v_lyb.sick_leave_available;
    ELSIF NEW.leave_category = 'EL' THEN
      v_avail := v_lyb.earned_leave_available;
    ELSE
      RAISE EXCEPTION 'Unsupported leave category: %', NEW.leave_category;
    END IF;

    IF v_avail < NEW.total_days THEN
      RAISE EXCEPTION 'Insufficient % leave balance for % in FY %: available %, requested %',
        NEW.leave_category, NEW.employee_code, v_fy, v_avail, NEW.total_days;
    END IF;

    v_new_avail := v_avail - NEW.total_days;

    IF NEW.leave_category = 'CL' THEN
      UPDATE public.leave_year_balances
         SET casual_leave_used = casual_leave_used + NEW.total_days,
             casual_leave_available = v_new_avail,
             updated_at = now()
       WHERE id = v_lyb.id;
    ELSIF NEW.leave_category = 'SL' THEN
      UPDATE public.leave_year_balances
         SET sick_leave_used = sick_leave_used + NEW.total_days,
             sick_leave_available = v_new_avail,
             updated_at = now()
       WHERE id = v_lyb.id;
    ELSIF NEW.leave_category = 'EL' THEN
      UPDATE public.leave_year_balances
         SET earned_leave_used = earned_leave_used + NEW.total_days,
             earned_leave_available = v_new_avail,
             updated_at = now()
       WHERE id = v_lyb.id;
    END IF;

    INSERT INTO public.leave_balance_ledger (
      employee_id, employee_code, leave_year, category,
      transaction_type, quantity, balance_after, source,
      reference_application_id, idempotency_key, actor_employee_id, notes
    )
    VALUES (
      NEW.employee_id, UPPER(NEW.employee_code), v_fy, NEW.leave_category,
      'APPROVAL_DEDUCTION', -NEW.total_days, v_new_avail, 'APPLICATION_APPROVAL',
      NEW.id, 'APPROVAL_DEDUCTION:' || NEW.id, NEW.reviewed_by_employee_id,
      'Deducted on leave approval'
    );

    PERFORM public.fn_sync_active_leave_balance_projection(NEW.employee_code, v_fy);
  END IF;

  RETURN NEW;
END;
$$;

-- Reconcile and attach the atomic approval deduction trigger (stable name, no duplicates)
DROP TRIGGER IF EXISTS trg_leave_applications_balance_sync ON public.leave_applications;
CREATE TRIGGER trg_leave_applications_balance_sync
  AFTER UPDATE OF status ON public.leave_applications
  FOR EACH ROW
  WHEN (OLD.status = 'PENDING' AND NEW.status = 'APPROVED')
  EXECUTE FUNCTION public.fn_sync_leave_balance_on_review();

-- ============================================================================
-- 8. HR-Verified Backfill Helper (For Employees Missing Initial Balances)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_backfill_verified_fy_balance(
  p_employee_code TEXT,
  p_leave_year TEXT,
  p_cl_used INTEGER,
  p_el_used INTEGER,
  p_sl_used INTEGER,
  p_verification_note TEXT
)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_emp RECORD;
  v_fy INTEGER;
  v_fy_start DATE;
  v_fy_end DATE;
  v_current_fy INTEGER := public.fn_current_leave_year();
  v_session_emp_id TEXT;
  v_actor RECORD;
  v_operator_ctx TEXT;
  v_cl_avail INTEGER;
  v_el_avail INTEGER;
  v_sl_avail INTEGER;
  v_year_already_closed BOOLEAN := false;
  v_iter_fy INTEGER;
  v_roll_res JSONB;
  v_roll_status TEXT;
BEGIN
  -- Derive actor strictly from a verified authenticated administrator session (fail closed)
  IF auth.role() IS DISTINCT FROM 'authenticated' THEN
    RAISE EXCEPTION 'Unauthorized: fn_backfill_verified_fy_balance requires a verified authenticated administrator session (role=%).', COALESCE(auth.role(), 'NULL');
  END IF;

  v_session_emp_id := public.fn_current_employee_id();
  IF v_session_emp_id IS NULL OR length(trim(v_session_emp_id)) = 0 THEN
    RAISE EXCEPTION 'Unauthorized: verified human administrator identity (fn_current_employee_id) is required.';
  END IF;

  SELECT id, name, role, is_active
    INTO v_actor
    FROM public.employees
   WHERE id = v_session_emp_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'HR actor employee % does not exist.', v_session_emp_id;
  END IF;

  IF COALESCE(v_actor.is_active, false) = false OR v_actor.role <> 'SUPER_ADMIN' THEN
    RAISE EXCEPTION 'Unauthorized: employee % (role %, active %) is not an active SUPER_ADMIN administrator.',
      v_actor.id, v_actor.role, v_actor.is_active;
  END IF;

  IF p_verification_note IS NULL OR length(trim(p_verification_note)) = 0 THEN
    RAISE EXCEPTION 'HR verification note is required before backfilling leave balance.';
  END IF;

  IF p_cl_used < 0 OR p_cl_used > 10 OR p_el_used < 0 OR p_el_used > 15 OR p_sl_used < 0 OR p_sl_used > 10 THEN
    RAISE EXCEPTION 'Verified usage out of bounds (CL 0..10, EL 0..15, SL 0..10).';
  END IF;

  v_operator_ctx := 'VERIFIED_ADMIN_SESSION:' || v_actor.id || ' (' || v_actor.name || ', ' || v_actor.role || ')';
  v_fy := public.fn_parse_leave_year_text(p_leave_year);

  IF v_fy > v_current_fy THEN
    RAISE EXCEPTION 'Cannot backfill future financial year % (current FY is %).', v_fy, v_current_fy;
  END IF;

  SELECT fy_start, fy_end INTO STRICT v_fy_start, v_fy_end
    FROM public.fn_leave_year_bounds(v_fy);

  SELECT id, UPPER(TRIM(employee_code)) AS code, is_active
    INTO STRICT v_emp
    FROM public.employees
   WHERE UPPER(TRIM(employee_code)) = UPPER(TRIM(p_employee_code));

  IF COALESCE(v_emp.is_active, false) = false THEN
    RAISE EXCEPTION 'Cannot backfill FY % for inactive employee %: inactive employees are excluded from new financial-year entitlements and require an explicit HR historical-record decision.',
      v_fy, v_emp.code;
  END IF;

  v_cl_avail := 10 - p_cl_used;
  v_el_avail := 15 - p_el_used;
  v_sl_avail := 10 - p_sl_used;

  -- Lock employee-specific FY row order consistently before checking projection and inserting
  PERFORM pg_advisory_xact_lock(hashtext('reppulse_fn_rollover_employee_fy:' || v_emp.id));

  -- Reject if an existing leave_balances projection already exists (must undergo explicit HR reconciliation)
  IF EXISTS (
    SELECT 1
      FROM public.leave_balances lb
     WHERE UPPER(TRIM(lb.employee_code)) = v_emp.code
  ) THEN
    RAISE EXCEPTION 'Cannot run missing-balance backfill for employee %: an existing leave_balances projection already exists and must undergo explicit HR reconciliation rather than overwriting.',
      v_emp.code;
  END IF;

  INSERT INTO public.leave_year_balances (
    employee_id, employee_code, leave_year, fy_start, fy_end,
    casual_leave_total, casual_leave_used, casual_leave_available,
    earned_leave_annual_credit, earned_leave_carry_forward, earned_leave_used, earned_leave_available,
    sick_leave_total, sick_leave_used, sick_leave_available
  )
  VALUES (
    v_emp.id, v_emp.code, v_fy, v_fy_start, v_fy_end,
    10, p_cl_used, v_cl_avail,
    15, 0, p_el_used, v_el_avail,
    10, p_sl_used, v_sl_avail
  )
  ON CONFLICT (employee_id, leave_year) DO NOTHING;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Leave year balance already exists for % in FY %.', v_emp.code, v_fy;
  END IF;

  INSERT INTO public.leave_balance_ledger (
    employee_id, employee_code, leave_year, category,
    transaction_type, quantity, balance_after, source,
    idempotency_key, actor_employee_id, operator_context, notes
  )
  VALUES
    (v_emp.id, v_emp.code, v_fy, 'CL', 'OPENING_CREDIT', 10, 10, 'HR_VERIFIED_BACKFILL', 'OPENING_CREDIT:' || v_emp.id || ':' || v_fy || ':CL', v_actor.id, v_operator_ctx, p_verification_note),
    (v_emp.id, v_emp.code, v_fy, 'EL', 'OPENING_CREDIT', 15, 15, 'HR_VERIFIED_BACKFILL', 'OPENING_CREDIT:' || v_emp.id || ':' || v_fy || ':EL', v_actor.id, v_operator_ctx, p_verification_note),
    (v_emp.id, v_emp.code, v_fy, 'SL', 'OPENING_CREDIT', 10, 10, 'HR_VERIFIED_BACKFILL', 'OPENING_CREDIT:' || v_emp.id || ':' || v_fy || ':SL', v_actor.id, v_operator_ctx, p_verification_note)
  ON CONFLICT (idempotency_key) DO NOTHING;

  IF p_cl_used > 0 THEN
    INSERT INTO public.leave_balance_ledger (
      employee_id, employee_code, leave_year, category,
      transaction_type, quantity, balance_after, source,
      idempotency_key, actor_employee_id, operator_context, notes
    )
    VALUES (
      v_emp.id, v_emp.code, v_fy, 'CL',
      'HISTORICAL_USAGE_ADJUSTMENT', -p_cl_used, v_cl_avail, 'HR_VERIFIED_BACKFILL',
      'HIST_USAGE:' || v_emp.id || ':' || v_fy || ':CL', v_actor.id, v_operator_ctx, p_verification_note
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  IF p_el_used > 0 THEN
    INSERT INTO public.leave_balance_ledger (
      employee_id, employee_code, leave_year, category,
      transaction_type, quantity, balance_after, source,
      idempotency_key, actor_employee_id, operator_context, notes
    )
    VALUES (
      v_emp.id, v_emp.code, v_fy, 'EL',
      'HISTORICAL_USAGE_ADJUSTMENT', -p_el_used, v_el_avail, 'HR_VERIFIED_BACKFILL',
      'HIST_USAGE:' || v_emp.id || ':' || v_fy || ':EL', v_actor.id, v_operator_ctx, p_verification_note
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  IF p_sl_used > 0 THEN
    INSERT INTO public.leave_balance_ledger (
      employee_id, employee_code, leave_year, category,
      transaction_type, quantity, balance_after, source,
      idempotency_key, actor_employee_id, operator_context, notes
    )
    VALUES (
      v_emp.id, v_emp.code, v_fy, 'SL',
      'HISTORICAL_USAGE_ADJUSTMENT', -p_sl_used, v_sl_avail, 'HR_VERIFIED_BACKFILL',
      'HIST_USAGE:' || v_emp.id || ':' || v_fy || ':SL', v_actor.id, v_operator_ctx, p_verification_note
    )
    ON CONFLICT (idempotency_key) DO NOTHING;
  END IF;

  -- Employee-specific recovery when HR verification happens for a past FY or already-closed FY
  SELECT EXISTS (
    SELECT 1
      FROM public.leave_year_balances lyb
     WHERE lyb.employee_id = v_emp.id
       AND lyb.leave_year = v_fy
       AND lyb.is_closed = true
  ) INTO v_year_already_closed;

  IF v_fy < v_current_fy THEN
    v_iter_fy := v_fy;
    WHILE v_iter_fy < v_current_fy LOOP
      v_roll_res := public.fn_rollover_employee_financial_year(v_emp.id, v_iter_fy);
      v_roll_status := COALESCE(v_roll_res->>'status', 'UNKNOWN');

      IF v_roll_status IN ('MISSING_CLOSING_ROW', 'SKIPPED_INACTIVE') THEN
        RAISE EXCEPTION 'Recovery failed for employee % during FY % -> % rollover (status=%).',
          v_emp.code, v_iter_fy, v_iter_fy + 1, v_roll_status;
      END IF;

      -- Intermediate FYs must not be unexpectedly pre-existing or closed
      IF (v_iter_fy + 1) < v_current_fy THEN
        IF v_roll_status = 'SKIPPED_ALREADY_OPEN' THEN
          RAISE EXCEPTION 'Recovery failed for employee %: intermediate FY % already existed (status=SKIPPED_ALREADY_OPEN).',
            v_emp.code, v_iter_fy + 1;
        END IF;

        IF NOT EXISTS (
          SELECT 1
            FROM public.leave_year_balances lyb
           WHERE lyb.employee_id = v_emp.id
             AND lyb.leave_year = v_iter_fy + 1
             AND lyb.is_closed = false
        ) THEN
          RAISE EXCEPTION 'Recovery failed for employee %: intermediate FY % is missing or unexpectedly closed.',
            v_emp.code, v_iter_fy + 1;
        END IF;
      END IF;

      v_iter_fy := v_iter_fy + 1;
    END LOOP;

    IF NOT EXISTS (
      SELECT 1
        FROM public.leave_year_balances lyb
       WHERE lyb.employee_id = v_emp.id
         AND lyb.leave_year = v_current_fy
         AND lyb.is_closed = false
    ) THEN
      RAISE EXCEPTION 'Recovery failed: employee % does not have an open active FY % balance (missing or is_closed = true).',
        v_emp.code, v_current_fy;
    END IF;

    PERFORM public.fn_sync_active_leave_balance_projection(v_emp.code, v_current_fy);
  ELSIF v_year_already_closed THEN
    RAISE EXCEPTION 'Financial year % is already closed for employee %.', v_fy, v_emp.code;
  ELSE
    PERFORM public.fn_sync_active_leave_balance_projection(v_emp.code, v_fy);
  END IF;
END;
$$;

-- ============================================================================
-- 9. Least-Privilege Grants & Hardened RLS Policies
-- ============================================================================

REVOKE ALL ON TABLE public.leave_balances FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.leave_balances TO authenticated;
GRANT ALL ON TABLE public.leave_balances TO service_role;

ALTER TABLE public.leave_balances ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Allow full access for leave_balances" ON public.leave_balances;
DROP POLICY IF EXISTS leave_balances_select_owner_or_manager ON public.leave_balances;
CREATE POLICY leave_balances_select_owner_or_manager
  ON public.leave_balances
  FOR SELECT
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    OR public.fn_is_current_employee_ref(employee_code)
  );

REVOKE ALL ON TABLE public.leave_year_balances FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.leave_year_balances TO authenticated;
GRANT ALL ON TABLE public.leave_year_balances TO service_role;

ALTER TABLE public.leave_year_balances ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lyb_select_owner_or_manager ON public.leave_year_balances;
CREATE POLICY lyb_select_owner_or_manager
  ON public.leave_year_balances
  FOR SELECT
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    OR employee_id = public.fn_current_employee_id()
    OR public.fn_is_current_employee_ref(employee_code)
  );

REVOKE ALL ON TABLE public.leave_balance_ledger FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.leave_balance_ledger TO authenticated;
GRANT ALL ON TABLE public.leave_balance_ledger TO service_role;

ALTER TABLE public.leave_balance_ledger ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS lbl_select_owner_or_manager ON public.leave_balance_ledger;
CREATE POLICY lbl_select_owner_or_manager
  ON public.leave_balance_ledger
  FOR SELECT
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    OR employee_id = public.fn_current_employee_id()
    OR public.fn_is_current_employee_ref(employee_code)
  );

-- Pure date helpers (needed by authenticated INSERT/UPDATE triggers & RLS)
REVOKE ALL ON FUNCTION public.fn_leave_year_for_date(DATE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_leave_year_for_date(DATE) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_leave_year_bounds(INTEGER) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_leave_year_bounds(INTEGER) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_current_leave_year() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_current_leave_year() TO authenticated, service_role;

-- Internal helpers & trigger functions: zero direct execution privileges
REVOKE ALL ON FUNCTION public.fn_parse_leave_year_text(TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_touch_leave_year_balance_updated_at() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_guard_leave_balance_ledger_immutable() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_sync_active_leave_balance_projection(TEXT, INTEGER) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_provision_leave_balance_for_employee(TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_trg_provision_leave_balance_on_insert() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_trg_provision_leave_balance_on_reactivation() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_guard_leave_application_policy() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.fn_sync_leave_balance_on_review() FROM PUBLIC, anon, authenticated, service_role;

-- Privileged operational RPCs:
--   - Rollover RPCs: strictly service_role only
--   - HR Backfill RPC: authenticated only (strictly gated inside function to active SUPER_ADMIN session)
REVOKE ALL ON FUNCTION public.fn_rollover_employee_financial_year(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rollover_employee_financial_year(TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.fn_rollover_financial_year(INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_rollover_financial_year(INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.fn_backfill_verified_fy_balance(TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.fn_backfill_verified_fy_balance(TEXT, TEXT, INTEGER, INTEGER, INTEGER, TEXT) TO authenticated;

-- ============================================================================
-- 10. Safe FY 2026-2027 Reconciliation (Active Employees Only; Validated EL CF)
-- ============================================================================

DO $$
DECLARE
  v_fy INTEGER := public.fn_current_leave_year();
  v_fy_start DATE;
  v_fy_end DATE;
  v_rec RECORD;
  v_el_cf INTEGER;
  v_cl_used INTEGER;
  v_el_used INTEGER;
  v_sl_used INTEGER;
  v_inactive RECORD;
  v_missing RECORD;
BEGIN
  SELECT fy_start, fy_end INTO STRICT v_fy_start, v_fy_end
    FROM public.fn_leave_year_bounds(v_fy);

  -- Reconcile ONLY active employees who already have a leave_balances row (e.g., NLCL-0004, NLCL-0005)
  FOR v_rec IN
    SELECT e.id AS employee_id,
           UPPER(TRIM(e.employee_code)) AS employee_code,
           e.name,
           lb.casual_leave_available,
           lb.casual_leave_total,
           lb.earned_leave_available,
           lb.earned_leave_total,
           lb.sick_leave_available,
           lb.sick_leave_total
      FROM public.employees e
      JOIN public.leave_balances lb
        ON UPPER(TRIM(lb.employee_code)) = UPPER(TRIM(e.employee_code))
     WHERE COALESCE(e.is_active, false) = true
  LOOP
    v_el_cf := v_rec.earned_leave_total - 15;

    IF v_rec.casual_leave_total <> 10
       OR v_rec.casual_leave_available < 0 OR v_rec.casual_leave_available > 10
       OR v_rec.sick_leave_total <> 10
       OR v_rec.sick_leave_available < 0 OR v_rec.sick_leave_available > 10
       OR v_rec.earned_leave_total < 15 OR v_rec.earned_leave_total > 22
       OR v_rec.earned_leave_available < 0 OR v_rec.earned_leave_available > v_rec.earned_leave_total
    THEN
      RAISE NOTICE 'HR VERIFICATION REQUIRED: Employee % (%) has inconsistent leave_balances (CL %/%, EL %/%, SL %/%); reconciliation skipped pending HR resolution.',
        v_rec.employee_code, v_rec.name,
        v_rec.casual_leave_available, v_rec.casual_leave_total,
        v_rec.earned_leave_available, v_rec.earned_leave_total,
        v_rec.sick_leave_available, v_rec.sick_leave_total;
      CONTINUE;
    END IF;

    v_cl_used := 10 - v_rec.casual_leave_available;
    v_el_used := (15 + v_el_cf) - v_rec.earned_leave_available;
    v_sl_used := 10 - v_rec.sick_leave_available;

    INSERT INTO public.leave_year_balances (
      employee_id, employee_code, leave_year, fy_start, fy_end,
      casual_leave_total, casual_leave_used, casual_leave_available,
      earned_leave_annual_credit, earned_leave_carry_forward, earned_leave_used, earned_leave_available,
      sick_leave_total, sick_leave_used, sick_leave_available
    )
    VALUES (
      v_rec.employee_id, v_rec.employee_code, v_fy, v_fy_start, v_fy_end,
      10, v_cl_used, v_rec.casual_leave_available,
      15, v_el_cf, v_el_used, v_rec.earned_leave_available,
      10, v_sl_used, v_rec.sick_leave_available
    )
    ON CONFLICT (employee_id, leave_year) DO NOTHING;

    IF FOUND THEN
      IF v_el_cf > 0 THEN
        INSERT INTO public.leave_balance_ledger (
          employee_id, employee_code, leave_year, category,
          transaction_type, quantity, balance_after, source, idempotency_key, notes
        )
        VALUES (
          v_rec.employee_id, v_rec.employee_code, v_fy, 'EL',
          'CARRY_FORWARD', v_el_cf, v_el_cf, 'MIGRATION_RECONCILIATION',
          'CARRY_FORWARD:' || v_rec.employee_id || ':' || v_fy || ':EL',
          'Reconciled carry-forward from existing leave_balances.earned_leave_total'
        )
        ON CONFLICT (idempotency_key) DO NOTHING;
      END IF;

      INSERT INTO public.leave_balance_ledger (
        employee_id, employee_code, leave_year, category,
        transaction_type, quantity, balance_after, source, idempotency_key, notes
      )
      VALUES
        (v_rec.employee_id, v_rec.employee_code, v_fy, 'CL', 'OPENING_CREDIT', 10, 10, 'MIGRATION_BACKFILL', 'OPENING_CREDIT:' || v_rec.employee_id || ':' || v_fy || ':CL', 'Uniform FY opening entitlement'),
        (v_rec.employee_id, v_rec.employee_code, v_fy, 'EL', 'OPENING_CREDIT', 15, 15 + v_el_cf, 'MIGRATION_BACKFILL', 'OPENING_CREDIT:' || v_rec.employee_id || ':' || v_fy || ':EL', 'Uniform FY opening entitlement'),
        (v_rec.employee_id, v_rec.employee_code, v_fy, 'SL', 'OPENING_CREDIT', 10, 10, 'MIGRATION_BACKFILL', 'OPENING_CREDIT:' || v_rec.employee_id || ':' || v_fy || ':SL', 'Uniform FY opening entitlement')
      ON CONFLICT (idempotency_key) DO NOTHING;

      IF v_cl_used > 0 THEN
        INSERT INTO public.leave_balance_ledger (
          employee_id, employee_code, leave_year, category,
          transaction_type, quantity, balance_after, source, idempotency_key, notes
        )
        VALUES (
          v_rec.employee_id, v_rec.employee_code, v_fy, 'CL',
          'HISTORICAL_USAGE_ADJUSTMENT', -v_cl_used, v_rec.casual_leave_available, 'MIGRATION_RECONCILIATION',
          'HIST_RECONCILE:' || v_rec.employee_id || ':' || v_fy || ':CL',
          'Reconciled pre-existing leave_balances deficit below annual CL entitlement'
        )
        ON CONFLICT (idempotency_key) DO NOTHING;
      END IF;

      IF v_el_used > 0 THEN
        INSERT INTO public.leave_balance_ledger (
          employee_id, employee_code, leave_year, category,
          transaction_type, quantity, balance_after, source, idempotency_key, notes
        )
        VALUES (
          v_rec.employee_id, v_rec.employee_code, v_fy, 'EL',
          'HISTORICAL_USAGE_ADJUSTMENT', -v_el_used, v_rec.earned_leave_available, 'MIGRATION_RECONCILIATION',
          'HIST_RECONCILE:' || v_rec.employee_id || ':' || v_fy || ':EL',
          'Reconciled pre-existing leave_balances deficit below reconciled EL entitlement'
        )
        ON CONFLICT (idempotency_key) DO NOTHING;
      END IF;

      IF v_sl_used > 0 THEN
        INSERT INTO public.leave_balance_ledger (
          employee_id, employee_code, leave_year, category,
          transaction_type, quantity, balance_after, source, idempotency_key, notes
        )
        VALUES (
          v_rec.employee_id, v_rec.employee_code, v_fy, 'SL',
          'HISTORICAL_USAGE_ADJUSTMENT', -v_sl_used, v_rec.sick_leave_available, 'MIGRATION_RECONCILIATION',
          'HIST_RECONCILE:' || v_rec.employee_id || ':' || v_fy || ':SL',
          'Reconciled pre-existing leave_balances deficit below annual SL entitlement'
        )
        ON CONFLICT (idempotency_key) DO NOTHING;
      END IF;
    END IF;
  END LOOP;

  -- Emit clear HR notice for inactive employees excluded from new-FY provisioning
  FOR v_inactive IN
    SELECT e.employee_code, e.name
      FROM public.employees e
     WHERE COALESCE(e.is_active, false) = false
     ORDER BY e.employee_code
  LOOP
    RAISE NOTICE 'HR NOTICE: Inactive employee % (%) excluded from FY % opening provisioning; existing records and balances preserved.',
      v_inactive.employee_code, v_inactive.name, v_fy;
  END LOOP;

  -- Flag active employees with missing leave_balances rows; do NOT assume zero leave usage
  FOR v_missing IN
    SELECT e.employee_code, e.name
      FROM public.employees e
      LEFT JOIN public.leave_balances lb
        ON UPPER(TRIM(lb.employee_code)) = UPPER(TRIM(e.employee_code))
     WHERE COALESCE(e.is_active, false) = true
       AND lb.id IS NULL
     ORDER BY e.employee_code
  LOOP
    RAISE NOTICE 'HR VERIFICATION REQUIRED: Active employee % (%) has no leave_balances row; FY % backfill skipped until usage is verified via fn_backfill_verified_fy_balance().',
      v_missing.employee_code, v_missing.name, v_fy;
  END LOOP;
END;
$$;
