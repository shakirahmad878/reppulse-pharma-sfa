import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { StorageService, STORAGE_KEYS } from '../storageService';
import { SupabaseDbService } from '../supabase/supabaseDbService';
import { UserProfile, TelemetryLogPoint, AttendanceRecord } from '../../types';
import { resolveCanonicalEmployeeId } from '../../utils/visitStatusUtils';
import { LocationPermissionManager, LocationPermissionSnapshot } from './locationPermissionManager';
import { validateCapturedLocation, TELEMETRY_THRESHOLDS } from './locationValidator';
import { TelemetryQueue } from './telemetryQueue';
import { LocationHealthMonitor } from './locationHealthMonitor';

export const REPPULSE_TELEMETRY_TASK_NAME = 'REPPULSE_BACKGROUND_15MIN_LOCATION_TASK';
export const TELEMETRY_INTERVAL_MS = 15 * 60 * 1000; // 15 minutes = 900 seconds
const ACTIVE_TELEMETRY_SESSION_KEY = '@REPPULSE_ACTIVE_TELEMETRY_SESSION_V1';

type BackgroundLocationTaskData = {
  locations?: Location.LocationObject[];
};

export interface ActiveTelemetrySession {
  attendanceId: string;
  employeeId: string;
  startedAt: string;
}

export interface TrackingStartResult {
  success: boolean;
  message: string;
  code:
    | 'STARTED'
    | 'ALREADY_RUNNING'
    | 'PERMISSION_MISSING'
    | 'BACKGROUND_PERMISSION_MISSING'
    | 'GPS_DISABLED'
    | 'START_FAILED';
  permissionSnapshot?: LocationPermissionSnapshot;
}

const isTaskDefinedSafe = (taskName: string): boolean => {
  try {
    return Boolean((TaskManager as any).isTaskDefined?.(taskName));
  } catch {
    return false;
  }
};

export function isValidTelemetryLocation(loc: {
  coords?: { latitude?: number; longitude?: number; accuracy?: number | null };
  timestamp?: number;
}): boolean {
  const res = validateCapturedLocation(loc, {
    maxAccuracyMeters: TELEMETRY_THRESHOLDS.MAX_ACCEPTABLE_ACCURACY_METERS,
    rejectStale: false,
  });
  return res.valid;
}

