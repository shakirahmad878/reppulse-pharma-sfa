import { Doctor, POBOrder, UserProfile } from '../types';
import { getBusinessDateStr, getBusinessTimeStr } from './dateUtils';
import { resolveCanonicalEmployeeId } from './visitStatusUtils';

export interface DistinctReportPayload {
  id: string;
  title: string;
  subtitle: string;
  kpis: { label: string; value: string }[];
  headers: string[];
  rows: string[][];
}

function deduplicateVisits(visits: any[]): any[] {
  const seen = new Set<string>();
  const out: any[] = [];
  for (const v of visits) {
    if (!v || !v.id || seen.has(v.id)) continue;
    seen.add(v.id);
    out.push(v);
  }
  return out;
}

export function buildTerritoryCoverageReport(
  title: string,
  doctors: Doctor[],
  visits: any[]
): DistinctReportPayload {
  const uniqueVisits = deduplicateVisits(visits).filter((v) => v.status === 'COMPLETED');
  const visitedDocIds = new Set<string>(uniqueVisits.map((v) => v.doctor_id || v.doctorId).filter(Boolean));
  const visitsPerDoc = new Map<string, number>();
  for (const v of uniqueVisits) {
    const dId = v.doctor_id || v.doctorId;
    if (dId) visitsPerDoc.set(dId, (visitsPerDoc.get(dId) || 0) + 1);
  }

  const byTerritory = new Map<
    string,
    { assigned: number; visited: number; targetCalls: number; completedCalls: number; reps: Set<string> }
  >();

  for (const d of doctors) {
    const terr = d.district || 'Unassigned';
    const entry = byTerritory.get(terr) || {
      assigned: 0,
      visited: 0,
      targetCalls: 0,
      completedCalls: 0,
      reps: new Set<string>(),
    };
    entry.assigned += 1;
    if (visitedDocIds.has(d.id)) entry.visited += 1;
    entry.targetCalls += d.monthlyVisitTarget || 4;
    entry.completedCalls += visitsPerDoc.get(d.id) || 0;
    if (d.assignedToEmployeeName) entry.reps.add(d.assignedToEmployeeName);
    byTerritory.set(terr, entry);
  }

  const rows: string[][] = Array.from(byTerritory.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([terr, st]) => {
      const notVisited = Math.max(0, st.assigned - st.visited);
      const covPct = st.assigned > 0 ? `${Math.round((st.visited / st.assigned) * 100)}%` : '0%';
      return [
        terr,
        `${st.assigned}`,
        `${st.visited} / ${notVisited}`,
        `${st.completedCalls} / ${st.targetCalls}`,
        covPct,
        Array.from(st.reps).join(', ') || '—',
      ];
    });

  const totalAssigned = doctors.length;
  const totalVisited = doctors.filter((d) => visitedDocIds.has(d.id)).length;
  const overallCov = totalAssigned > 0 ? `${Math.round((totalVisited / totalAssigned) * 100)}%` : '0%';

  return {
    id: 'COVERAGE_REPORT',
    title,
    subtitle: 'Territory-wise Doctor Assignment & Visit Coverage',
    kpis: [
      { label: 'Territories', value: `${byTerritory.size}` },
      { label: 'Visited / Assigned', value: `${totalVisited} / ${totalAssigned}` },
      { label: 'Coverage %', value: overallCov },
    ],
    headers: ['Territory', 'Assigned', 'Visited / Pending', 'Calls / Target', 'Coverage', 'Representatives'],
    rows: rows.length > 0 ? rows : [['No territories or assigned doctors found', '-', '-', '-', '-', '-']],
  };
}

