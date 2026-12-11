-- RepPulse Pharma SFA — Fresh GPS Request Lifecycle & Telemetry Correlation Migration
-- Additive & idempotent across staging and production.
-- Enforces server-controlled lifecycle:
--   QUEUED -> DELIVERED -> ACKNOWLEDGED -> ACQUIRING_LOCATION -> COMPLETED
--   Failure states: DEVICE_OFFLINE, PERMISSION_DENIED, LOCATION_SERVICES_DISABLED,
--                   GPS_TIMEOUT, UPLOAD_FAILED, REQUEST_EXPIRED
-- Ensures only verified, non-expired fresh telemetry persisted in location_telemetry can complete a request.

-- ============================================================================
-- 1. Ensure public.location_telemetry exists & supports request_id correlation
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.location_telemetry (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id TEXT NOT NULL,
  user_id TEXT,
  tracking_session_id TEXT,
  attendance_id TEXT,
  request_id UUID,
  latitude DOUBLE PRECISION NOT NULL,
  longitude DOUBLE PRECISION NOT NULL,
  accuracy_meters DOUBLE PRECISION NOT NULL DEFAULT 0,
  altitude_meters DOUBLE PRECISION,
  speed_mps DOUBLE PRECISION,
  bearing_degrees DOUBLE PRECISION,
  battery_percentage INTEGER,
  provider TEXT DEFAULT 'fused',
  is_mock_location BOOLEAN NOT NULL DEFAULT false,
  source TEXT NOT NULL DEFAULT 'SCHEDULED',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sync_status TEXT NOT NULL DEFAULT 'SYNCED'
);

ALTER TABLE public.location_telemetry
  ADD COLUMN IF NOT EXISTS attendance_id TEXT NULL,
  ADD COLUMN IF NOT EXISTS request_id UUID NULL,
  ADD COLUMN IF NOT EXISTS is_mock_location BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_location_telemetry_emp_recorded_at
  ON public.location_telemetry (employee_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_location_telemetry_request_id
  ON public.location_telemetry (request_id)
  WHERE request_id IS NOT NULL;

REVOKE ALL ON TABLE public.location_telemetry FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT ON TABLE public.location_telemetry TO authenticated;
GRANT ALL ON TABLE public.location_telemetry TO service_role;

ALTER TABLE public.location_telemetry ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow full access location_telemetry" ON public.location_telemetry;
DROP POLICY IF EXISTS location_telemetry_select_owner_or_manager ON public.location_telemetry;
CREATE POLICY location_telemetry_select_owner_or_manager
  ON public.location_telemetry
  FOR SELECT
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    OR public.fn_is_current_employee_ref(employee_id)
  );

DROP POLICY IF EXISTS location_telemetry_insert_owner ON public.location_telemetry;
CREATE POLICY location_telemetry_insert_owner
  ON public.location_telemetry
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.fn_is_current_employee_ref(employee_id)
  );

-- ============================================================================
-- 2. Harden public.location_requests with full lifecycle & audit columns
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.location_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  requested_by_employee_id TEXT,
  device_id TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'QUEUED',
  response_location_id UUID REFERENCES public.location_telemetry(id) ON DELETE SET NULL,
  responded_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  acknowledged_at TIMESTAMPTZ,
  acquiring_started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  captured_at TIMESTAMPTZ,
  uploaded_at TIMESTAMPTZ,
  accuracy_meters DOUBLE PRECISION,
  is_cached_fallback BOOLEAN NOT NULL DEFAULT false,
  failure_reason TEXT,
  error_message TEXT,
  expires_at TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '2 minutes')
);

ALTER TABLE public.location_requests
  ADD COLUMN IF NOT EXISTS requested_by_employee_id TEXT,
  ADD COLUMN IF NOT EXISTS device_id TEXT,
  ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS acknowledged_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS acquiring_started_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS captured_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS uploaded_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS accuracy_meters DOUBLE PRECISION,
  ADD COLUMN IF NOT EXISTS is_cached_fallback BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS failure_reason TEXT;

ALTER TABLE public.location_requests
  DROP CONSTRAINT IF EXISTS location_requests_status_check;

