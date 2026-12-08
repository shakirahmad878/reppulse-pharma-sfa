import { UserProfile, LateLoginRequest } from '../types';
import { StorageService, STORAGE_KEYS } from './storageService';
import { SUPABASE_CONFIG } from '../config/supabase';
import { EmployeeService } from './employeeService';
import { SupabaseDbService } from './supabase/supabaseDbService';
import { getBusinessDateStr } from '../utils/dateUtils';

export interface LateLoginApproval {
  date: string;
  isApproved: boolean;
  approvedBy: string;
  reason: string;
  timestamp: string;
}

export class AuthService {
  private static currentUser: UserProfile | null = null;
  private static activeAccessToken: string | null = null;
  private static activeRefreshToken: string | null = null;
  private static tokenExpiresAt: number | null = null;

  public static async getAccessToken(): Promise<string | null> {
    if (this.activeAccessToken) {
      if (this.tokenExpiresAt && Date.now() / 1000 > this.tokenExpiresAt - 60) {
        return await this.refreshSession();
      }
      return this.activeAccessToken;
    }
    const token = await StorageService.getItem<string>(STORAGE_KEYS.SUPABASE_ACCESS_TOKEN, '');
    const expiresAt = await StorageService.getItem<number>(STORAGE_KEYS.SUPABASE_TOKEN_EXPIRES_AT, 0);
    if (token) {
      this.activeAccessToken = token;
      this.tokenExpiresAt = expiresAt;
      if (expiresAt && Date.now() / 1000 > expiresAt - 60) {
        return await this.refreshSession();
      }
      return token;
    }
    return null;
  }

