import { VisitRecord, VisitStatus, UserProfile } from '../types';
import { StorageService, STORAGE_KEYS } from './storageService';
import { SyncService } from './sync/syncService';
import { SupabaseDbService } from './supabase/supabaseDbService';
import { AuthService } from './authService';
import { getBusinessDateStr } from '../utils/dateUtils';
import {
  getExplicitCompletionTimestamp,
  isCompletedVisitOnBusinessDate,
  resolveCanonicalEmployeeId,
} from '../utils/visitStatusUtils';

export class VisitService {
  private static inFlightVisitKeys = new Set<string>();

  public static getVisitsStorageKey(user?: UserProfile | null): string {
    const active = user === undefined ? AuthService.getCurrentUser() : user;
    const canonical = resolveCanonicalEmployeeId(active);
    return canonical ? `${STORAGE_KEYS.VISITS_LOCAL}_${canonical}` : STORAGE_KEYS.VISITS_LOCAL;
  }

  public static async clearLocalVisits(user?: UserProfile | null): Promise<void> {
    await StorageService.removeItem(this.getVisitsStorageKey(user));
    await StorageService.removeItem(STORAGE_KEYS.VISITS_LOCAL);
  }

  /**
   * Returns all locally cached visits for the authenticated employee, sorted with newest first.
   */
  public static async getVisits(): Promise<VisitRecord[]> {
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) return [];
    const key = this.getVisitsStorageKey(currentUser);
    return await StorageService.getItem<VisitRecord[]>(key, []);
  }

  /**
   * Returns server-confirmed completed visits matching today's Asia/Kolkata business date
   * for the authenticated employee.
   */
  public static async getTodayVisits(): Promise<VisitRecord[]> {
    const currentUser = AuthService.getCurrentUser();
    const canonicalEmp = resolveCanonicalEmployeeId(currentUser);
    if (!canonicalEmp) return [];
    const today = getBusinessDateStr();
    const all = await this.getVisits();
    return all.filter((v) =>
      isCompletedVisitOnBusinessDate(v, canonicalEmp, today, { requireSynced: true })
    );
  }

  /**
   * Returns past visits for a specific customer (Doctor or Chemist/Firm)
   */
  public static async getVisitsForCustomer(customerId: string): Promise<VisitRecord[]> {
    const all = await this.getVisits();
    return all.filter(v => v.doctorId === customerId || v.chemistId === customerId);
  }

  /**
   * Creates a new visit record, stores it locally, updates customer status,
   * and enqueues for background sync.
   */
  public static async createVisit(
    visit: Omit<VisitRecord, 'id' | 'syncStatus'> & { id?: string; idempotencyKey?: string }
  ): Promise<VisitRecord> {
    const currentUser = AuthService.getCurrentUser();
    const canonicalEmpId = resolveCanonicalEmployeeId(visit.employeeId || currentUser);
    const stableId =
      (visit.id && visit.id.trim()) ||
      (visit.idempotencyKey && visit.idempotencyKey.trim()) ||
      'vis_' + Date.now().toString() + '_' + Math.random().toString(36).substring(7);

    const storageKey = this.getVisitsStorageKey(currentUser);
    const visits = await this.getVisits();
    const existingIdx = visits.findIndex((v) => v.id === stableId);
    if (existingIdx >= 0 && visits[existingIdx].syncStatus === 'SYNCED') {
      return visits[existingIdx];
    }

    if (this.inFlightVisitKeys.has(stableId)) {
      return existingIdx >= 0
        ? visits[existingIdx]
        : {
            ...visit,
            employeeId: canonicalEmpId || visit.employeeId,
            id: stableId,
            syncStatus: 'PENDING',
          };
    }

    this.inFlightVisitKeys.add(stableId);
    try {
      const { idempotencyKey: _omitKey, ...cleanVisit } = visit;
      const newVisit: VisitRecord = {
        ...cleanVisit,
        employeeId: canonicalEmpId || visit.employeeId,
        id: stableId,
        syncStatus: 'PENDING',
      };

      const targetIdx = visits.findIndex((v) => v.id === stableId);
      if (targetIdx >= 0) {
        visits[targetIdx] = newVisit;
      } else {
        visits.unshift(newVisit);
      }
      await StorageService.setItem(storageKey, visits);

      // Direct real-time persistence to Supabase cloud if online
      if (SupabaseDbService.isConnected()) {
        try {
          await SupabaseDbService.recordVisit(newVisit);
          newVisit.syncStatus = 'SYNCED';
          newVisit.serverId = stableId;
          const refreshed = await this.getVisits();
          const idx = refreshed.findIndex((v) => v.id === stableId);
          if (idx >= 0) {
            refreshed[idx].syncStatus = 'SYNCED';
            refreshed[idx].serverId = stableId;
            await StorageService.setItem(storageKey, refreshed);
          }
          return newVisit;
        } catch (err) {
          console.warn('[VisitService] Direct Supabase push deferred to offline queue:', err);
          newVisit.syncStatus = 'PENDING';
        }
      }

      // Enqueue ONLY when not yet synced so offline/failed visits remain pending until sync succeeds
      await SyncService.enqueue('VISIT', newVisit);

      return newVisit;
    } finally {
      this.inFlightVisitKeys.delete(stableId);
    }
  }

  public static async markVisitSynced(localId: string, serverId?: string): Promise<void> {
    const storageKey = this.getVisitsStorageKey();
    const visits = await this.getVisits();
    const idx = visits.findIndex((v) => v.id === localId);
    if (idx >= 0) {
      visits[idx].syncStatus = 'SYNCED';
      visits[idx].serverId = serverId || localId;
      await StorageService.setItem(storageKey, visits);
    }
  }

  public static async recordVisit(
    visit: Omit<VisitRecord, 'id' | 'syncStatus'> & { id?: string; idempotencyKey?: string }
  ): Promise<VisitRecord> {
    return this.createVisit(visit);
  }

  /**
   * Updates an existing visit's status (e.g. IN_PROGRESS, SKIPPED, MISSED, COMPLETED).
   */
  public static async updateVisitStatus(visitId: string, status: VisitStatus): Promise<boolean> {
    const storageKey = this.getVisitsStorageKey();
    const visits = await this.getVisits();
    const idx = visits.findIndex(v => v.id === visitId);
    if (idx >= 0) {
      visits[idx].status = status;
      visits[idx].syncStatus = 'PENDING';
      await StorageService.setItem(storageKey, visits);
      await SyncService.enqueue('VISIT', visits[idx]);
      return true;
    }
    return false;
  }

  /**
   * Fetches latest visits from Supabase cloud and merges them into employee-scoped local storage.
   */
  public static async syncFromCloud(employeeId?: string): Promise<VisitRecord[]> {
    try {
      const currentUser = AuthService.getCurrentUser();
      const canonicalEmp = resolveCanonicalEmployeeId(employeeId || currentUser);
      if (!canonicalEmp) return [];

      if (!SupabaseDbService.isConnected()) {
        return await this.getVisits();
      }

      const cloudVisits = await SupabaseDbService.fetchVisits(canonicalEmp);
      if (!Array.isArray(cloudVisits)) {
        return await this.getVisits();
      }

      const storageKey = this.getVisitsStorageKey(currentUser);
      const localVisits = await this.getVisits();
      const localMap = new Map<string, VisitRecord>();
      // Preserve only un-synced local pending visits for this employee
      localVisits.forEach((v) => {
        if (v.syncStatus !== 'SYNCED' && resolveCanonicalEmployeeId(v.employeeId) === canonicalEmp) {
          localMap.set(v.id, v);
        }
      });

      cloudVisits.forEach((cv: any) => {
        const id = cv.id || `vis_cloud_${cv.created_at}`;
        const existing = localMap.get(id);

        // Do not overwrite un-synced local changes
        if (existing && existing.syncStatus === 'PENDING') {
          return;
        }

        const mapped: VisitRecord = {
          id: cv.id,
          serverId: cv.id,
          customerType: cv.customer_type || (cv.chemist_id ? 'CHEMIST' : 'DOCTOR'),
          doctorId: cv.doctor_id || '',
          doctorName: cv.doctor_name || '',
          clinicName: cv.clinic_name || cv.doctor_name || '',
          chemistId: cv.chemist_id || undefined,
          chemistName: cv.chemist_name || undefined,
          employeeId: resolveCanonicalEmployeeId(cv.employee_id) || cv.employee_id,
          employeeName: cv.employee_name,
          date: cv.visit_date || (cv.timestamp ? getBusinessDateStr(new Date(cv.timestamp)) : ''),
          checkInTimestamp: cv.start_time || cv.timestamp || new Date().toISOString(),
          checkInLatitude: cv.latitude || 0,
          checkInLongitude: cv.longitude || 0,
          checkInAccuracyMeters: 10,
          checkInDistanceMeters: cv.distance_meters || 0,
          isGeofenceVerified: cv.is_geofence_verified ?? true,
          checkOutTimestamp: cv.end_time || undefined,
          visitDurationMinutes: cv.duration_minutes || 0,
          visitObjective: cv.visit_objective || undefined,
          accompaniedBy: cv.accompanied_by || undefined,
          discussionNotes: cv.notes || '',
          productsDiscussed: Array.isArray(cv.products_discussed) ? cv.products_discussed : [],
          samplesDistributed: Array.isArray(cv.samples_given) ? cv.samples_given : [],
          doctorFeedback: cv.feedback || cv.notes || '',
          nextFollowUpDate: cv.next_visit_date || undefined,
          pobAmount: cv.pob_amount ? Number(cv.pob_amount) : 0,
          isUnplanned: cv.is_unplanned ?? false,
          status: cv.status || 'COMPLETED',
          syncStatus: 'SYNCED',
        };

        localMap.set(id, mapped);
      });

      const merged = Array.from(localMap.values()).sort((a, b) => {
        const tA = new Date(getExplicitCompletionTimestamp(a) || a.checkInTimestamp || a.date).getTime();
        const tB = new Date(getExplicitCompletionTimestamp(b) || b.checkInTimestamp || b.date).getTime();
        return tB - tA;
      });

      await StorageService.setItem(storageKey, merged);
      return merged;
    } catch (err) {
      console.warn('[VisitService] syncFromCloud error:', err);
      return await this.getVisits();
    }
  }
}
