import { getBusinessDateStr, getBusinessTimeStr } from './dateUtils';
import { resolveCanonicalEmployeeId } from './visitStatusUtils';

export interface MonthlyDcrVisitItem {
  id: string;
  date: string;
  employeeId: string;
  employeeName: string;
  customerName: string;
  customerType: string;
  startTime: string;
  endTime: string;
  visitTime: string;
  durationMinutes: number | null;
  visitObjectiveRaw: string;
  visitObjective: string;
  productsDiscussed: string[];
  notes: string;
  pobAmount: number;
  status: string;
}

export interface MonthlyDcrDateGroup {
  date: string;
  visits: MonthlyDcrVisitItem[];
}

export interface MonthlyDcrEmployeeGroup {
  employeeId: string;
  employeeName: string;
  totalCalls: number;
  completedCalls: number;
  totalPobAmount: number;
  dateGroups: MonthlyDcrDateGroup[];
}

export interface MonthlyDcrFilters {
  employeeId?: string; // canonical ID or 'ALL'
  customerType?: 'ALL' | 'DOCTOR' | 'CHEMIST';
  searchQuery?: string;
  fromDate?: string; // YYYY-MM-DD
  toDate?: string; // YYYY-MM-DD
  status?: string; // 'ALL' or VisitStatus
  objective?: string; // 'ALL' or VisitObjective
}

export function getMonthDateBounds(year: number, monthIndex0: number): {
  startDate: string;
  endDate: string;
  monthKey: string;
} {
  const mm = String(monthIndex0 + 1).padStart(2, '0');
  const lastDay = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
  const dd = String(lastDay).padStart(2, '0');
  return {
    startDate: `${year}-${mm}-01`,
    endDate: `${year}-${mm}-${dd}`,
    monthKey: `${year}-${mm}`,
  };
}

/**
 * Resolves a visit row's Asia/Kolkata YYYY-MM-DD business date.
 * Prefers explicit timestamp/end_time in Asia/Kolkata when present, falling back to visit_date.
 */
export function resolveVisitBusinessDate(v: any): string {
  const ts = v?.end_time || v?.timestamp || v?.checkOutTimestamp || v?.checkInTimestamp;
  if (ts && typeof ts === 'string') {
    const parsed = new Date(ts);
    if (!Number.isNaN(parsed.getTime())) {
      return getBusinessDateStr(parsed);
    }
  }
  const vd = v?.visit_date || v?.date || '';
  if (typeof vd === 'string' && /^\d{4}-\d{2}-\d{2}/.test(vd)) {
    return vd.slice(0, 10);
  }
  return '';
}

function formatIstTime(rawTs: any): string {
  if (!rawTs || typeof rawTs !== 'string') return '—';
  const d = new Date(rawTs);
  if (Number.isNaN(d.getTime())) return '—';
  return getBusinessTimeStr(d);
}

