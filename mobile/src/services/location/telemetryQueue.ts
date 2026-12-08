import { StorageService, STORAGE_KEYS } from '../storageService';
import { TelemetryLogPoint } from '../../types';

const MAX_RETAINED_SYNCED_POINTS = 150;
const MAX_TOTAL_QUEUE_POINTS = 1000;

export interface TelemetryQueueStats {
  total: number;
  pending: number;
  failed: number;
  synced: number;
  lastCapturedAt: string | null;
  lastUploadedAt: string | null;
  lastUploadError: string | null;
}

export class TelemetryQueue {
  public static async getAll(): Promise<TelemetryLogPoint[]> {
    const q = await StorageService.getItem<TelemetryLogPoint[]>(STORAGE_KEYS.TELEMETRY_QUEUE, []);
    return Array.isArray(q) ? q : [];
  }

  private static trimQueueSafely(queue: TelemetryLogPoint[]): TelemetryLogPoint[] {
    if (queue.length <= MAX_RETAINED_SYNCED_POINTS + 100) {
      return queue;
    }

    // Never silently delete PENDING/SYNCING records unless exceeding extreme safety cap (1000).
    let result = [...queue];
    let syncedCount = result.filter((q) => q.syncStatus === 'SYNCED').length;
    while (syncedCount > MAX_RETAINED_SYNCED_POINTS) {
      const idx = result.findIndex((q) => q.syncStatus === 'SYNCED');
      if (idx < 0) break;
      result.splice(idx, 1);
      syncedCount--;
    }

    while (result.length > MAX_TOTAL_QUEUE_POINTS) {
      const dropIdx = result.findIndex((q) => q.syncStatus === 'SYNCED' || q.syncStatus === 'FAILED');
      if (dropIdx >= 0) {
        result.splice(dropIdx, 1);
      } else {
        result.shift();
      }
    }
    return result;
  }

  public static async enqueuePoint(point: TelemetryLogPoint): Promise<{ added: boolean; queueLength: number }> {
    const queue = await this.getAll();
    if (queue.some((q) => q.id === point.id)) {
      return { added: false, queueLength: queue.length };
    }
    queue.push(point);
    const trimmed = this.trimQueueSafely(queue);
    await StorageService.setItem(STORAGE_KEYS.TELEMETRY_QUEUE, trimmed);
    return { added: true, queueLength: trimmed.length };
  }

  public static async saveAll(queue: TelemetryLogPoint[]): Promise<void> {
    const trimmed = this.trimQueueSafely(queue);
    await StorageService.setItem(STORAGE_KEYS.TELEMETRY_QUEUE, trimmed);
  }

  public static async getStats(): Promise<TelemetryQueueStats> {
    const queue = await this.getAll();
    let pending = 0;
    let failed = 0;
    let synced = 0;
    let lastCapturedAt: string | null = null;
    let lastUploadedAt: string | null = null;
    let lastUploadError: string | null = null;

    for (const p of queue) {
      if (p.syncStatus === 'SYNCED') {
        synced++;
        if (!lastUploadedAt || p.capturedAt > lastUploadedAt) {
          lastUploadedAt = p.capturedAt;
        }
      } else if (p.syncStatus === 'FAILED') {
        failed++;
        if (p.lastError) lastUploadError = p.lastError;
      } else {
        pending++;
        if (p.lastError) lastUploadError = p.lastError;
      }
      if (!lastCapturedAt || p.capturedAt > lastCapturedAt) {
        lastCapturedAt = p.capturedAt;
      }
    }

    return {
      total: queue.length,
      pending,
      failed,
      synced,
      lastCapturedAt,
      lastUploadedAt,
      lastUploadError,
    };
  }
}