ALTER TABLE public.location_requests
  ADD CONSTRAINT location_requests_status_check
  CHECK (
    status IN (
      'QUEUED',
      'PENDING',
      'DELIVERED',
      'ACKNOWLEDGED',
      'ACQUIRING_LOCATION',
      'PROCESSING',
      'COMPLETED',
      'DEVICE_OFFLINE',
      'PERMISSION_DENIED',
      'LOCATION_SERVICES_DISABLED',
      'GPS_TIMEOUT',
      'UPLOAD_FAILED',
      'REQUEST_EXPIRED',
      'FAILED',
      'EXPIRED'
    )
  );

CREATE INDEX IF NOT EXISTS idx_location_requests_emp_status
  ON public.location_requests (employee_id, status, requested_at DESC);

-- ============================================================================
-- 3. Server-Controlled Lifecycle & Verification Triggers
-- ============================================================================

CREATE OR REPLACE FUNCTION public.fn_normalize_employee_ref(p_ref TEXT)
RETURNS TEXT
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public
AS $$
  SELECT UPPER(REGEXP_REPLACE(TRIM(COALESCE(p_ref, '')), '^usr-', '', 'i'));
$$;

CREATE OR REPLACE FUNCTION public.fn_guard_location_request_insert()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_cur_emp_id TEXT;
  v_cur_name TEXT;
BEGIN
  IF auth.role() <> 'service_role' THEN
    IF NOT public.fn_is_manager_or_admin() THEN
      RAISE EXCEPTION 'Unauthorized: only managers or administrators can request fresh GPS.';
    END IF;

    v_cur_emp_id := public.fn_current_employee_id();
    IF v_cur_emp_id IS NULL THEN
      RAISE EXCEPTION 'Authenticated manager employee identity is required.';
    END IF;

    SELECT e.name INTO v_cur_name FROM public.employees e WHERE e.id::TEXT = v_cur_emp_id LIMIT 1;
    NEW.requested_by_employee_id := v_cur_emp_id;
    IF v_cur_name IS NOT NULL AND length(trim(v_cur_name)) > 0 THEN
      NEW.requested_by := v_cur_name;
    END IF;
  END IF;

  NEW.requested_at := COALESCE(NEW.requested_at, now());
  IF auth.role() <> 'service_role' THEN
    NEW.requested_at := now();
  END IF;

  IF NEW.expires_at IS NULL OR NEW.expires_at <= NEW.requested_at THEN
    NEW.expires_at := NEW.requested_at + interval '2 minutes';
  END IF;

  -- Force clean initial state
  NEW.status := 'QUEUED';
  NEW.response_location_id := NULL;
  NEW.responded_at := NULL;
  NEW.delivered_at := NULL;
  NEW.acknowledged_at := NULL;
  NEW.acquiring_started_at := NULL;
  NEW.completed_at := NULL;
  NEW.captured_at := NULL;
  NEW.uploaded_at := NULL;
  NEW.accuracy_meters := NULL;
  NEW.is_cached_fallback := false;
  NEW.failure_reason := NULL;
  NEW.error_message := NULL;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_location_requests_insert_guard ON public.location_requests;
CREATE TRIGGER trg_location_requests_insert_guard
  BEFORE INSERT ON public.location_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_location_request_insert();

CREATE OR REPLACE FUNCTION public.fn_guard_location_request_update()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_tel RECORD;
  v_terminal_states TEXT[] := ARRAY[
    'COMPLETED',
    'DEVICE_OFFLINE',
    'PERMISSION_DENIED',
    'LOCATION_SERVICES_DISABLED',
    'GPS_TIMEOUT',
    'UPLOAD_FAILED',
    'REQUEST_EXPIRED',
    'FAILED',
    'EXPIRED'
  ];
