const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function isValidIsoDateStr(val?: string | null): boolean {
  if (!val || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function formatReadableDate(isoDate?: string | null): string {
  if (!isValidIsoDateStr(isoDate)) return 'Select Date';
  const [y, m, d] = isoDate!.split('-').map(Number);
  return `${String(d).padStart(2, '0')} ${MONTH_SHORT[m - 1]} ${y}`;
}

export function getCalendarDaysGrid(year: number, monthIndex0: number): {
  isoDate: string;
  day: number;
}[] {
  const daysInMonth = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
  const mm = String(monthIndex0 + 1).padStart(2, '0');
  const result: { isoDate: string; day: number }[] = [];
  for (let d = 1; d <= daysInMonth; d++) {
    result.push({
      isoDate: `${year}-${mm}-${String(d).padStart(2, '0')}`,
      day: d,
    });
  }
  return result;
}

export type LeaveCategoryCode = 'CL' | 'SL' | 'EL';

export function mapLeaveCategoryCode(leaveTypeLabel?: string | null): LeaveCategoryCode {
  const upper = String(leaveTypeLabel || '').toUpperCase();
  if (upper.includes('SL') || upper.includes('SICK')) return 'SL';
  if (upper.includes('EL') || upper.includes('EARN')) return 'EL';
  return 'CL';
}

export function calculateLeaveDays(startDate?: string | null, endDate?: string | null): number {
  if (!isValidIsoDateStr(startDate) || !isValidIsoDateStr(endDate)) return 0;
  const [sy, sm, sd] = startDate!.split('-').map(Number);
  const [ey, em, ed] = endDate!.split('-').map(Number);
  const startMs = Date.UTC(sy, sm - 1, sd);
  const endMs = Date.UTC(ey, em - 1, ed);
  if (endMs < startMs) return 0;
  return Math.floor((endMs - startMs) / 86_400_000) + 1;
}

export function hasOverlappingActiveLeave(
  existingApps: { start_date?: string; end_date?: string; status?: string }[],
  startDate: string,
  endDate: string
): boolean {
  if (!isValidIsoDateStr(startDate) || !isValidIsoDateStr(endDate) || endDate < startDate) return false;
  return existingApps.some((app) => {
    const st = String(app?.status || '').toUpperCase();
    if (st !== 'PENDING' && st !== 'APPROVED') return false;
    const s = String(app.start_date || '').slice(0, 10);
    const e = String(app.end_date || '').slice(0, 10);
    if (!s || !e) return false;
    return !(endDate < s || startDate > e);
  });
}

export interface LeaveValidationResult {
  valid: boolean;
  startDateError?: string;
  endDateError?: string;
  reasonError?: string;
  trimmedReason: string;
  totalDays: number;
}

export function validateLeaveApplication(input: {
  startDate?: string | null;
  endDate?: string | null;
  reason?: string | null;
}): LeaveValidationResult {
  const start = (input.startDate || '').trim();
  const end = (input.endDate || '').trim();
  const trimmedReason = (input.reason || '').trim();

  let startDateError: string | undefined;
  let endDateError: string | undefined;
  let reasonError: string | undefined;

  if (!start || !isValidIsoDateStr(start)) {
    startDateError = 'Please select a valid Start Date.';
  }
  if (!end || !isValidIsoDateStr(end)) {
    endDateError = 'Please select a valid End Date.';
  }
  if (!startDateError && !endDateError && end < start) {
    endDateError = 'End Date cannot be earlier than Start Date.';
  }
  if (!trimmedReason) {
    reasonError = 'Please enter a valid reason for leave (cannot be empty).';
  }

  const totalDays = !startDateError && !endDateError ? calculateLeaveDays(start, end) : 0;

  return {
    valid: !startDateError && !endDateError && !reasonError,
    startDateError,
    endDateError,
    reasonError,
    trimmedReason,
    totalDays,
  };
}
