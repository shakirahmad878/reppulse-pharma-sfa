import { SyncQueueItem, SyncEntityType, VisitRecord, POBOrder, AttendanceRecord, Doctor } from '../../types';
import { StorageService, STORAGE_KEYS } from '../storageService';
import { SupabaseDbService } from '../supabase/supabaseDbService';
import { SupabaseStorageService } from '../supabase/supabaseStorageService';
import { RecoveryService } from '../recoveryService';

export interface SyncStats {
  pending: number;
  syncing: number;
  synced: number;
  failed: number;
  total: number;
  lastSyncTime: string | null;
}

type SyncListener = (stats: SyncStats) => void;

const LAST_SYNC_KEY = '@REPPULSE_LAST_SYNC_TIMESTAMP';

export class SyncService {
  private static isSyncing = false;
  private static listeners: SyncListener[] = [];

  public static async enqueue(entityType: SyncEntityType, payload: any): Promise<string> {
    const queue = await StorageService.getItem<SyncQueueItem[]>(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, []);
    
    // True Idempotency: Check if an item with this payload ID already exists
    const localId = payload.id || `loc_${Date.now()}`;
    const existingIndex = queue.findIndex(item => item.payload?.id === localId);

    if (existingIndex >= 0) {
      const existing = queue[existingIndex];
      // If already synced and payload has not changed, do not duplicate
      if (existing.status === 'SYNCED' && existing.payload?.status === payload.status) {
        return existing.id;
      }
      // If payload updated (e.g. status transitioned to PUNCHED_OUT or new sync attempted), update in place
      queue[existingIndex] = {
        ...existing,
        payload,
        status: payload.syncStatus === 'SYNCED' ? 'SYNCED' : 'PENDING',
        retryCount: 0,
        createdAt: new Date().toISOString()
      };
      await StorageService.setItem(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, queue);
      this.notifyListeners();
      return queue[existingIndex].id;
    }

    const queueItem: SyncQueueItem = {
      id: `sync_${Date.now()}_${Math.random().toString(36).substring(7)}`,
      entityType,
      payload,
      createdAt: new Date().toISOString(),
      retryCount: 0,
      maxRetries: 3,
      status: payload.syncStatus === 'SYNCED' ? 'SYNCED' : 'PENDING'
    };

    queue.unshift(queueItem);
    await StorageService.setItem(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, queue);
    this.notifyListeners();
    return queueItem.id;
  }

  public static async getQueue(): Promise<SyncQueueItem[]> {
    return await StorageService.getItem<SyncQueueItem[]>(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, []);
  }

  public static async getLastSyncTime(): Promise<string | null> {
    return await StorageService.getItem<string | null>(LAST_SYNC_KEY, null);
  }

  public static async setLastSyncTime(timeIso: string): Promise<void> {
    await StorageService.setItem(LAST_SYNC_KEY, timeIso);
  }

  public static async getStats(): Promise<SyncStats> {
    const queue = await this.getQueue();
    const lastSync = await this.getLastSyncTime();
    const pending = queue.filter(q => q.status === 'PENDING').length;
    const syncing = queue.filter(q => q.status === 'SYNCING').length;
    const synced = queue.filter(q => q.status === 'SYNCED').length;
    const failed = queue.filter(q => q.status === 'FAILED').length;

    return {
      pending,
      syncing,
      synced,
      failed,
      total: queue.length,
      lastSyncTime: lastSync,
    };
  }

  public static async syncAll(): Promise<{ success: boolean; processedCount: number; failedCount: number; message: string }> {
    try {
      if (SupabaseDbService.isConnected()) {
        await RecoveryService.executeFullRecovery();
      }
    } catch (recErr) {
      console.warn('[SyncService] Recovery cycle encounter note:', recErr);
    }

    const res = await this.processQueue();
    const msg = res.failedCount === 0
      ? `Successfully synchronized ${res.processedCount} record${res.processedCount === 1 ? '' : 's'} with cloud.`
      : `Synchronized ${res.processedCount} records, but ${res.failedCount} record${res.failedCount === 1 ? '' : 's'} failed. Tap to retry.`;
    return {
      success: res.failedCount === 0,
      processedCount: res.processedCount,
      failedCount: res.failedCount,
      message: msg,
    };
  }