BEGIN
  -- 1. Protect immutable request metadata
  IF (
    NEW.id IS DISTINCT FROM OLD.id OR
    NEW.employee_id IS DISTINCT FROM OLD.employee_id OR
    NEW.requested_by IS DISTINCT FROM OLD.requested_by OR
    NEW.requested_by_employee_id IS DISTINCT FROM OLD.requested_by_employee_id OR
    NEW.requested_at IS DISTINCT FROM OLD.requested_at OR
    NEW.expires_at IS DISTINCT FROM OLD.expires_at
  ) THEN
    RAISE EXCEPTION 'Immutable location_request fields cannot be modified.';
  END IF;

  -- 2. Reject transitions out of terminal states
  IF OLD.status = ANY(v_terminal_states) THEN
    RAISE EXCEPTION 'Cannot transition location request from terminal status % to %.', OLD.status, NEW.status;
  END IF;

  -- 3. Enforce expiry on non-expiry transitions
  IF now() > OLD.expires_at AND NEW.status NOT IN ('REQUEST_EXPIRED', 'EXPIRED') THEN
    RAISE EXCEPTION 'Location request % expired at % (REQUEST_EXPIRED).', OLD.id, OLD.expires_at;
  END IF;

  -- 4. Enforce allowed lifecycle transitions
  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status IN ('QUEUED', 'PENDING') AND NEW.status NOT IN (
      'DELIVERED', 'ACKNOWLEDGED', 'ACQUIRING_LOCATION', 'PROCESSING',
      'DEVICE_OFFLINE', 'PERMISSION_DENIED', 'LOCATION_SERVICES_DISABLED',
      'GPS_TIMEOUT', 'UPLOAD_FAILED', 'REQUEST_EXPIRED', 'FAILED', 'EXPIRED'
    ) THEN
      RAISE EXCEPTION 'Invalid location_request transition: % -> %.', OLD.status, NEW.status;
    ELSIF OLD.status = 'DELIVERED' AND NEW.status NOT IN (
      'ACKNOWLEDGED', 'ACQUIRING_LOCATION', 'PROCESSING',
      'DEVICE_OFFLINE', 'PERMISSION_DENIED', 'LOCATION_SERVICES_DISABLED',
      'GPS_TIMEOUT', 'UPLOAD_FAILED', 'REQUEST_EXPIRED', 'FAILED', 'EXPIRED'
    ) THEN
      RAISE EXCEPTION 'Invalid location_request transition: % -> %.', OLD.status, NEW.status;
    ELSIF OLD.status = 'ACKNOWLEDGED' AND NEW.status NOT IN (
      'ACQUIRING_LOCATION', 'PROCESSING',
      'DEVICE_OFFLINE', 'PERMISSION_DENIED', 'LOCATION_SERVICES_DISABLED',
      'GPS_TIMEOUT', 'UPLOAD_FAILED', 'REQUEST_EXPIRED', 'FAILED', 'EXPIRED'
    ) THEN
      RAISE EXCEPTION 'Invalid location_request transition: % -> %.', OLD.status, NEW.status;
    ELSIF OLD.status IN ('ACQUIRING_LOCATION', 'PROCESSING') AND NEW.status NOT IN (
      'COMPLETED',
      'DEVICE_OFFLINE', 'PERMISSION_DENIED', 'LOCATION_SERVICES_DISABLED',
      'GPS_TIMEOUT', 'UPLOAD_FAILED', 'REQUEST_EXPIRED', 'FAILED', 'EXPIRED'
    ) THEN
      RAISE EXCEPTION 'Invalid location_request transition: % -> %.', OLD.status, NEW.status;
    END IF;
  END IF;

  -- 5. Stamp server-controlled lifecycle timestamps & verify telemetry on COMPLETED
  IF NEW.status = 'DELIVERED' THEN
    NEW.delivered_at := COALESCE(OLD.delivered_at, now());
  ELSIF NEW.status = 'ACKNOWLEDGED' THEN
    NEW.delivered_at := COALESCE(OLD.delivered_at, now());
    NEW.acknowledged_at := COALESCE(OLD.acknowledged_at, now());
  ELSIF NEW.status IN ('ACQUIRING_LOCATION', 'PROCESSING') THEN
    NEW.delivered_at := COALESCE(OLD.delivered_at, now());
    NEW.acknowledged_at := COALESCE(OLD.acknowledged_at, now());
    NEW.acquiring_started_at := COALESCE(OLD.acquiring_started_at, now());
  ELSIF NEW.status = 'COMPLETED' THEN
    IF NEW.response_location_id IS NULL THEN
      RAISE EXCEPTION 'Cannot mark location request COMPLETED without a persisted response_location_id.';
    END IF;

    IF COALESCE(NEW.is_cached_fallback, false) = true THEN
      RAISE EXCEPTION 'Cached coordinates cannot complete a fresh GPS request.';
    END IF;

    SELECT id, employee_id, recorded_at, received_at, accuracy_meters, request_id
      INTO STRICT v_tel
      FROM public.location_telemetry
     WHERE id = NEW.response_location_id;

    IF public.fn_normalize_employee_ref(v_tel.employee_id) <> public.fn_normalize_employee_ref(OLD.employee_id) THEN
      RAISE EXCEPTION 'Telemetry record % belongs to employee %, not request employee %.',
        v_tel.id, v_tel.employee_id, OLD.employee_id;
    END IF;

    IF v_tel.request_id IS NOT NULL AND v_tel.request_id <> OLD.id THEN
      RAISE EXCEPTION 'Telemetry record % is correlated to request %, not %.',
        v_tel.id, v_tel.request_id, OLD.id;
    END IF;

    IF v_tel.recorded_at < (OLD.requested_at - interval '10 seconds') THEN
      RAISE EXCEPTION 'Telemetry record % captured at % predates request % (%): stale/cached fix rejected.',
        v_tel.id, v_tel.recorded_at, OLD.id, OLD.requested_at;
    END IF;

    NEW.captured_at := v_tel.recorded_at;
    NEW.uploaded_at := COALESCE(v_tel.received_at, now());
    NEW.accuracy_meters := v_tel.accuracy_meters;
    NEW.is_cached_fallback := false;
    NEW.completed_at := now();
    NEW.responded_at := now();
  ELSIF NEW.status IN (
    'DEVICE_OFFLINE', 'PERMISSION_DENIED', 'LOCATION_SERVICES_DISABLED',
    'GPS_TIMEOUT', 'UPLOAD_FAILED', 'REQUEST_EXPIRED', 'FAILED', 'EXPIRED'
  ) THEN
    NEW.responded_at := now();
    NEW.failure_reason := COALESCE(NEW.failure_reason, NEW.error_message, NEW.status);
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_location_requests_update_guard ON public.location_requests;
CREATE TRIGGER trg_location_requests_update_guard
  BEFORE UPDATE ON public.location_requests
  FOR EACH ROW
  EXECUTE FUNCTION public.fn_guard_location_request_update();