export function buildFirmCoverageReport(
  title: string,
  firms: any[],
  visits: any[]
): DistinctReportPayload {
  const uniqueVisits = deduplicateVisits(visits);
  const firmVisits = uniqueVisits.filter(
    (v) => String(v.customer_type || '').toUpperCase() === 'CHEMIST' || Boolean(v.chemist_id || v.chemistId)
  );

  const callsByFirmId = new Map<string, { total: number; completed: number }>();
  for (const v of firmVisits) {
    const fId = v.chemist_id || v.chemistId || '';
    const fName = String(v.chemist_name || v.chemistName || '').toLowerCase();
    const key = fId || fName;
    if (!key) continue;
    const cur = callsByFirmId.get(key) || { total: 0, completed: 0 };
    cur.total += 1;
    if (v.status === 'COMPLETED') cur.completed += 1;
    callsByFirmId.set(key, cur);
  }

  const rows: string[][] = firms.map((f) => {
    const stats =
      callsByFirmId.get(f.id) ||
      callsByFirmId.get(String(f.name || '').toLowerCase()) ||
      { total: 0, completed: 0 };
    return [
      f.name || 'Firm',
      f.type || 'Retailer',
      f.district || '—',
      `${stats.total}`,
      `${stats.completed}`,
      stats.completed > 0 ? 'Covered ✅' : 'Outstanding ⏳',
    ];
  });

  const coveredCount = firms.filter((f) => {
    const st = callsByFirmId.get(f.id) || callsByFirmId.get(String(f.name || '').toLowerCase());
    return Boolean(st && st.completed > 0);
  }).length;

  return {
    id: 'FIRM_COVERAGE',
    title,
    subtitle: 'Registered Firms / Stockists & Chemist Call Coverage',
    kpis: [
      { label: 'Registered Firms', value: `${firms.length}` },
      { label: 'Firms Covered', value: `${coveredCount}` },
      { label: 'Chemist Visits', value: `${firmVisits.length}` },
    ],
    headers: ['Firm Name', 'Category', 'Territory', 'Total Visits', 'Completed', 'Status'],
    rows: rows.length > 0 ? rows : [['No registered firms in public.firms', '-', '-', '0', '0', 'Empty']],
  };
}

export function buildSalesReport(
  title: string,
  orders: POBOrder[],
  visits: any[]
): DistinctReportPayload {
  const uniqueVisits = deduplicateVisits(visits).filter((v) => v.status === 'COMPLETED');
  const visitPobTotal = uniqueVisits.reduce((acc, v) => acc + (Number(v.pob_amount) || 0), 0);
  const orderGrandTotal = orders.reduce((acc, o) => acc + (Number(o.grandTotal) || 0), 0);

  const rows: string[][] = orders.map((o) => [
    o.orderNumber || o.id,
    o.buyerName || 'Buyer',
    o.buyerType || 'CHEMIST',
    o.territory || '—',
    o.orderDate || '—',
    `₹${(Number(o.grandTotal) || 0).toLocaleString('en-IN')}`,
    o.syncStatus || 'SYNCED',
  ]);

  if (rows.length === 0) {
    rows.push([
      'No completed sales orders in public.orders',
      'Orders table currently has 0 rows',
      '—',
      '—',
      '—',
      `POB (Visits): ₹${visitPobTotal.toLocaleString('en-IN')}`,
      'No Sales',
    ]);
  }

  return {
    id: 'SECONDARY_PRIMARY',
    title,
    subtitle: 'Booked Orders (public.orders) & Field POB (Separated)',
    kpis: [
      { label: 'Orders Booked', value: `${orders.length}` },
      { label: 'Order Sales Value', value: `₹${orderGrandTotal.toLocaleString('en-IN')}` },
      { label: 'Field Visit POB', value: `₹${visitPobTotal.toLocaleString('en-IN')}` },
    ],
    headers: ['Order #', 'Buyer', 'Type', 'Territory', 'Date', 'Order Value', 'Sync'],
    rows,
  };
}

