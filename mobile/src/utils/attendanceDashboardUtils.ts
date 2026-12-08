import { UserProfile } from '../types';
import { getBusinessDateStr, getBusinessTimeStr } from './dateUtils';
import { resolveCanonicalEmployeeId } from './visitStatusUtils';

export type EmployeeAttendanceStatus =
  | 'Present'
  | 'On Holiday'
  | 'Not Marked'
  | 'Absent'
  | 'On Leave';

export type ShiftProgressStatus = 'Active Shift' | 'Completed Shift' | 'Not Started';

export interface EmployeeAttendanceDashboardItem {
  employeeId: string;
  employeeCode: string;
  employeeName: string;
  role: string;
  territory: string;
  selectedDate: string;
  attendanceStatus: EmployeeAttendanceStatus;
  shiftStatus: ShiftProgressStatus;
  punchInTime: string;
  punchOutTime: string;
  shiftDurationText: string;
  routeName: string;
  gpsStatus: 'Verified' | 'GPS Exception' | 'Not Applicable';
  gpsAccuracyText: string;
  hasDuplicatePunchIn: boolean;
  duplicateCount: number;
  holidayName?: string;
  recordsForDate: any[];
  recentHistory: any[];
}

export interface AttendanceDashboardSummary {
  totalActiveEmployees: number;
  presentCount: number;
  absentCount: number;
  onLeaveCount: number;
  notMarkedCount: number;
  onHolidayCount: number;
  activeShiftsCount: number;
  completedShiftsCount: number;
  gpsExceptionsCount: number;
  duplicateExceptionsCount: number;
}

export interface AttendanceDashboardFilters {
  date?: string;
  searchQuery?: string;
  employeeId?: string; // 'ALL' or canonical
  territory?: string; // 'ALL' or substring
  status?: 'ALL' | 'PRESENT' | 'NOT_MARKED' | 'ON_HOLIDAY' | 'ACTIVE_SHIFT' | 'COMPLETED_SHIFT' | 'GPS_EXCEPTION' | 'DUPLICATE';
  gpsFilter?: 'ALL' | 'VERIFIED' | 'EXCEPTION';
}

function isSundayBusinessDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const d = new Date(`${dateStr}T12:00:00+05:30`);
  return d.getUTCDay() === 0;
}

function formatDuration(startIso?: string | null, endIso?: string | null): string {
  if (!startIso) return '—';
  const start = new Date(startIso).getTime();
  if (Number.isNaN(start)) return '—';
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  if (Number.isNaN(end) || end < start) return '—';
  const mins = Math.round((end - start) / 60000);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0 ? `${hrs}h ${rem}m` : `${rem}m`;
}

