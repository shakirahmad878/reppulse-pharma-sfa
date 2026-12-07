-- ==============================================================================
-- RepPulse Pharma SFA — Production Security & Auth Extension Migration
-- Migration ID: security_auth_extension_002
-- Objective: Additive columns for secure PIN hashing, activation & brute-force lockout
-- Safety Guarantee: NON-DESTRUCTIVE. No tables dropped. No data deleted or truncated.
-- ==============================================================================

BEGIN;

ALTER TABLE public.employees
    ADD COLUMN IF NOT EXISTS pin_hash TEXT,
    ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS locked_until TIMESTAMPTZ DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS activation_code_hash TEXT DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS activation_code_expires_at TIMESTAMPTZ DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS is_activated BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS activated_at TIMESTAMPTZ DEFAULT NULL;

CREATE INDEX IF NOT EXISTS idx_employees_auth_user_id
    ON public.employees(auth_user_id);

COMMIT;