function fnv1a32(str: string, seed: number): number {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Generates a deterministic UUID v4-formatted identifier from (employeeId, attendanceId, capturedAtIso)
 * so retries and duplicate background callbacks map to the exact same row ID in PostgreSQL.
 */
export function buildDeterministicTelemetryUuid(
  employeeId: string,
  attendanceId: string,
  capturedAtIso: string
): string {
  const input = `${employeeId}|${attendanceId}|${capturedAtIso}`;
  const p1 = fnv1a32(input, 0x811c9dc5).toString(16).padStart(8, '0');
  const p2 = fnv1a32(input + '|2', 0x9e3779b9).toString(16).padStart(8, '0');
  const p3 = fnv1a32(input + '|3', 0x85ebca6b).toString(16).padStart(8, '0');
  const p4 = fnv1a32(input + '|4', 0xc2b2ae35).toString(16).padStart(8, '0');
  const hex = `${p1}${p2}${p3}${p4}`;
  const v = '4' + hex.slice(13, 16);
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16) + hex.slice(17, 20);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${v}-${variant}-${hex.slice(20, 32)}`;
}

/**
 * Resolves the active PUNCHED_IN work session without breaking on midnight transitions
 * and without ever attaching new telemetry to a PUNCHED_OUT / closed attendance record.
 */
export async function resolveActiveWorkSession(employeeId: string): Promise<ActiveTelemetrySession | null> {
  const canonicalEmp = resolveCanonicalEmployeeId(employeeId);
  const records = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);

  // Sort most recent punch-in first
  const matchingEmpRecords = records
    .filter((r) => resolveCanonicalEmployeeId(r.employeeId) === canonicalEmp)
    .sort((a, b) => String(b.punchInTimestamp || '').localeCompare(String(a.punchInTimestamp || '')));

  const activeLocal = matchingEmpRecords.find((r) => r.status === 'PUNCHED_IN' && !r.punchOutTimestamp);

  const stored = await StorageService.getItem<ActiveTelemetrySession | null>(
    ACTIVE_TELEMETRY_SESSION_KEY,
    null
  );

  if (stored && stored.attendanceId && resolveCanonicalEmployeeId(stored.employeeId) === canonicalEmp) {
    // Verify the stored session wasn't explicitly closed in local attendance
    const matchingRecord = matchingEmpRecords.find((r) => r.id === stored.attendanceId);
    if (matchingRecord && (matchingRecord.status === 'PUNCHED_OUT' || matchingRecord.punchOutTimestamp)) {
      await StorageService.setItem(ACTIVE_TELEMETRY_SESSION_KEY, null);
    } else if (!activeLocal || activeLocal.id === stored.attendanceId) {
      return stored;
    }
  }

  if (!activeLocal) {
    return null;
  }

  const session: ActiveTelemetrySession = {
    attendanceId: activeLocal.id,
    employeeId: canonicalEmp || employeeId,
    startedAt: activeLocal.punchInTimestamp,
  };
  await StorageService.setItem(ACTIVE_TELEMETRY_SESSION_KEY, session);
  return session;
}

// Single top-level owner of REPPULSE_BACKGROUND_15MIN_LOCATION_TASK (survives headless Android wakeups)
if (!isTaskDefinedSafe(REPPULSE_TELEMETRY_TASK_NAME)) {
  TaskManager.defineTask(
    REPPULSE_TELEMETRY_TASK_NAME,
    async ({
      data,
      error,
    }: {
      data?: BackgroundLocationTaskData;
      error?: { message?: string } | null;
    }) => {
      try {
        if (error) {
          console.error('[BackgroundTelemetry] Task error:', error.message || error);
          return;
        }

        const locations = data?.locations ?? [];
        if (locations.length === 0) {
          return;
        }

        const session = await StorageService.getItem<UserProfile | null>(
          STORAGE_KEYS.AUTH_SESSION,
          null
        );
        const authenticatedEmpId = session?.id || session?.employeeCode;
        if (!authenticatedEmpId) {
          await BackgroundTelemetryManager.stopTracking('UNAUTHENTICATED_TASK_WAKEUP');
          return;
        }

        const workSession = await resolveActiveWorkSession(authenticatedEmpId);
        if (!workSession) {
          await BackgroundTelemetryManager.stopTracking('NO_ACTIVE_WORK_SESSION');
          return;
        }

        const sessionStartMs = workSession.startedAt ? new Date(workSession.startedAt).getTime() : 0;
        let lastCapturedIso: string | undefined;

        for (const loc of locations) {
          try {
            const validation = validateCapturedLocation(loc, {
              maxAccuracyMeters: TELEMETRY_THRESHOLDS.MAX_ACCEPTABLE_ACCURACY_METERS,
              // Allow up to 60 min batching for Android Doze deferred deliveries,
              // but reject ancient cached fixes predating the shift start by > 5 min.
              maxAgeMs: 60 * 60 * 1000,
              rejectStale: true,
            });
            if (!validation.valid || !validation.capturedAtIso) {
              console.warn('[BackgroundTelemetry] Rejected fix:', validation.reason);
              continue;
            }
            const fixMs = new Date(validation.capturedAtIso).getTime();
            if (sessionStartMs > 0 && fixMs + 5 * 60 * 1000 < sessionStartMs) {
              console.warn('[BackgroundTelemetry] Rejected pre-shift cached fix');
              continue;
            }

            const deterministicId = buildDeterministicTelemetryUuid(
              authenticatedEmpId,
              workSession.attendanceId,
              validation.capturedAtIso
            );

            const point: TelemetryLogPoint = {
              id: deterministicId,
              employeeId: authenticatedEmpId,
              attendanceId: workSession.attendanceId,
              latitude: loc.coords.latitude,
              longitude: loc.coords.longitude,
              accuracyMeters: loc.coords.accuracy || 0,
              speedKmh: Math.max(0, (loc.coords.speed || 0) * 3.6),
              batteryPercentage: 90,
              isMockLocation: Boolean(loc.mocked),
              capturedAt: validation.capturedAtIso,
              attempts: 0,
              syncStatus: 'PENDING',
            };

            await TelemetryQueue.enqueuePoint(point);
            lastCapturedIso = validation.capturedAtIso;
          } catch (locationError) {
            console.error('[BackgroundTelemetry] Failed processing location:', locationError);
          }
        }

        if (lastCapturedIso) {
          await LocationHealthMonitor.updateDiagnostics({ lastCapturedAt: lastCapturedIso });
        }

        await BackgroundTelemetryManager.flushTelemetryQueue();

        if (SupabaseDbService.isConnected()) {
          await BackgroundTelemetryManager.processPendingLocationRequest().catch(() => {});
        }
      } catch (taskError) {
        console.error('[BackgroundTelemetry] Fatal task handler error:', taskError);
      }
    }
  );
}

export class BackgroundTelemetryManager {
  private static isProcessingOnDemand = false;
  private static isFlushingQueue = false;
  private static runtimeStartedInProcess = false;

  public static isRuntimeStartedInProcess(): boolean {
    return this.runtimeStartedInProcess;
  }

  public static async isRegistered(): Promise<boolean> {
    try {
      return await TaskManager.isTaskRegisteredAsync(REPPULSE_TELEMETRY_TASK_NAME);
    } catch {
      return false;
    }
  }

  public static async hasStartedNativeUpdates(): Promise<boolean> {
    try {
      const fn = (Location as any).hasStartedLocationUpdatesAsync;
      if (typeof fn !== 'function') {
        return this.runtimeStartedInProcess;
      }
      return Boolean(await fn(REPPULSE_TELEMETRY_TASK_NAME));
    } catch {
      return false;
    }
  }

  public static async flushTelemetryQueue(): Promise<{ synced: number; failed: number; pending: number }> {
    if (this.isFlushingQueue) {
      return { synced: 0, failed: 0, pending: 0 };
    }
    this.isFlushingQueue = true;

    let synced = 0;
    let failed = 0;
    let pending = 0;

    try {
      const queue = await TelemetryQueue.getAll();
      if (queue.length === 0) return { synced: 0, failed: 0, pending: 0 };

      let changed = false;
      const nowMs = Date.now();
      let latestUploadedAt: string | undefined;
      let lastErrorMsg: string | undefined;

      for (const point of queue) {
        if (point.syncStatus === 'SYNCED' || point.syncStatus === 'FAILED') {
          continue;
        }
        if (point.nextRetryAt && nowMs < point.nextRetryAt) {
          pending++;
          continue;
        }
        if (!SupabaseDbService.isConnected()) {
          pending++;
          continue;
        }

        point.syncStatus = 'SYNCING';
        const res = await SupabaseDbService.recordLocationTelemetryWithResult({
          id: point.id,
          employee_id: point.employeeId,
          user_id: point.employeeId,
          attendance_id: point.attendanceId,
          tracking_session_id: point.attendanceId,
          latitude: point.latitude,
          longitude: point.longitude,
          accuracy_meters: point.accuracyMeters,
          speed_mps: point.speedKmh / 3.6,
          battery_percentage: point.batteryPercentage,
          provider: point.isMockLocation ? 'mock' : 'fused',
          is_mock_location: point.isMockLocation,
          source: 'SCHEDULED',
          recorded_at: point.capturedAt,
        });

        if (res.ok) {
          point.syncStatus = 'SYNCED';
          delete point.nextRetryAt;
          delete point.lastError;
          synced++;
          changed = true;
          latestUploadedAt = new Date().toISOString();
        } else {
          point.attempts = (point.attempts || 0) + 1;
          point.lastError = res.error || 'Telemetry sync failed';
          lastErrorMsg = point.lastError;
          if (!res.retryable) {
            point.syncStatus = 'FAILED';
            failed++;
          } else {
            const backoffMs = Math.min(300000, 10000 * Math.pow(2, Math.max(0, point.attempts - 1)));
            point.nextRetryAt = Date.now() + backoffMs;
            point.syncStatus = 'PENDING';
            pending++;
          }
          changed = true;
        }
      }

      if (changed) {
        await TelemetryQueue.saveAll(queue);
      }

      await LocationHealthMonitor.updateDiagnostics({
        pendingQueueCount: pending,
        ...(latestUploadedAt ? { lastUploadedAt: latestUploadedAt, lastUploadError: undefined } : {}),
        ...(lastErrorMsg ? { lastUploadError: lastErrorMsg } : {}),
      });

      return { synced, failed, pending };
    } finally {
      this.isFlushingQueue = false;
    }
  }

  public static async startTracking(
    attendanceId?: string,
    options?: { forceRestartIfRegistered?: boolean; sourceTrigger?: string }
  ): Promise<TrackingStartResult> {
    try {
      const permSnapshot = await LocationPermissionManager.requestTrackingPermissions({
        requestNotifications: true,
      });

      if (!permSnapshot.foregroundGranted) {
        await LocationHealthMonitor.updateDiagnostics({
          trackingState: 'PERMISSION_MISSING',
          lastStartResult: 'Foreground location permission denied',
        });
        return {
          success: false,
          code: 'PERMISSION_MISSING',
          message: 'Foreground location permission required for field tracking.',
          permissionSnapshot: permSnapshot,
        };
      }

      if (!permSnapshot.backgroundGranted) {
        await LocationHealthMonitor.updateDiagnostics({
          trackingState: 'PERMISSION_MISSING',
          lastStartResult: 'Background location permission ("Allow all the time") missing',
        });
        return {
          success: false,
          code: 'BACKGROUND_PERMISSION_MISSING',
          message:
            'Background location permission ("Allow all the time") is required for 15-minute field telemetry. Please enable it in App Settings.',
          permissionSnapshot: permSnapshot,
        };
      }

      if (!permSnapshot.locationServicesEnabled) {
        await LocationHealthMonitor.updateDiagnostics({
          trackingState: 'GPS_UNAVAILABLE',
          lastStartResult: 'Device Location Services disabled',
        });
        return {
          success: false,
          code: 'GPS_DISABLED',
          message: 'Device GPS / Location Services are turned off. Turn on Location to start tracking.',
          permissionSnapshot: permSnapshot,
        };
      }

      const session = await StorageService.getItem<UserProfile | null>(
        STORAGE_KEYS.AUTH_SESSION,
        null
      );
      const empId = session?.id || session?.employeeCode;
      if (empId && attendanceId) {
        await StorageService.setItem(ACTIVE_TELEMETRY_SESSION_KEY, {
          attendanceId,
          employeeId: empId,
          startedAt: new Date().toISOString(),
        });
      }

      const registered = await this.isRegistered();
      const nativeStarted = registered ? await this.hasStartedNativeUpdates() : false;
      if (registered && nativeStarted && this.runtimeStartedInProcess && !options?.forceRestartIfRegistered) {
        console.log('[BackgroundTelemetry] Healthy native & runtime task already running');
        await this.processPendingLocationRequest().catch(() => {});
        return {
          success: true,
          code: 'ALREADY_RUNNING',
          message: '15-Minute Background Telemetry is active.',
          permissionSnapshot: permSnapshot,
        };
      }

      // Start or safely re-bind the Android foreground service (even if TaskManager had stale registration)
      await Location.startLocationUpdatesAsync(REPPULSE_TELEMETRY_TASK_NAME, {
        accuracy: Location.Accuracy.Balanced,
        timeInterval: TELEMETRY_INTERVAL_MS,
        deferredUpdatesInterval: TELEMETRY_INTERVAL_MS,
        distanceInterval: 0,
        pausesUpdatesAutomatically: false,
        showsBackgroundLocationIndicator: true,
        foregroundService: {
          notificationTitle: 'RepPulse Field Duty Active',
          notificationBody: 'RepPulse is tracking your work location',
          notificationColor: '#0D9488',
        },
      });
      this.runtimeStartedInProcess = true;
      console.log(
        `[BackgroundTelemetry] Foreground location service ${registered ? 'reconciled/restarted' : 'started'} (${options?.sourceTrigger || 'PUNCH_IN'})`
      );

      await LocationHealthMonitor.updateDiagnostics({
        trackingState: 'ACTIVE',
        lastStartResult: registered ? 'Reconciled and restarted foreground service' : 'Started foreground service',
        activeAttendanceId: attendanceId || null,
      });

      await this.processPendingLocationRequest().catch(() => {});

      return {
        success: true,
        code: 'STARTED',
        message: '15-Minute Background Telemetry successfully activated.',
        permissionSnapshot: permSnapshot,
      };
    } catch (err: any) {
      this.runtimeStartedInProcess = false;
      console.error('[BackgroundTelemetry] Failed to start tracking:', err);
      await LocationHealthMonitor.updateDiagnostics({
        trackingState: 'FAILED',
        lastStartResult: err?.message || 'Failed to start background telemetry.',
      });
      return {
        success: false,
        code: 'START_FAILED',
        message: err?.message || 'Failed to start background telemetry.',
      };
    }
  }

  public static async stopTracking(reason: string = 'PUNCH_OUT'): Promise<void> {
    try {
      this.runtimeStartedInProcess = false;
      await this.flushTelemetryQueue().catch(() => {});
      await StorageService.setItem(ACTIVE_TELEMETRY_SESSION_KEY, null);
      const registered = await this.isRegistered();
      if (registered) {
        await Location.stopLocationUpdatesAsync(REPPULSE_TELEMETRY_TASK_NAME);
      }
      await LocationHealthMonitor.updateDiagnostics({
        trackingState: 'STOPPED',
        lastStopReason: reason,
        activeAttendanceId: null,
      });
      console.log('[BackgroundTelemetry] Task stopped:', reason);
    } catch (err) {
      console.warn('[BackgroundTelemetry] Failed to stop tracking:', err);
    }
  }

  private static async acquireFreshGpsWithTimeout(
    timeoutMs: number = 15_000
  ): Promise<{ location: Location.LocationObject | null; timedOut: boolean }> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      const gpsPromise = Location.getCurrentPositionAsync({
        accuracy: Location.Accuracy.High,
      });
      const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
        timer = setTimeout(() => resolve('TIMEOUT'), timeoutMs);
      });
      const winner = await Promise.race([gpsPromise, timeoutPromise]);
      if (winner === 'TIMEOUT') {
        return { location: null, timedOut: true };
      }
      return { location: winner, timedOut: false };
    } catch {
      return { location: null, timedOut: false };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  public static async processPendingLocationRequest(): Promise<void> {
    if (this.isProcessingOnDemand) return;
    this.isProcessingOnDemand = true;
    try {
      const session = await StorageService.getItem<UserProfile | null>(
        STORAGE_KEYS.AUTH_SESSION,
        null
      );
      if (!session || !SupabaseDbService.isConnected()) return;

      const empId = session.id || session.employeeCode;
      if (!empId) return;

      const pending = await SupabaseDbService.getPendingLocationRequests(empId);
      if (!pending || pending.length === 0) return;

      // Process only the newest non-expired request; expire any older superseded requests cleanly
      const nowMs = Date.now();
      const [latestReq, ...olderReqs] = pending;
      for (const oldReq of olderReqs) {
        if (oldReq.id) {
          await SupabaseDbService.updateLocationRequestLifecycle(oldReq.id, 'REQUEST_EXPIRED', {
            failure_reason: 'Superseded by newer location request',
            error_message: 'Superseded by newer location request',
          }).catch(() => {});
        }
      }

      const req = latestReq;
      if (!req?.id) return;

      const isExpired = () =>
        Boolean(req.expires_at && Date.now() > new Date(req.expires_at).getTime());

      if (isExpired() || (req.requested_at && nowMs - new Date(req.requested_at).getTime() > 5 * 60 * 1000)) {
        await SupabaseDbService.updateLocationRequestLifecycle(req.id, 'REQUEST_EXPIRED', {
          failure_reason: 'Request expired before device processing',
          error_message: 'Request expired before device processing',
        });
        return;
      }

      // 1. Mark DELIVERED -> ACKNOWLEDGED
      await SupabaseDbService.updateLocationRequestLifecycle(req.id, 'DELIVERED', {
        device_id: session.employeeCode || empId,
      });
      await SupabaseDbService.updateLocationRequestLifecycle(req.id, 'ACKNOWLEDGED', {
        device_id: session.employeeCode || empId,
      });

      // 2. Check permissions & GPS location services before acquisition
      const permSnapshot = await LocationPermissionManager.checkPermissions();
      if (!permSnapshot.foregroundGranted) {
        await SupabaseDbService.respondToLocationRequest(
          req.id,
          undefined,
          'Location permission denied on employee device',
          'PERMISSION_DENIED'
        );
        return;
      }
      if (!permSnapshot.locationServicesEnabled) {
        await SupabaseDbService.respondToLocationRequest(
          req.id,
          undefined,
          'GPS / Location Services are turned off on employee device',
          'LOCATION_SERVICES_DISABLED'
        );
        return;
      }
      if (!SupabaseDbService.isConnected()) {
        await SupabaseDbService.respondToLocationRequest(
          req.id,
          undefined,
          'Employee device went offline before GPS acquisition',
          'DEVICE_OFFLINE'
        );
        return;
      }

      // 3. Mark ACQUIRING_LOCATION & request fresh hardware GPS fix (never substitute cached coordinates)
      await SupabaseDbService.updateLocationRequestLifecycle(req.id, 'ACQUIRING_LOCATION');
      const { location: freshLoc, timedOut } = await this.acquireFreshGpsWithTimeout(15_000);

      if (isExpired()) {
        await SupabaseDbService.updateLocationRequestLifecycle(req.id, 'REQUEST_EXPIRED', {
          failure_reason: 'Request expired during GPS acquisition',
          error_message: 'Request expired during GPS acquisition',
        });
        return;
      }

      const validation = validateCapturedLocation(freshLoc, {
        maxAgeMs: TELEMETRY_THRESHOLDS.MAX_FRESH_FIX_AGE_MS,
        maxAccuracyMeters: TELEMETRY_THRESHOLDS.MAX_ACCEPTABLE_ACCURACY_METERS,
        rejectStale: true,
      });

      if (!freshLoc || timedOut || !validation.valid || !validation.capturedAtIso) {
        const reason = timedOut
          ? 'GPS acquisition timed out after 15s waiting for satellite lock'
          : validation.reason || 'Fresh GPS fix unavailable (stale/cached fix rejected)';
        await SupabaseDbService.respondToLocationRequest(req.id, undefined, reason, 'GPS_TIMEOUT');
        return;
      }

      // Reject fixes captured before the request was issued (beyond 10s clock-skew tolerance)
      const fixMs = new Date(validation.capturedAtIso).getTime();
      const reqMs = req.requested_at ? new Date(req.requested_at).getTime() : 0;
      if (reqMs > 0 && fixMs + 10_000 < reqMs) {
        await SupabaseDbService.respondToLocationRequest(
          req.id,
          undefined,
          'Device returned a cached fix predating the request; fresh GPS required',
          'GPS_TIMEOUT'
        );
        return;
      }

      // 4. Upload correlated telemetry first; only mark COMPLETED after confirmed server persistence
      const workSession = await resolveActiveWorkSession(empId);
      const deterministicId = buildDeterministicTelemetryUuid(
        empId,
        `${workSession?.attendanceId || 'on_demand'}|${req.id}`,
        validation.capturedAtIso
      );

      const uploadRes = await SupabaseDbService.recordLocationTelemetryWithResult({
        id: deterministicId,
        employee_id: empId,
        user_id: session.id,
        attendance_id: workSession?.attendanceId,
        tracking_session_id: workSession?.attendanceId,
        request_id: req.id,
        latitude: freshLoc.coords.latitude,
        longitude: freshLoc.coords.longitude,
        accuracy_meters: freshLoc.coords.accuracy || 6,
        altitude_meters: (freshLoc.coords as any).altitude ?? undefined,
        speed_mps: freshLoc.coords.speed ?? undefined,
        bearing_degrees: (freshLoc.coords as any).heading ?? undefined,
        battery_percentage: 90,
        provider: freshLoc.mocked ? 'mock' : 'fused',
        is_mock_location: Boolean(freshLoc.mocked),
        source: 'MANAGER_REQUEST',
        recorded_at: validation.capturedAtIso,
      });

      if (!uploadRes.ok) {
        await SupabaseDbService.respondToLocationRequest(
          req.id,
          undefined,
          uploadRes.error || 'Failed to upload fresh GPS telemetry',
          'UPLOAD_FAILED'
        );
        return;
      }

      if (isExpired()) {
        await SupabaseDbService.updateLocationRequestLifecycle(req.id, 'REQUEST_EXPIRED', {
          failure_reason: 'Request expired before completion confirmation',
          error_message: 'Request expired before completion confirmation',
        });
        return;
      }

      await SupabaseDbService.respondToLocationRequest(req.id, deterministicId);
    } catch (err) {
      console.error('[ManagerLocationRequest] Request processing failed:', err);
    } finally {
      this.isProcessingOnDemand = false;
    }
  }

  public static startOnDemandRequestListener(): void {
    void this.processPendingLocationRequest();
  }
}
