import { Doctor, UserProfile, VisitRecord } from '../types';
import { getBusinessDateStr } from './dateUtils';

export type TodayCompletionState = 'NOT_COMPLETED' | 'PENDING_SYNC' | 'COMPLETED_CONFIRMED';

export type DailyPlanStatusMap = Record<string, 'PENDING' | 'MISSED'>;

/**
 * Resolves an employee ID, employee code, or UserProfile to a canonical lowercase ID.
 * Avoids fuzzy name matching; normalizes `NLCL-0004` and `usr-NLCL-0004` to `usr-nlcl-0004`.
 */
export function resolveCanonicalEmployeeId(
  userOrId: Partial<Pick<UserProfile, 'id' | 'employeeCode'>> | string | null | undefined
): string {
  if (!userOrId) return '';
  if (typeof userOrId === 'string') {
    const trimmed = userOrId.trim().toLowerCase();
    if (!trimmed) return '';
    const nlclMatch = trimmed.match(/^(?:usr-)?(nlcl-\d+)$/);
    if (nlclMatch) return `usr-${nlclMatch[1]}`;
    return trimmed;
  }
  if (userOrId.employeeCode && userOrId.employeeCode.trim()) {
    const code = userOrId.employeeCode.trim().toLowerCase();
    return code.startsWith('usr-') ? code : `usr-${code}`;
  }
  return resolveCanonicalEmployeeId(userOrId.id);
}

/**
 * Returns a valid explicit completion timestamp (end_time / checkOutTimestamp) in ISO/ms.
 * Never treats visit_date, start_time/checkInTimestamp, or draft records as proof of completion.
 */
export function getExplicitCompletionTimestamp(visit: VisitRecord): string | null {
  if (!visit || visit.status !== 'COMPLETED') return null;
  const raw = visit.checkOutTimestamp;
  if (!raw || typeof raw !== 'string') return null;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return null;
  return raw;
}

export function isServerConfirmedCompletedVisit(visit: VisitRecord): boolean {
  return visit.syncStatus === 'SYNCED' && getExplicitCompletionTimestamp(visit) !== null;
}

export function isCompletedVisitOnBusinessDate(
  visit: VisitRecord,
  employeeId: string,
  businessDateStr: string,
  options: { requireSynced: boolean }
): boolean {
  const canonicalEmp = resolveCanonicalEmployeeId(employeeId);
  if (!canonicalEmp) return false;
  if (resolveCanonicalEmployeeId(visit.employeeId) !== canonicalEmp) return false;

  if (options.requireSynced && visit.syncStatus !== 'SYNCED') return false;
  if (!options.requireSynced && visit.syncStatus === 'SYNCED') return false;

  const completedAt = getExplicitCompletionTimestamp(visit);
  if (!completedAt) return false;

  return getBusinessDateStr(new Date(completedAt)) === businessDateStr;
}

/**
 * Deduplicates completed visits by serverId or id so retries never double-count.
 */
