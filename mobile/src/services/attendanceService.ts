import { AttendanceRecord, WorkingRouteCategory } from '../types';
import { StorageService, STORAGE_KEYS } from './storageService';
import { SyncService } from './sync/syncService';
import { AuthService } from './authService';
import { RouteService } from './routeService';
import { SupabaseDbService } from './supabase/supabaseDbService';
import { SupabaseStorageService, ATTENDANCE_PHOTO_BUCKET, buildAttendancePhotoPath } from './supabase/supabaseStorageService';
import { getBusinessDateStr } from '../utils/dateUtils';

export class AttendanceService {
  public static async getTodayAttendance(): Promise<{ isPunchedIn: boolean; record: AttendanceRecord | null; punchInTime: string | null }> {
    const today = getBusinessDateStr();
    const user = AuthService.getCurrentUser();
    const currentEmpId = user?.id || '';
    const currentEmpCode = user?.employeeCode || '';

    // 1. Check local device storage
    const records = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
    const todayRecord = records.find(
      r => r.date === today && (r.employeeId === currentEmpId || r.employeeId === currentEmpCode) && r.status === 'PUNCHED_IN'
    );
    
    if (todayRecord) {
      const time = new Date(todayRecord.punchInTimestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return { isPunchedIn: true, record: todayRecord, punchInTime: time };
    }

    // 2. Cloud Fallback: Check authoritative Supabase database
    if (user && (currentEmpId || currentEmpCode) && SupabaseDbService.isConnected()) {
      try {
        const cloudAtt = await SupabaseDbService.getLatestEmployeeLocation(currentEmpId || currentEmpCode);
        if (cloudAtt && cloudAtt.date === today && cloudAtt.status === 'PUNCHED_IN') {
          const restoredRecord: AttendanceRecord = {
            id: cloudAtt.id,
            employeeId: cloudAtt.employee_id,
            employeeName: cloudAtt.employee_name,
            date: cloudAtt.date,
            punchInTimestamp: cloudAtt.punch_in_timestamp,
            punchOutTimestamp: cloudAtt.punch_out_timestamp || undefined,
            status: 'PUNCHED_IN',
            latitude: cloudAtt.latitude,
            longitude: cloudAtt.longitude,
            accuracyMeters: cloudAtt.accuracy_meters || 6,
            selfieBase64OrUri: cloudAtt.selfie_url || '',
            isMockLocation: Boolean(cloudAtt.is_mock_location),
            batteryPercentage: cloudAtt.battery_percentage || 95,
            syncStatus: 'SYNCED',
            serverId: cloudAtt.server_id || cloudAtt.id
          };
          const filtered = records.filter(r => r.id !== restoredRecord.id && !(r.date === today && r.employeeId === currentEmpId));
          await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, [restoredRecord, ...filtered]);
          const time = new Date(restoredRecord.punchInTimestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          return { isPunchedIn: true, record: restoredRecord, punchInTime: time };
        }
      } catch (err) {
        console.warn('[AttendanceService] Cloud restore fallback check skipped:', err);
      }
    }

    return { isPunchedIn: false, record: null, punchInTime: null };
  }

  public static async punchIn(params: {
    latitude: number;
    longitude: number;
    accuracyMeters: number;
    selfieUri: string;
    isMockLocation: boolean;
    routeCategory?: WorkingRouteCategory;
    routeId?: string;
    routeName?: string;
    hqName?: string;
    routeRemarks?: string;
  }): Promise<AttendanceRecord> {
    const user = AuthService.getCurrentUser();
    const now = new Date();
    const today = getBusinessDateStr(now);

    // If route was selected, set it active across the app & user session
    if (params.routeId) {
      await RouteService.setActiveRoute(params.routeId);
      await AuthService.updateUserProfile({ activeRouteId: params.routeId });
      if (user?.id && SupabaseDbService.isConnected()) {
        try {
          await SupabaseDbService.updateEmployee(user.id, { activeRouteId: params.routeId });
        } catch (e) {}
      }
    }

    const cleanCode = (user?.employeeCode || user?.id || 'MR').replace(/[^a-zA-Z0-9_-]/g, '_');
    const canonicalEmpId = user?.id || `usr-${cleanCode.toLowerCase()}`;
    const attendanceId =
      typeof (globalThis as any)?.crypto?.randomUUID === 'function'
        ? (globalThis as any).crypto.randomUUID()
        : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
            const r = (Math.random() * 16) | 0;
            const v = c === 'x' ? r : (r & 0x3) | 0x8;
            return v.toString(16);
          });

    const isRemoteSelfie = Boolean(params.selfieUri && (params.selfieUri.startsWith('http://') || params.selfieUri.startsWith('https://')));
    const newRecord: AttendanceRecord = {
      id: attendanceId,
      employeeId: canonicalEmpId,
      employeeName: user?.name || 'Field Representative',
      date: today,
      punchInTimestamp: now.toISOString(),
      routeCategory: params.routeCategory,
      routeId: params.routeId,
      routeName: params.routeName,
      hqName: params.hqName,
      routeRemarks: params.routeRemarks,
      latitude: params.latitude,
      longitude: params.longitude,
      accuracyMeters: params.accuracyMeters,
      selfieBase64OrUri: isRemoteSelfie ? params.selfieUri : '',
      startWorkPhotoLocalUri: isRemoteSelfie ? null : params.selfieUri,
      startWorkPhotoPath: null,
      startWorkPhotoStatus: isRemoteSelfie ? 'UPLOADED' : 'PENDING_UPLOAD',
      startWorkPhotoUploadedAt: isRemoteSelfie ? now.toISOString() : null,
      isMockLocation: params.isMockLocation,
      batteryPercentage: 94,
      status: 'PUNCHED_IN',
      syncStatus: 'PENDING',
    };

