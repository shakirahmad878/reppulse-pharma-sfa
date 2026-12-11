import { AuthService } from '../authService';
import { AttendanceService } from '../attendanceService';
import { SupabaseDbService } from '../supabase/supabaseDbService';
import { BackgroundTelemetryManager, resolveActiveWorkSession } from './backgroundTelemetry';
import { LocationHealthMonitor } from './locationHealthMonitor';
import { TelemetryQueue } from './telemetryQueue';

export type RecoveryTrigger = 'STARTUP' | 'FOREGROUND_RESUME' | 'NETWORK_RESTORED' | 'MANUAL_RETRY';

export class TelemetryRecoveryManager {
  private static isRecovering = false;
  private static recoveryTimer: ReturnType<typeof setInterval> | null = null;
  private static onDemandPollTimer: ReturnType<typeof setInterval> | null = null;

  public static async recoverTrackingAndFlush(
    trigger: RecoveryTrigger
  ): Promise<{
    recovered: boolean;
    trackingActive: boolean;
    flushedCount: number;
    pendingCount: number;
    reason: string;
  }> {
    if (this.isRecovering) {
      return {
        recovered: false,
        trackingActive: false,
        flushedCount: 0,
        pendingCount: 0,
        reason: 'RECOVERY_IN_PROGRESS',
      };
    }

    this.isRecovering = true;
    try {
      const user = AuthService.getCurrentUser() || (await AuthService.restoreSession().catch(() => null));
      if (!user) {
        await LocationHealthMonitor.updateDiagnostics({
          lastRecoveryAttemptAt: new Date().toISOString(),
          lastRecoveryOutcome: `${trigger}: skipped (unauthenticated)`,
        });
        return {
          recovered: false,
          trackingActive: false,
          flushedCount: 0,
          pendingCount: 0,
          reason: 'UNAUTHENTICATED',
        };
      }

      // 1. Flush any queued offline telemetry first
      const flushRes = await BackgroundTelemetryManager.flushTelemetryQueue().catch(() => ({
        synced: 0,
        failed: 0,
        pending: 0,
      }));

      // 2. Reconcile active attendance session across midnight boundaries (local + cloud)
      const empId = user.id || user.employeeCode;
      const att = await AttendanceService.getTodayAttendance();
      const activeSession = empId ? await resolveActiveWorkSession(empId) : null;
      const activeAttendanceId =
        att.isPunchedIn && att.record && att.record.status !== 'PUNCHED_OUT'
          ? att.record.id
          : activeSession?.attendanceId || null;

      if (!activeAttendanceId) {
        const reg = await BackgroundTelemetryManager.isRegistered();
        if (reg) {
          await BackgroundTelemetryManager.stopTracking('RECOVERY_NO_ACTIVE_SHIFT');
        }
        await LocationHealthMonitor.updateDiagnostics({
          lastRecoveryAttemptAt: new Date().toISOString(),
          lastRecoveryOutcome: `${trigger}: no active shift`,
          pendingQueueCount: flushRes.pending,
        });
        return {
          recovered: true,
          trackingActive: false,
          flushedCount: flushRes.synced,
          pendingCount: flushRes.pending,
          reason: 'NO_ACTIVE_SHIFT',
        };
      }

      // 3. Active shift verified -> ensure foreground location tracking is actually running
      const ensureRes = await BackgroundTelemetryManager.startTracking(activeAttendanceId, {
        forceRestartIfRegistered: true,
        sourceTrigger: trigger,
      });

      // 4. Process any pending manager on-demand location requests
      if (SupabaseDbService.isConnected()) {
        await BackgroundTelemetryManager.processPendingLocationRequest().catch(() => {});
      }

      const stats = await TelemetryQueue.getStats();
      await LocationHealthMonitor.updateDiagnostics({
        lastRecoveryAttemptAt: new Date().toISOString(),
        lastRecoveryOutcome: `${trigger}: ${ensureRes.success ? 'tracking active' : ensureRes.message}`,
        pendingQueueCount: stats.pending,
      });

      return {
        recovered: true,
        trackingActive: ensureRes.success,
        flushedCount: flushRes.synced,
        pendingCount: stats.pending,
        reason: ensureRes.success ? 'TRACKING_ACTIVE' : ensureRes.message,
      };
    } catch (err: any) {
      return {
        recovered: false,
        trackingActive: false,
        flushedCount: 0,
        pendingCount: 0,
        reason: err?.message || 'RECOVERY_ERROR',
      };
    } finally {
      this.isRecovering = false;
    }
  }

  /**
   * Starts deduplicated foreground monitors:
   * - Telemetry offline queue flush every 120s
   * - On-demand manager GPS request polling every 10s while app is active/foregrounded
   *
   * Android Limitation Note: When the app is force-stopped / terminated by the user or OS,
   * JavaScript timers do not run. Without a native push notification (FCM) wake-up channel,
   * queued requests are processed on the next 15-minute background task wakeup (if alive)
   * or immediately upon foreground resume / app launch.
   */
  public static startForegroundConnectivityMonitor(): void {
    if (!this.recoveryTimer) {
      this.recoveryTimer = setInterval(async () => {
        try {
          const stats = await TelemetryQueue.getStats();
          if (stats.pending > 0 && SupabaseDbService.isConnected()) {
            await BackgroundTelemetryManager.flushTelemetryQueue().catch(() => {});
          }
        } catch {}
      }, 120_000);
    }

    if (!this.onDemandPollTimer) {
      this.onDemandPollTimer = setInterval(async () => {
        try {
          const user = AuthService.getCurrentUser();
          if (user && SupabaseDbService.isConnected()) {
            await BackgroundTelemetryManager.processPendingLocationRequest().catch(() => {});
          }
        } catch {}
      }, 10_000);
    }
  }

  public static stopForegroundConnectivityMonitor(): void {
    if (this.recoveryTimer) {
      clearInterval(this.recoveryTimer);
      this.recoveryTimer = null;
    }
    if (this.onDemandPollTimer) {
      clearInterval(this.onDemandPollTimer);
      this.onDemandPollTimer = null;
    }
  }
}