export function buildTeamSummaryReport(
  title: string,
  employees: UserProfile[],
  attendanceRows: any[],
  visits: any[],
  orders: POBOrder[],
  todayStr: string = getBusinessDateStr()
): DistinctReportPayload {
  const activeEmps = employees.filter((e) => (e as any).isActive !== false && (e as any).is_active !== false);
  const uniqueVisits = deduplicateVisits(visits).filter((v) => v.status === 'COMPLETED');

  const rows: string[][] = activeEmps.map((emp) => {
    const canon = resolveCanonicalEmployeeId(emp);
    const empAtt = attendanceRows.filter((a) => resolveCanonicalEmployeeId(a.employee_id) === canon);
    const workingDays = new Set(empAtt.map((a) => String(a.date || '').slice(0, 10)).filter(Boolean)).size;
    const presentToday = empAtt.some((a) => String(a.date || '').slice(0, 10) === todayStr);

    const empVisits = uniqueVisits.filter((v) => resolveCanonicalEmployeeId(v.employee_id) === canon);
    const docCalls = empVisits.filter((v) => String(v.customer_type || '').toUpperCase() !== 'CHEMIST').length;
    const chemCalls = empVisits.filter((v) => String(v.customer_type || '').toUpperCase() === 'CHEMIST').length;
    const visitPob = empVisits.reduce((acc, v) => acc + (Number(v.pob_amount) || 0), 0);
    const orderTotal = orders
      .filter((o) => resolveCanonicalEmployeeId(o.employeeId) === canon)
      .reduce((acc, o) => acc + (Number(o.grandTotal) || 0), 0);

    return [
      `${emp.name} (${emp.employeeCode})`,
      String(emp.role || 'MEDICAL_REP'),
      emp.territory || '—',
      presentToday ? 'Present' : 'Not Marked',
      `${workingDays} days`,
      `${empVisits.length} (${docCalls} Dr / ${chemCalls} Ch)`,
      `₹${(visitPob + orderTotal).toLocaleString('en-IN')}`,
    ];
  });

  const totalCalls = uniqueVisits.length;
  return {
    id: 'TEAM_SUMMARY',
    title,
    subtitle: 'Employee-wise Attendance, Calls & POB Performance',
    kpis: [
      { label: 'Active Team', value: `${activeEmps.length}` },
      { label: 'Completed Calls', value: `${totalCalls}` },
      { label: 'Orders Count', value: `${orders.length}` },
    ],
    headers: ['Employee', 'Role', 'Territory', 'Today', 'Work Days', 'Calls (Dr/Ch)', 'POB + Orders'],
    rows: rows.length > 0 ? rows : [['No active employees found', '-', '-', '-', '-', '-', '-']],
  };
}

export function buildProductTargetReport(
  title: string,
  products: any[],
  visits: any[]
): DistinctReportPayload {
  const uniqueVisits = deduplicateVisits(visits).filter((v) => v.status === 'COMPLETED');
  const mentionCounts = new Map<string, number>();

  for (const v of uniqueVisits) {
    const prods = Array.isArray(v.products_discussed) ? v.products_discussed : [];
    for (const p of prods) {
      const key = String(p || '').trim().toUpperCase();
      if (key) mentionCounts.set(key, (mentionCounts.get(key) || 0) + 1);
    }
  }

  const rows: string[][] = products.map((p) => {
    const brand = String(p.brand_name || p.name || '').trim();
    const mentions = mentionCounts.get(brand.toUpperCase()) || mentionCounts.get(String(p.name || '').trim().toUpperCase()) || 0;
    return [
      brand || p.id,
      p.category || p.division || '—',
      'Not configured (no product_targets table)',
      `${mentions} detailing calls`,
      '—',
    ];
  });

  return {
    id: 'PRODUCT_TARGET',
    title,
    subtitle: 'Product Catalog & Actual Detailing Activity (No Targets Table)',
    kpis: [
      { label: 'Active Products', value: `${products.length}` },
      { label: 'Completed Calls', value: `${uniqueVisits.length}` },
      { label: 'Target Model', value: 'Not Configured' },
    ],
    headers: ['Product', 'Category', 'Assigned Target', 'Detailing Activity', 'Achievement %'],
    rows: rows.length > 0 ? rows : [['No active products in public.products', '-', '-', '0', '—']],
  };
}