export function deduplicateCompletedVisits(visits: VisitRecord[]): VisitRecord[] {
  const seen = new Set<string>();
  const unique: VisitRecord[] = [];
  for (const v of visits) {
    if (getExplicitCompletionTimestamp(v) === null) continue;
    const key = (v.serverId || v.id || '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(v);
  }
  return unique;
}

export interface DoctorVisitComputation {
  todayVisitStatus: Doctor['todayVisitStatus'];
  todayCompletionState: TodayCompletionState;
  completedVisitsThisMonth: number;
  lastVisitDate?: string;
}

/**
 * Computes per-doctor, per-employee, Asia/Kolkata-date visit status and compliance metrics
 * purely from visit records + today's local daily plan overrides (never from stale DB flags).
 */
export function computeDoctorVisitStatus(
  doctor: Doctor,
  visits: VisitRecord[],
  currentEmployee: Pick<UserProfile, 'id' | 'employeeCode'> | string | null | undefined,
  now: Date = new Date(),
  dailyPlanMap: DailyPlanStatusMap = {}
): DoctorVisitComputation {
  const todayStr = getBusinessDateStr(now);
  const monthPrefix = todayStr.slice(0, 7);
  const canonicalEmpId = resolveCanonicalEmployeeId(currentEmployee);

  const doctorVisits = visits.filter((v) => v.doctorId === doctor.id);
  const uniqueCompletedDoctorVisits = deduplicateCompletedVisits(doctorVisits);

  // Scoped strictly to authenticated employee + specific doctor + current Asia/Kolkata business date
  const confirmedToday = canonicalEmpId
    ? uniqueCompletedDoctorVisits.some((v) =>
        isCompletedVisitOnBusinessDate(v, canonicalEmpId, todayStr, { requireSynced: true })
      )
    : false;

  const pendingSyncToday =
    !confirmedToday && canonicalEmpId
      ? uniqueCompletedDoctorVisits.some((v) =>
          isCompletedVisitOnBusinessDate(v, canonicalEmpId, todayStr, { requireSynced: false })
        )
      : false;

  let todayVisitStatus: Doctor['todayVisitStatus'];
  let todayCompletionState: TodayCompletionState;

  if (confirmedToday) {
    todayVisitStatus = 'COMPLETED';
    todayCompletionState = 'COMPLETED_CONFIRMED';
  } else if (pendingSyncToday) {
    todayVisitStatus = 'CHECKED_IN';
    todayCompletionState = 'PENDING_SYNC';
  } else {
    const planOverride = dailyPlanMap[doctor.id];
    todayVisitStatus = planOverride === 'MISSED' ? 'MISSED' : 'PENDING';
    todayCompletionState = 'NOT_COMPLETED';
  }

  // Recalculate monthly completed visits & last visit date from unique server-confirmed visits
  const confirmedVisits = uniqueCompletedDoctorVisits.filter((v) => v.syncStatus === 'SYNCED');
  let completedVisitsThisMonth = 0;
  let latestVisitDate: string | undefined;

  for (const v of confirmedVisits) {
    const completedAt = getExplicitCompletionTimestamp(v);
    if (!completedAt) continue;
    const visitBizDate = getBusinessDateStr(new Date(completedAt));
    if (visitBizDate.startsWith(monthPrefix)) {
      completedVisitsThisMonth += 1;
    }
    if (!latestVisitDate || visitBizDate > latestVisitDate) {
      latestVisitDate = visitBizDate;
    }
  }

  // Preserve historical lastVisitDate if no synced visits are present in local/fetched slice
  const resolvedLastVisitDate = latestVisitDate || doctor.lastVisitDate || undefined;

  // If no synced visits were loaded for this doctor, keep existing monthly count only if
  // lastVisitDate is in the current month; otherwise 0 (prevents stale prior-month carry-over).
  const resolvedMonthlyCount =
    confirmedVisits.length > 0
      ? completedVisitsThisMonth
      : doctor.lastVisitDate && doctor.lastVisitDate.startsWith(monthPrefix)
      ? doctor.completedVisitsThisMonth || 0
      : 0;

  return {
    todayVisitStatus,
    todayCompletionState,
    completedVisitsThisMonth: resolvedMonthlyCount,
    lastVisitDate: resolvedLastVisitDate,
  };
}

export function hydrateDoctorsWithVisits(
  doctors: Doctor[],
  visits: VisitRecord[],
  currentEmployee: Pick<UserProfile, 'id' | 'employeeCode'> | string | null | undefined,
  now: Date = new Date(),
  dailyPlanMap: DailyPlanStatusMap = {}
): Doctor[] {
  return doctors.map((doc) => {
    const computed = computeDoctorVisitStatus(doc, visits, currentEmployee, now, dailyPlanMap);
    return {
      ...doc,
      todayVisitStatus: computed.todayVisitStatus,
      todayCompletionState: computed.todayCompletionState,
      completedVisitsThisMonth: computed.completedVisitsThisMonth,
      lastVisitDate: computed.lastVisitDate,
    };
  });
}
