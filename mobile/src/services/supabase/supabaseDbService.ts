/**
 * RepPulse Supabase Serverless PostgreSQL Database Service
 * -----------------------------------------------------------
 * High-performance, offline-resilient PostgreSQL driver for:
 * - Doctors Directory (with geofence GPS, tiers, targets)
 * - Employees & Team Management (with division isolation & PINs)
 * - Registered Firms & Stockists
 * - Attendance Logs & Selfie Verification
 * - Field Visits & DCR Reports
 */

import { SUPABASE_CONFIG, isSupabaseConfigured } from '../../config/supabase';
import { Doctor, UserProfile, AttendanceRecord, VisitRecord, LateLoginRequest, TourPlanRescheduleRequest, POBOrder, LocationTelemetryRecord, LocationRequestRecord } from '../../types';
import { getBusinessDateStr } from '../../utils/dateUtils';
import { resolveCanonicalEmployeeId } from '../../utils/visitStatusUtils';
import { determineLocationFreshness, LocationFreshness } from '../../utils/geoUtils';
import { shouldUpdateLiveAttendanceCache } from '../location/locationValidator';
import { StorageService, STORAGE_KEYS } from '../storageService';
import { AuthService } from '../authService';
import { DivisionService } from '../divisionService';

export interface FirmRecord {
  id: string;
  name: string;
  type: 'Retailer' | 'Distributor' | 'Stockist';
  contactPerson?: string;
  phone?: string;
  dlNumber?: string;
  area: string;
  district: string;
  address?: string;
  latitude?: number;
  longitude?: number;
}

export interface FleetLiveLocationItem {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  role: string;
  territory?: string;
  headquarter?: string;
  phone?: string;
  shiftStatus: 'SHIFT_NOT_STARTED' | 'SHIFT_ACTIVE' | 'SHIFT_ENDED' | 'PENDING_SYNC';
  locationStatus: LocationFreshness | 'LOCATION_UNAVAILABLE';
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  speedKmh: number | null;
  bearingDegrees: number | null;
  batteryPercentage: number | null;
  lastRecordedAt: string | null;
  lastReceivedAt: string | null;
  isMockLocation: boolean;
  timeAgoText: string;
}

export interface DoctorDeletionRequest {
  id: string;
  doctorId: string;
  doctorName: string;
  reason: string;
  requestedBy: string;
  requestedAt: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  reviewedBy?: string;
  reviewedAt?: string;
  reviewComment?: string;
}

export interface LeaveApplicationRecord {
  id: string;
  employee_id: string;
  employee_code: string;
  employee_name?: string | null;
  leave_category: 'CL' | 'SL' | 'EL';
  leave_type_label: string;
  start_date: string;
  end_date: string;
  total_days: number;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';
  submitted_at: string;
  reviewed_by_employee_id?: string | null;
  reviewed_by_name?: string | null;
  reviewed_at?: string | null;
  review_remarks?: string | null;
}

export class SupabaseDbService {
  public static lastDoctorsFetchStatus = 'Not fetched yet';

  private static async getHeaders(): Promise<Record<string, string>> {
    const token = await AuthService.getAccessToken();

    if (!token) {
      throw new Error('Authenticated Supabase session required');
    }

    return {
      apikey: SUPABASE_CONFIG.apiKey,
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    };
  }

  public static isConnected(): boolean {
    return isSupabaseConfigured();
  }

  // ==========================================
  // 1. DOCTORS DIRECTORY
  // ==========================================

  public static getDoctorsCacheKey(user?: UserProfile | null): string {
    const current = user || AuthService.getCurrentUser();
    const ref = (current?.employeeCode || current?.id || 'anon').trim().toLowerCase();
    return `${STORAGE_KEYS.DOCTORS_CACHE}_${ref}`;
  }

  public static async fetchDoctors(): Promise<Doctor[]> {
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) {
      this.lastDoctorsFetchStatus = 'No authenticated user';
      return [];
    }

    const cacheKey = this.getDoctorsCacheKey(currentUser);
    const isManager = DivisionService.isManager(currentUser);

    if (!this.isConnected()) {
      this.lastDoctorsFetchStatus = 'Supabase not configured';
      const cached = await StorageService.getItem<Doctor[]>(cacheKey, []);
      return isManager ? cached : cached.filter((d) => DivisionService.isDoctorAssignedToOrOwnedByEmployee(d, currentUser));
    }