export function buildHospitalCallReport(title: string, visits: any[]): DistinctReportPayload {
  const hospitalVisits = deduplicateVisits(visits).filter(
    (v) => String(v.customer_type || '').toUpperCase() === 'HOSPITAL'
  );

  const rows: string[][] = hospitalVisits.map((v) => {
    const ts = v.end_time || v.timestamp;
    return [
      v.doctor_name || v.chemist_name || 'Hospital',
      v.employee_name || '—',
      v.visit_date || (ts ? getBusinessDateStr(new Date(ts)) : '—'),
      ts ? getBusinessTimeStr(new Date(ts)) : '—',
      v.visit_objective ? String(v.visit_objective).replace(/_/g, ' ') : '—',
      typeof v.duration_minutes === 'number' ? `${v.duration_minutes} min` : '—',
      `₹${Number(v.pob_amount) || 0}`,
      v.status || '—',
    ];
  });

  const totalPob = hospitalVisits.reduce((acc, v) => acc + (Number(v.pob_amount) || 0), 0);

  return {
    id: 'HOSPITAL_CALL',
    title,
    subtitle: 'Hospital Visits Only (customer_type = HOSPITAL)',
    kpis: [
      { label: 'Hospital Calls', value: `${hospitalVisits.length}` },
      { label: 'Total POB', value: `₹${totalPob.toLocaleString('en-IN')}` },
    ],
    headers: ['Hospital', 'Rep', 'Date', 'Time (IST)', 'Objective', 'Duration', 'POB', 'Status'],
    rows:
      rows.length > 0
        ? rows
        : [['No hospital visits recorded (0 HOSPITAL rows in public.visits)', '-', '-', '-', '-', '-', '₹0', 'Empty']],
  };
}

export function buildMissedCallReport(title: string, visits: any[]): DistinctReportPayload {
  const missedVisits = deduplicateVisits(visits).filter((v) => {
    const st = String(v.status || '').toUpperCase();
    return st === 'MISSED' || st === 'SKIPPED';
  });

  const rows: string[][] = missedVisits.map((v) => {
    const ts = v.end_time || v.timestamp;
    return [
      v.doctor_name || v.chemist_name || 'Customer',
      String(v.customer_type || 'DOCTOR').toUpperCase(),
      v.employee_name || '—',
      v.visit_date || (ts ? getBusinessDateStr(new Date(ts)) : '—'),
      v.notes || '—',
      v.status || 'MISSED',
    ];
  });

  return {
    id: 'MISSED_CALL_REPORT',
    title,
    subtitle: 'Explicitly Missed / Skipped Calls Only (Excludes Completed)',
    kpis: [
      { label: 'Missed / Skipped', value: `${missedVisits.length}` },
    ],
    headers: ['Customer', 'Type', 'Representative', 'Date', 'Reason / Notes', 'Status'],
    rows:
      rows.length > 0
        ? rows
        : [['No missed or skipped calls recorded in public.visits', '-', '-', '-', '-', '0 Missed']],
  };
}

export function buildDailyActivityReport(title: string, visits: any[]): DistinctReportPayload {
  const completedVisits = deduplicateVisits(visits).filter(
    (v) => String(v.status || '').toUpperCase() === 'COMPLETED'
  );

  const rows: string[][] = completedVisits.map((v) => {
    const ts = v.end_time || v.timestamp;
    return [
      v.doctor_name || v.chemist_name || 'Customer',
      String(v.customer_type || (v.chemist_id ? 'CHEMIST' : 'DOCTOR')).toUpperCase(),
      v.employee_name || '—',
      v.visit_date || (ts ? getBusinessDateStr(new Date(ts)) : '—'),
      ts ? getBusinessTimeStr(new Date(ts)) : '—',
      `₹${Number(v.pob_amount) || 0}`,
      v.status || 'COMPLETED',
    ];
  });

  const docCalls = completedVisits.filter((v) => String(v.customer_type || '').toUpperCase() !== 'CHEMIST').length;
  const chemCalls = completedVisits.filter((v) => String(v.customer_type || '').toUpperCase() === 'CHEMIST').length;
  const totalPob = completedVisits.reduce((acc, v) => acc + (Number(v.pob_amount) || 0), 0);

  return {
    id: 'ACTIVITY_REPORT',
    title,
    subtitle: 'Completed Field Calls (Asia/Kolkata, Includes dcr_id = NULL)',
    kpis: [
      { label: 'Completed Calls', value: `${completedVisits.length}` },
      { label: 'Doctor / Chemist', value: `${docCalls} / ${chemCalls}` },
      { label: 'Total POB', value: `₹${totalPob.toLocaleString('en-IN')}` },
    ],
    headers: ['Customer Name', 'Type', 'Representative', 'Date', 'Time (IST)', 'POB', 'Status'],
    rows: rows.length > 0 ? rows : [['No completed field calls logged yet', '-', '-', '-', '-', '₹0', 'Empty']],
  };
}