    // Save local attendance & photo URI first (offline-first)
    const records = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
    const deduped = [newRecord, ...records.filter(r => r.id !== attendanceId && !(r.date === today && r.employeeId === newRecord.employeeId))];
    await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, deduped);

    // Enqueue photo upload (if local file) and attendance sync
    if (!isRemoteSelfie && params.selfieUri) {
      await SyncService.enqueue('ATTENDANCE_PHOTO', {
        id: `photo_${attendanceId}`,
        attendanceId,
        employeeId: canonicalEmpId,
        localUri: params.selfieUri,
        storageBucket: ATTENDANCE_PHOTO_BUCKET,
        storagePath: buildAttendancePhotoPath(canonicalEmpId, attendanceId),
        syncStatus: 'PENDING',
      });
    }
    await SyncService.enqueue('ATTENDANCE', newRecord);

    // Attempt immediate upload + remote sync when online
    if (SupabaseDbService.isConnected()) {
      try {
        if (!isRemoteSelfie && params.selfieUri) {
          newRecord.startWorkPhotoStatus = 'UPLOADING';
          deduped[0] = { ...newRecord };
          await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, deduped);

          const uploadRes = await SupabaseStorageService.uploadAttendancePhoto({
            localUri: params.selfieUri,
            employeeId: canonicalEmpId,
            attendanceId,
          });

          if (uploadRes.success && uploadRes.path) {
            newRecord.startWorkPhotoPath = uploadRes.path;
            newRecord.startWorkPhotoStatus = 'UPLOADED';
            newRecord.startWorkPhotoUploadedAt = uploadRes.uploadedAt || new Date().toISOString();
            console.log(`[Attendance] photo status=UPLOADED`);
            await SyncService.markAttendancePhotoSynced(attendanceId, uploadRes.path, newRecord.startWorkPhotoUploadedAt);
          } else {
            newRecord.startWorkPhotoStatus = uploadRes.retryable === false ? 'FAILED' : 'PENDING_UPLOAD';
            deduped[0] = { ...newRecord };
            await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, deduped);
          }
        }

        await SupabaseDbService.recordAttendance(newRecord);
        newRecord.syncStatus = 'SYNCED';
        deduped[0] = { ...newRecord };
        await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, deduped);
        await SyncService.enqueue('ATTENDANCE', newRecord);
        console.log('[Sync] attendance synced');

        // Cleanup temporary local file ONLY after BOTH Storage upload AND remote DB sync succeed
        if (newRecord.startWorkPhotoStatus === 'UPLOADED' && newRecord.startWorkPhotoPath && newRecord.startWorkPhotoLocalUri) {
          await SupabaseStorageService.cleanupLocalPhoto(newRecord.startWorkPhotoLocalUri);
          newRecord.startWorkPhotoLocalUri = null;
          deduped[0] = { ...newRecord };
          await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, deduped);
        }
      } catch (e) {
        console.warn('[AttendanceService] Direct Supabase sync deferred to queue:', e);
        newRecord.syncStatus = 'PENDING';
        deduped[0] = { ...newRecord };
        await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, deduped);
      }
    }

    // Start background telemetry bound to this attendance session and capture structured result
    const { BackgroundTelemetryManager } = require('./location/backgroundTelemetry');
    const trackingResult = await BackgroundTelemetryManager.startTracking(attendanceId, {
      forceRestartIfRegistered: true,
      sourceTrigger: 'PUNCH_IN',
    });

    return Object.assign(newRecord, { trackingResult });
  }

  public static async punchOut(): Promise<void> {
    const today = getBusinessDateStr();
    const user = AuthService.getCurrentUser();
    const currentEmpId = user?.id || '';
    const records = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
    
    for (const r of records) {
      if ((r.date === today || !r.punchOutTimestamp) && (r.employeeId === currentEmpId || !currentEmpId) && r.status === 'PUNCHED_IN') {
        r.status = 'PUNCHED_OUT';
        r.punchOutTimestamp = new Date().toISOString();
        r.syncStatus = 'PENDING';
        if (SupabaseDbService.isConnected()) {
          try {
            await SupabaseDbService.recordAttendance(r);
            r.syncStatus = 'SYNCED';
          } catch (e) {
            console.warn('[AttendanceService] punchOut Supabase update error:', e);
          }
        }
        await SyncService.enqueue('ATTENDANCE', r);
      }
    }

    await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, records);
    const { BackgroundTelemetryManager } = require('./location/backgroundTelemetry');
    await BackgroundTelemetryManager.stopTracking('PUNCH_OUT');
  }
}