-- ============================================================================
-- 4. Scoped RLS Policies on public.location_requests
-- ============================================================================

REVOKE ALL ON TABLE public.location_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.location_requests TO authenticated;
GRANT ALL ON TABLE public.location_requests TO service_role;

ALTER TABLE public.location_requests ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow full access location_requests" ON public.location_requests;
DROP POLICY IF EXISTS location_requests_select_owner_or_manager ON public.location_requests;
CREATE POLICY location_requests_select_owner_or_manager
  ON public.location_requests
  FOR SELECT
  TO authenticated
  USING (
    public.fn_is_manager_or_admin()
    OR public.fn_is_current_employee_ref(employee_id)
  );

DROP POLICY IF EXISTS location_requests_insert_manager ON public.location_requests;
CREATE POLICY location_requests_insert_manager
  ON public.location_requests
  FOR INSERT
  TO authenticated
  WITH CHECK (
    public.fn_is_manager_or_admin()
  );

DROP POLICY IF EXISTS location_requests_update_owner_or_manager ON public.location_requests;
CREATE POLICY location_requests_update_owner_or_manager
  ON public.location_requests
  FOR UPDATE
  TO authenticated
  USING (
    public.fn_is_current_employee_ref(employee_id)
    OR public.fn_is_manager_or_admin()
  )
  WITH CHECK (
    public.fn_is_current_employee_ref(employee_id)
    OR public.fn_is_manager_or_admin()
  );

REVOKE ALL ON FUNCTION public.fn_normalize_employee_ref(TEXT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_normalize_employee_ref(TEXT) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.fn_guard_location_request_insert() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_guard_location_request_update() FROM PUBLIC, anon, authenticated;
