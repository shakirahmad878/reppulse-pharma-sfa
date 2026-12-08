import { StorageService } from '../storageService';
import { TELEMETRY_THRESHOLDS } from './locationValidator';

const TELEMETRY_DIAGNOSTICS_KEY = '@REPPULSE_TELEMETRY_DIAGNOSTICS_V1';

export type LocationHealthStatus =
  | 'LIVE'
  | 'RECENT'
  | 'DELAYED'
  | 'STALE'
  | 'UPLOAD_PENDING'
  | 'PERMISSION_MISSING'
  | 'GPS_UNAVAILABLE'
  | 'SERVICE_STOPPED'
  | 'UNKNOWN';

export interface TelemetryDiagnosticsState {
  trackingState: 'ACTIVE' | 'STOPPED' | 'PERMISSION_MISSING' | 'GPS_UNAVAILABLE' | 'FAILED';
  lastStartResult?: string;
  lastStopReason?: string;
  lastCapturedAt?: string;
  lastUploadedAt?: string;
  lastUploadError?: string;
  lastRecoveryAttemptAt?: string;
  lastRecoveryOutcome?: string;
  pendingQueueCount: number;
  activeAttendanceId?: string | null;
  updatedAt: string;
}

export class LocationHealthMonitor {
  public static async getDiagnostics(): Promise<TelemetryDiagnosticsState> {
    const stored = await StorageService.getItem<TelemetryDiagnosticsState | null>(
      TELEMETRY_DIAGNOSTICS_KEY,
      null
    );
    return (
      stored || {
        trackingState: 'STOPPED',
        pendingQueueCount: 0,
        updatedAt: new Date().toISOString(),
      }
    );
  }

  public static async updateDiagnostics(
    patch: Partial<TelemetryDiagnosticsState>
  ): Promise<TelemetryDiagnosticsState> {
    const current = await this.getDiagnostics();
    const next: TelemetryDiagnosticsState = {
      ...current,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    await StorageService.setItem(TELEMETRY_DIAGNOSTICS_KEY, next);
    return next;
  }
}

export function computeLocationHealthStatus(params: {
  lastCapturedAt?: string | null;
  accuracyMeters?: number | null;
  hasPendingUpload?: boolean;
  permissionMissing?: boolean;
  gpsUnavailable?: boolean;
  serviceStopped?: boolean;
  shiftActive?: boolean;
  nowMs?: number;
}): {
  status: LocationHealthStatus;
  ageMinutes: number;
  label: string;
} {
  const nowMs = params.nowMs ?? Date.now();

  if (params.permissionMissing) {
    return { status: 'PERMISSION_MISSING', ageMinutes: Infinity, label: 'Permission Missing' };
  }
  if (params.gpsUnavailable) {
    return { status: 'GPS_UNAVAILABLE', ageMinutes: Infinity, label: 'GPS Unavailable' };
  }
  if (params.hasPendingUpload) {
    return { status: 'UPLOAD_PENDING', ageMinutes: Infinity, label: 'Upload Pending' };
  }

  if (!params.lastCapturedAt) {
    if (params.serviceStopped && params.shiftActive) {
      return { status: 'SERVICE_STOPPED', ageMinutes: Infinity, label: 'Service Stopped' };
    }
    return { status: 'UNKNOWN', ageMinutes: Infinity, label: 'Unknown' };
  }

  const capturedMs = new Date(params.lastCapturedAt).getTime();
  if (Number.isNaN(capturedMs)) {
    return { status: 'UNKNOWN', ageMinutes: Infinity, label: 'Unknown' };
  }

  const ageMinutes = Math.max(0, Math.floor((nowMs - capturedMs) / 60000));
  const accOk =
    typeof params.accuracyMeters !== 'number' ||
    params.accuracyMeters <= TELEMETRY_THRESHOLDS.DASHBOARD_LIVE_MAX_ACCURACY_METERS;

  if (ageMinutes <= TELEMETRY_THRESHOLDS.DASHBOARD_LIVE_MAX_AGE_MINUTES && accOk) {
    return { status: 'LIVE', ageMinutes, label: 'Live' };
  }
  if (ageMinutes <= TELEMETRY_THRESHOLDS.DASHBOARD_RECENT_MAX_AGE_MINUTES) {
    return { status: 'RECENT', ageMinutes, label: 'Recent' };
  }
  if (ageMinutes <= TELEMETRY_THRESHOLDS.DASHBOARD_DELAYED_MAX_AGE_MINUTES) {
    return { status: 'DELAYED', ageMinutes, label: 'Delayed' };
  }

  return { status: 'STALE', ageMinutes, label: 'Stale' };
}