    try {
      const token = await AuthService.getAccessToken();
      if (!token) {
        this.lastDoctorsFetchStatus = 'Token: MISSING (Please log out and sign in with PIN)';
        throw new Error('Authenticated Supabase session required');
      }

      let url = `${SUPABASE_CONFIG.url}/rest/v1/doctors?order=name.asc`;
      if (!isManager) {
        const refs = Array.from(
          new Set(
            [
              currentUser.id,
              currentUser.employeeCode,
              currentUser.employeeCode ? `usr-${currentUser.employeeCode.toLowerCase()}` : '',
            ].filter(Boolean)
          )
        );
        if (refs.length > 0) {
          const inList = refs.map((r) => encodeURIComponent(r)).join(',');
          url += `&or=(assigned_employee_id.in.(${inList}),created_by_employee_id.in.(${inList}))`;
        }
      }

      const res = await fetch(url, {
        method: 'GET',
        headers: await this.getHeaders(),
      });

      if (!res.ok) {
        const errBody = await res.text();
        this.lastDoctorsFetchStatus = `Token: OK | HTTP ${res.status}: ${errBody.slice(0, 120)}`;
        throw new Error(`Supabase error: ${res.status} ${errBody}`);
      }

      const raw = await res.json();
      this.lastDoctorsFetchStatus = `Token: OK | HTTP ${res.status} | Rows: ${Array.isArray(raw) ? raw.length : 'non-array'}`;
      const mapped: Doctor[] = raw.map((d: any) => ({
        id: d.id,
        name: d.name,
        specialty: d.specialty || 'General Physician',
        qualification: d.qualification || 'MBBS',
        clinicName: d.clinic_name || '',
        clinicAddress: d.clinic_address || '',
        area: d.area || '',
        district: d.district || 'Cachar',
        phone: d.phone || '',
        tier: d.tier || 'A',
        monthlyVisitTarget: d.monthly_visit_target ?? 8,
        completedVisitsThisMonth: d.completed_visits_this_month ?? 0,
        todayVisitStatus: 'PENDING',
        todayCompletionState: 'NOT_COMPLETED',
        lastVisitDate: d.last_visit_date || null,
        routeId: d.route_id || '',
        latitude: d.latitude || 24.8215,
        longitude: d.longitude || 92.7970,
        geofenceRadiusMeters: d.geofence_radius_meters || 100,
        isAssignedToMe: Boolean(d.is_assigned_to_me),
        assignedToEmployeeId: d.assigned_employee_id || undefined,
        assignedToEmployeeName: d.assigned_employee_name || undefined,
        createdBy: d.created_by_employee_id || d.created_by || d.assigned_employee_id || undefined,
        clinics: d.clinics && Array.isArray(d.clinics) && d.clinics.length > 0
          ? d.clinics
          : (d.clinic_name ? [{
              id: 'clinic-primary',
              name: d.clinic_name,
              address: d.clinic_address || '',
              area: d.area || '',
              latitude: d.latitude || 24.8215,
              longitude: d.longitude || 92.7970,
              isPrimary: true
            }] : []),
      }));

      const doctors = isManager
        ? mapped
        : mapped.filter((d) => DivisionService.isDoctorAssignedToOrOwnedByEmployee(d, currentUser));

      await StorageService.setItem(cacheKey, doctors);
      return doctors;
    } catch (err: any) {
      if (!this.lastDoctorsFetchStatus || this.lastDoctorsFetchStatus === 'Not fetched yet') {
        this.lastDoctorsFetchStatus = `Error: ${err?.message || String(err)}`;
      }
      console.warn('[Supabase] fetchDoctors error, using local cache:', err);
      const cached = await StorageService.getItem<Doctor[]>(cacheKey, []);
      return isManager ? cached : cached.filter((d) => DivisionService.isDoctorAssignedToOrOwnedByEmployee(d, currentUser));
    }
  }

  public static async addDoctor(doc: Doctor): Promise<void> {
    const currentUser = AuthService.getCurrentUser();
    const isManager = DivisionService.isManager(currentUser);
    const canonicalEmpId =
      currentUser?.id ||
      (currentUser?.employeeCode ? `usr-${currentUser.employeeCode.toLowerCase()}` : null);

    const stampedDoc: Doctor = {
      ...doc,
      createdBy: canonicalEmpId || doc.createdBy,
      assignedToEmployeeId: isManager
        ? (doc.assignedToEmployeeId || canonicalEmpId || undefined)
        : (canonicalEmpId || doc.assignedToEmployeeId),
      assignedToEmployeeName: isManager
        ? (doc.assignedToEmployeeName || currentUser?.name || undefined)
        : (currentUser?.name || doc.assignedToEmployeeName),
    };

    const cacheKey = this.getDoctorsCacheKey(currentUser);
    const cached = await StorageService.getItem<Doctor[]>(cacheKey, []);
    await StorageService.setItem(cacheKey, [stampedDoc, ...cached.filter((d) => d.id !== stampedDoc.id)]);

    if (!this.isConnected()) return;

    const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctors`, {
      method: 'POST',
      headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        id: stampedDoc.id,
        name: stampedDoc.name,
        specialty: stampedDoc.specialty,
        qualification: stampedDoc.qualification,
        clinic_name: stampedDoc.clinicName,
        clinic_address: stampedDoc.clinicAddress,
        area: stampedDoc.area,
        district: stampedDoc.district,
        phone: stampedDoc.phone,
        tier: stampedDoc.tier,
        monthly_visit_target: stampedDoc.monthlyVisitTarget,
        completed_visits_this_month: stampedDoc.completedVisitsThisMonth || 0,
        today_visit_status: 'PENDING',
        last_visit_date: stampedDoc.lastVisitDate,
        route_id: stampedDoc.routeId,
        latitude: stampedDoc.latitude,
        longitude: stampedDoc.longitude,
        geofence_radius_meters: stampedDoc.geofenceRadiusMeters || 100,
        is_assigned_to_me: Boolean(stampedDoc.isAssignedToMe),
        assigned_employee_id: stampedDoc.assignedToEmployeeId || null,
        assigned_employee_name: stampedDoc.assignedToEmployeeName || null,
        created_by_employee_id: stampedDoc.createdBy || null,
        clinics: stampedDoc.clinics || [],
        updated_at: new Date().toISOString(),
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('[Supabase addDoctor] FAILED:', res.status, errText);
      throw new Error(`[Supabase addDoctor] HTTP ${res.status}: ${errText}`);
    }
  }

  public static async updateDoctor(id: string, updates: Partial<Doctor>): Promise<void> {
    const cacheKey = this.getDoctorsCacheKey();
    const cached = await StorageService.getItem<Doctor[]>(cacheKey, []);
    const updated = cached.map((d) => (d.id === id ? { ...d, ...updates } : d));
    await StorageService.setItem(cacheKey, updated);

    if (!this.isConnected()) return;

    const payload: any = { updated_at: new Date().toISOString() };
    if (updates.name !== undefined) payload.name = updates.name;
    if (updates.specialty !== undefined) payload.specialty = updates.specialty;
    if (updates.qualification !== undefined) payload.qualification = updates.qualification;
    if (updates.clinicName !== undefined) payload.clinic_name = updates.clinicName;
    if (updates.clinicAddress !== undefined) payload.clinic_address = updates.clinicAddress;
    if (updates.area !== undefined) payload.area = updates.area;
    if (updates.district !== undefined) payload.district = updates.district;
    if (updates.phone !== undefined) payload.phone = updates.phone;
    if (updates.tier !== undefined) payload.tier = updates.tier;
    if (updates.monthlyVisitTarget !== undefined) payload.monthly_visit_target = updates.monthlyVisitTarget;
    if (updates.completedVisitsThisMonth !== undefined) payload.completed_visits_this_month = updates.completedVisitsThisMonth;
    if (updates.todayVisitStatus !== undefined) payload.today_visit_status = updates.todayVisitStatus;
    if (updates.lastVisitDate !== undefined) payload.last_visit_date = updates.lastVisitDate;
    if (updates.routeId !== undefined) payload.route_id = updates.routeId;
    if (updates.latitude !== undefined) payload.latitude = updates.latitude;
    if (updates.longitude !== undefined) payload.longitude = updates.longitude;
    if (updates.geofenceRadiusMeters !== undefined) payload.geofence_radius_meters = updates.geofenceRadiusMeters;
    if (updates.assignedToEmployeeId !== undefined) payload.assigned_employee_id = updates.assignedToEmployeeId;
    if (updates.assignedToEmployeeName !== undefined) payload.assigned_employee_name = updates.assignedToEmployeeName;
    if (updates.isAssignedToMe !== undefined) payload.is_assigned_to_me = updates.isAssignedToMe;
    if (updates.clinics !== undefined) payload.clinics = updates.clinics;

    const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctors?id=eq.${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: await this.getHeaders(),
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('[Supabase updateDoctor] FAILED:', res.status, errText);
      throw new Error(`[Supabase updateDoctor] HTTP ${res.status}: ${errText}`);
    }
  }

  public static async deleteDoctor(id: string): Promise<void> {
    const cacheKey = this.getDoctorsCacheKey();
    const cached = await StorageService.getItem<Doctor[]>(cacheKey, []);
    await StorageService.setItem(cacheKey, cached.filter((d) => d.id !== id));

    if (!this.isConnected()) return;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctors?id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: await this.getHeaders(),
      });
    } catch (err) {
      console.warn('[Supabase] deleteDoctor error:', err);
    }
  }

  public static async submitDeletionRequest(req: {
    doctorId: string;
    doctorName: string;
    reason: string;
    requestedBy: string;
    requestedByEmployeeId?: string;
    district?: string;
  }): Promise<string> {
    const id = `del_req_${Date.now()}`;
    if (!this.isConnected()) return id;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctor_deletion_requests`, {
        method: 'POST',
        headers: await this.getHeaders(),
        body: JSON.stringify({
          id,
          doctor_id: req.doctorId,
          doctor_name: req.doctorName,
          requested_by_employee_id: req.requestedByEmployeeId || AuthService.getCurrentUser()?.id || '',
          requested_by_name: req.requestedBy,
          district: req.district || 'Cachar',
          reason: req.reason,
          status: 'PENDING',
        }),
      });
    } catch (err) {
      console.warn('[Supabase] submitDeletionRequest error:', err);
    }
    return id;
  }

  public static async getPendingDeletionRequests(): Promise<DoctorDeletionRequest[]> {
    const cached = await StorageService.getItem<DoctorDeletionRequest[]>(STORAGE_KEYS.DOCTOR_DELETE_REQUESTS, []);
    if (!this.isConnected()) return cached;

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctor_deletion_requests?status=eq.PENDING&order=requested_at.desc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        const raw = await res.json();
        const reqs: DoctorDeletionRequest[] = raw.map((r: any) => ({
          id: r.id,
          doctorId: r.doctor_id,
          doctorName: r.doctor_name,
          reason: r.reason,
          requestedBy: r.requested_by_name || r.requested_by_employee_id,
          requestedAt: r.requested_at || r.created_at,
          status: r.status,
          reviewedBy: r.reviewed_by,
          reviewedAt: r.reviewed_at,
          reviewComment: r.review_comment,
        }));
        await StorageService.setItem(STORAGE_KEYS.DOCTOR_DELETE_REQUESTS, reqs);
        return reqs;
      }
    } catch (err) {
      console.warn('[Supabase] getPendingDeletionRequests error:', err);
    }
    return cached;
  }

  public static async approveDeletionRequest(
    requestId: string,
    doctorId: string,
    managerName = 'Bodrud Jaman Sadiol (RSM)'
  ): Promise<void> {
    await this.deleteDoctor(doctorId);

    const cached = await StorageService.getItem<DoctorDeletionRequest[]>(STORAGE_KEYS.DOCTOR_DELETE_REQUESTS, []);
    const updated = cached.map((r) =>
      r.id === requestId
        ? { ...r, status: 'APPROVED' as const, reviewedBy: managerName, reviewedAt: new Date().toISOString() }
        : r
    );
    await StorageService.setItem(STORAGE_KEYS.DOCTOR_DELETE_REQUESTS, updated);

    if (!this.isConnected()) return;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctor_deletion_requests?id=eq.${encodeURIComponent(requestId)}`, {
        method: 'PATCH',
        headers: await this.getHeaders(),
        body: JSON.stringify({
          status: 'APPROVED',
          reviewed_by: managerName,
          reviewed_at: new Date().toISOString(),
        }),
      });
    } catch (err) {
      console.warn('[Supabase] approveDeletionRequest error:', err);
    }
  }

  public static async rejectDeletionRequest(
    requestId: string,
    managerName = 'Bodrud Jaman Sadiol (RSM)'
  ): Promise<void> {
    const cached = await StorageService.getItem<DoctorDeletionRequest[]>(STORAGE_KEYS.DOCTOR_DELETE_REQUESTS, []);
    const updated = cached.map((r) =>
      r.id === requestId
        ? { ...r, status: 'REJECTED' as const, reviewedBy: managerName, reviewedAt: new Date().toISOString() }
        : r
    );
    await StorageService.setItem(STORAGE_KEYS.DOCTOR_DELETE_REQUESTS, updated);

    if (!this.isConnected()) return;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/doctor_deletion_requests?id=eq.${encodeURIComponent(requestId)}`, {
        method: 'PATCH',
        headers: await this.getHeaders(),
        body: JSON.stringify({
          status: 'REJECTED',
          reviewed_by: managerName,
          reviewed_at: new Date().toISOString(),
        }),
      });
    } catch (err) {
      console.warn('[Supabase] rejectDeletionRequest error:', err);
    }
  }

  // ==========================================
  // 2. EMPLOYEES & TEAM DIRECTORY
  // ==========================================

  public static async fetchEmployees(): Promise<UserProfile[]> {
    const EMP_STORAGE_KEY = '@REPPULSE_ALL_EMPLOYEES_V2';
    if (!this.isConnected()) {
      return await StorageService.getItem<UserProfile[]>(EMP_STORAGE_KEY, []);
    }

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?order=employee_code.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });

      if (!res.ok) {
        throw new Error(`Supabase error: ${res.status}`);
      }

      const raw = await res.json();
      const employees: UserProfile[] = raw.map((e: any) => {
        let normalizedRole = e.role;
        if (e.employee_code === 'NLCL-0001' || (e.name && e.name.toLowerCase().includes('samsuj'))) {
          normalizedRole = 'DIRECTOR';
        } else if (e.employee_code === 'NLCL-0002' || (e.name && e.name.toLowerCase().includes('shakir'))) {
          normalizedRole = 'HR_MANAGER';
        } else if (e.employee_code === 'NLCL-0003' || (e.name && e.name.toLowerCase().includes('bodrud'))) {
          normalizedRole = 'REGIONAL_MANAGER';
        }

        const territory = (e.territory || '').replace('Tripura', 'Agartala, Dharmanagar');

        return {
          id: e.id,
          employeeCode: e.employee_code,
          name: e.name,
          email: e.email,
          role: normalizedRole,
          phone: e.phone,
          pin: e.pin || '',
          territory: territory,
          headquarter: e.headquarter,
          assignedRouteIds: (e.assigned_route_ids || []).filter((r: string) => typeof r === 'string' && !r.startsWith('LATE_REQ|')),
          activeRouteId: e.active_route_id || 'route-cachar-01',
        };
      });

      await StorageService.setItem(EMP_STORAGE_KEY, employees);
      return employees;
    } catch (err) {
      console.warn('[Supabase] fetchEmployees error, using cache:', err);
      return await StorageService.getItem<UserProfile[]>(EMP_STORAGE_KEY, []);
    }
  }

  public static async fetchServerTime(): Promise<Date> {
    if (!this.isConnected()) return new Date();
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/`, {
        method: 'HEAD',
        headers: { apikey: SUPABASE_CONFIG.apiKey },
      });
      const serverDateHeader = res.headers.get('date');
      if (serverDateHeader) {
        const parsed = new Date(serverDateHeader);
        if (!isNaN(parsed.getTime())) {
          return parsed;
        }
      }
    } catch (err) {
      console.warn('[Supabase] fetchServerTime error, using local fallback:', err);
    }
    return new Date();
  }

  public static async addEmployee(emp: UserProfile): Promise<void> {
    if (!this.isConnected()) return;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees`, {
        method: 'POST',
        headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          id: emp.id,
          employee_code: emp.employeeCode,
          name: emp.name,
          email: emp.email,
          role: emp.role,
          phone: emp.phone,
          pin: emp.pin || '1234',
          territory: emp.territory,
          headquarter: emp.headquarter,
          assigned_route_ids: emp.assignedRouteIds || [],
          active_route_id: emp.activeRouteId || 'route-cachar-01',
          is_active: true,
          updated_at: new Date().toISOString(),
        }),
      });
    } catch (err) {
      console.warn('[Supabase] addEmployee error:', err);
    }
  }

  public static async updateEmployeePin(employeeCodeOrId: string, newPin: string): Promise<boolean> {
    const rawKey = (employeeCodeOrId || '').trim();
    if (!this.isConnected() || !rawKey) return false;
    try {
      const cleanDigits = rawKey.replace(/\D/g, '');
      const filter = cleanDigits.length === 10
        ? `or=(phone.eq.${cleanDigits},employee_code.ilike.${encodeURIComponent(rawKey)})`
        : `or=(employee_code.ilike.${encodeURIComponent(rawKey)},id.eq.${encodeURIComponent(rawKey)})`;

      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/employees?${filter}`,
        {
          method: 'PATCH',
          headers: await this.getHeaders(),
          body: JSON.stringify({
            pin: newPin,
            updated_at: new Date().toISOString(),
          }),
        }
      );
      return res.ok;
    } catch (err) {
      console.warn('[Supabase] updateEmployeePin error:', err);
      return false;
    }
  }

  public static async updateEmployee(id: string, updates: Partial<UserProfile>): Promise<void> {
    if (!this.isConnected()) return;

    const payload: any = { updated_at: new Date().toISOString() };
    if (updates.name !== undefined) payload.name = updates.name;
    if (updates.email !== undefined) payload.email = updates.email;
    if (updates.role !== undefined) payload.role = updates.role;
    if (updates.phone !== undefined) payload.phone = updates.phone;
    if (updates.pin !== undefined) payload.pin = updates.pin;
    if (updates.territory !== undefined) payload.territory = updates.territory;
    if (updates.headquarter !== undefined) payload.headquarter = updates.headquarter;
    if (updates.employeeCode !== undefined) payload.employee_code = updates.employeeCode;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?id=eq.${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: await this.getHeaders(),
        body: JSON.stringify(payload),
      });
    } catch (err) {
      console.warn('[Supabase] updateEmployee error:', err);
    }
  }

  public static async deleteEmployee(id: string): Promise<void> {
    if (!this.isConnected()) return;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?id=eq.${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: await this.getHeaders(),
      });
    } catch (err) {
      console.warn('[Supabase] deleteEmployee error:', err);
    }
  }

  // ==========================================
  // 3. FIRMS & STOCKISTS
  // ==========================================

  public static async fetchFirms(): Promise<FirmRecord[]> {
    if (!this.isConnected()) {
      return await StorageService.getItem<FirmRecord[]>(STORAGE_KEYS.FIRMS_CACHE, []);
    }

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/firms?order=name.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });

      if (!res.ok) {
        throw new Error(`Supabase error: ${res.status}`);
      }

      const raw = await res.json();
      const firms: FirmRecord[] = raw.map((f: any) => ({
        id: f.id,
        name: f.name,
        type: f.type,
        contactPerson: f.contact_person,
        phone: f.phone,
        dlNumber: f.dl_number,
        area: f.area,
        district: f.district,
        address: f.address,
      }));

      await StorageService.setItem(STORAGE_KEYS.FIRMS_CACHE, firms);
      return firms;
    } catch (err) {
      console.warn('[Supabase] fetchFirms error, using cache:', err);
      return await StorageService.getItem<FirmRecord[]>(STORAGE_KEYS.FIRMS_CACHE, []);
    }
  }

  public static async addFirm(firm: FirmRecord): Promise<void> {
    const cached = await StorageService.getItem<FirmRecord[]>(STORAGE_KEYS.FIRMS_CACHE, []);
    await StorageService.setItem(STORAGE_KEYS.FIRMS_CACHE, [firm, ...cached.filter((f) => f.id !== firm.id)]);

    if (!this.isConnected()) return;

    try {
      await fetch(`${SUPABASE_CONFIG.url}/rest/v1/firms`, {
        method: 'POST',
        headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          id: firm.id,
          name: firm.name,
          type: firm.type,
          contact_person: firm.contactPerson,
          phone: firm.phone,
          dl_number: firm.dlNumber,
          area: firm.area,
          district: firm.district,
          address: firm.address,
          updated_at: new Date().toISOString(),
        }),
      });
    } catch (err) {
      console.warn('[Supabase] addFirm error:', err);
    }
  }

  // ==========================================
  // 4. ATTENDANCE & PUNCH-IN LOGS
  // ==========================================

  public static async recordAttendance(att: AttendanceRecord): Promise<void> {
    const list = await StorageService.getItem<AttendanceRecord[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
    await StorageService.setItem(STORAGE_KEYS.ATTENDANCE_LOCAL, [att, ...list.filter((a) => a.id !== att.id)]);

    if (!this.isConnected()) return;

    const legacyHttpsSelfie =
      att.selfieBase64OrUri &&
      (att.selfieBase64OrUri.startsWith('http://') || att.selfieBase64OrUri.startsWith('https://'))
        ? att.selfieBase64OrUri
        : null;

    const remotePhotoPath =
      att.startWorkPhotoPath && !att.startWorkPhotoPath.startsWith('file://')
        ? att.startWorkPhotoPath
        : null;

    // Use only verified columns present in Supabase attendance table
    const payload: any = {
      id: att.id,
      employee_id: att.employeeId,
      employee_name: att.employeeName,
      date: att.date,
      punch_in_timestamp: att.punchInTimestamp,
      punch_out_timestamp: att.punchOutTimestamp || null,
      status: att.status || 'PUNCHED_IN',
      route_category: att.routeCategory || null,
      route_id: att.routeId || null,
      route_name: att.routeName || null,
      hq_name: att.hqName || null,
      route_remarks: att.routeRemarks || null,
      latitude: att.latitude,
      longitude: att.longitude,
      accuracy_meters: att.accuracyMeters,
      is_mock_location: att.isMockLocation || false,
      battery_percentage: att.batteryPercentage || null,
      selfie_url: legacyHttpsSelfie,
      start_work_photo_path: remotePhotoPath,
      start_work_photo_status: att.startWorkPhotoStatus || (remotePhotoPath ? 'UPLOADED' : 'PENDING_UPLOAD'),
      start_work_photo_uploaded_at: att.startWorkPhotoUploadedAt || null,
      sync_status: 'SYNCED',
      server_id: att.serverId || att.id,
    };

    const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/attendance`, {
      method: 'POST',
      headers: {
        ...(await this.getHeaders()),
        Prefer: 'resolution=merge-duplicates,return=representation',
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('[Supabase recordAttendance] FAILED:', res.status, errText);
      throw new Error(`[Supabase recordAttendance] HTTP ${res.status}: ${errText}`);
    }
  }

  public static async getLatestEmployeeLocation(employeeIdOrCode: string): Promise<any> {
    if (this.isConnected()) {
      try {
        const clean = encodeURIComponent(employeeIdOrCode.trim());
        // Match either canonical employee_id or employee_code
        const codeClean = clean.startsWith('usr-') ? clean.replace('usr-', '').toUpperCase() : clean;
        const idClean = clean.startsWith('usr-') ? clean : `usr-${clean.toLowerCase()}`;
        const queryFilter = `or=(employee_id.eq.${clean},employee_id.eq.${codeClean},employee_id.eq.${idClean})`;

        const res = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/attendance?${queryFilter}&date=eq.${getBusinessDateStr()}`,
          { method: 'GET', headers: await this.getHeaders() }
        );
        if (res.ok) {
          const raw = await res.json();
          if (raw && raw.length > 0) return raw[0];
        }
      } catch (err) {
        console.warn('[Supabase] getLatestEmployeeLocation error:', err);
      }
    }
    return null;
  }

  // ==========================================
  // 4B. PRODUCTION TELEMETRY & ON-DEMAND GPS REQUESTS
  // ==========================================

  public static async recordLocationTelemetryWithResult(
    record: LocationTelemetryRecord
  ): Promise<{ ok: boolean; retryable: boolean; status?: number; error?: string }> {
    if (!this.isConnected()) {
      return { ok: false, retryable: true, error: 'Offline' };
    }
    try {
      const payload: Record<string, any> = {
        employee_id: record.employee_id,
        user_id: record.user_id || null,
        attendance_id: record.attendance_id || record.tracking_session_id || null,
        tracking_session_id: record.tracking_session_id || record.attendance_id || null,
        request_id: record.request_id || null,
        latitude: record.latitude,
        longitude: record.longitude,
        accuracy_meters: record.accuracy_meters || 0,
        altitude_meters: record.altitude_meters ?? null,
        speed_mps: record.speed_mps ?? null,
        bearing_degrees: record.bearing_degrees ?? null,
        battery_percentage: record.battery_percentage ?? null,
        provider: record.provider || 'fused',
        source: record.source || 'SCHEDULED',
        recorded_at: record.recorded_at,
        sync_status: 'SYNCED',
      };
      if (record.id) {
        payload.id = record.id;
      }

      const postTelemetry = async (headers: Record<string, string>) =>
        await fetch(`${SUPABASE_CONFIG.url}/rest/v1/location_telemetry`, {
          method: 'POST',
          headers: {
            ...headers,
            Prefer: 'resolution=merge-duplicates',
          },
          body: JSON.stringify(payload),
        });

      let headers = await this.getHeaders();
      let res = await postTelemetry(headers);

      if (res.status === 401) {
        const refreshed = await AuthService.refreshSession();
        if (refreshed) {
          headers = {
            ...headers,
            Authorization: `Bearer ${refreshed}`,
          };
          res = await postTelemetry(headers);
        }
      }

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const retryable = res.status === 401 || res.status === 429 || res.status >= 500;
        console.warn('[Supabase] location_telemetry HTTP error:', res.status, errText);
        return {
          ok: false,
          retryable,
          status: res.status,
          error: `HTTP ${res.status}: ${errText}`,
        };
      }

      // 2. Update latest coordinates on attendance cache ONLY if incoming capture timestamp
      // is newer than or equal to the latest stored telemetry & attendance timestamps
      const [latestTel, latestAtt] = await Promise.all([
        this.getLatestEmployeeTelemetry(record.employee_id).catch(() => null),
        this.getLatestEmployeeLocation(record.employee_id).catch(() => null),
      ]);
      if (
        shouldUpdateLiveAttendanceCache(
          record.recorded_at,
          latestTel?.recorded_at || null,
          latestAtt?.punch_in_timestamp || null
        )
      ) {
        await this.updateEmployeeLiveLocation(
          record.employee_id,
          record.latitude,
          record.longitude,
          record.accuracy_meters
        );
      }

      return { ok: true, retryable: false, status: res.status };
    } catch (err: any) {
      console.warn('[Supabase] recordLocationTelemetry error:', err);
      return {
        ok: false,
        retryable: true,
        error: err?.message || 'Network error',
      };
    }
  }

  public static async recordLocationTelemetry(
    record: LocationTelemetryRecord
  ): Promise<boolean> {
    const res = await this.recordLocationTelemetryWithResult(record);
    return res.ok;
  }

  public static async getLatestEmployeeTelemetry(
    employeeIdOrCode: string
  ): Promise<LocationTelemetryRecord | null> {
    if (!this.isConnected()) return null;
    try {
      const clean = encodeURIComponent(employeeIdOrCode.trim());
      const codeClean = clean.startsWith('usr-') ? clean.replace('usr-', '').toUpperCase() : clean;
      const idClean = clean.startsWith('usr-') ? clean : `usr-${clean.toLowerCase()}`;
      const queryFilter = `or=(employee_id.eq.${clean},employee_id.eq.${codeClean},employee_id.eq.${idClean})`;

      // 1. Try location_telemetry first
      const telRes = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/location_telemetry?${queryFilter}&order=recorded_at.desc&limit=1`,
        { method: 'GET', headers: await this.getHeaders() }
      );
      if (telRes.ok) {
        const raw = await telRes.json();
        if (raw && raw.length > 0) return raw[0];
      }

      // 2. Fall back to attendance table
      const att = await this.getLatestEmployeeLocation(employeeIdOrCode);
      if (att && att.latitude && att.longitude) {
        return {
          employee_id: att.employee_id,
          latitude: att.latitude,
          longitude: att.longitude,
          accuracy_meters: att.accuracy_meters || 6,
          battery_percentage: att.battery_percentage,
          source: 'SCHEDULED',
          recorded_at: att.punch_in_timestamp || new Date().toISOString(),
          sync_status: att.sync_status || 'SYNCED',
        };
      }
    } catch (err) {
      console.warn('[Supabase] getLatestEmployeeTelemetry error:', err);
    }
    return null;
  }

  public static async getEmployeeTelemetryHistory(
    employeeIdOrCode: string,
    limit = 50
  ): Promise<LocationTelemetryRecord[]> {
    if (!this.isConnected()) return [];
    try {
      const clean = encodeURIComponent(employeeIdOrCode.trim());
      const codeClean = clean.startsWith('usr-') ? clean.replace('usr-', '').toUpperCase() : clean;
      const idClean = clean.startsWith('usr-') ? clean : `usr-${clean.toLowerCase()}`;
      const queryFilter = `or=(employee_id.eq.${clean},employee_id.eq.${codeClean},employee_id.eq.${idClean})`;

      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/location_telemetry?${queryFilter}&order=recorded_at.desc&limit=${limit}`,
        { method: 'GET', headers: await this.getHeaders() }
      );
      if (res.ok) {
        return await res.json();
      }
    } catch (err) {
      console.warn('[Supabase] getEmployeeTelemetryHistory error:', err);
    }
    return [];
  }

  public static async createLocationRequest(
    employeeIdOrCode: string,
    requestedBy: string
  ): Promise<LocationRequestRecord | null> {
    if (!this.isConnected()) return null;
    try {
      const currentUser = AuthService.getCurrentUser();
      const nowMs = Date.now();
      const payload: Record<string, any> = {
        employee_id: employeeIdOrCode,
        requested_by: requestedBy,
        requested_by_employee_id: currentUser?.id || null,
        requested_at: new Date(nowMs).toISOString(),
        status: 'QUEUED',
        expires_at: new Date(nowMs + 2 * 60 * 1000).toISOString(),
      };
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/location_requests`, {
        method: 'POST',
        headers: {
          ...(await this.getHeaders()),
          Prefer: 'return=representation',
        },
        body: JSON.stringify(payload),
      });
      if (res.ok) {
        const data = await res.json();
        return Array.isArray(data) ? data[0] : data;
      }
      const errText = await res.text().catch(() => '');
      console.warn('[Supabase] createLocationRequest rejected:', res.status, errText);
    } catch (err) {
      console.warn('[Supabase] createLocationRequest error:', err);
    }
    return null;
  }

  public static async pollLocationRequest(
    requestId: string
  ): Promise<LocationRequestRecord | null> {
    if (!this.isConnected()) return null;
    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/location_requests?id=eq.${encodeURIComponent(requestId)}&limit=1`,
        { method: 'GET', headers: await this.getHeaders() }
      );
      if (res.ok) {
        const data = await res.json();
        if (data && data.length > 0) return data[0];
      }
    } catch (err) {
      console.warn('[Supabase] pollLocationRequest error:', err);
    }
    return null;
  }

  public static async getPendingLocationRequests(
    employeeIdOrCode: string
  ): Promise<LocationRequestRecord[]> {
    if (!this.isConnected()) return [];
    try {
      const clean = encodeURIComponent(employeeIdOrCode.trim());
      const codeClean = clean.startsWith('usr-') ? clean.replace('usr-', '').toUpperCase() : clean;
      const idClean = clean.startsWith('usr-') ? clean : `usr-${clean.toLowerCase()}`;
      const queryFilter = `or=(employee_id.eq.${clean},employee_id.eq.${codeClean},employee_id.eq.${idClean})`;

      const now = new Date().toISOString();
      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/location_requests?${queryFilter}&status=in.(QUEUED,PENDING,DELIVERED,ACKNOWLEDGED,ACQUIRING_LOCATION,PROCESSING)&expires_at=gt.${encodeURIComponent(now)}&order=requested_at.desc`,
        { method: 'GET', headers: await this.getHeaders() }
      );
      if (res.ok) {
        return await res.json();
      }
    } catch (err) {
      console.warn('[Supabase] getPendingLocationRequests error:', err);
    }
    return [];
  }

  public static async updateLocationRequestLifecycle(
    requestId: string,
    status: LocationRequestRecord['status'],
    patch?: Partial<LocationRequestRecord>
  ): Promise<{ ok: boolean; record?: LocationRequestRecord; error?: string }> {
    if (!this.isConnected()) return { ok: false, error: 'Offline' };
    try {
      const payload: Record<string, any> = {
        status,
        ...(patch || {}),
      };
      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/location_requests?id=eq.${encodeURIComponent(requestId)}`,
        {
          method: 'PATCH',
          headers: {
            ...(await this.getHeaders()),
            Prefer: 'return=representation',
          },
          body: JSON.stringify(payload),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, error: `HTTP ${res.status}: ${errText}` };
      }
      const data = await res.json().catch(() => []);
      const record = Array.isArray(data) ? data[0] : data;
      return { ok: true, record };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Network error' };
    }
  }

  public static async respondToLocationRequest(
    requestId: string,
    locationId?: string,
    errorMessage?: string,
    failureStatus: LocationRequestRecord['status'] = 'FAILED'
  ): Promise<boolean> {
    if (!this.isConnected()) return false;
    try {
      const payload: Record<string, any> = errorMessage
        ? {
            status: failureStatus,
            failure_reason: errorMessage,
            error_message: errorMessage,
            responded_at: new Date().toISOString(),
          }
        : {
            status: 'COMPLETED',
            response_location_id: locationId || null,
            is_cached_fallback: false,
            responded_at: new Date().toISOString(),
          };
      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/location_requests?id=eq.${encodeURIComponent(requestId)}`,
        {
          method: 'PATCH',
          headers: await this.getHeaders(),
          body: JSON.stringify(payload),
        }
      );
      return res.ok;
    } catch (err) {
      console.warn('[Supabase] respondToLocationRequest error:', err);
      return false;
    }
  }

  public static async getAuthoritativeShiftStatus(
    employeeIdOrCode: string,
    businessDateStr: string = getBusinessDateStr()
  ): Promise<{
    shiftStatus: 'SHIFT_NOT_STARTED' | 'SHIFT_ACTIVE' | 'SHIFT_ENDED' | 'PENDING_SYNC';
    locationStatus: 'FRESH' | 'AGING' | 'STALE' | 'LOCATION_UNAVAILABLE';
    attendanceRecord: any | null;
    latestTelemetry: LocationTelemetryRecord | null;
    lastRecordedAt: string | null;
    rawLatitude: number | null;
    rawLongitude: number | null;
    accuracyMeters: number | null;
    batteryPercentage: number | null;
  }> {
    let shiftStatus: 'SHIFT_NOT_STARTED' | 'SHIFT_ACTIVE' | 'SHIFT_ENDED' | 'PENDING_SYNC' = 'SHIFT_NOT_STARTED';
    let locationStatus: 'FRESH' | 'AGING' | 'STALE' | 'LOCATION_UNAVAILABLE' = 'LOCATION_UNAVAILABLE';
    let attRecord: any = null;
    let telemetry: LocationTelemetryRecord | null = null;
    let lat: number | null = null;
    let lng: number | null = null;
    let accuracy: number | null = null;
    let battery: number | null = null;
    let lastTime: string | null = null;

    try {
      const clean = encodeURIComponent(employeeIdOrCode.trim());
      const codeClean = clean.startsWith('usr-') ? clean.replace('usr-', '').toUpperCase() : clean;
      const idClean = clean.startsWith('usr-') ? clean : `usr-${clean.toLowerCase()}`;
      const queryFilter = `or=(employee_id.eq.${clean},employee_id.eq.${codeClean},employee_id.eq.${idClean})`;

      // 1. Authoritative attendance check for business date
      if (this.isConnected()) {
        const attRes = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/attendance?${queryFilter}&date=eq.${businessDateStr}&order=created_at.desc&limit=1`,
          { method: 'GET', headers: await this.getHeaders() }
        );
        if (attRes.ok) {
          const rows = await attRes.json();
          if (rows && rows.length > 0) {
            attRecord = rows[0];
            if (attRecord.status === 'PUNCHED_OUT' || attRecord.punch_out_timestamp) {
              shiftStatus = 'SHIFT_ENDED';
            } else if (attRecord.status === 'PUNCHED_IN') {
              shiftStatus = 'SHIFT_ACTIVE';
            }
          }
        }
      }

      // Check local offline queue if no server punch-in found
      if (shiftStatus === 'SHIFT_NOT_STARTED') {
        const offlineQueue = await StorageService.getItem<any[]>('@REPPULSE_SYNC_QUEUE_V2', []);
        const pendingAtt = offlineQueue.find(
          item => item.entityType === 'ATTENDANCE' &&
                  (item.payload?.employeeId === employeeIdOrCode || item.payload?.employeeCode === employeeIdOrCode) &&
                  item.payload?.date === businessDateStr &&
                  item.status !== 'SYNCED'
        );
        if (pendingAtt) {
          shiftStatus = 'PENDING_SYNC';
          attRecord = pendingAtt.payload;
        }
      }

      // 2. Fetch latest telemetry with strict Monotonic Ordering (Newer fix wins)
      telemetry = await this.getLatestEmployeeTelemetry(employeeIdOrCode);
      const telTime = telemetry?.recorded_at ? new Date(telemetry.recorded_at).getTime() : 0;
      const attTime = attRecord?.punch_in_timestamp ? new Date(attRecord.punch_in_timestamp).getTime() : 0;

      if (telTime > 0 && telTime >= attTime && telemetry && telemetry.latitude && telemetry.longitude) {
        lat = Number(telemetry.latitude);
        lng = Number(telemetry.longitude);
        accuracy = telemetry.accuracy_meters ? Number(telemetry.accuracy_meters) : null;
        battery = telemetry.battery_percentage ?? null;
        lastTime = telemetry.recorded_at || null;
      } else if (attTime > 0 && attRecord && attRecord.latitude && attRecord.longitude) {
        lat = Number(attRecord.latitude);
        lng = Number(attRecord.longitude);
        accuracy = attRecord.accuracy_meters ? Number(attRecord.accuracy_meters) : null;
        battery = attRecord.battery_percentage ?? null;
        lastTime = attRecord.punch_in_timestamp || null;
      }

      // 3. Location Freshness Rating with 4-Tier Protection
      if (lat !== null && lng !== null && lastTime) {
        const freshness = determineLocationFreshness(lastTime, accuracy);
        locationStatus = freshness.status as any;
      } else {
        locationStatus = 'LOCATION_UNAVAILABLE';
      }
    } catch (err) {
      console.warn('[Supabase] getAuthoritativeShiftStatus error:', err);
    }

    return {
      shiftStatus,
      locationStatus,
      attendanceRecord: attRecord,
      latestTelemetry: telemetry,
      lastRecordedAt: lastTime,
      rawLatitude: lat,
      rawLongitude: lng,
      accuracyMeters: accuracy,
      batteryPercentage: battery,
    };
  }

  public static async updateEmployeeLiveLocation(
    employeeIdOrCode: string,
    latitude: number,
    longitude: number,
    accuracyMeters = 6
  ): Promise<boolean> {
    if (!this.isConnected()) return false;
    try {
      const clean = encodeURIComponent(employeeIdOrCode.trim());
      const codeClean = clean.startsWith('usr-') ? clean.replace('usr-', '').toUpperCase() : clean;
      const idClean = clean.startsWith('usr-') ? clean : `usr-${clean.toLowerCase()}`;
      const queryFilter = `or=(employee_id.eq.${clean},employee_id.eq.${codeClean},employee_id.eq.${idClean})`;

      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/attendance?${queryFilter}&order=created_at.desc&limit=1`,
        {
          method: 'PATCH',
          headers: {
            ...(await this.getHeaders()),
            Prefer: 'return=representation',
          },
          body: JSON.stringify({
            latitude,
            longitude,
            accuracy_meters: accuracyMeters,
          }),
        }
      );
      return res.ok;
    } catch (err) {
      console.warn('[Supabase] updateEmployeeLiveLocation error:', err);
      return false;
    }
  }


  /**
   * High-Efficiency Multi-Employee Fleet Location Query:
   * Retrieves the latest validated GPS coordinates, shift status, and freshness
   * for ALL authorized tracked employees in a single batch.
   */
  public static async fetchFleetLiveLocations(employees: UserProfile[]): Promise<FleetLiveLocationItem[]> {
    const today = getBusinessDateStr();
    const result: FleetLiveLocationItem[] = [];

    let todayAttendance: any[] = [];
    let recentTelemetry: any[] = [];

    if (this.isConnected()) {
      try {
        const attRes = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/attendance?date=eq.${today}&order=created_at.desc`,
          { method: 'GET', headers: await this.getHeaders() }
        );
        if (attRes.ok) {
          todayAttendance = await attRes.json();
        }
      } catch (err) {
        console.warn('[Supabase] fetchFleetLiveLocations attendance error:', err);
      }

      try {
        // Fetch latest telemetry per employee in bounded concurrent batches so high-volume
        // employees never crowd out other reps in a global limit=200 query.
        const BATCH_SIZE = 15;
        for (let i = 0; i < employees.length; i += BATCH_SIZE) {
          const batch = employees.slice(i, i + BATCH_SIZE);
          const batchResults = await Promise.all(
            batch.map((emp) => this.getLatestEmployeeTelemetry(emp.id || emp.employeeCode).catch(() => null))
          );
          for (const tel of batchResults) {
            if (tel) recentTelemetry.push(tel);
          }
        }
      } catch (err) {
        console.warn('[Supabase] fetchFleetLiveLocations telemetry error:', err);
      }
    }

    const latestTelByEmp = new Map<string, any>();
    recentTelemetry.forEach(t => {
      const empKey = (t.employee_id || '').trim().toUpperCase();
      if (empKey && !latestTelByEmp.has(empKey)) {
        latestTelByEmp.set(empKey, t);
      }
      const canonicalKey = (t.employee_id || '').trim().toLowerCase();
      if (canonicalKey && !latestTelByEmp.has(canonicalKey)) {
        latestTelByEmp.set(canonicalKey, t);
      }
    });

    const attByEmp = new Map<string, any>();
    todayAttendance.forEach(a => {
      const empKey = (a.employee_id || a.employee_code || '').trim().toUpperCase();
      if (empKey && !attByEmp.has(empKey)) {
        attByEmp.set(empKey, a);
      }
      const canonicalKey = (a.employee_id || '').trim().toLowerCase();
      if (canonicalKey && !attByEmp.has(canonicalKey)) {
        attByEmp.set(canonicalKey, a);
      }
    });

    for (const emp of employees) {
      const codeKey = (emp.employeeCode || '').trim().toUpperCase();
      const idKey = (emp.id || '').trim().toLowerCase();

      const att = attByEmp.get(codeKey) || attByEmp.get(idKey);
      const tel = latestTelByEmp.get(codeKey) || latestTelByEmp.get(idKey);

      let shiftStatus: 'SHIFT_NOT_STARTED' | 'SHIFT_ACTIVE' | 'SHIFT_ENDED' | 'PENDING_SYNC' = 'SHIFT_NOT_STARTED';
      if (att) {
        if (att.status === 'PUNCHED_OUT' || att.punch_out_timestamp) {
          shiftStatus = 'SHIFT_ENDED';
        } else if (att.status === 'PUNCHED_IN') {
          shiftStatus = 'SHIFT_ACTIVE';
        }
      }

      let lat: number | null = null;
      let lng: number | null = null;
      let accuracy: number | null = null;
      let speedKmh: number | null = null;
      let bearingDegrees: number | null = null;
      let battery: number | null = null;
      let lastTime: string | null = null;
      let lastReceivedTime: string | null = null;
      let isMock = false;

      const telTime = tel?.recorded_at ? new Date(tel.recorded_at).getTime() : 0;
      const attTime = att?.punch_in_timestamp ? new Date(att.punch_in_timestamp).getTime() : 0;

      if (telTime > 0 && telTime >= attTime && tel.latitude && tel.longitude) {
        lat = Number(tel.latitude);
        lng = Number(tel.longitude);
        accuracy = tel.accuracy_meters ? Number(tel.accuracy_meters) : null;
        speedKmh = tel.speed_mps ? Math.round(Number(tel.speed_mps) * 3.6 * 10) / 10 : null;
        bearingDegrees = tel.bearing_degrees ? Number(tel.bearing_degrees) : null;
        battery = tel.battery_percentage ?? null;
        lastTime = tel.recorded_at;
        lastReceivedTime = (tel as any).received_at || null;
        isMock = tel.provider === 'mock' || Boolean(tel.is_mock_location);
      } else if (attTime > 0 && att && att.latitude && att.longitude) {
        lat = Number(att.latitude);
        lng = Number(att.longitude);
        accuracy = att.accuracy_meters ? Number(att.accuracy_meters) : null;
        battery = att.battery_percentage ?? null;
        lastTime = att.punch_in_timestamp;
        lastReceivedTime = att.created_at || null;
        isMock = Boolean(att.is_mock_location);
      }

      const freshness = determineLocationFreshness(lastTime, accuracy);

      result.push({
        employeeId: emp.id,
        employeeCode: emp.employeeCode,
        employeeName: emp.name,
        role: emp.role,
        territory: emp.territory,
        headquarter: emp.headquarter,
        phone: emp.phone,
        shiftStatus,
        locationStatus: (lat !== null && lng !== null) ? freshness.status : 'LOCATION_UNAVAILABLE',
        latitude: lat,
        longitude: lng,
        accuracyMeters: accuracy,
        speedKmh,
        bearingDegrees,
        batteryPercentage: battery,
        lastRecordedAt: lastTime,
        lastReceivedAt: lastReceivedTime,
        isMockLocation: isMock,
        timeAgoText: freshness.timeAgoText,
      });
    }

    return result;
  }

  // ==========================================
  // 5. VISITS / DCR RECORDS
  // ==========================================

  public static async recordVisit(v: VisitRecord): Promise<void> {
    if (!this.isConnected()) return;

    const canonicalEmpId = resolveCanonicalEmployeeId(v.employeeId || AuthService.getCurrentUser());
    const completionOrCheckIn = v.checkOutTimestamp || v.checkInTimestamp;
    const visitDate =
      v.date ||
      (completionOrCheckIn ? getBusinessDateStr(new Date(completionOrCheckIn)) : getBusinessDateStr());
    const repDistrict = (v as any).district || (v as any).territory || (v.chemistId ? 'Karimganj' : 'Cachar');
    const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/visits`, {
      method: 'POST',
      headers: { ...(await this.getHeaders()), Prefer: 'resolution=ignore-duplicates' },
      body: JSON.stringify({
        id: v.id,
        customer_type: v.customerType || (v.chemistId ? 'CHEMIST' : 'DOCTOR'),
        doctor_id: v.doctorId || null,
        doctor_name: v.doctorName || v.chemistName || 'Customer',
        chemist_id: v.chemistId || null,
        chemist_name: v.chemistName || null,
        employee_id: canonicalEmpId || v.employeeId || '',
        employee_name: v.employeeName || AuthService.getCurrentUser()?.name || 'Representative',
        district: repDistrict,
        visit_date: visitDate,
        timestamp: v.checkInTimestamp || new Date().toISOString(),
        status: v.status || 'COMPLETED',
        latitude: v.checkInLatitude,
        longitude: v.checkInLongitude,
        // Server trigger trg_verify_visit_geofence automatically computes and enforces true geofence in PostgreSQL
        is_geofence_verified: v.isGeofenceVerified ?? false,
        distance_meters: v.checkInDistanceMeters ?? -1,
        notes: v.doctorFeedback || v.discussionNotes || '',
        products_discussed: v.productsDiscussed || [],
        samples_given: v.samplesDistributed || [],
        visit_objective: v.visitObjective || v.visitPurpose || null,
        start_time: v.checkInTimestamp || null,
        end_time: v.checkOutTimestamp || null,
        duration_minutes: v.visitDurationMinutes || 0,
        pob_amount: v.pobAmount || 0,
        accompanied_by: v.accompaniedBy || null,
        feedback: v.doctorFeedback || null,
        next_visit_date: v.nextFollowUpDate || null,
        is_unplanned: v.isUnplanned ?? false,
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('[Supabase recordVisit] FAILED:', res.status, errText);
      throw new Error(`[Supabase recordVisit] HTTP ${res.status}: ${errText}`);
    }
  }

  public static async fetchVisits(
    employeeId?: string,
    limit: number = 500,
    options?: { startDate?: string; endDate?: string; paginateAll?: boolean }
  ): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      let baseUrl = `${SUPABASE_CONFIG.url}/rest/v1/visits?order=timestamp.desc`;
      if (employeeId && employeeId !== 'ALL') {
        const canonical = resolveCanonicalEmployeeId(employeeId);
        const codeClean = canonical.startsWith('usr-') ? canonical.replace('usr-', '').toUpperCase() : canonical;
        const refs = Array.from(new Set([canonical, codeClean].filter(Boolean)));
        if (refs.length > 0) {
          const inList = refs.map((r) => `employee_id.eq.${encodeURIComponent(r)}`).join(',');
          baseUrl += `&or=(${inList})`;
        }
      }
      if (options?.startDate) {
        baseUrl += `&visit_date=gte.${encodeURIComponent(options.startDate)}`;
      }
      if (options?.endDate) {
        baseUrl += `&visit_date=lte.${encodeURIComponent(options.endDate)}`;
      }

      if (!options?.paginateAll) {
        const res = await fetch(`${baseUrl}&limit=${limit}`, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data) ? data : [];
      }

      const pageSize = Math.min(Math.max(limit || 500, 1), 500);
      const allRows: any[] = [];
      const seenIds = new Set<string>();
      let offset = 0;
      const MAX_PAGES = 100;

      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetch(`${baseUrl}&limit=${pageSize}&offset=${offset}`, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (!res.ok) break;
        const batch = await res.json();
        if (!Array.isArray(batch) || batch.length === 0) break;

        for (const row of batch) {
          const rowId = row?.id;
          if (rowId && seenIds.has(rowId)) continue;
          if (rowId) seenIds.add(rowId);
          allRows.push(row);
        }

        if (batch.length < pageSize) break;
        offset += batch.length;
      }

      return allRows;
    } catch (err) {
      console.warn('[Supabase] fetchVisits error:', err);
      return [];
    }
  }

  public static async fetchAttendanceHistory(
    employeeIdOrCode?: string,
    limit: number = 50,
    options?: { date?: string; startDate?: string; endDate?: string; paginateAll?: boolean }
  ): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      let baseUrl = `${SUPABASE_CONFIG.url}/rest/v1/attendance?order=date.desc,punch_in_timestamp.desc`;
      if (employeeIdOrCode && employeeIdOrCode !== 'ALL') {
        const canonical = resolveCanonicalEmployeeId(employeeIdOrCode);
        const codeClean = canonical.startsWith('usr-') ? canonical.replace('usr-', '').toUpperCase() : canonical;
        const refs = Array.from(new Set([canonical, codeClean].filter(Boolean)));
        if (refs.length > 0) {
          const inList = refs.map((r) => `employee_id.eq.${encodeURIComponent(r)}`).join(',');
          baseUrl += `&or=(${inList})`;
        }
      }
      if (options?.date) {
        baseUrl += `&date=eq.${encodeURIComponent(options.date)}`;
      } else {
        if (options?.startDate) baseUrl += `&date=gte.${encodeURIComponent(options.startDate)}`;
        if (options?.endDate) baseUrl += `&date=lte.${encodeURIComponent(options.endDate)}`;
      }

      if (!options?.paginateAll) {
        const res = await fetch(`${baseUrl}&limit=${limit}`, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (!res.ok) return [];
        const data = await res.json();
        return Array.isArray(data) ? data : [];
      }

      const pageSize = Math.min(Math.max(limit || 200, 1), 500);
      const allRows: any[] = [];
      const seenIds = new Set<string>();
      let offset = 0;
      const MAX_PAGES = 50;

      for (let page = 0; page < MAX_PAGES; page++) {
        const res = await fetch(`${baseUrl}&limit=${pageSize}&offset=${offset}`, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (!res.ok) break;
        const batch = await res.json();
        if (!Array.isArray(batch) || batch.length === 0) break;
        for (const row of batch) {
          if (row?.id && seenIds.has(row.id)) continue;
          if (row?.id) seenIds.add(row.id);
          allRows.push(row);
        }
        if (batch.length < pageSize) break;
        offset += batch.length;
      }
      return allRows;
    } catch (err) {
      console.warn('[Supabase] fetchAttendanceHistory error:', err);
      return [];
    }
  }

  // ==========================================
  // 6. LATE LOGIN REQUESTS (10:30 AM Cutoff)
  // ==========================================

  public static async submitLateLoginRequest(req: LateLoginRequest): Promise<LateLoginRequest> {
    // 1. Save locally first for instant offline resilience
    const localList = await StorageService.getItem<LateLoginRequest[]>(STORAGE_KEYS.LATE_LOGIN_REQUESTS, []);
    const updated = [req, ...localList.filter(r => r.id !== req.id)];
    await StorageService.setItem(STORAGE_KEYS.LATE_LOGIN_REQUESTS, updated);

    // 2. Sync to Supabase
    if (this.isConnected()) {
      try {
        await fetch(`${SUPABASE_CONFIG.url}/rest/v1/late_login_requests`, {
          method: 'POST',
          headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify({
            id: req.id,
            employee_id: req.employeeId,
            employee_name: req.employeeName,
            employee_code: req.employeeCode.toUpperCase(),
            date: req.date,
            attempted_time: req.attemptedTime,
            reason: req.reason,
            status: req.status,
            reviewed_by: req.reviewedBy || null,
            reviewed_at: req.reviewedAt || null,
            created_at: req.createdAt,
            updated_at: req.updatedAt,
          }),
        });
      } catch (err) {
        console.warn('[Supabase] submitLateLoginRequest table post error:', err);
      }

      // 3. Resilient cloud fallback: mirror in employees.assigned_route_ids if table is missing or pending
      try {
        const empCodeUpper = req.employeeCode.toUpperCase();
        const empRes = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/employees?employee_code=eq.${encodeURIComponent(empCodeUpper)}`,
          { method: 'GET', headers: await this.getHeaders() }
        );
        if (empRes.ok) {
          const emps = await empRes.json();
          if (emps && emps.length > 0) {
            const emp = emps[0];
            const cleanRoutes = (emp.assigned_route_ids || []).filter(
              (r: string) => typeof r === 'string' && !r.startsWith('LATE_REQ|')
            );
            const token = `LATE_REQ|PENDING|${req.date}|${req.attemptedTime}|${encodeURIComponent(req.reason)}|${req.id}|${encodeURIComponent(req.employeeName)}`;
            cleanRoutes.push(token);

            await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?id=eq.${encodeURIComponent(emp.id)}`, {
              method: 'PATCH',
              headers: await this.getHeaders(),
              body: JSON.stringify({
                assigned_route_ids: cleanRoutes,
                updated_at: new Date().toISOString(),
              }),
            });
          }
        }
      } catch (fallbackErr) {
        console.warn('[Supabase] submitLateLoginRequest fallback mirror error:', fallbackErr);
      }
    }
    return req;
  }

  public static async getPendingLateLoginRequests(): Promise<LateLoginRequest[]> {
    const mergedMap = new Map<string, LateLoginRequest>();

    // 1. Try dedicated Supabase table
    if (this.isConnected()) {
      try {
        const res = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/late_login_requests?status=eq.PENDING&order=created_at.desc`,
          {
            method: 'GET',
            headers: await this.getHeaders(),
          }
        );
        if (res.ok) {
          const raw = await res.json();
          raw.forEach((r: any) => {
            mergedMap.set(r.id, {
              id: r.id,
              employeeId: r.employee_id,
              employeeName: r.employee_name,
              employeeCode: r.employee_code,
              date: r.date,
              attemptedTime: r.attempted_time,
              reason: r.reason,
              status: r.status,
              reviewedBy: r.reviewed_by,
              reviewedAt: r.reviewed_at,
              createdAt: r.created_at,
              updatedAt: r.updated_at,
            });
          });
        }
      } catch (err) {
        console.warn('[Supabase] getPendingLateLoginRequests table error:', err);
      }

      // 2. Resilient cloud fallback: inspect employees.assigned_route_ids
      try {
        const empRes = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?select=*`, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (empRes.ok) {
          const allEmps = await empRes.json();
          allEmps.forEach((emp: any) => {
            const routes = emp.assigned_route_ids || [];
            routes.forEach((r: string) => {
              if (typeof r === 'string' && r.startsWith('LATE_REQ|PENDING|')) {
                const parts = r.split('|');
                const date = parts[2] || '';
                const time = parts[3] || '';
                const reason = decodeURIComponent(parts[4] || '');
                const id = parts[5] || `late_${emp.employee_code}_${date}`;
                const name = decodeURIComponent(parts[6] || emp.name);

                if (!mergedMap.has(id)) {
                  mergedMap.set(id, {
                    id,
                    employeeId: emp.id,
                    employeeName: name,
                    employeeCode: emp.employee_code,
                    date,
                    attemptedTime: time,
                    reason,
                    status: 'PENDING',
                    createdAt: new Date().toISOString(),
                    updatedAt: new Date().toISOString(),
                  });
                }
              }
            });
          });
        }
      } catch (fallbackErr) {
        console.warn('[Supabase] getPendingLateLoginRequests fallback read error:', fallbackErr);
      }
    }

    // 3. Merge local storage
    const localList = await StorageService.getItem<LateLoginRequest[]>(STORAGE_KEYS.LATE_LOGIN_REQUESTS, []);
    localList.forEach(r => {
      if (r.status === 'PENDING' && !mergedMap.has(r.id)) {
        mergedMap.set(r.id, r);
      }
    });

    const all = Array.from(mergedMap.values());
    await StorageService.setItem(STORAGE_KEYS.LATE_LOGIN_REQUESTS, all);
    return all.filter(r => r.status === 'PENDING');
  }

  public static async getAllLateLoginRequests(): Promise<LateLoginRequest[]> {
    return await this.getPendingLateLoginRequests();
  }

  public static async updateLateLoginStatus(
    requestId: string,
    status: 'APPROVED' | 'REJECTED',
    reviewerName = 'Bodrud Jaman Sadiol (RSM)'
  ): Promise<boolean> {
    const reviewedAt = new Date().toISOString();
    const todayStr = reviewedAt.split('T')[0];

    // 1. Update local cache
    const localList = await StorageService.getItem<LateLoginRequest[]>(STORAGE_KEYS.LATE_LOGIN_REQUESTS, []);
    let updatedReq: LateLoginRequest | undefined;
    const updated = localList.map(r => {
      if (r.id === requestId) {
        updatedReq = { ...r, status, reviewedBy: reviewerName, reviewedAt, updatedAt: reviewedAt };
        return updatedReq;
      }
      return r;
    });
    await StorageService.setItem(STORAGE_KEYS.LATE_LOGIN_REQUESTS, updated);

    // If approved, also store in active late login approval key
    if (status === 'APPROVED' && updatedReq) {
      await StorageService.setItem(STORAGE_KEYS.LATE_LOGIN_APPROVAL, {
        date: updatedReq.date,
        isApproved: true,
        approvedBy: reviewerName,
        reason: updatedReq.reason,
        timestamp: reviewedAt,
      });
    }

    // 2. Supabase Table Patch
    if (this.isConnected()) {
      try {
        await fetch(`${SUPABASE_CONFIG.url}/rest/v1/late_login_requests?id=eq.${encodeURIComponent(requestId)}`, {
          method: 'PATCH',
          headers: await this.getHeaders(),
          body: JSON.stringify({
            status,
            reviewed_by: reviewerName,
            reviewed_at: reviewedAt,
            updated_at: reviewedAt,
          }),
        });
      } catch (err) {
        console.warn('[Supabase] updateLateLoginStatus table patch error:', err);
      }

      // 3. Resilient cloud fallback: update employees.assigned_route_ids
      try {
        const empRes = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?select=*`, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (empRes.ok) {
          const emps = await empRes.json();
          for (const emp of emps) {
            const routes: string[] = emp.assigned_route_ids || [];
            let hasToken = false;
            const updatedRoutes = routes.map((r: string) => {
              if (typeof r === 'string' && r.startsWith('LATE_REQ|') && (r.includes(requestId) || (updatedReq && r.includes(updatedReq.employeeCode)))) {
                hasToken = true;
                return `LATE_REQ|${status}|${todayStr}|${encodeURIComponent(reviewerName)}|${requestId}`;
              }
              return r;
            });

            if (hasToken) {
              await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?id=eq.${encodeURIComponent(emp.id)}`, {
                method: 'PATCH',
                headers: await this.getHeaders(),
                body: JSON.stringify({
                  assigned_route_ids: updatedRoutes,
                  updated_at: new Date().toISOString(),
                }),
              });
            }
          }
        }
      } catch (fallbackErr) {
        console.warn('[Supabase] updateLateLoginStatus fallback update error:', fallbackErr);
      }
    }
    return true;
  }

  public static async checkTodayLateLoginApproval(
    employeeCode: string,
    dateStr: string
  ): Promise<LateLoginRequest | null> {
    const cleanCode = (employeeCode || '').trim().toUpperCase();

    // 1. Check Supabase table first if online
    if (this.isConnected()) {
      try {
        const res = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/late_login_requests?employee_code=ilike.${encodeURIComponent(cleanCode)}&date=eq.${encodeURIComponent(dateStr)}&status=eq.APPROVED&limit=1`,
          {
            method: 'GET',
            headers: await this.getHeaders(),
          }
        );
        if (res.ok) {
          const raw = await res.json();
          if (raw && raw.length > 0) {
            const r = raw[0];
            return {
              id: r.id,
              employeeId: r.employee_id,
              employeeName: r.employee_name,
              employeeCode: r.employee_code,
              date: r.date,
              attemptedTime: r.attempted_time,
              reason: r.reason,
              status: r.status,
              reviewedBy: r.reviewed_by,
              reviewedAt: r.reviewed_at,
              createdAt: r.created_at,
              updatedAt: r.updated_at,
            };
          }
        }
      } catch (err) {
        console.warn('[Supabase] checkTodayLateLoginApproval table error:', err);
      }

      // 2. Resilient cloud fallback: check employees.assigned_route_ids
      try {
        const empRes = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/employees?employee_code=eq.${encodeURIComponent(cleanCode)}`,
          {
            method: 'GET',
            headers: await this.getHeaders(),
          }
        );
        if (empRes.ok) {
          const emps = await empRes.json();
          if (emps && emps.length > 0) {
            const emp = emps[0];
            const routes = emp.assigned_route_ids || [];
            const approvedToken = routes.find(
              (r: string) => typeof r === 'string' && r.startsWith(`LATE_REQ|APPROVED|${dateStr}`)
            );
            if (approvedToken) {
              const parts = approvedToken.split('|');
              const reviewer = decodeURIComponent(parts[3] || 'Bodrud Jaman Sadiol (RSM)');
              const reqId = parts[4] || `appr_${cleanCode}_${dateStr}`;
              return {
                id: reqId,
                employeeId: emp.id,
                employeeName: emp.name,
                employeeCode: cleanCode,
                date: dateStr,
                attemptedTime: '',
                reason: 'Manager Authorized Shift Entry',
                status: 'APPROVED',
                reviewedBy: reviewer,
                reviewedAt: new Date().toISOString(),
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
              };
            }
          }
        }
      } catch (fallbackErr) {
        console.warn('[Supabase] checkTodayLateLoginApproval fallback error:', fallbackErr);
      }
    }

    // 3. Fallback to local storage
    const localList = await StorageService.getItem<LateLoginRequest[]>(STORAGE_KEYS.LATE_LOGIN_REQUESTS, []);
    const match = localList.find(
      r => r.employeeCode.toUpperCase() === cleanCode && r.date === dateStr && r.status === 'APPROVED'
    );
    return match || null;
  }

  // ==========================================
  // 7. TOUR PLAN RESCHEDULE REQUESTS
  // ==========================================

  public static async submitRescheduleRequest(
    req: TourPlanRescheduleRequest
  ): Promise<TourPlanRescheduleRequest> {
    // 1. Save locally
    const localList = await StorageService.getItem<TourPlanRescheduleRequest[]>(
      STORAGE_KEYS.TOUR_PLAN_RESCHEDULES,
      []
    );
    const updated = [req, ...localList.filter(r => r.id !== req.id)];
    await StorageService.setItem(STORAGE_KEYS.TOUR_PLAN_RESCHEDULES, updated);

    // 2. Supabase
    if (this.isConnected()) {
      try {
        await fetch(`${SUPABASE_CONFIG.url}/rest/v1/tour_plan_reschedule_requests`, {
          method: 'POST',
          headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
          body: JSON.stringify({
            id: req.id,
            employee_id: req.employeeId,
            employee_name: req.employeeName,
            employee_code: req.employeeCode,
            original_date: req.originalDate,
            new_date: req.newDate,
            route_or_city: req.routeOrCity,
            reason: req.reason,
            status: req.status,
            reviewed_by: req.reviewedBy || null,
            reviewed_at: req.reviewedAt || null,
            created_at: req.createdAt,
            updated_at: req.updatedAt,
          }),
        });
      } catch (err) {
        console.warn('[Supabase] submitRescheduleRequest error:', err);
      }
    }
    return req;
  }

  public static async getPendingRescheduleRequests(): Promise<TourPlanRescheduleRequest[]> {
    let requests: TourPlanRescheduleRequest[] = [];
    if (this.isConnected()) {
      try {
        const res = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/tour_plan_reschedule_requests?status=eq.PENDING&order=created_at.desc`,
          {
            method: 'GET',
            headers: await this.getHeaders(),
          }
        );
        if (res.ok) {
          const raw = await res.json();
          requests = raw.map((r: any) => ({
            id: r.id,
            employeeId: r.employee_id,
            employeeName: r.employee_name,
            employeeCode: r.employee_code,
            originalDate: r.original_date,
            newDate: r.new_date,
            routeOrCity: r.route_or_city,
            reason: r.reason,
            status: r.status,
            reviewedBy: r.reviewed_by,
            reviewedAt: r.reviewed_at,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          }));
        }
      } catch (err) {
        console.warn('[Supabase] getPendingRescheduleRequests error:', err);
      }
    }

    const localList = await StorageService.getItem<TourPlanRescheduleRequest[]>(
      STORAGE_KEYS.TOUR_PLAN_RESCHEDULES,
      []
    );
    const mergedMap = new Map<string, TourPlanRescheduleRequest>();
    localList.forEach(r => mergedMap.set(r.id, r));
    requests.forEach(r => mergedMap.set(r.id, r));
    const all = Array.from(mergedMap.values());
    await StorageService.setItem(STORAGE_KEYS.TOUR_PLAN_RESCHEDULES, all);
    return all.filter(r => r.status === 'PENDING');
  }

  public static async getAllRescheduleRequests(): Promise<TourPlanRescheduleRequest[]> {
    let requests: TourPlanRescheduleRequest[] = [];
    if (this.isConnected()) {
      try {
        const res = await fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/tour_plan_reschedule_requests?order=created_at.desc`,
          {
            method: 'GET',
            headers: await this.getHeaders(),
          }
        );
        if (res.ok) {
          const raw = await res.json();
          requests = raw.map((r: any) => ({
            id: r.id,
            employeeId: r.employee_id,
            employeeName: r.employee_name,
            employeeCode: r.employee_code,
            originalDate: r.original_date,
            newDate: r.new_date,
            routeOrCity: r.route_or_city,
            reason: r.reason,
            status: r.status,
            reviewedBy: r.reviewed_by,
            reviewedAt: r.reviewed_at,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
          }));
        }
      } catch (err) {
        console.warn('[Supabase] getAllRescheduleRequests error:', err);
      }
    }

    const localList = await StorageService.getItem<TourPlanRescheduleRequest[]>(
      STORAGE_KEYS.TOUR_PLAN_RESCHEDULES,
      []
    );
    const mergedMap = new Map<string, TourPlanRescheduleRequest>();
    localList.forEach(r => mergedMap.set(r.id, r));
    requests.forEach(r => mergedMap.set(r.id, r));
    const all = Array.from(mergedMap.values());
    await StorageService.setItem(STORAGE_KEYS.TOUR_PLAN_RESCHEDULES, all);
    return all;
  }

  public static async updateRescheduleStatus(
    requestId: string,
    status: 'APPROVED' | 'REJECTED',
    reviewerName = 'Bodrud Jaman Sadiol (RSM)'
  ): Promise<boolean> {
    const reviewedAt = new Date().toISOString();
    // 1. Update local cache
    const localList = await StorageService.getItem<TourPlanRescheduleRequest[]>(
      STORAGE_KEYS.TOUR_PLAN_RESCHEDULES,
      []
    );
    let targetReq: TourPlanRescheduleRequest | undefined;
    const updated = localList.map(r => {
      if (r.id === requestId) {
        targetReq = { ...r, status, reviewedBy: reviewerName, reviewedAt, updatedAt: reviewedAt };
        return targetReq;
      }
      return r;
    });
    await StorageService.setItem(STORAGE_KEYS.TOUR_PLAN_RESCHEDULES, updated);

    // 2. If approved, apply the reschedule to the tour plan!
    if (status === 'APPROVED' && targetReq) {
      await this.applyApprovedRescheduleToTourPlan(targetReq);
    }

    // 3. Supabase
    if (this.isConnected()) {
      try {
        await fetch(`${SUPABASE_CONFIG.url}/rest/v1/tour_plan_reschedule_requests?id=eq.${encodeURIComponent(requestId)}`, {
          method: 'PATCH',
          headers: await this.getHeaders(),
          body: JSON.stringify({
            status,
            reviewed_by: reviewerName,
            reviewed_at: reviewedAt,
            updated_at: reviewedAt,
          }),
        });
      } catch (err) {
        console.warn('[Supabase] updateRescheduleStatus error:', err);
      }
    }
    return true;
  }

  public static async getEmployeeRescheduleRequests(
    employeeCode: string
  ): Promise<TourPlanRescheduleRequest[]> {
    const all = await this.getAllRescheduleRequests();
    const clean = (employeeCode || '').trim().toLowerCase();
    return all.filter(r => r.employeeCode.toLowerCase() === clean);
  }

  /**
   * When RSM approves a reschedule, actually move the beat from original_date to new_date!
   */
  private static async applyApprovedRescheduleToTourPlan(req: TourPlanRescheduleRequest): Promise<void> {
    try {
      const tourPlansKey = `${STORAGE_KEYS.TOUR_PLANS_CACHE}_${req.employeeCode}`;
      const savedPlans = await StorageService.getItem<Record<string, any>>(tourPlansKey, {});
      
      // Move beat:
      // Keep record of original beat before moving
      const originalBeat = savedPlans[req.originalDate] || { city: req.routeOrCity, type: 'TOUR' };
      
      // Update original date to show rescheduled/free or note
      savedPlans[req.originalDate] = {
        ...originalBeat,
        city: `${originalBeat.city || req.routeOrCity} (Rescheduled to ${req.newDate})`,
        type: 'RESCHEDULED',
        rescheduledTo: req.newDate,
      };

      // Set new date with the rescheduled beat
      savedPlans[req.newDate] = {
        city: req.routeOrCity,
        type: 'TOUR',
        rescheduledFrom: req.originalDate,
      };

      await StorageService.setItem(tourPlansKey, savedPlans);
    } catch (err) {
      console.warn('[Supabase] applyApprovedRescheduleToTourPlan error:', err);
    }
  }

  public static async getCustomTourPlans(employeeCode: string): Promise<Record<string, any>> {
    const clean = (employeeCode || AuthService.getCurrentUser()?.employeeCode || '').trim().toLowerCase();
    const tourPlansKey = `${STORAGE_KEYS.TOUR_PLANS_CACHE}_${clean}`;
    return await StorageService.getItem<Record<string, any>>(tourPlansKey, {});
  }

  public static async saveCustomTourDayPlan(
    employeeCode: string,
    dateKey: string,
    plan: { city: string; type: string; notes?: string }
  ): Promise<void> {
    const clean = (employeeCode || AuthService.getCurrentUser()?.employeeCode || '').trim().toLowerCase();
    const tourPlansKey = `${STORAGE_KEYS.TOUR_PLANS_CACHE}_${clean}`;
    const current = await StorageService.getItem<Record<string, any>>(tourPlansKey, {});
    current[dateKey] = plan;
    await StorageService.setItem(tourPlansKey, current);
  }
  // ==========================================
  // 8. POB ORDERS & PRODUCTS
  // ==========================================

  public static async submitOrder(order: POBOrder): Promise<void> {
    const list = await StorageService.getItem<POBOrder[]>(STORAGE_KEYS.ORDERS_LOCAL, []);
    await StorageService.setItem(STORAGE_KEYS.ORDERS_LOCAL, [order, ...list.filter(o => o.id !== order.id)]);

    if (!this.isConnected()) return;

    const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/orders`, {
      method: 'POST',
      headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
      body: JSON.stringify({
        id: order.id,
        order_number: order.orderNumber,
        employee_id: order.employeeId,
        employee_name: order.employeeName,
        buyer_type: order.buyerType,
        buyer_id: order.buyerId,
        buyer_name: order.buyerName,
        stockist_name: order.stockistName || null,
        territory: order.territory,
        order_date: order.orderDate,
        sub_total: order.subTotal,
        gst_amount: order.gstAmount,
        grand_total: order.grandTotal,
        items: order.items,
        remarks: order.remarks || null,
        latitude: order.latitude,
        longitude: order.longitude,
        sync_status: 'SYNCED',
      }),
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error('[Supabase submitOrder] FAILED:', res.status, errText);
      throw new Error(`[Supabase submitOrder] HTTP ${res.status}: ${errText}`);
    }
  }

  public static async fetchOrders(): Promise<POBOrder[]> {
    if (!this.isConnected()) {
      return await StorageService.getItem<POBOrder[]>(STORAGE_KEYS.ORDERS_LOCAL, []);
    }

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/orders?order=created_at.desc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });

      if (!res.ok) {
        return await StorageService.getItem<POBOrder[]>(STORAGE_KEYS.ORDERS_LOCAL, []);
      }

      const raw = await res.json();
      return raw.map((d: any) => ({
        id: d.id,
        orderNumber: d.order_number,
        employeeId: d.employee_id,
        employeeName: d.employee_name,
        buyerType: d.buyer_type,
        buyerId: d.buyer_id,
        buyerName: d.buyer_name,
        stockistName: d.stockist_name || undefined,
        territory: d.territory,
        orderDate: d.order_date,
        subTotal: Number(d.sub_total || 0),
        gstAmount: Number(d.gst_amount || 0),
        grandTotal: Number(d.grand_total || 0),
        items: d.items || [],
        remarks: d.remarks || undefined,
        latitude: d.latitude,
        longitude: d.longitude,
        syncStatus: 'SYNCED',
      }));
    } catch (err) {
      return await StorageService.getItem<POBOrder[]>(STORAGE_KEYS.ORDERS_LOCAL, []);
    }
  }

  public static async fetchRolePermissions(): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/role_permissions?order=created_at.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (err) {
      console.warn('[SupabaseDbService] fetchRolePermissions error:', err);
    }
    return [];
  }

  // ==========================================
  // 9. CENTRAL DATABASE MODULES (ZERO MOCK DATA)
  // ==========================================

  public static async fetchRoutes(): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/routes?is_active=eq.true&order=parent_hq.asc,name.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (err) {
      console.warn('[Supabase] fetchRoutes error:', err);
    }
    return [];
  }

  public static async fetchTourPlans(employeeCode: string, month?: number, year?: number): Promise<Record<string, any>> {
    const cleanCode = (employeeCode || AuthService.getCurrentUser()?.employeeCode || '').trim().toUpperCase();
    const tourPlansKey = `${STORAGE_KEYS.TOUR_PLANS_CACHE}_${cleanCode.toLowerCase()}`;
    
    if (this.isConnected()) {
      try {
        const empFilter = `or=(employee_code.eq.${encodeURIComponent(cleanCode)},employee_id.eq.${encodeURIComponent(cleanCode)},employee_id.eq.usr-${encodeURIComponent(cleanCode.toLowerCase())})`;
        let url = `${SUPABASE_CONFIG.url}/rest/v1/tour_plans?${empFilter}&order=date.asc`;
        if (month) url += `&month=eq.${month}`;
        if (year) url += `&year=eq.${year}`;

        const res = await fetch(url, {
          method: 'GET',
          headers: await this.getHeaders(),
        });
        if (res.ok) {
          const list = await res.json();
          const planMap: Record<string, any> = {};
          if (Array.isArray(list)) {
            list.forEach((tp: any) => {
              planMap[tp.date] = {
                city: tp.city,
                type: tp.type,
                status: tp.status,
                routeId: tp.route_id,
                routeType: tp.route_type,
                notes: tp.notes,
                rejectionReason: tp.rejection_reason || null,
                reviewedBy: tp.reviewed_by || null,
                reviewedAt: tp.reviewed_at || null,
              };
            });
          }
          await StorageService.setItem(tourPlansKey, planMap);
          return planMap;
        }
      } catch (err) {
        console.warn('[Supabase] fetchTourPlans error:', err);
      }
    }
    return await StorageService.getItem<Record<string, any>>(tourPlansKey, {});
  }

  public static async checkMyTourPlanCompliance(): Promise<{
    ok: boolean;
    isNetworkError: boolean;
    data?: {
      authenticated: boolean;
      employee_code?: string;
      server_date?: string;
      server_day?: number;
      current_month?: number;
      current_year?: number;
      target_month?: number;
      target_year?: number;
      has_plan?: boolean;
      plan_status?: string;
      rejection_reason?: string | null;
      state?: string;
      is_locked?: boolean;
      error?: string;
    };
    error?: string;
  }> {
    if (!this.isConnected()) {
      return { ok: false, isNetworkError: true, error: 'Offline' };
    }
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/rpc/check_my_tour_plan_compliance`, {
        method: 'POST',
        headers: await this.getHeaders(),
        body: JSON.stringify({}),
      });
      if (res.ok) {
        const data = await res.json();
        return { ok: true, isNetworkError: false, data };
      }
      return {
        ok: false,
        isNetworkError: false,
        error: `Compliance RPC failed (HTTP ${res.status})`,
      };
    } catch (err: any) {
      return {
        ok: false,
        isNetworkError: true,
        error: err?.message || 'Network error while verifying tour plan compliance.',
      };
    }
  }

  private static parseTourDateParts(dateStr: string): {
    year: number;
    month: number;
    day: number;
    dayOfWeek: string;
  } {
    const parts = (dateStr || '').split('-').map((p) => parseInt(p, 10));
    const year = parts[0] || new Date().getFullYear();
    const month = parts[1] || new Date().getMonth() + 1;
    const day = parts[2] || new Date().getDate();
    const localDate = new Date(year, month - 1, day);
    const dayOfWeek = localDate.toLocaleDateString('en-US', { weekday: 'short' });
    return { year, month, day, dayOfWeek };
  }

  public static async saveTourPlanBatch(
    plans: Array<{
      employeeId: string;
      employeeCode: string;
      employeeName: string;
      date: string;
      city: string;
      type?: string;
      routeId?: string;
      routeType?: string;
      notes?: string;
      status?: string;
    }>
  ): Promise<{ ok: boolean; error?: string }> {
    if (!plans || plans.length === 0) {
      return { ok: false, error: 'No Tour Plan days provided.' };
    }
    if (!this.isConnected()) {
      return { ok: false, error: 'Internet connection is required to submit your Tour Plan.' };
    }

    const currentUser = AuthService.getCurrentUser();
    const cleanCode = (plans[0].employeeCode || currentUser?.employeeCode || '').trim().toUpperCase();
    if (!cleanCode) {
      return { ok: false, error: 'Authenticated employee code is required.' };
    }
    if (
      currentUser?.role === 'REGIONAL_MANAGER' &&
      cleanCode !== (currentUser?.employeeCode || '').trim().toUpperCase()
    ) {
      return {
        ok: false,
        error: 'Regional Managers review and approve MR Tour Plans; they cannot create plans for MRs.',
      };
    }

    const nowIso = new Date().toISOString();
    const payload = plans.map((plan) => {
      const { year, month, day, dayOfWeek } = this.parseTourDateParts(plan.date);
      const nextStatus = plan.status === 'DRAFT' ? 'DRAFT' : 'SUBMITTED';
      return {
        id: `tp_${cleanCode}_${plan.date}`,
        employee_id: plan.employeeId || currentUser?.id || `usr-${cleanCode.toLowerCase()}`,
        employee_code: cleanCode,
        employee_name: plan.employeeName || currentUser?.name || cleanCode,
        date: plan.date,
        year,
        month,
        day_number: day,
        day_of_week: dayOfWeek,
        city: plan.city,
        route_id: plan.routeId || null,
        route_type: plan.routeType || 'HQ',
        target_doctor_calls: 10,
        target_chemist_calls: 4,
        status: nextStatus,
        type: plan.type || 'TOUR',
        notes: plan.notes || null,
        rejection_reason: null,
        updated_at: nowIso,
      };
    });

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/tour_plans`, {
        method: 'POST',
        headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify(payload),
      });

      if (!res.ok) {
        let errMsg = `Server rejected Tour Plan (HTTP ${res.status})`;
        try {
          const errBody = await res.json();
          if (errBody?.message) errMsg = errBody.message;
        } catch {}
        return { ok: false, error: errMsg };
      }

      // Only update local cache after confirmed server persistence
      const tourPlansKey = `${STORAGE_KEYS.TOUR_PLANS_CACHE}_${cleanCode.toLowerCase()}`;
      const current = await StorageService.getItem<Record<string, any>>(tourPlansKey, {});
      plans.forEach((plan) => {
        current[plan.date] = {
          city: plan.city,
          type: plan.type || 'TOUR',
          status: plan.status === 'DRAFT' ? 'DRAFT' : 'SUBMITTED',
          routeId: plan.routeId,
          routeType: plan.routeType || 'HQ',
          notes: plan.notes,
          rejectionReason: null,
        };
      });
      await StorageService.setItem(tourPlansKey, current);

      return { ok: true };
    } catch (err: any) {
      console.warn('[Supabase] saveTourPlanBatch error:', err);
      return { ok: false, error: err?.message || 'Network error while saving Tour Plan.' };
    }
  }

  public static async saveTourDayPlan(plan: {
    employeeId: string;
    employeeCode: string;
    employeeName: string;
    date: string;
    city: string;
    type?: string;
    routeId?: string;
    routeType?: string;
    notes?: string;
  }): Promise<boolean> {
    if (!this.isConnected()) {
      return false;
    }

    const currentUser = AuthService.getCurrentUser();
    const cleanCode = (plan.employeeCode || currentUser?.employeeCode || '').trim().toUpperCase();
    if (!cleanCode) return false;

    const tourPlansKey = `${STORAGE_KEYS.TOUR_PLANS_CACHE}_${cleanCode.toLowerCase()}`;

    try {
      const { year, month, day, dayOfWeek } = this.parseTourDateParts(plan.date);

      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/tour_plans`, {
        method: 'POST',
        headers: { ...(await this.getHeaders()), Prefer: 'resolution=merge-duplicates' },
        body: JSON.stringify({
          id: `tp_${cleanCode}_${plan.date}`,
          employee_id: plan.employeeId || currentUser?.id || `usr-${cleanCode.toLowerCase()}`,
          employee_code: cleanCode,
          employee_name: plan.employeeName,
          date: plan.date,
          year,
          month,
          day_number: day,
          day_of_week: dayOfWeek,
          city: plan.city,
          route_id: plan.routeId || null,
          route_type: plan.routeType || 'HQ',
          target_doctor_calls: 10,
          target_chemist_calls: 4,
          status: (plan as any).status || 'SUBMITTED',
          type: plan.type || 'TOUR',
          notes: plan.notes || null,
          updated_at: new Date().toISOString(),
        }),
      });

      if (!res.ok) {
        console.warn('[Supabase] saveTourDayPlan rejected:', res.status);
        return false;
      }

      // Cache locally only after confirmed server persistence
      const current = await StorageService.getItem<Record<string, any>>(tourPlansKey, {});
      current[plan.date] = {
        city: plan.city,
        type: plan.type || 'TOUR',
        routeId: plan.routeId,
        routeType: plan.routeType || 'HQ',
        notes: plan.notes,
      };
      await StorageService.setItem(tourPlansKey, current);

      return true;
    } catch (err) {
      console.warn('[Supabase] saveTourDayPlan error:', err);
      return false;
    }
  }

  public static async fetchManagedMRTourPlans(
    month: number,
    year: number
  ): Promise<
    Array<{
      employeeId: string;
      employeeCode: string;
      employeeName: string;
      headquarter: string;
      territory: string;
      month: number;
      year: number;
      status: 'NONE' | 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED';
      dayCount: number;
      sampleBeat: string;
      rejectionReason?: string | null;
      reviewedBy?: string | null;
      reviewedAt?: string | null;
      days: Array<{ date: string; city: string; type: string; status: string; notes?: string | null }>;
    }>
  > {
    if (!this.isConnected()) return [];
    const currentUser = AuthService.getCurrentUser();
    if (!currentUser) return [];

    try {
      const headers = await this.getHeaders();
      const role = (currentUser.role || '').toUpperCase();
      let empUrl = `${SUPABASE_CONFIG.url}/rest/v1/employees?role=eq.MEDICAL_REP&is_active=eq.true&order=employee_code.asc`;
      if (role === 'REGIONAL_MANAGER' && currentUser.id) {
        empUrl += `&reporting_manager_id=eq.${encodeURIComponent(currentUser.id)}`;
      }

      const [empRes, tpRes] = await Promise.all([
        fetch(empUrl, { method: 'GET', headers }),
        fetch(
          `${SUPABASE_CONFIG.url}/rest/v1/tour_plans?year=eq.${year}&month=eq.${month}&order=date.asc`,
          { method: 'GET', headers }
        ),
      ]);

      const employees = empRes.ok ? await empRes.json() : [];
      const plans = tpRes.ok ? await tpRes.json() : [];

      return (Array.isArray(employees) ? employees : []).map((emp: any) => {
        const empCode = (emp.employee_code || '').trim().toUpperCase();
        const empId = emp.id || `usr-${empCode.toLowerCase()}`;
        const empPlans = (Array.isArray(plans) ? plans : []).filter(
          (p: any) =>
            (p.employee_code || '').trim().toUpperCase() === empCode ||
            p.employee_id === empId ||
            p.employee_id === `usr-${empCode.toLowerCase()}`
        );

        let aggStatus: 'NONE' | 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' = 'NONE';
        if (empPlans.some((p: any) => ['APPROVED', 'COMPLETED', 'DEVIATED'].includes(p.status))) {
          aggStatus = 'APPROVED';
        } else if (empPlans.some((p: any) => p.status === 'SUBMITTED')) {
          aggStatus = 'SUBMITTED';
        } else if (empPlans.some((p: any) => p.status === 'REJECTED')) {
          aggStatus = 'REJECTED';
        } else if (empPlans.some((p: any) => p.status === 'DRAFT')) {
          aggStatus = 'DRAFT';
        }

        const firstTour = empPlans.find((p: any) => p.type === 'TOUR' && p.city) || empPlans[0];
        const rejectedRow = empPlans.find((p: any) => p.status === 'REJECTED' && p.rejection_reason);
        const reviewedRow = empPlans.find((p: any) => p.reviewed_by);

        return {
          employeeId: empId,
          employeeCode: empCode,
          employeeName: emp.name || empCode,
          headquarter: emp.headquarter || '',
          territory: emp.territory || '',
          month,
          year,
          status: aggStatus,
          dayCount: empPlans.length,
          sampleBeat: firstTour?.city || 'No Plan Submitted',
          rejectionReason: rejectedRow?.rejection_reason || null,
          reviewedBy: reviewedRow?.reviewed_by || null,
          reviewedAt: reviewedRow?.reviewed_at || null,
          days: empPlans.map((p: any) => ({
            date: p.date,
            city: p.city,
            type: p.type,
            status: p.status,
            notes: p.notes || null,
          })),
        };
      });
    } catch (err) {
      console.warn('[Supabase] fetchManagedMRTourPlans error:', err);
      return [];
    }
  }

  public static async reviewMRTourPlan(params: {
    employeeId: string;
    employeeCode: string;
    month: number;
    year: number;
    decision: 'APPROVED' | 'REJECTED';
    rejectionReason?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.isConnected()) {
      return { ok: false, error: 'Internet connection is required to review Tour Plans.' };
    }
    const currentUser = AuthService.getCurrentUser();
    const cleanCode = (params.employeeCode || '').trim().toUpperCase();
    if (!cleanCode) {
      return { ok: false, error: 'MR employee code is required.' };
    }
    if (params.decision === 'REJECTED' && !(params.rejectionReason || '').trim()) {
      return { ok: false, error: 'Please provide a rejection reason for the MR.' };
    }

    try {
      const headers = await this.getHeaders();
      const nowIso = new Date().toISOString();
      const empFilter = `or=(employee_code.eq.${encodeURIComponent(cleanCode)},employee_id.eq.${encodeURIComponent(params.employeeId)},employee_id.eq.usr-${encodeURIComponent(cleanCode.toLowerCase())})`;
      const url = `${SUPABASE_CONFIG.url}/rest/v1/tour_plans?${empFilter}&year=eq.${params.year}&month=eq.${params.month}`;

      const res = await fetch(url, {
        method: 'PATCH',
        headers: {
          ...headers,
          Prefer: 'return=representation',
        },
        body: JSON.stringify({
          status: params.decision,
          reviewed_by: currentUser?.employeeCode || currentUser?.id || 'RSM',
          reviewed_at: nowIso,
          rejection_reason: params.decision === 'REJECTED' ? (params.rejectionReason || '').trim() : null,
          updated_at: nowIso,
        }),
      });

      if (!res.ok) {
        let errMsg = `Review failed (HTTP ${res.status})`;
        try {
          const errBody = await res.json();
          if (errBody?.message) errMsg = errBody.message;
        } catch {}
        return { ok: false, error: errMsg };
      }

      const updated = await res.json();
      if (!Array.isArray(updated) || updated.length === 0) {
        return { ok: false, error: 'No Tour Plan rows found to update (or not authorized by RLS).' };
      }
      return { ok: true };
    } catch (err: any) {
      console.warn('[Supabase] reviewMRTourPlan error:', err);
      return { ok: false, error: err?.message || 'Network error while reviewing Tour Plan.' };
    }
  }

  public static async fetchProducts(): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/products?is_active=eq.true&order=name.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        const raw = await res.json();
        return raw.map((p: any) => ({
          id: p.id,
          name: p.name,
          brandName: p.brand_name,
          genericName: p.generic_name,
          category: p.category,
          division: p.division,
          formulation: p.formulation,
          packSize: p.pack_size,
          mrp: Number(p.mrp),
          ptr: Number(p.ptr),
          pts: Number(p.pts),
          gstRate: Number(p.gst_rate || 12),
          indications: p.indications,
          keyUsp: p.key_usp,
        }));
      }
    } catch (err) {
      console.warn('[Supabase] fetchProducts error:', err);
    }
    return [];
  }

  public static async fetchExpenses(employeeCode: string): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      const clean = (employeeCode || '').trim().toUpperCase();
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/expenses?employee_code=eq.${encodeURIComponent(clean)}&order=date.desc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        const raw = await res.json();
        return raw.map((e: any) => ({
          id: e.id,
          date: e.date,
          route: e.route,
          distanceKm: e.distance_km,
          taAmount: Number(e.ta_amount),
          daAmount: Number(e.da_amount),
          hotelAmount: Number(e.hotel_amount),
          miscAmount: Number(e.misc_amount),
          totalAmount: Number(e.total_amount),
          status: e.status,
          adminRemark: e.admin_remark,
        }));
      }
    } catch (err) {
      console.warn('[Supabase] fetchExpenses error:', err);
    }
    return [];
  }

  public static async submitExpenseWithResult(claim: any): Promise<{
    ok: boolean;
    id?: string;
    isNetworkError: boolean;
    status?: number;
    errorCategory?: 'SCHEMA_ERROR' | 'AUTH_ERROR' | 'NETWORK_ERROR' | 'VALIDATION_ERROR' | 'SERVER_ERROR';
    error?: string;
    userMessage?: string;
  }> {
    if (!this.isConnected()) {
      return {
        ok: false,
        isNetworkError: true,
        errorCategory: 'NETWORK_ERROR',
        error: 'Supabase client is not connected (offline).',
        userMessage: 'No internet connection. Your expense will be saved locally for sync.',
      };
    }
    const expenseId = claim.id || `exp_${Date.now()}`;
    const payload = {
      id: expenseId,
      employee_id: claim.employeeId,
      employee_code: claim.employeeCode,
      employee_name: claim.employeeName,
      date: claim.date,
      route: claim.route,
      route_id: claim.routeId || null,
      distance_km: claim.distanceKm || 0,
      ta_amount: claim.taAmount || 0,
      da_amount: claim.daAmount || 0,
      hotel_amount: claim.hotelAmount || 0,
      misc_amount: claim.miscAmount || 0,
      total_amount: claim.totalAmount || 0,
      status: claim.status || 'Pending',
      admin_remark: claim.adminRemark || null,
      created_at: claim.createdAt || new Date().toISOString(),
    };

    try {
      const postExpense = async (headers: Record<string, string>) =>
        await fetch(`${SUPABASE_CONFIG.url}/rest/v1/expenses`, {
          method: 'POST',
          headers: { ...headers, Prefer: 'resolution=ignore-duplicates' },
          body: JSON.stringify(payload),
        });

      let headers = await this.getHeaders();
      let res = await postExpense(headers);

      if (res.status === 401) {
        const refreshed = await AuthService.refreshSession();
        if (refreshed) {
          headers = {
            ...headers,
            Authorization: `Bearer ${refreshed}`,
          };
          res = await postExpense(headers);
        }
      }

      if (res.ok) {
        return { ok: true, id: expenseId, isNetworkError: false, status: res.status };
      }

      let rawErr = `Server rejected expense (HTTP ${res.status})`;
      try {
        const errBody = await res.json();
        if (errBody?.message) rawErr = errBody.message;
        else if (errBody?.error) rawErr = errBody.error;
      } catch {}

      console.warn('[Supabase] submitExpenseWithResult HTTP error:', res.status, rawErr);

      const isSchema = /schema cache|column .* does not exist/i.test(rawErr);
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          isNetworkError: false,
          status: res.status,
          errorCategory: 'AUTH_ERROR',
          error: rawErr,
          userMessage: 'Your session expired or lacks permission. Please sign in again and retry.',
        };
      }
      if (isSchema) {
        return {
          ok: false,
          isNetworkError: false,
          status: res.status,
          errorCategory: 'SCHEMA_ERROR',
          error: rawErr,
          userMessage: 'Unable to sync expense due to a server schema mismatch. Please update the app or contact support.',
        };
      }
      if (res.status >= 500) {
        return {
          ok: false,
          isNetworkError: false,
          status: res.status,
          errorCategory: 'SERVER_ERROR',
          error: rawErr,
          userMessage: 'Server is temporarily unavailable. Please try again in a moment.',
        };
      }
      return {
        ok: false,
        isNetworkError: false,
        status: res.status,
        errorCategory: 'VALIDATION_ERROR',
        error: rawErr,
        userMessage: 'Please verify your expense details and try again.',
      };
    } catch (err: any) {
      console.warn('[Supabase] submitExpense error:', err);
      return {
        ok: false,
        isNetworkError: true,
        errorCategory: 'NETWORK_ERROR',
        error: err?.message || 'Network request failed while submitting expense.',
        userMessage: 'Network error while saving expense. It can be saved offline and synced later.',
      };
    }
  }

  public static async submitExpense(claim: any): Promise<boolean> {
    const res = await this.submitExpenseWithResult(claim);
    return res.ok;
  }

  public static async fetchSFCRoutes(): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/sfc_routes?order=from_location.asc,distance_km.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        const raw = await res.json();
        return raw.map((s: any) => ({
          id: s.id,
          fromLocation: s.from_location,
          toLocation: s.to_location,
          distanceKm: s.distance_km,
          ratePerKm: Number(s.rate_per_km),
          standardFare: s.standard_fare,
          daAllowed: s.da_allowed,
          routeType: s.route_type,
        }));
      }
    } catch (err) {
      console.warn('[Supabase] fetchSFCRoutes error:', err);
    }
    return [];
  }

  public static async fetchHolidays(): Promise<any[]> {
    if (!this.isConnected()) return [];
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/holidays?order=date.asc`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (err) {
      console.warn('[Supabase] fetchHolidays error:', err);
    }
    return [];
  }

  public static async fetchLeaveBalances(employeeCode: string): Promise<{
    ok: boolean;
    data: { type: string; code: 'CL' | 'EL' | 'SL'; available: number; total: number }[];
    error?: string;
  }> {
    if (!this.isConnected()) {
      return { ok: false, data: [], error: 'Offline: unable to reach Supabase for live leave balances.' };
    }
    try {
      const clean = (employeeCode || '').trim().toUpperCase();
      const normalizedCode = (clean.startsWith('USR-') ? clean.slice(4) : clean);
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/leave_balances?employee_code=eq.${encodeURIComponent(normalizedCode)}&limit=1`, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          ok: false,
          data: [],
          error: res.status === 403
            ? 'Permission denied when reading leave balances.'
            : `Failed to load leave balances (HTTP ${res.status}): ${errText || 'Server error'}`,
        };
      }
      const list = await res.json();
      if (Array.isArray(list) && list.length > 0) {
        const lb = list[0];
        return {
          ok: true,
          data: [
            { type: 'Casual Leave(CL)', code: 'CL', available: lb.casual_leave_available, total: lb.casual_leave_total },
            { type: 'Earn Leave(EL)', code: 'EL', available: lb.earned_leave_available, total: lb.earned_leave_total },
            { type: 'Sick Leave(SL)', code: 'SL', available: lb.sick_leave_available, total: lb.sick_leave_total },
          ],
        };
      }
      return { ok: true, data: [] };
    } catch (err: any) {
      console.warn('[Supabase] fetchLeaveBalances error:', err);
      return {
        ok: false,
        data: [],
        error: err?.message || 'Network error while fetching leave balances.',
      };
    }
  }

  public static async fetchLeaveApplications(employeeIdOrCode?: string): Promise<{
    ok: boolean;
    data: LeaveApplicationRecord[];
    tableMissing?: boolean;
    error?: string;
  }> {
    if (!this.isConnected()) {
      return { ok: false, data: [], error: 'Offline: unable to reach Supabase.' };
    }
    try {
      let url = `${SUPABASE_CONFIG.url}/rest/v1/leave_applications?order=submitted_at.desc&limit=100`;
      if (employeeIdOrCode && employeeIdOrCode !== 'ALL') {
        const canonical = resolveCanonicalEmployeeId(employeeIdOrCode);
        const codeClean = (canonical.startsWith('usr-') ? canonical.replace('usr-', '') : canonical).toUpperCase();
        url += `&or=(employee_id.eq.${encodeURIComponent(canonical)},employee_code.eq.${encodeURIComponent(codeClean)})`;
      }
      const res = await fetch(url, {
        method: 'GET',
        headers: await this.getHeaders(),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const tableMissing =
          res.status === 404 ||
          errText.includes('PGRST205') ||
          errText.includes('42P01') ||
          errText.toLowerCase().includes('does not exist');
        return {
          ok: false,
          data: [],
          tableMissing,
          error: tableMissing
            ? 'The leave_applications table is not yet provisioned in Supabase.'
            : `Server error (${res.status}): ${errText || 'Failed to load leave applications.'}`,
        };
      }
      const rows = await res.json();
      return { ok: true, data: Array.isArray(rows) ? rows : [] };
    } catch (err: any) {
      return {
        ok: false,
        data: [],
        error: err?.message || 'Network error while fetching leave applications.',
      };
    }
  }

  public static async submitLeaveApplication(input: {
    leaveCategory: 'CL' | 'SL' | 'EL';
    leaveTypeLabel: string;
    startDate: string;
    endDate: string;
    totalDays: number;
    reason: string;
  }): Promise<{
    ok: boolean;
    data?: LeaveApplicationRecord;
    tableMissing?: boolean;
    duplicate?: boolean;
    error?: string;
  }> {
    if (!this.isConnected()) {
      return { ok: false, error: 'No internet connection. Leave applications require live server confirmation.' };
    }
    const currentUser = AuthService.getCurrentUser();
    const canonicalEmpId = resolveCanonicalEmployeeId(currentUser);
    const empCode = (currentUser?.employeeCode || '').trim().toUpperCase();
    if (!currentUser || !canonicalEmpId || !empCode) {
      return { ok: false, error: 'Authenticated employee session required.' };
    }

    const id =
      typeof (globalThis as any)?.crypto?.randomUUID === 'function'
        ? (globalThis as any).crypto.randomUUID()
        : `leave_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;

    const payload = {
      id,
      employee_id: canonicalEmpId,
      employee_code: empCode,
      employee_name: currentUser.name || empCode,
      leave_category: input.leaveCategory,
      leave_type_label: input.leaveTypeLabel,
      start_date: input.startDate,
      end_date: input.endDate,
      total_days: input.totalDays,
      reason: input.reason.trim(),
      status: 'PENDING',
    };

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/leave_applications`, {
        method: 'POST',
        headers: await this.getHeaders(),
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const tableMissing =
          res.status === 404 ||
          errText.includes('PGRST205') ||
          errText.includes('42P01') ||
          errText.toLowerCase().includes('does not exist');
        const duplicate = res.status === 409 || errText.includes('23505');
        return {
          ok: false,
          tableMissing,
          duplicate,
          error: tableMissing
            ? 'The leave_applications backend table is not yet provisioned in Supabase. Please deploy migration 20261210_leave_applications.sql.'
            : duplicate
            ? 'A matching pending or approved leave application already exists for these dates.'
            : res.status === 403
            ? 'Permission denied by server security policy (RLS).'
            : `Submission failed (HTTP ${res.status}): ${errText || 'Server rejected the request.'}`,
        };
      }
      const created = await res.json();
      const record = Array.isArray(created) ? created[0] : created;
      return { ok: true, data: record };
    } catch (err: any) {
      return {
        ok: false,
        error: err?.message || 'Network error while submitting leave application.',
      };
    }
  }

  public static async reviewLeaveApplication(
    applicationId: string,
    decision: 'APPROVED' | 'REJECTED',
    reviewRemarks?: string
  ): Promise<{ ok: boolean; data?: LeaveApplicationRecord; error?: string }> {
    if (!this.isConnected()) {
      return { ok: false, error: 'Offline: cannot review leave application.' };
    }
    const reviewer = AuthService.getCurrentUser();
    if (!reviewer || !DivisionService.isManager(reviewer)) {
      return { ok: false, error: 'Only authorized HR/Admin/Management roles can review leave applications.' };
    }
    const reviewerId = resolveCanonicalEmployeeId(reviewer);
    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/leave_applications?id=eq.${encodeURIComponent(applicationId)}`,
        {
          method: 'PATCH',
          headers: await this.getHeaders(),
          body: JSON.stringify({
            status: decision,
            reviewed_by_employee_id: reviewerId,
            review_remarks: (reviewRemarks || '').trim() || null,
          }),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return {
          ok: false,
          error:
            res.status === 403
              ? 'Permission denied: self-approval or unauthorized review is blocked by RLS.'
              : `Review failed (HTTP ${res.status}): ${errText}`,
        };
      }
      const updated = await res.json();
      const record = Array.isArray(updated) ? updated[0] : updated;
      if (!record) {
        return { ok: false, error: 'Application not found or you are not authorized to review it.' };
      }
      return { ok: true, data: record };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Network error while reviewing leave application.' };
    }
  }

  public static async cancelLeaveApplication(
    applicationId: string
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.isConnected()) {
      return { ok: false, error: 'Offline: cannot cancel leave application.' };
    }
    try {
      const res = await fetch(
        `${SUPABASE_CONFIG.url}/rest/v1/leave_applications?id=eq.${encodeURIComponent(applicationId)}`,
        {
          method: 'PATCH',
          headers: await this.getHeaders(),
          body: JSON.stringify({ status: 'CANCELLED' }),
        }
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { ok: false, error: `Cancel failed (HTTP ${res.status}): ${errText}` };
      }
      const updated = await res.json().catch(() => []);
      const record = Array.isArray(updated) ? updated[0] : updated;
      if (!record) {
        return { ok: false, error: 'Application could not be cancelled (already reviewed or unauthorized).' };
      }
      return { ok: true };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'Network error while cancelling application.' };
    }
  }
}