  public static async markAttendancePhotoSynced(
    attendanceId: string,
    storagePath: string,
    uploadedAt: string
  ): Promise<void> {
    const queue = await this.getQueue();
    let changed = false;

    for (const item of queue) {
      if (item.entityType === 'ATTENDANCE_PHOTO' && item.payload?.attendanceId === attendanceId) {
        item.status = 'SYNCED';
        item.payload.storagePath = storagePath;
        item.payload.uploadedAt = uploadedAt;
        item.payload.syncStatus = 'SYNCED';
        delete item.lastError;
        changed = true;
      } else if (item.entityType === 'ATTENDANCE' && item.payload?.id === attendanceId) {
        item.payload.startWorkPhotoPath = storagePath;
        item.payload.startWorkPhotoStatus = 'UPLOADED';
        item.payload.startWorkPhotoUploadedAt = uploadedAt;
        changed = true;
      }
    }

    if (changed) {
      await StorageService.setItem(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, queue);
      this.notifyListeners();
    }

    await this.updateLocalAttendancePhotoState(attendanceId, {
      startWorkPhotoPath: storagePath,
      startWorkPhotoStatus: 'UPLOADED',
      startWorkPhotoUploadedAt: uploadedAt,
    });
  }

  private static async updateLocalAttendancePhotoState(
    attendanceId: string,
    patch: Partial<AttendanceRecord>
  ): Promise<void> {
    try {
      const records = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
      const idx = records.findIndex((r) => r.id === attendanceId);
      if (idx >= 0) {
        records[idx] = { ...records[idx], ...patch };
        await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, records);
      }
    } catch {}
  }

  public static async processQueue(): Promise<{ processedCount: number; failedCount: number }> {
    if (this.isSyncing) return { processedCount: 0, failedCount: 0 };
    this.isSyncing = true;

    const queue = await this.getQueue();
    // Ensure ATTENDANCE_PHOTO items are processed before ATTENDANCE items
    const orderedQueue = [
      ...queue.filter((q) => q.entityType === 'ATTENDANCE_PHOTO'),
      ...queue.filter((q) => q.entityType !== 'ATTENDANCE_PHOTO'),
    ];
    let processedCount = 0;
    let failedCount = 0;

    for (const item of orderedQueue) {
      if (item.status === 'SYNCED') continue;
      if ((item.entityType === 'EXPENSE' || item.entityType === 'ATTENDANCE_PHOTO') && item.status === 'FAILED') continue;
      if (item.payload?.nextRetryAt && Date.now() < Number(item.payload.nextRetryAt)) continue;

      item.status = 'SYNCING';
      this.notifyListeners();

      try {
        const serverId = `srv_${Date.now()}_${Math.random().toString(36).substring(7)}`;
        item.payload.serverId = serverId;
        item.payload.syncStatus = 'SYNCED';

        // Serverless Dispatch: Supabase PostgreSQL
        if (item.entityType === 'ATTENDANCE_PHOTO') {
          const attId = item.payload?.attendanceId;
          const empId = item.payload?.employeeId;
          const localUri = item.payload?.localUri;
          await this.updateLocalAttendancePhotoState(attId, { startWorkPhotoStatus: 'UPLOADING' });

          const uploadRes = await SupabaseStorageService.uploadAttendancePhoto({
            localUri,
            employeeId: empId,
            attendanceId: attId,
          });

          if (!uploadRes.success || !uploadRes.path) {
            item.payload.syncStatus = 'PENDING';
            item.payload.lastErrorCategory = uploadRes.errorCategory;
            item.lastError = uploadRes.error || 'Photo upload failed';

            if (uploadRes.retryable === false) {
              item.status = 'FAILED';
              await this.updateLocalAttendancePhotoState(attId, { startWorkPhotoStatus: 'FAILED' });
            } else {
              item.retryCount += 1;
              const backoffMs = Math.min(300000, 10000 * Math.pow(2, Math.max(0, item.retryCount - 1)));
              item.payload.nextRetryAt = Date.now() + backoffMs;
              item.status = 'PENDING';
              await this.updateLocalAttendancePhotoState(attId, { startWorkPhotoStatus: 'PENDING_UPLOAD' });
            }
            failedCount++;
            this.notifyListeners();
            continue;
          }

          const uploadedAt = uploadRes.uploadedAt || new Date().toISOString();
          item.payload.storagePath = uploadRes.path;
          item.payload.uploadedAt = uploadedAt;
          delete item.payload.nextRetryAt;
          delete item.lastError;
          await this.updateLocalAttendancePhotoState(attId, {
            startWorkPhotoPath: uploadRes.path,
            startWorkPhotoStatus: 'UPLOADED',
            startWorkPhotoUploadedAt: uploadedAt,
          });

          // Propagate remote path to any queued ATTENDANCE item for the same attendanceId
          for (const q of queue) {
            if (q.entityType === 'ATTENDANCE' && q.payload?.id === attId) {
              q.payload.startWorkPhotoPath = uploadRes.path;
              q.payload.startWorkPhotoStatus = 'UPLOADED';
              q.payload.startWorkPhotoUploadedAt = uploadedAt;
            }
          }
        } else if (item.entityType === 'VISIT') {
          await SupabaseDbService.recordVisit(item.payload);
        } else if (item.entityType === 'DOCTOR') {
          await SupabaseDbService.addDoctor(item.payload);
        } else if (item.entityType === 'DOCTOR_UPDATE') {
          await SupabaseDbService.updateDoctor(item.payload.id, item.payload);
        } else if (item.entityType === 'ATTENDANCE') {
          const localUri = item.payload?.startWorkPhotoLocalUri;
          if (localUri && typeof localUri === 'string' && localUri.startsWith('file://') && !item.payload?.startWorkPhotoPath) {
            const uploadRes = await SupabaseStorageService.uploadAttendancePhoto({
              localUri,
              employeeId: item.payload.employeeId || 'MR',
              attendanceId: item.payload.id,
            });
            if (uploadRes.success && uploadRes.path) {
              item.payload.startWorkPhotoPath = uploadRes.path;
              item.payload.startWorkPhotoStatus = 'UPLOADED';
              item.payload.startWorkPhotoUploadedAt = uploadRes.uploadedAt || new Date().toISOString();
            } else {
              item.payload.startWorkPhotoStatus = uploadRes.retryable === false ? 'FAILED' : 'PENDING_UPLOAD';
            }
          }
          await SupabaseDbService.recordAttendance(item.payload);

          // Cleanup local file ONLY when both Storage upload AND remote DB sync succeeded
          if (
            item.payload?.startWorkPhotoStatus === 'UPLOADED' &&
            item.payload?.startWorkPhotoPath &&
            localUri
          ) {
            await SupabaseStorageService.cleanupLocalPhoto(localUri);
            item.payload.startWorkPhotoLocalUri = null;
            await this.updateLocalAttendancePhotoState(item.payload.id, {
              startWorkPhotoLocalUri: null,
              startWorkPhotoPath: item.payload.startWorkPhotoPath,
              startWorkPhotoStatus: 'UPLOADED',
              startWorkPhotoUploadedAt: item.payload.startWorkPhotoUploadedAt,
            });
          }
        } else if (item.entityType === 'POB_ORDER') {
          await SupabaseDbService.submitOrder(item.payload);
        } else if (item.entityType === 'EXPENSE') {
          const expRes = await SupabaseDbService.submitExpenseWithResult(item.payload);
          if (!expRes.ok) {
            const isRetryable =
              expRes.isNetworkError ||
              (typeof expRes.status === 'number' && expRes.status >= 500 && expRes.status < 600);
            const errMsg =
              expRes.error ||
              (expRes.status ? `Server rejected expense (HTTP ${expRes.status})` : 'Expense sync failed');

            if (isRetryable) {
              item.payload.syncStatus = 'PENDING';
              throw new Error(errMsg);
            }

            // Permanent 4xx / application rejection: mark FAILED immediately, preserve error, do not retry
            item.payload.syncStatus = 'FAILED';
            item.payload.lastError = errMsg;
            item.lastError = errMsg;
            item.status = 'FAILED';
            failedCount++;
            await this.updateLocalExpenseStatus(item.payload.id, 'FAILED', undefined, errMsg);
            this.notifyListeners();
            continue;
          }
        }

        // Mark item as synced
        item.status = 'SYNCED';
        processedCount++;

        // Update corresponding local caches
        await this.updateLocalEntityStatus(item.entityType, item.payload.id, serverId);
      } catch (err: any) {
        item.retryCount += 1;
        item.lastError = err?.message || 'Network dispatch timeout';
        item.status = item.retryCount >= item.maxRetries ? 'FAILED' : 'PENDING';
        failedCount++;
      }
    }

    await StorageService.setItem(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, queue);
    const nowIso = new Date().toISOString();
    await this.setLastSyncTime(nowIso);

    try {
      const { BackgroundTelemetryManager } = require('../location/backgroundTelemetry');
      await BackgroundTelemetryManager.flushTelemetryQueue();
    } catch {}

    this.isSyncing = false;
    this.notifyListeners();

    return { processedCount, failedCount };
  }

  private static async updateLocalEntityStatus(entityType: SyncEntityType, localId: string, serverId: string): Promise<void> {
    try {
      if (entityType === 'VISIT') {
        const { VisitService } = require('../visitService');
        await VisitService.markVisitSynced(localId, serverId);
      } else if (entityType === 'POB_ORDER') {
        const orders = await StorageService.getItem<POBOrder[]>(STORAGE_KEYS.ORDERS_LOCAL, []);
        const idx = orders.findIndex(o => o.id === localId);
        if (idx >= 0) {
          orders[idx].syncStatus = 'SYNCED';
          orders[idx].serverId = serverId;
          await StorageService.setItem(STORAGE_KEYS.ORDERS_LOCAL, orders);
        }
      } else if (entityType === 'ATTENDANCE') {
        const atts = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
        const idx = atts.findIndex(a => a.id === localId);
        if (idx >= 0) {
          atts[idx].syncStatus = 'SYNCED';
          atts[idx].serverId = serverId;
          await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, atts);
        }
      } else if (entityType === 'DOCTOR' || entityType === 'DOCTOR_UPDATE') {
        const cacheKey = SupabaseDbService.getDoctorsCacheKey();
        const docs = await StorageService.getItem<Doctor[]>(cacheKey, []);
        const idx = docs.findIndex(d => d.id === localId);
        if (idx >= 0) {
          (docs[idx] as any).syncStatus = 'SYNCED';
          (docs[idx] as any).serverId = serverId;
          await StorageService.setItem(cacheKey, docs);
        }
      } else if (entityType === 'EXPENSE') {
        await this.updateLocalExpenseStatus(localId, 'SYNCED', serverId);
      }
    } catch (e) {
      console.warn('[SyncService] Failed updating local entity syncStatus', e);
    }
  }

  private static async updateLocalExpenseStatus(
    localId: string,
    syncStatus: 'SYNCED' | 'FAILED',
    serverId?: string,
    lastError?: string
  ): Promise<void> {
    try {
      const exps = await StorageService.getItem<any[]>(STORAGE_KEYS.EXPENSES_LOCAL, []);
      const idx = exps.findIndex(e => e.id === localId);
      if (idx >= 0) {
        exps[idx].syncStatus = syncStatus;
        if (serverId) {
          exps[idx].serverId = serverId;
        }
        if (lastError) {
          exps[idx].lastError = lastError;
        } else if (syncStatus === 'SYNCED') {
          delete exps[idx].lastError;
        }
        await StorageService.setItem(STORAGE_KEYS.EXPENSES_LOCAL, exps);
      }
    } catch (e) {
      console.warn('[SyncService] Failed updating local expense syncStatus', e);
    }
  }

  public static async clearSynced(): Promise<void> {
    const queue = await this.getQueue();
    const remaining = queue.filter(q => q.status !== 'SYNCED');
    await StorageService.setItem(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, remaining);
    this.notifyListeners();
  }

  public static async retryFailed(): Promise<{ processedCount: number; failedCount: number }> {
    const queue = await this.getQueue();
    queue.forEach(item => {
      if (item.status === 'FAILED') {
        item.status = 'PENDING';
        item.retryCount = 0;
        item.lastError = undefined;
      }
    });
    await StorageService.setItem(STORAGE_KEYS.OFFLINE_SYNC_QUEUE, queue);
    return await this.processQueue();
  }

  public static subscribe(listener: SyncListener): () => void {
    this.listeners.push(listener);
    this.getStats().then(s => listener(s));
    return () => {
      this.listeners = this.listeners.filter(l => l !== listener);
    };
  }

  private static notifyListeners(): void {
    this.getStats().then(stats => {
      this.listeners.forEach(l => l(stats));
    });
  }
}
