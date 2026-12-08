export const TELEMETRY_THRESHOLDS = {
  MAX_FRESH_FIX_AGE_MS: 120 * 1000, // 120 seconds for newly captured fixes
  MAX_ACCEPTABLE_ACCURACY_METERS: 250, // Reject >250m fixes for live/telemetry
  DASHBOARD_LIVE_MAX_AGE_MINUTES: 5,
  DASHBOARD_LIVE_MAX_ACCURACY_METERS: 100,
  DASHBOARD_RECENT_MAX_AGE_MINUTES: 20,
  DASHBOARD_DELAYED_MAX_AGE_MINUTES: 60,
} as const;

export type LocationValidationRejectionReason =
  | 'MISSING_COORDS'
  | 'INVALID_COORDS'
  | 'ZERO_COORDS'
  | 'INVALID_ACCURACY'
  | 'POOR_ACCURACY'
  | 'INVALID_TIMESTAMP'
  | 'STALE_CACHED_FIX'
  | 'SESSION_MISMATCH';

export interface LocationValidationResult {
  valid: boolean;
  reason?: LocationValidationRejectionReason;
  isStaleFix: boolean;
  isPoorAccuracy: boolean;
  ageMs: number;
  capturedAtIso: string | null;
}

export function validateCapturedLocation(
  loc: {
    coords?: { latitude?: number; longitude?: number; accuracy?: number | null };
    timestamp?: number;
  } | null | undefined,
  options?: {
    maxAgeMs?: number;
    maxAccuracyMeters?: number;
    nowMs?: number;
    rejectStale?: boolean;
    expectedEmployeeId?: string;
    actualEmployeeId?: string;
  }
): LocationValidationResult {
  const nowMs = options?.nowMs ?? Date.now();
  const maxAgeMs = options?.maxAgeMs ?? TELEMETRY_THRESHOLDS.MAX_FRESH_FIX_AGE_MS;
  const maxAcc = options?.maxAccuracyMeters ?? TELEMETRY_THRESHOLDS.MAX_ACCEPTABLE_ACCURACY_METERS;

  if (
    options?.expectedEmployeeId &&
    options?.actualEmployeeId &&
    options.expectedEmployeeId !== options.actualEmployeeId
  ) {
    return {
      valid: false,
      reason: 'SESSION_MISMATCH',
      isStaleFix: false,
      isPoorAccuracy: false,
      ageMs: Infinity,
      capturedAtIso: null,
    };
  }

  const c = loc?.coords;
  if (!c) {
    return { valid: false, reason: 'MISSING_COORDS', isStaleFix: false, isPoorAccuracy: false, ageMs: Infinity, capturedAtIso: null };
  }

  const lat = c.latitude;
  const lng = c.longitude;
  const acc = c.accuracy;

  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return { valid: false, reason: 'INVALID_COORDS', isStaleFix: false, isPoorAccuracy: false, ageMs: Infinity, capturedAtIso: null };
  }

  if (lat === 0 && lng === 0) {
    return { valid: false, reason: 'ZERO_COORDS', isStaleFix: false, isPoorAccuracy: false, ageMs: Infinity, capturedAtIso: null };
  }

  if (typeof acc !== 'number' || !Number.isFinite(acc) || acc <= 0) {
    return { valid: false, reason: 'INVALID_ACCURACY', isStaleFix: false, isPoorAccuracy: true, ageMs: Infinity, capturedAtIso: null };
  }

  const ts = loc?.timestamp;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) {
    return { valid: false, reason: 'INVALID_TIMESTAMP', isStaleFix: false, isPoorAccuracy: false, ageMs: Infinity, capturedAtIso: null };
  }
  const parsed = new Date(ts);
  if (Number.isNaN(parsed.getTime()) || ts > nowMs + 60_000) {
    return { valid: false, reason: 'INVALID_TIMESTAMP', isStaleFix: false, isPoorAccuracy: false, ageMs: Infinity, capturedAtIso: null };
  }

  const capturedAtIso = parsed.toISOString();
  const ageMs = Math.max(0, nowMs - ts);
  const isStaleFix = ageMs > maxAgeMs;
  const isPoorAccuracy = acc > maxAcc;

  if (options?.rejectStale && isStaleFix) {
    return { valid: false, reason: 'STALE_CACHED_FIX', isStaleFix: true, isPoorAccuracy, ageMs, capturedAtIso };
  }

  if (isPoorAccuracy) {
    return { valid: false, reason: 'POOR_ACCURACY', isStaleFix, isPoorAccuracy: true, ageMs, capturedAtIso };
  }

  return { valid: true, isStaleFix, isPoorAccuracy: false, ageMs, capturedAtIso };
}

/**
 * Monotonic timestamp guard: returns true only if candidateIso is strictly newer
 * than or equal to currentIso (prevents an older queued fix from overwriting a newer live fix).
 */
export function isNewerOrEqualCaptureTime(
  candidateIso: string | null | undefined,
  currentIso: string | null | undefined
): boolean {
  if (!candidateIso) return false;
  const candMs = new Date(candidateIso).getTime();
  if (Number.isNaN(candMs)) return false;
  if (!currentIso) return true;
  const currMs = new Date(currentIso).getTime();
  if (Number.isNaN(currMs)) return true;
  return candMs >= currMs;
}

/**
 * Timestamp integrity guard for updating the live attendance coordinate cache:
 * prevents older offline queued telemetry or invalid/missing timestamps from
 * overwriting newer coordinates already stored on attendance or location_telemetry.
 */
export function shouldUpdateLiveAttendanceCache(
  incomingRecordedAt: string | null | undefined,
  latestTelemetryRecordedAt: string | null | undefined,
  latestAttendanceTimestamp?: string | null | undefined
): boolean {
  if (!incomingRecordedAt) return false;
  const incomingMs = new Date(incomingRecordedAt).getTime();
  if (Number.isNaN(incomingMs)) return false;

  if (latestTelemetryRecordedAt && !isNewerOrEqualCaptureTime(incomingRecordedAt, latestTelemetryRecordedAt)) {
    return false;
  }
  if (latestAttendanceTimestamp && !isNewerOrEqualCaptureTime(incomingRecordedAt, latestAttendanceTimestamp)) {
    return false;
  }
  return true;
}
