import { SyncService } from './sync/syncService';
import { Doctor } from '../types';
import { StorageService } from './storageService';
import { SupabaseDbService, DoctorDeletionRequest } from './supabase/supabaseDbService';
import { AuthService } from './authService';
import { DivisionService } from './divisionService';
import { VisitService } from './visitService';
import { RouteService } from './routeService';
import { getBusinessDateStr } from '../utils/dateUtils';
import { resolveDoctorRouteId, isValidCanonicalRouteId } from '../utils/routeResolutionUtils';
import {
  DailyPlanStatusMap,
  hydrateDoctorsWithVisits,
  resolveCanonicalEmployeeId,
} from '../utils/visitStatusUtils';

export { DoctorDeletionRequest };

export class DoctorService {
  private static getDailyPlanKey(user?: ReturnType<typeof AuthService.getCurrentUser>, dateStr?: string): string {
    const active = user === undefined ? AuthService.getCurrentUser() : user;
    const emp = resolveCanonicalEmployeeId(active) || 'anon';
    const bizDate = dateStr || getBusinessDateStr();
    return `@REPPULSE_DAILY_PLAN_${emp}_${bizDate}`;
  }

  public static async getDailyPlanMap(): Promise<DailyPlanStatusMap> {
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) return {};
    return await StorageService.getItem<DailyPlanStatusMap>(this.getDailyPlanKey(currentUser), {});
  }

  public static async getDoctors(): Promise<Doctor[]> {
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) return [];

    let doctors: Doctor[] = [];
    if (SupabaseDbService.isConnected()) {
      try {
        const docs = await SupabaseDbService.fetchDoctors();
        if (docs) {
          doctors = docs;
        }
      } catch (err) {
        console.warn('[DoctorService] Supabase fetch error, using local cache:', err);
      }
    }
    if (doctors.length === 0) {
      const cached = await StorageService.getItem<Doctor[]>(SupabaseDbService.getDoctorsCacheKey(currentUser), []);
      doctors = DivisionService.isManager(currentUser)
        ? cached
        : cached.filter((d) => DivisionService.isDoctorAssignedToOrOwnedByEmployee(d, currentUser));
    }

    let visits = await VisitService.getVisits();
    if (SupabaseDbService.isConnected()) {
      visits = await VisitService.syncFromCloud(resolveCanonicalEmployeeId(currentUser));
    }
    const dailyPlanMap = await this.getDailyPlanMap();
    return hydrateDoctorsWithVisits(doctors, visits, currentUser, new Date(), dailyPlanMap);
  }

  public static async clearAllDoctors(): Promise<void> {
    await StorageService.setItem(SupabaseDbService.getDoctorsCacheKey(), []);
  }

  public static async getDoctorById(id: string): Promise<Doctor | null> {
    const doctors = await this.getDoctors();
    return doctors.find(d => d.id === id) || null;
  }

  public static async getDoctorsByRoute(routeId: string): Promise<Doctor[]> {
    const doctors = await this.getDoctors();
    return doctors.filter(d => d.routeId === routeId);
  }

  public static async updateDoctorTodayStatus(id: string, status: Doctor['todayVisitStatus']): Promise<void> {
    // Never mark COMPLETED via static doctor column; COMPLETED is derived strictly from
    // server-confirmed VisitRecords with an explicit completion timestamp on today's IST date.
    if (status === 'COMPLETED' || status === 'CHECKED_IN') {
      return;
    }
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) return;
    const key = this.getDailyPlanKey(currentUser);
    const planMap = await StorageService.getItem<DailyPlanStatusMap>(key, {});
    if (status === 'MISSED') {
      planMap[id] = 'MISSED';
    } else {
      planMap[id] = 'PENDING';
    }
    await StorageService.setItem(key, planMap);
  }

  public static async addDoctor(newDoc: Partial<Doctor>): Promise<Doctor> {
    const currentUser = AuthService.getCurrentUser();
    const isManager = DivisionService.isManager(currentUser);
    const canonicalEmpId =
      currentUser?.id ||
      (currentUser?.employeeCode ? `usr-${currentUser.employeeCode.toLowerCase()}` : undefined);

    const routes = await RouteService.getRoutes();
    const routeResolution = resolveDoctorRouteId(
      {
        explicitRouteId: newDoc.routeId,
        district: newDoc.district,
        area: newDoc.area,
        clinicAddress: newDoc.clinicAddress,
        clinicName: newDoc.clinicName,
        headquarter: currentUser?.headquarter,
      },
      routes
    );

    if (routeResolution.status !== 'RESOLVED' || !routeResolution.routeId) {
      throw new Error(routeResolution.error || 'Explicit route selection is required.');
    }

    const doc: Doctor = {
      id: 'doc-barak-' + Date.now(),
      name: newDoc.name || 'New Doctor',
      qualification: newDoc.qualification || 'MBBS',
      specialty: newDoc.specialty || 'General Practitioner',
      tier: newDoc.tier || 'B',
      clinicName: newDoc.clinicName || 'Clinic Chamber',
      clinicAddress: newDoc.clinicAddress || 'Silchar, Assam',
      district: newDoc.district || 'Cachar',
      area: newDoc.area || 'Hospital Road',
      routeId: routeResolution.routeId,
      latitude: newDoc.latitude || 24.8215,
      longitude: newDoc.longitude || 92.7970,
      geofenceRadiusMeters: 100,
      phone: newDoc.phone || '+91 9435000000',
      monthlyVisitTarget: newDoc.monthlyVisitTarget || (newDoc.tier === 'A_PLUS' ? 12 : newDoc.tier === 'A' ? 8 : 4),
      completedVisitsThisMonth: 0,
      todayVisitStatus: 'PENDING',
      isAssignedToMe: true,
      assignedToEmployeeId: isManager ? (newDoc.assignedToEmployeeId || canonicalEmpId) : canonicalEmpId,
      assignedToEmployeeName: isManager
        ? (newDoc.assignedToEmployeeName || currentUser?.name)
        : currentUser?.name,
      createdBy: canonicalEmpId,
    };
    let isSynced = false;
    try {
      await SupabaseDbService.addDoctor(doc);
      isSynced = true;
    } catch (err) {
      console.warn('[DoctorService] Direct Supabase addDoctor deferred to offline queue:', err);
    }
    await SyncService.enqueue('DOCTOR', { ...doc, syncStatus: isSynced ? 'SYNCED' : 'PENDING' });
    return doc;
  }

  public static async updateDoctorTier(id: string, tier: Doctor['tier']): Promise<void> {
    await SupabaseDbService.updateDoctor(id, { tier });
  }

  public static async updateDoctor(id: string, updatedFields: Partial<Doctor>): Promise<Doctor | null> {
    const doctors = await this.getDoctors();
    const current = doctors.find(d => d.id === id);
    if (!current) return null;

    if (updatedFields.routeId !== undefined) {
      const routes = await RouteService.getRoutes();
      if (!isValidCanonicalRouteId(updatedFields.routeId, routes)) {
        throw new Error(`Invalid route ID "${updatedFields.routeId}". Please select an active route.`);
      }
    }

    const updated: Doctor = {
      ...current,
      ...updatedFields,
    };
    await SupabaseDbService.updateDoctor(id, updatedFields);
    return updated;
  }

  public static async deleteDoctor(id: string): Promise<boolean> {
    await SupabaseDbService.deleteDoctor(id);
    return true;
  }

  public static async requestDoctorDeletion(
    doctorId: string,
    doctorName: string,
    reason: string,
    mrName = 'Pranjal Malakar (MR)'
  ): Promise<{ success: boolean; requestId: string }> {
    const requestId = await SupabaseDbService.submitDeletionRequest({
      doctorId,
      doctorName,
      reason: reason.trim() || 'Duplicate / Wrong entry',
      requestedBy: mrName,
    });
    return { success: true, requestId };
  }

  public static async getPendingDeletionRequests(): Promise<DoctorDeletionRequest[]> {
    return await SupabaseDbService.getPendingDeletionRequests();
  }

  public static async approveDoctorDeletion(
    requestId: string,
    doctorId: string,
    managerName = 'Bodrud Jaman Sadiol (RSM)'
  ): Promise<void> {
    await SupabaseDbService.approveDeletionRequest(requestId, doctorId, managerName);
  }

  public static async rejectDoctorDeletion(
    requestId: string,
    managerName = 'Bodrud Jaman Sadiol (RSM)'
  ): Promise<void> {
    await SupabaseDbService.rejectDeletionRequest(requestId, managerName);
  }

  public static async updateDeletionRequestStatus(
    requestId: string,
    status: 'APPROVED' | 'REJECTED',
    managerName = 'Bodrud Jaman Sadiol (RSM)',
    doctorId?: string
  ): Promise<void> {
    if (status === 'APPROVED' && doctorId) {
      await this.approveDoctorDeletion(requestId, doctorId, managerName);
    } else {
      await this.rejectDoctorDeletion(requestId, managerName);
    }
  }

  public static async assignDoctorToEmployee(
    doctorId: string,
    employeeId: string,
    employeeName: string
  ): Promise<Doctor | null> {
    return await this.updateDoctor(doctorId, {
      assignedToEmployeeId: employeeId,
      assignedToEmployeeName: employeeName,
      isAssignedToMe: true,
    });
  }

  public static async addClinicToDoctor(
    doctorId: string,
    clinic: { name: string; address: string; area: string; latitude: number; longitude: number; timing?: string }
  ): Promise<Doctor | null> {
    const doctor = await this.getDoctorById(doctorId);
    if (!doctor) return null;

    const newClinic = {
      ...clinic,
      id: 'clinic-' + Date.now(),
      isPrimary: false,
    };

    const existingClinics = (doctor.clinics && Array.isArray(doctor.clinics) && doctor.clinics.length > 0)
      ? [...doctor.clinics]
      : [{
          id: 'clinic-primary',
          name: doctor.clinicName,
          address: doctor.clinicAddress,
          area: doctor.area,
          latitude: doctor.latitude,
          longitude: doctor.longitude,
          isPrimary: true,
        }];

    const updatedClinics = [...existingClinics, newClinic];

    return await this.updateDoctor(doctorId, {
      clinics: updatedClinics,
    });
  }

  public static async removeClinicFromDoctor(
    doctorId: string,
    clinicId: string
  ): Promise<Doctor | null> {
    const doctor = await this.getDoctorById(doctorId);
    if (!doctor || !doctor.clinics) return null;

    const updatedClinics = doctor.clinics.filter(c => c.id !== clinicId);
    return await this.updateDoctor(doctorId, {
      clinics: updatedClinics,
    });
  }

}
