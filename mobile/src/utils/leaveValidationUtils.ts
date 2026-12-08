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

export interface LeaveValidationResult {
  valid: boolean;
  startDateError?: string;
  endDateError?: string;
  reasonError?: string;
  trimmedReason: string;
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

  return {
    valid: !startDateError && !endDateError && !reasonError,
    startDateError,
    endDateError,
    reasonError,
    trimmedReason,
  };
}