export function computeMonthlyDcrSummary(
  allVisits: any[],
  targetEmployee: { id?: string; employeeCode?: string } | string | null | undefined,
  year: number,
  monthIndex0: number,
  filters: MonthlyDcrFilters = {}
) {
  const { monthKey } = getMonthDateBounds(year, monthIndex0);
  const rawEmpTarget = filters.employeeId ?? targetEmployee;
  const isAllEmployees = typeof rawEmpTarget === 'string' && rawEmpTarget.trim().toUpperCase() === 'ALL';
  const canonicalTarget = isAllEmployees ? 'ALL' : resolveCanonicalEmployeeId(rawEmpTarget);

  const customerTypeFilter = filters.customerType || 'ALL';
  const searchNorm = (filters.searchQuery || '').trim().toLowerCase();
  const fromDate = (filters.fromDate || '').trim();
  const toDate = (filters.toDate || '').trim();
  const statusFilter = (filters.status || 'ALL').trim().toUpperCase();
  const objectiveFilter = (filters.objective || 'ALL').trim().toUpperCase();

  const seen = new Set<string>();
  const availableObjectivesSet = new Set<string>();
  const matchingVisits: any[] = [];

  for (const v of allVisits) {
    if (!v || !v.id) continue;
    if (seen.has(v.id)) continue;

    // 1. Employee isolation (exact canonical ID unless manager selected ALL)
    const visitEmpId = resolveCanonicalEmployeeId(v.employee_id || v.employeeId);
    if (!isAllEmployees && canonicalTarget) {
      if (visitEmpId !== canonicalTarget) continue;
    }

    // 2. Month boundary in Asia/Kolkata
    const bizDate = resolveVisitBusinessDate(v);
    if (!bizDate || !bizDate.startsWith(monthKey)) continue;

    // Track available objectives for this employee & month before objective/status/search filters
    if (v.visit_objective) {
      availableObjectivesSet.add(String(v.visit_objective).trim().toUpperCase());
    }

    // 3. Date range filter (From / To)
    if (fromDate && /^\d{4}-\d{2}-\d{2}$/.test(fromDate) && bizDate < fromDate) continue;
    if (toDate && /^\d{4}-\d{2}-\d{2}$/.test(toDate) && bizDate > toDate) continue;

    // 4. Customer type filter
    const rawType = String(v.customer_type || (v.chemist_id ? 'CHEMIST' : 'DOCTOR')).toUpperCase();
    const normalizedType = rawType === 'STOCKIST' ? 'CHEMIST' : rawType;
    if (customerTypeFilter === 'DOCTOR' && normalizedType !== 'DOCTOR') continue;
    if (customerTypeFilter === 'CHEMIST' && normalizedType !== 'CHEMIST') continue;

    // 5. Customer name search
    const customerName = String(v.doctor_name || v.chemist_name || '');
    if (searchNorm && !customerName.toLowerCase().includes(searchNorm)) continue;

    // 6. Visit status filter
    const visitStatus = String(v.status || 'COMPLETED').toUpperCase();
    if (statusFilter !== 'ALL' && visitStatus !== statusFilter) continue;

    // 7. Visit objective filter
    const visitObjRaw = v.visit_objective ? String(v.visit_objective).trim().toUpperCase() : '';
    if (objectiveFilter !== 'ALL' && visitObjRaw !== objectiveFilter) continue;

    seen.add(v.id);
    matchingVisits.push({ ...v, _bizDate: bizDate, _visitEmpId: visitEmpId });
  }

  // Metrics computed strictly from the currently filtered dataset
  const completedVisits = matchingVisits.filter((v) => String(v.status || '').toUpperCase() === 'COMPLETED');

  let doctorCallsCount = 0;
  let chemistCallsCount = 0;
  let hospitalCallsCount = 0;
  let doctorPobAmount = 0;
  let chemistPobAmount = 0;

  for (const v of completedVisits) {
    const type = String(v.customer_type || (v.chemist_id ? 'CHEMIST' : 'DOCTOR')).toUpperCase();
    const pob = Number(v.pob_amount) || 0;
    if (type === 'CHEMIST' || type === 'STOCKIST') {
      chemistCallsCount += 1;
      chemistPobAmount += pob;
    } else if (type === 'HOSPITAL') {
      hospitalCallsCount += 1;
    } else {
      doctorCallsCount += 1;
      doctorPobAmount += pob;
    }
  }

  // Build normalized visit cards
  const normalizedItems: MonthlyDcrVisitItem[] = matchingVisits.map((v) => {
    const startTs = v.start_time || v.timestamp || v.checkInTimestamp;
    const endTs = v.end_time || v.checkOutTimestamp;
    const startTime = formatIstTime(startTs);
    const endTime = formatIstTime(endTs);
    const visitTime =
      startTime !== '—' && endTime !== '—'
        ? `${startTime} – ${endTime}`
        : endTime !== '—'
        ? endTime
        : startTime;

    const products = Array.isArray(v.products_discussed)
      ? v.products_discussed.filter(Boolean)
      : [];

    return {
      id: v.id,
      date: v._bizDate as string,
      employeeId: v._visitEmpId || String(v.employee_id || ''),
      employeeName: v.employee_name || v._visitEmpId || 'Representative',
      customerName: v.doctor_name || v.chemist_name || '—',
      customerType: String(v.customer_type || (v.chemist_id ? 'CHEMIST' : 'DOCTOR')).toUpperCase(),
      startTime,
      endTime,
      visitTime,
      durationMinutes: typeof v.duration_minutes === 'number' ? v.duration_minutes : null,
      visitObjectiveRaw: v.visit_objective ? String(v.visit_objective).trim().toUpperCase() : '',
      visitObjective: v.visit_objective ? String(v.visit_objective).replace(/_/g, ' ') : '—',
      productsDiscussed: products,
      notes: v.notes || v.feedback || '—',
      pobAmount: Number(v.pob_amount) || 0,
      status: String(v.status || '—').toUpperCase(),
    };
  });

  // Sort items newest first within each date
  normalizedItems.sort((a, b) => b.date.localeCompare(a.date));

  const groupByDate = (items: MonthlyDcrVisitItem[]): MonthlyDcrDateGroup[] => {
    const dMap = new Map<string, MonthlyDcrVisitItem[]>();
    for (const item of items) {
      const arr = dMap.get(item.date) || [];
      arr.push(item);
      dMap.set(item.date, arr);
    }
    return Array.from(dMap.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([date, visits]) => ({ date, visits }));
  };

  const groupedByDate = groupByDate(normalizedItems);

  // Employee-grouped structure (used when viewing ALL employees)
  const empMap = new Map<string, { name: string; items: MonthlyDcrVisitItem[] }>();
  for (const item of normalizedItems) {
    const key = item.employeeId || item.employeeName;
    const existing = empMap.get(key) || { name: item.employeeName, items: [] };
    existing.items.push(item);
    empMap.set(key, existing);
  }
  const groupedByEmployee: MonthlyDcrEmployeeGroup[] = Array.from(empMap.entries())
    .sort((a, b) => a[1].name.localeCompare(b[1].name))
    .map(([employeeId, entry]) => ({
      employeeId,
      employeeName: entry.name,
      totalCalls: entry.items.length,
      completedCalls: entry.items.filter((i) => i.status === 'COMPLETED').length,
      totalPobAmount: entry.items
        .filter((i) => i.status === 'COMPLETED')
        .reduce((acc, i) => acc + i.pobAmount, 0),
      dateGroups: groupByDate(entry.items),
    }));

  return {
    monthKey,
    totalCalls: matchingVisits.length,
    completedCalls: completedVisits.length,
    matchingVisits,
    completedVisits,
    doctorCallsCount,
    chemistCallsCount,
    hospitalCallsCount,
    doctorPobAmount,
    chemistPobAmount,
    totalPobAmount: doctorPobAmount + chemistPobAmount,
    groupedByDate,
    groupedByEmployee,
    availableObjectives: Array.from(availableObjectivesSet).sort(),
  };
}