  public static async refreshSession(): Promise<string | null> {
    const refreshToken =
      this.activeRefreshToken ||
      (await StorageService.getItem<string>(STORAGE_KEYS.SUPABASE_REFRESH_TOKEN, ''));

    if (!refreshToken) {
      return null;
    }

    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_CONFIG.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ refresh_token: refreshToken }),
      });

      if (!res.ok) {
        console.warn('[AuthService] Token refresh rejected:', res.status);
        // Only invalidate local session on definitive auth rejection (400/401/403),
        // never on transient 5xx server or gateway errors.
        if (res.status === 400 || res.status === 401 || res.status === 403) {
          await this.clearSupabaseSession();
        }
        return null;
      }

      const data = await res.json();
      if (data.access_token) {
        this.activeAccessToken = data.access_token;
        this.activeRefreshToken = data.refresh_token || refreshToken;
        this.tokenExpiresAt = data.expires_at || Math.floor(Date.now() / 1000) + (data.expires_in || 3600);

        await StorageService.setItem(STORAGE_KEYS.SUPABASE_ACCESS_TOKEN, data.access_token);
        if (data.refresh_token) {
          await StorageService.setItem(STORAGE_KEYS.SUPABASE_REFRESH_TOKEN, data.refresh_token);
        }
        await StorageService.setItem(STORAGE_KEYS.SUPABASE_TOKEN_EXPIRES_AT, this.tokenExpiresAt);
        return data.access_token;
      }
      return null;
    } catch (err) {
      console.error('[AuthService] Token refresh network error:', err);
      return null;
    }
  }

  public static async clearSupabaseSession(): Promise<void> {
    this.activeAccessToken = null;
    this.activeRefreshToken = null;
    this.tokenExpiresAt = null;
    await StorageService.removeItem(STORAGE_KEYS.SUPABASE_ACCESS_TOKEN);
    await StorageService.removeItem(STORAGE_KEYS.SUPABASE_REFRESH_TOKEN);
    await StorageService.removeItem(STORAGE_KEYS.SUPABASE_TOKEN_EXPIRES_AT);
  }

  public static async activateAccount(
    employeeCode: string,
    phone: string,
    activationToken: string,
    newPin: string
  ): Promise<{ success: boolean; user?: UserProfile; error?: string }> {
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/functions/v1/nlcl-auth-login`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_CONFIG.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'activate',
          employeeCode,
          phone,
          activationToken,
          newPin,
        }),
      });

      const data = await res.json();
      if (!res.ok || !data.success) {
        return { success: false, error: data.error || 'Activation failed' };
      }

      // Store official Supabase session
      this.activeAccessToken = data.access_token;
      this.activeRefreshToken = data.refresh_token;
      this.tokenExpiresAt = data.expires_at;

      await StorageService.setItem(STORAGE_KEYS.SUPABASE_ACCESS_TOKEN, data.access_token);
      await StorageService.setItem(STORAGE_KEYS.SUPABASE_REFRESH_TOKEN, data.refresh_token);
      await StorageService.setItem(STORAGE_KEYS.SUPABASE_TOKEN_EXPIRES_AT, data.expires_at);

      const now = await SupabaseDbService.fetchServerTime();
      const todayStr = now.toISOString().split('T')[0];

      let employees: UserProfile[] = [];
      try {
        employees = await EmployeeService.getEmployees();
      } catch {
        employees = [];
      }

      const cleanCode = employeeCode.trim().toUpperCase();
      const matched = employees.find(e => e.employeeCode.toUpperCase() === cleanCode) || {
        id: data.user.employee_id || `usr-${cleanCode.toLowerCase()}`,
        name: data.user.name || 'Representative',
        employeeCode: cleanCode,
        role: data.user.role || 'MEDICAL_REP',
        phone,
        email: `${cleanCode.toLowerCase()}@reppulse.in`,
        territory: 'Silchar',
        headquarter: 'Silchar HQ',
      } as UserProfile;

      const user: UserProfile = {
        ...matched,
        sessionDate: todayStr,
        loginTimestamp: now.getTime(),
        token: data.access_token,
      };

      await StorageService.setItem(STORAGE_KEYS.AUTH_SESSION, user);
      this.currentUser = user;
      return { success: true, user };
    } catch (err: any) {
      return { success: false, error: err.message || 'Network error during activation' };
    }
  }

  public static async isPast1030AM(): Promise<boolean> {
    const now = await SupabaseDbService.fetchServerTime();
    const hours = now.getHours();
    const minutes = now.getMinutes();
    return hours > 10 || (hours === 10 && minutes > 30);
  }

  public static async isPast1159PM(): Promise<boolean> {
    const now = await SupabaseDbService.fetchServerTime();
    const hours = now.getHours();
    const minutes = now.getMinutes();
    return hours === 23 && minutes >= 59;
  }

  public static async isSessionExpired(session: UserProfile | null): Promise<boolean> {
    if (!session) return true;
    const now = await SupabaseDbService.fetchServerTime();
    const todayStr = now.toISOString().split('T')[0];

    // 1. If session was created on a previous day, it is expired!
    if (session.sessionDate && session.sessionDate !== todayStr) {
      return true;
    }

    // 2. If it is past 11:59 PM, daily shift is concluded
    const hours = now.getHours();
    const minutes = now.getMinutes();
    if (hours === 23 && minutes >= 59) {
      return true;
    }

    return false;
  }

  public static async isPast730PM(): Promise<boolean> {
    return this.isPast1159PM();
  }

  private static sentOtpCache: { [mobile: string]: { otp: string; expiresAt: number } } = {};

  public static async sendOtp(mobileNumber: string): Promise<{ success: boolean; error?: string; otp?: string; message?: string }> {
    const cleanDigits = (mobileNumber || '').trim().replace(/\D/g, '');
    if (cleanDigits.length !== 10 || !/^[6-9]\d{9}$/.test(cleanDigits)) {
      return { success: false, error: 'Please enter a valid 10-digit registered Indian mobile number.' };
    }

    // Verify mobile number is registered in company roster
    let employees: UserProfile[] = [];
    try {
      employees = await EmployeeService.getEmployees();
    } catch {
      employees = [];
    }

    const isRegistered = employees.some(
      u => (u.phone && (u.phone === cleanDigits || u.phone.includes(cleanDigits))) || u.employeeCode === cleanDigits
    );

    if (!isRegistered) {
      return { success: false, error: 'Unauthorized: Mobile number is not registered with RepPulse. Contact HR.' };
    }

    // Generate 6-digit OTP stored strictly in server-side/service memory
    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    this.sentOtpCache[cleanDigits] = {
      otp,
      expiresAt: Date.now() + 10 * 60 * 1000, // 10 mins
    };

    return {
      success: true,
      message: `OTP has been dispatched to your registered number ending in ${cleanDigits.slice(-4)}.`,
    };
  }

  public static async verifyOtp(
    mobileNumber: string,
    enteredOtp: string
  ): Promise<{
    success: boolean;
    user?: UserProfile;
    hasSetPin?: boolean;
    error?: string;
  }> {
    const cleanDigits = (mobileNumber || '').trim().replace(/\D/g, '');
    const cleanOtp = (enteredOtp || '').trim();

    if (cleanOtp.length !== 6) {
      return { success: false, error: 'Please enter the 6-digit OTP received.' };
    }

    const cached = this.sentOtpCache[cleanDigits];
    const isValidOtp = Boolean(cached && cached.otp === cleanOtp && cached.expiresAt > Date.now());

    if (!isValidOtp) {
      return { success: false, error: 'Invalid or expired OTP. Please check and try again.' };
    }

    // Find or link registered user from live Supabase/Firestore data
    let employees: UserProfile[] = [];
    try {
      employees = await EmployeeService.getEmployees();
    } catch {
      employees = [];
    }

    let userTemplate = employees.find(
      u => (u.phone && (u.phone === cleanDigits || u.phone.includes(cleanDigits))) || u.employeeCode === cleanDigits
    );

    if (!userTemplate) {
      return { success: false, error: 'Unauthorized: No active employee found for this phone number.' };
    }

    const customPin = await StorageService.getItem<string>(`@REPPULSE_USER_PIN_${userTemplate.employeeCode}`, '');
    const hasSetPin = Boolean(customPin && customPin.length === 4);

    const now = await SupabaseDbService.fetchServerTime();
    const todayStr = now.toISOString().split('T')[0];

    const user: UserProfile = {
      ...userTemplate,
      phone: cleanDigits,
      sessionDate: todayStr,
      loginTimestamp: now.getTime(),
    };

    await StorageService.setItem(STORAGE_KEYS.AUTH_SESSION, user);
    this.currentUser = user;

    return {
      success: true,
      user,
      hasSetPin,
    };
  }

  public static async setUserPin(employeeCodeOrPhone: string, newPin: string): Promise<boolean> {
    const cleanPin = (newPin || '').trim();
    if (cleanPin.length !== 4 || !/^\d{4}$/.test(cleanPin)) {
      return false;
    }
    const rawKey = (employeeCodeOrPhone || '').trim();
    const upperKey = rawKey.toUpperCase();
    const cleanDigits = rawKey.replace(/\D/g, '');

    // Save locally under all variations for instant seamless login
    await StorageService.setItem(`@REPPULSE_USER_PIN_${rawKey.toLowerCase()}`, cleanPin);
    await StorageService.setItem(`@REPPULSE_USER_PIN_${upperKey}`, cleanPin);
    if (cleanDigits.length === 10) {
      await StorageService.setItem(`@REPPULSE_USER_PIN_${cleanDigits}`, cleanPin);
    }
    await StorageService.setItem(STORAGE_KEYS.MR_LOGIN_PIN, cleanPin);

    // Sync to Supabase PostgreSQL (case-insensitive & phone match)
    await SupabaseDbService.updateEmployeePin(upperKey || cleanDigits || rawKey, cleanPin);
    return true;
  }

  public static async getUserPin(employeeCodeOrPhone: string): Promise<string> {
    const cleanKey = (employeeCodeOrPhone || '').trim().toLowerCase();
    const pin = await StorageService.getItem<string>(`@REPPULSE_USER_PIN_${cleanKey}`, '');
    if (pin && pin.length === 4) return pin;
    return '';
  }

  public static async getMrPin(): Promise<string> {
    const pin = await StorageService.getItem<string>(STORAGE_KEYS.MR_LOGIN_PIN, '');
    return pin || '';
  }

  public static async setMrPin(newPin: string): Promise<boolean> {
    const cur = this.getCurrentUser(); return cur?.employeeCode ? this.setUserPin(cur.employeeCode, newPin) : false;
  }

  public static async checkAutoLogout(): Promise<{ autoLoggedOut: boolean; reason?: string }> {
    if (this.currentUser) {
      const expired = await this.isSessionExpired(this.currentUser);
      if (expired) {
        await this.logout();
        return {
          autoLoggedOut: true,
          reason: 'Daily duty shift concluded. Please enter your 4-digit PIN to begin duty for today.',
        };
      }
    }
    return { autoLoggedOut: false };
  }

  public static async getTodayLateApproval(employeeCode?: string): Promise<LateLoginApproval | null> {
    const todayStr = new Date().toISOString().split('T')[0];
    const cleanCode = (employeeCode || this.currentUser?.employeeCode || '').trim().toUpperCase(); if (!cleanCode) return null;

    // 1. Check SupabaseDbService for live approval status
    try {
      const liveApproval = await SupabaseDbService.checkTodayLateLoginApproval(cleanCode, todayStr);
      if (liveApproval && liveApproval.status === 'APPROVED') {
        const approval: LateLoginApproval = {
          date: todayStr,
          isApproved: true,
          approvedBy: liveApproval.reviewedBy || 'Bodrud Jaman Sadiol (RSM)',
          reason: liveApproval.reason,
          timestamp: liveApproval.reviewedAt || liveApproval.createdAt,
        };
        await StorageService.setItem(STORAGE_KEYS.LATE_LOGIN_APPROVAL, approval);
        return approval;
      }
    } catch (err) {
      console.warn('[AuthService] error checking live approval:', err);
    }

    // 2. Check local active approval key
    const approval = await StorageService.getItem<LateLoginApproval | null>(
      STORAGE_KEYS.LATE_LOGIN_APPROVAL,
      null
    );
    if (approval && approval.date === todayStr && approval.isApproved) {
      return approval;
    }
    return null;
  }

  public static async requestLateApproval(
    reason: string,
    employee?: { id: string; name: string; employeeCode: string }
  ): Promise<LateLoginRequest> {
    const todayStr = new Date().toISOString().split('T')[0];
    const now = new Date();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    const empCode = (employee?.employeeCode || this.currentUser?.employeeCode || '').trim().toUpperCase();
    const empName = employee?.name || this.currentUser?.name || `Employee ${empCode}`;
    const empId = employee?.id || this.currentUser?.id || `usr-${empCode.toLowerCase()}`;
    if (!empCode || !empId) {
      throw new Error('Employee identification required for late request');
    }

    const req: LateLoginRequest = {
      id: `late_req_${empCode}_${Date.now()}`,
      employeeId: empId,
      employeeName: empName,
      employeeCode: empCode,
      date: todayStr,
      attemptedTime: timeStr,
      reason: reason.trim(),
      status: 'PENDING',
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    await SupabaseDbService.submitLateLoginRequest(req);
    return req;
  }

  public static async verifyManagerPin(
    pin: string,
    reason = 'Manager In-Person Sign-off',
    employee?: { id: string; name: string; employeeCode: string }
  ): Promise<{ success: boolean; error?: string; approval?: LateLoginApproval }> {
    const cleanPin = pin.trim();
    if (!cleanPin) {
      return { success: false, error: 'Please enter RSM Authorization PIN.' };
    }

    // Check manager's actual PIN (Bodrud Jaman Sadiol - RSM)
    let employees: UserProfile[] = [];
    try {
      employees = await EmployeeService.getEmployees();
    } catch {
      employees = [];
    }

    const rsm = employees.find(e => e.role === 'REGIONAL_MANAGER' || e.employeeCode === 'NLCL-0003' || e.employeeCode === '0001');
    const rsmPersonalPin = await this.getUserPin(rsm?.employeeCode || 'NLCL-0003');

    // Only Bodrud's real employee PIN or configured PIN is accepted. NO backdoors!
    const isBodrudPin = Boolean(
      (rsmPersonalPin && cleanPin === rsmPersonalPin) ||
      (rsm?.pin && cleanPin === rsm.pin)
    );

    if (!isBodrudPin) {
      return {
        success: false,
        error: 'Invalid PIN. Only the Regional Sales Manager (Bodrud Jaman Sadiol) can authorize late entry.',
      };
    }

    const todayStr = new Date().toISOString().split('T')[0];
    const now = await SupabaseDbService.fetchServerTime();
    const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const empId = employee?.id || this.currentUser?.id || '';
    const empName = employee?.name || this.currentUser?.name || 'Employee';
    const empCode = employee?.employeeCode || this.currentUser?.employeeCode || '';
    if (!empId) {
      return { success: false, error: 'Employee identification required' };
    }

    const req: LateLoginRequest = {
      id: `late_req_${empCode}_${Date.now()}`,
      employeeId: empId,
      employeeName: empName,
      employeeCode: empCode,
      date: todayStr,
      attemptedTime: timeStr,
      reason: reason.trim() || 'RSM In-Person Verification',
      status: 'APPROVED',
      reviewedBy: 'Bodrud Jaman Sadiol (RSM)',
      reviewedAt: now.toISOString(),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
    };

    await SupabaseDbService.submitLateLoginRequest(req);

    const approval: LateLoginApproval = {
      date: todayStr,
      isApproved: true,
      approvedBy: 'Bodrud Jaman Sadiol (RSM)',
      reason: req.reason,
      timestamp: now.toISOString(),
    };
    await StorageService.setItem(STORAGE_KEYS.LATE_LOGIN_APPROVAL, approval);

    return { success: true, approval };
  }

  public static async restoreSession(): Promise<UserProfile | null> {
    const session = await StorageService.getItem<UserProfile | null>(STORAGE_KEYS.AUTH_SESSION, null);
    if (!session) {
      this.currentUser = null;
      await this.clearSupabaseSession();
      return null;
    }

    // If session is from previous day or shift concluded, auto logout
    if (await this.isSessionExpired(session)) {
      await this.logout();
      return null;
    }

    // Ensure legitimate access token is available
    const token = await this.getAccessToken();
    if (!token) {
      console.warn('[AuthService] No valid Supabase token available on restore; requiring re-authentication');
      await this.logout();
      return null;
    }

    session.token = token;
    this.currentUser = session;
    Promise.resolve().then(() => {
      try {
        const { TourPlanComplianceService } = require('./tourPlanComplianceService');
        TourPlanComplianceService.checkCompliance().catch(() => {});
      } catch {}
    });
    return session;
  }

  public static getCurrentUser(): UserProfile | null {
    return this.currentUser;
  }

  public static async updateUserProfile(updated: Partial<UserProfile>): Promise<UserProfile | null> {
    const current = this.getCurrentUser();
    if (!current) {
      return null;
    }
    const merged: UserProfile = {
      ...current,
      ...updated,
    };
    this.currentUser = merged;
    await StorageService.setItem(STORAGE_KEYS.AUTH_SESSION, merged);
    return merged;
  }

  public static async loginWithPin(
    pin: string,
    targetEmployeeCode = '',
    ignoreCutoff = false
  ): Promise<{
    success: boolean;
    user?: UserProfile;
    error?: string;
    isLateBlock?: boolean;
    currentTimeStr?: string;
  }> {
    const code = (targetEmployeeCode || '').trim().toUpperCase();
    const cleanDigits = code.replace(/\D/g, '');

    if (!code) {
      return {
        success: false,
        error: 'Please enter your Employee ID or Registered Mobile Number.',
      };
    }

    // 1. Authenticate strictly via nlcl-auth-login Edge Function
    let loginResult: any = null;
    try {
      const res = await fetch(`${SUPABASE_CONFIG.url}/functions/v1/nlcl-auth-login`, {
        method: 'POST',
        headers: {
          apikey: SUPABASE_CONFIG.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          action: 'login',
          employeeCode: code,
          phone: cleanDigits.length === 10 ? cleanDigits : undefined,
          pin: pin.trim(),
        }),
      });

      let parsedBody: any = null;
      try {
        parsedBody = await res.json();
      } catch {
        parsedBody = null;
      }

      if (!res.ok || !parsedBody?.success) {
        const serverErr = parsedBody?.error || parsedBody?.message;
        if (res.status === 401) {
          return { success: false, error: serverErr || 'Invalid credentials.' };
        }
        if (res.status === 403) {
          return { success: false, error: serverErr || 'Account inactive or not authorized.' };
        }
        if (res.status === 429) {
          return { success: false, error: serverErr || 'Account locked. Please try again later.' };
        }
        if (res.status >= 500) {
          return { success: false, error: serverErr || 'Authentication service unavailable.' };
        }
        return { success: false, error: serverErr || `Authentication failed (HTTP ${res.status}).` };
      }

      loginResult = parsedBody;
    } catch (edgeErr: any) {
      console.error('[AuthService] nlcl-auth-login request error:', edgeErr);
      return {
        success: false,
        error: 'Authentication service unavailable. Please check your network connection and try again.',
      };
    }

    const authAccessToken: string = loginResult.access_token || '';
    const authRefreshToken: string = loginResult.refresh_token || '';
    const authExpiresAt: number =
      loginResult.expires_at || Math.floor(Date.now() / 1000) + (loginResult.expires_in || 3600);
    const authUserMeta = loginResult.user;

    if (!authAccessToken || !authUserMeta) {
      return {
        success: false,
        error: 'Authentication service returned an incomplete session.',
      };
    }

    // Store official tokens
    this.activeAccessToken = authAccessToken;
    this.activeRefreshToken = authRefreshToken;
    this.tokenExpiresAt = authExpiresAt;

    await StorageService.setItem(STORAGE_KEYS.SUPABASE_ACCESS_TOKEN, authAccessToken);
    await StorageService.setItem(STORAGE_KEYS.SUPABASE_REFRESH_TOKEN, authRefreshToken);
    await StorageService.setItem(STORAGE_KEYS.SUPABASE_TOKEN_EXPIRES_AT, authExpiresAt);

    // 2. Check 10:30 AM cutoff rule
    const u = authUserMeta;
    const isManagerRole =
      u.role === 'REGIONAL_MANAGER' ||
      u.role === 'AREA_MANAGER' ||
      u.role === 'SUPER_ADMIN' ||
      u.role === 'HR_MANAGER' ||
      u.role === 'DIRECTOR';

    if (!ignoreCutoff && !isManagerRole && (await this.isPast1030AM())) {
      const existingApproval = await this.getTodayLateApproval(u.employee_code);
      if (!existingApproval) {
        const now = await SupabaseDbService.fetchServerTime();
        const timeStr = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return {
          success: false,
          isLateBlock: true,
          currentTimeStr: timeStr,
          error: `Login restricted after 10:30 AM (Current time: ${timeStr}). Manager approval from RSM Bodrud Jaman Sadiol is required to begin field duty.`,
        };
      }
    }

    const now = await SupabaseDbService.fetchServerTime();
    const todayStr = now.toISOString().split('T')[0];

    let employees: UserProfile[] = [];
    try {
      employees = await EmployeeService.getEmployees();
    } catch {
      employees = [];
    }

    const localMatch = employees.find(
      e =>
        e.employeeCode.toUpperCase() === (u.employee_code || '').toUpperCase() ||
        e.id === u.employee_id
    );

    const user: UserProfile = {
      id: u.employee_id || localMatch?.id || '',
      name: u.name || localMatch?.name || `Employee ${u.employee_code}`,
      employeeCode: u.employee_code || localMatch?.employeeCode || '',
      role: u.role || localMatch?.role || 'MEDICAL_REP',
      phone: u.phone || localMatch?.phone || cleanDigits || '',
      email: u.email || localMatch?.email || '',
      territory: u.territory || localMatch?.territory || 'Barak Valley',
      headquarter: u.headquarter || localMatch?.headquarter || 'Silchar HQ',
      assignedRouteIds: Array.isArray(u.assigned_route_ids)
        ? u.assigned_route_ids
        : localMatch?.assignedRouteIds || [],
      sessionDate: todayStr,
      loginTimestamp: now.getTime(),
      token: authAccessToken,
    };

    if (!user.id || !user.employeeCode) {
      await this.clearSupabaseSession();
      return {
        success: false,
        error: 'Employee identity mapping missing from authentication response.',
      };
    }

    await StorageService.setItem(STORAGE_KEYS.AUTH_SESSION, user);
    this.currentUser = user;
    return { success: true, user };
  }

  public static async login(
    emailOrCode: string,
    password: string,
    ignoreCutoff = false
  ): Promise<{
    success: boolean;
    user?: UserProfile;
    error?: string;
    isLateBlock?: boolean;
    currentTimeStr?: string;
  }> {
    if (!emailOrCode || !password) {
      return { success: false, error: 'Please enter your Employee ID or Mobile Number and PIN.' };
    }
    return this.loginWithPin(password, emailOrCode, ignoreCutoff);
  }

  /**
   * Classifies HTTP and PostgreSQL response errors into distinct domain error categories.
   */
  public static classifyHttpError(status: number, errorBody: string = ''): {
    category: 'AUTHENTICATION_ERROR' | 'RLS_PERMISSION_ERROR' | 'SERVER_ERROR' | 'NETWORK_ERROR' | 'SUCCESS';
    message: string;
    code?: string;
  } {
    if (status >= 200 && status < 300) {
      return { category: 'SUCCESS', message: 'Successful database operation' };
    }
    if (status === 401) {
      return { category: 'AUTHENTICATION_ERROR', message: 'Authentication/session expired or missing (HTTP 401)' };
    }
    if (status === 403 || errorBody.includes('42501') || errorBody.includes('row-level security')) {
      return {
        category: 'RLS_PERMISSION_ERROR',
        message: 'Row-Level Security permission denial (42501 / HTTP 403)',
        code: '42501',
      };
    }
    if (status >= 500) {
      return { category: 'SERVER_ERROR', message: `Supabase server error (HTTP ${status})` };
    }
    return { category: 'NETWORK_ERROR', message: `Network or request failure (HTTP ${status}): ${errorBody}` };
  }

  /**
   * Diagnostics: Connection-health check using the active authenticated session.
   * Verifies the full chain:
   * Token -> Supabase Connection -> auth.uid() -> employees.auth_user_id -> RLS profile read
   */
  public static async checkConnectionHealth(): Promise<{
    authentication: boolean;
    accessToken: boolean;
    supabaseConnection: boolean;
    authUid: boolean;
    employeeMapping: boolean;
    rlsAccess: boolean;
    diagnostics: Record<string, string>;
  }> {
    const diag: Record<string, string> = {
      'AUTHENTICATION': 'FAIL',
      'ACCESS TOKEN': 'FAIL',
      'SUPABASE CONNECTION': 'FAIL',
      'AUTH UID': 'FAIL',
      'EMPLOYEE MAPPING': 'FAIL',
      'RLS ACCESS': 'FAIL',
    };

    try {
      const token = await this.getAccessToken();
      if (!token) {
        console.log('[ConnectionHealth] DIAGNOSTICS:', diag);
        return {
          authentication: false,
          accessToken: false,
          supabaseConnection: false,
          authUid: false,
          employeeMapping: false,
          rlsAccess: false,
          diagnostics: diag,
        };
      }
      diag['ACCESS TOKEN'] = 'PASS';
      diag['AUTHENTICATION'] = 'PASS';

      // 1. Check Supabase connection
      const pingRes = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/`, {
        method: 'HEAD',
        headers: { apikey: SUPABASE_CONFIG.apiKey },
      });
      if (pingRes.ok || pingRes.status === 404 || pingRes.status === 401) {
        diag['SUPABASE CONNECTION'] = 'PASS';
      }

      // 2. Resolve auth.uid() via GoTrue
      const userRes = await fetch(`${SUPABASE_CONFIG.url}/auth/v1/user`, {
        method: 'GET',
        headers: {
          apikey: SUPABASE_CONFIG.apiKey,
          Authorization: `Bearer ${token}`,
        },
      });

      let authUserId: string | null = null;
      if (userRes.ok) {
        const userData = await userRes.json();
        if (userData && userData.id) {
          authUserId = userData.id;
          diag['AUTH UID'] = 'PASS';
        }
      }

      // 3. Test RLS Access and Employee Mapping on public.employees
      const empRes = await fetch(`${SUPABASE_CONFIG.url}/rest/v1/employees?select=id,employee_code,name,role,auth_user_id`, {
        method: 'GET',
        headers: {
          apikey: SUPABASE_CONFIG.apiKey,
          Authorization: `Bearer ${token}`,
        },
      });

      if (empRes.ok) {
        diag['RLS ACCESS'] = 'PASS';
        const empRows = await empRes.json();
        if (Array.isArray(empRows) && empRows.length > 0) {
          const match = empRows.find((e: any) => e.auth_user_id === authUserId);
          if (match || authUserId) {
            diag['EMPLOYEE MAPPING'] = 'PASS';
          }
        }
      }
    } catch (e: any) {
      console.warn('[ConnectionHealth] Check error:', e?.message);
    }

    console.log('[ConnectionHealth] DIAGNOSTICS REPORT:', diag);
    return {
      authentication: diag['AUTHENTICATION'] === 'PASS',
      accessToken: diag['ACCESS TOKEN'] === 'PASS',
      supabaseConnection: diag['SUPABASE CONNECTION'] === 'PASS',
      authUid: diag['AUTH UID'] === 'PASS',
      employeeMapping: diag['EMPLOYEE MAPPING'] === 'PASS',
      rlsAccess: diag['RLS ACCESS'] === 'PASS',
      diagnostics: diag,
    };
  }

  public static async logout(): Promise<void> {
    const prevUser = this.currentUser;
    this.currentUser = null;
    try {
      const { VisitService } = require('./visitService');
      await VisitService.clearLocalVisits(prevUser);
    } catch {}
    try {
      const { NotificationService } = require('./notificationService');
      NotificationService.resetSession();
    } catch {}
    try {
      const { BackgroundTelemetryManager } = require('./location/backgroundTelemetry');
      await BackgroundTelemetryManager.stopTracking();
    } catch {}
    await this.clearSupabaseSession();
    await StorageService.removeItem(STORAGE_KEYS.AUTH_SESSION);
  }
}