export function buildAttendanceDashboard(
  employees: Partial<UserProfile>[],
  attendanceRows: any[],
  holidays: any[] = [],
  filters: AttendanceDashboardFilters = {}
): {
  selectedDate: string;
  summary: AttendanceDashboardSummary;
  items: EmployeeAttendanceDashboardItem[];
  territories: string[];
} {
  const selectedDate = (filters.date && /^\d{4}-\d{2}-\d{2}$/.test(filters.date))
    ? filters.date
    : getBusinessDateStr();

  const holidayMatch = holidays.find((h) => String(h?.date || '').slice(0, 10) === selectedDate);
  const isSunday = isSundayBusinessDate(selectedDate);
  const holidayName = holidayMatch?.name || (isSunday ? 'Sunday (Weekly Off)' : undefined);

  const activeEmployees = employees.filter((e) => (e as any).isActive !== false && (e as any).is_active !== false);
  const territoriesSet = new Set<string>();

  // Group attendance rows by canonical employee ID
  const attByEmp = new Map<string, any[]>();
  for (const row of attendanceRows) {
    const empKey = resolveCanonicalEmployeeId(row?.employee_id || row?.employeeId);
    if (!empKey) continue;
    const arr = attByEmp.get(empKey) || [];
    arr.push(row);
    attByEmp.set(empKey, arr);
  }

  const allItems: EmployeeAttendanceDashboardItem[] = activeEmployees.map((emp) => {
    const canonicalEmpId = resolveCanonicalEmployeeId(emp);
    const empCode = emp.employeeCode || canonicalEmpId.replace(/^usr-/, '').toUpperCase();
    const territory = emp.territory || emp.headquarter || 'Unassigned';
    territoriesSet.add(territory);

    const empRecords = (attByEmp.get(canonicalEmpId) || []).sort((a, b) =>
      String(b.punch_in_timestamp || b.date || '').localeCompare(String(a.punch_in_timestamp || a.date || ''))
    );
    const recordsForDate = empRecords.filter(
      (r) => String(r.date || '').slice(0, 10) === selectedDate
    );

    if (recordsForDate.length === 0) {
      const attStatus: EmployeeAttendanceStatus = holidayName ? 'On Holiday' : 'Not Marked';
      return {
        employeeId: canonicalEmpId,
        employeeCode: empCode,
        employeeName: emp.name || empCode,
        role: String(emp.role || 'MEDICAL_REP'),
        territory,
        selectedDate,
        attendanceStatus: attStatus,
        shiftStatus: 'Not Started',
        punchInTime: '—',
        punchOutTime: '—',
        shiftDurationText: '—',
        routeName: '—',
        gpsStatus: 'Not Applicable',
        gpsAccuracyText: '—',
        hasDuplicatePunchIn: false,
        duplicateCount: 0,
        holidayName,
        recordsForDate: [],
        recentHistory: empRecords.slice(0, 15),
      };
    }

    // Use earliest punch-in / latest status for summary, while surfacing duplicates explicitly
    const primary = recordsForDate[0];
    const hasActive = recordsForDate.some((r) => r.status === 'PUNCHED_IN' && !r.punch_out_timestamp);
    const hasCompleted = recordsForDate.some((r) => Boolean(r.punch_out_timestamp) || r.status === 'PUNCHED_OUT');
    const shiftStatus: ShiftProgressStatus = hasActive
      ? 'Active Shift'
      : hasCompleted
      ? 'Completed Shift'
      : 'Active Shift';

    const hasMock = recordsForDate.some((r) => Boolean(r.is_mock_location));
    const accVal = primary.accuracy_meters;
    const poorAccuracy = typeof accVal === 'number' && accVal > 100;
    const gpsStatus: EmployeeAttendanceDashboardItem['gpsStatus'] =
      hasMock || poorAccuracy ? 'GPS Exception' : 'Verified';

    const punchInTime = primary.punch_in_timestamp
      ? getBusinessTimeStr(new Date(primary.punch_in_timestamp))
      : '—';
    const punchOutTime = primary.punch_out_timestamp
      ? getBusinessTimeStr(new Date(primary.punch_out_timestamp))
      : 'Not yet punched out';

    return {
      employeeId: canonicalEmpId,
      employeeCode: empCode,
      employeeName: emp.name || primary.employee_name || empCode,
      role: String(emp.role || 'MEDICAL_REP'),
      territory,
      selectedDate,
      attendanceStatus: 'Present',
      shiftStatus,
      punchInTime,
      punchOutTime,
      shiftDurationText: formatDuration(primary.punch_in_timestamp, primary.punch_out_timestamp),
      routeName: primary.route_name || 'Assigned Beat',
      gpsStatus,
      gpsAccuracyText: typeof accVal === 'number' ? `±${Math.round(accVal)}m` : '—',
      hasDuplicatePunchIn: recordsForDate.length > 1,
      duplicateCount: recordsForDate.length,
      holidayName,
      recordsForDate,
      recentHistory: empRecords.slice(0, 15),
    };
  });

  // Apply filters
  const searchNorm = (filters.searchQuery || '').trim().toLowerCase();
  const empFilter = filters.employeeId && filters.employeeId !== 'ALL'
    ? resolveCanonicalEmployeeId(filters.employeeId)
    : 'ALL';
  const territoryFilter = filters.territory && filters.territory !== 'ALL' ? filters.territory : 'ALL';
  const statusFilter = filters.status || 'ALL';
  const gpsFilter = filters.gpsFilter || 'ALL';

  const filteredItems = allItems.filter((item) => {
    if (empFilter !== 'ALL' && item.employeeId !== empFilter) return false;
    if (territoryFilter !== 'ALL' && item.territory !== territoryFilter) return false;
    if (searchNorm) {
      const match =
        item.employeeName.toLowerCase().includes(searchNorm) ||
        item.employeeCode.toLowerCase().includes(searchNorm) ||
        item.territory.toLowerCase().includes(searchNorm);
      if (!match) return false;
    }
    if (statusFilter === 'PRESENT' && item.attendanceStatus !== 'Present') return false;
    if (statusFilter === 'NOT_MARKED' && item.attendanceStatus !== 'Not Marked') return false;
    if (statusFilter === 'ON_HOLIDAY' && item.attendanceStatus !== 'On Holiday') return false;
    if (statusFilter === 'ACTIVE_SHIFT' && item.shiftStatus !== 'Active Shift') return false;
    if (statusFilter === 'COMPLETED_SHIFT' && item.shiftStatus !== 'Completed Shift') return false;
    if (statusFilter === 'GPS_EXCEPTION' && item.gpsStatus !== 'GPS Exception') return false;
    if (statusFilter === 'DUPLICATE' && !item.hasDuplicatePunchIn) return false;

    if (gpsFilter === 'VERIFIED' && item.gpsStatus !== 'Verified') return false;
    if (gpsFilter === 'EXCEPTION' && item.gpsStatus !== 'GPS Exception') return false;
    return true;
  });

  const summary: AttendanceDashboardSummary = {
    totalActiveEmployees: filteredItems.length,
    presentCount: filteredItems.filter((i) => i.attendanceStatus === 'Present').length,
    absentCount: filteredItems.filter((i) => i.attendanceStatus === 'Absent').length,
    onLeaveCount: filteredItems.filter((i) => i.attendanceStatus === 'On Leave').length,
    notMarkedCount: filteredItems.filter((i) => i.attendanceStatus === 'Not Marked').length,
    onHolidayCount: filteredItems.filter((i) => i.attendanceStatus === 'On Holiday').length,
    activeShiftsCount: filteredItems.filter((i) => i.shiftStatus === 'Active Shift').length,
    completedShiftsCount: filteredItems.filter((i) => i.shiftStatus === 'Completed Shift').length,
    gpsExceptionsCount: filteredItems.filter((i) => i.gpsStatus === 'GPS Exception').length,
    duplicateExceptionsCount: filteredItems.filter((i) => i.hasDuplicatePunchIn).length,
  };

  return {
    selectedDate,
    summary,
    items: filteredItems,
    territories: Array.from(territoriesSet).sort(),
  };
}
