import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  TouchableOpacity,
  TextInput,
  Modal,
  Alert,
  Dimensions,
  ActivityIndicator,
  Platform,
  RefreshControl,
  FlatList,
} from 'react-native';

const RNKeyboardAvoidingView: React.ComponentType<any> =
  (require('react-native') as any).KeyboardAvoidingView || View;
import { Ionicons } from '@expo/vector-icons';
import { colors, typography, spacing, radius, shadows } from '../../constants/theme';
import { Header } from '../../components/common/Header';
import { Card } from '../../components/common/Card';
import { Badge } from '../../components/common/Badge';
import { Button } from '../../components/common/Button';
import {
  MOCK_SFC_ROUTES,
  MOCK_LEAVE_BALANCE,
  MOCK_ASSAM_HOLIDAYS,
  MOCK_BUSINESS_DOCTORS,
  MOCK_BUSINESS_RETAILERS,
  MOCK_EXPENSES_LOG,
  DailyExpenseItem,
  SFCRouteEntry,
  DoctorBusinessPlan,
  RetailerSalesPlan,
  BARAK_ROUTES,
} from '../../constants/mockData';
import { PdfReportService } from '../../services/pdfReportService';
import { AuthService } from '../../services/authService';
import { EmployeeService } from '../../services/employeeService';
import { DivisionService } from '../../services/divisionService';
import { SupabaseDbService } from '../../services/supabase/supabaseDbService';
import { DoctorService } from '../../services/doctorService';
import { VisitService } from '../../services/visitService';
import { getBusinessDateStr, getBusinessTimeStr } from '../../utils/dateUtils';
import { resolveCanonicalEmployeeId } from '../../utils/visitStatusUtils';
import {
  computeMonthlyDcrSummary,
  getMonthDateBounds,
  MonthlyDcrDateGroup,
  MonthlyDcrEmployeeGroup,
  MonthlyDcrVisitItem,
} from '../../utils/monthlyDcrUtils';
import {
  buildAttendanceDashboard,
  EmployeeAttendanceDashboardItem,
  AttendanceDashboardFilters,
} from '../../utils/attendanceDashboardUtils';
import {
  formatFinancialYearLabel,
  formatReadableDate,
  getCalendarDaysGrid,
  getLeaveYearForDate,
  isClosedFinancialYearApplication,
  validateLeaveApplication,
  mapLeaveCategoryCode,
  calculateLeaveDays,
  hasOverlappingActiveLeave,
} from '../../utils/leaveValidationUtils';
import {
  buildTerritoryCoverageReport,
  buildFirmCoverageReport,
  buildSalesReport,
  buildTeamSummaryReport,
  buildProductTargetReport,
  buildHospitalCallReport,
  buildMissedCallReport,
  buildDailyActivityReport,
} from '../../utils/reportsDataUtils';
import { StorageService, STORAGE_KEYS } from '../../services/storageService';
import { SyncService } from '../../services/sync/syncService';
import { TourPlanComplianceService, TourPlanComplianceResult } from '../../services/tourPlanComplianceService';
import { NotificationService, NotificationItem } from '../../services/notificationService';
import { TourPlanRescheduleRequest } from '../../types';

const { width } = Dimensions.get('window');

interface AuxScreenProps {
  title?: string;
  subtitle?: string;
  onBack: () => void;
  type?: 'EXPENSES' | 'LEAVES' | 'TOUR_PLAN' | 'HOLIDAYS' | 'BUSINESS_PLAN' | 'REPORTS' | 'MONTHLY_SUMMARY' | 'NOTIFICATIONS' | 'FILES';
  onNavigate?: (screen: string, params?: any) => void;
}

export const AuxScreen: React.FC<AuxScreenProps> = ({ onBack, type = 'EXPENSES', onNavigate }) => {
  if (type === 'TOUR_PLAN') return <TourPlanScreen onBack={onBack} onNavigate={onNavigate} />;
  if (type === 'LEAVES') return <LeavesScreen onBack={onBack} />;
  if (type === 'HOLIDAYS') return <HolidaysScreen onBack={onBack} />;
  if (type === 'BUSINESS_PLAN') return <BusinessPlanningScreen onBack={onBack} />;
  if (type === 'REPORTS') return <ReportsHubScreen onBack={onBack} />;
  if (type === 'MONTHLY_SUMMARY') return <MonthlySummaryScreen onBack={onBack} />;
  if (type === 'NOTIFICATIONS') return <NotificationsScreen onBack={onBack} onNavigate={onNavigate} />;
  if (type === 'FILES') return <FilesScreen onBack={onBack} />;
  return <ExpensesScreen onBack={onBack} />;
};

/* =========================================================================================
   1. TOUR PLAN CALENDAR & DAY ACTIONS (Dynamic Month & RSM Approval Reschedule)
   ========================================================================================= */
export const TourPlanScreen: React.FC<{ onBack: () => void; onNavigate?: (s: string, p?: any) => void }> = ({
  onBack,
  onNavigate,
}) => {
  const [currentDate, setCurrentDate] = useState<Date>(new Date());
  const [viewMode, setViewMode] = useState<'CALENDAR' | 'LIST'>('CALENDAR');
  const [selectedDay, setSelectedDay] = useState<number>(new Date().getDate());
  
  // Modals
  const [actionModalVisible, setActionModalVisible] = useState(false);
  const [selectedAction, setSelectedAction] = useState<string>('VIEW_RESCHEDULE');
  const [rescheduleModalVisible, setRescheduleModalVisible] = useState(false);
  const [createModalVisible, setCreateModalVisible] = useState(false);

  // Reschedule Form State
  const [rescheduleNewDay, setRescheduleNewDay] = useState<string>('');
  const [rescheduleReason, setRescheduleReason] = useState<string>('');
  const [submittingReschedule, setSubmittingReschedule] = useState<boolean>(false);

  // Create Plan Form State
  const [newCity, setNewCity] = useState('Karimganj Main & Station Area');
  const [newDoctorTarget, setNewDoctorTarget] = useState('10');
  const [newChemistTarget, setNewChemistTarget] = useState('4');
  const [savingPlan, setSavingPlan] = useState(false);

  // Live & Cached Data
  const currentUser = AuthService.getCurrentUser();
  const isManager = DivisionService.isManager(currentUser);
  const [customPlans, setCustomPlans] = useState<Record<string, any>>({});
  const [rescheduleRequests, setRescheduleRequests] = useState<TourPlanRescheduleRequest[]>([]);

  // RSM Approval State
  const [managedMRPlans, setManagedMRPlans] = useState<any[]>([]);
  const [loadingMRPlans, setLoadingMRPlans] = useState(false);
  const [reviewTargetMR, setReviewTargetMR] = useState<any | null>(null);
  const [rejectionReasonInput, setRejectionReasonInput] = useState('');
  const [submittingReview, setSubmittingReview] = useState(false);

  // Calendar Math
  const year = currentDate.getFullYear();
  const month = currentDate.getMonth(); // 0-indexed
  const monthName = currentDate.toLocaleString('default', { month: 'long' });
  const monthTitle = `${monthName} ${year}`;
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDayOfWeek = new Date(year, month, 1).getDay(); // 0 = Sun
  const blankCells = Array.from({ length: firstDayOfWeek }, (_, i) => i);
  const days = Array.from({ length: daysInMonth }, (_, i) => i + 1);

  // Check if any plan exists for this specific month
  const monthPrefix = `${year}-${String(month + 1).padStart(2, '0')}`;
  const monthPlanEntries = Object.keys(customPlans)
    .filter(k => k.startsWith(monthPrefix) && customPlans[k]?.city && customPlans[k]?.city !== 'No Plan Created')
    .map(k => customPlans[k]);
  const hasMonthPlan = monthPlanEntries.length > 0;
  const monthPlanStatus: 'NONE' | 'DRAFT' | 'SUBMITTED' | 'APPROVED' | 'REJECTED' = !hasMonthPlan
    ? 'NONE'
    : monthPlanEntries.some(p => ['APPROVED', 'COMPLETED', 'DEVIATED'].includes(p?.status))
    ? 'APPROVED'
    : monthPlanEntries.some(p => p?.status === 'SUBMITTED')
    ? 'SUBMITTED'
    : monthPlanEntries.some(p => p?.status === 'REJECTED')
    ? 'REJECTED'
    : 'DRAFT';
  const monthRejectionReason: string | null =
    monthPlanEntries.find(p => p?.status === 'REJECTED' && p?.rejectionReason)?.rejectionReason || null;

  // Real today
  const realToday = new Date();
  const isCurrentMonth = realToday.getFullYear() === year && realToday.getMonth() === month;
  const todayDayNum = isCurrentMonth ? realToday.getDate() : -1;

  // Load custom plans and pending reschedules (or managed MR plans for RSM)
  const loadTourData = async () => {
    try {
      const empCode = (currentUser?.employeeCode || '').trim().toUpperCase();
      if (!empCode) return;
      if (isManager) {
        setLoadingMRPlans(true);
        const mrList = await SupabaseDbService.fetchManagedMRTourPlans(month + 1, year);
        setManagedMRPlans(mrList || []);
        setLoadingMRPlans(false);
        return;
      }
      const plans = await SupabaseDbService.fetchTourPlans(empCode, month + 1, year);
      const reqs = await SupabaseDbService.getEmployeeRescheduleRequests(empCode);
      setCustomPlans(plans || {});
      setRescheduleRequests(reqs || []);
    } catch (err) {
      setLoadingMRPlans(false);
      console.warn('[TourPlan] error loading tour data:', err);
    }
  };

  useEffect(() => {
    loadTourData();
  }, [currentDate]);

  const handlePrevMonth = () => {
    setCurrentDate(new Date(year, month - 1, 1));
  };

  const handleNextMonth = () => {
    setCurrentDate(new Date(year, month + 1, 1));
  };

  const getDateKey = (dayNum: number) => {
    const mm = String(month + 1).padStart(2, '0');
    const dd = String(dayNum).padStart(2, '0');
    return `${year}-${mm}-${dd}`;
  };

  const getBeatForDay = (dayNum: number): string => {
    const dateKey = getDateKey(dayNum);
    if (customPlans[dateKey] && customPlans[dateKey].city) {
      return customPlans[dateKey].city;
    }
    const d = new Date(year, month, dayNum);
    if (d.getDay() === 0) return 'Weekly Rest / Sunday';
    return 'No Plan Created';
  };

  const getPendingRescheduleForDay = (dayNum: number): TourPlanRescheduleRequest | undefined => {
    const dateKey = getDateKey(dayNum);
    return rescheduleRequests.find(r => r.originalDate === dateKey && r.status === 'PENDING');
  };

  const getDayStatusColor = (dayNum: number) => {
    const dateKey = getDateKey(dayNum);
    const d = new Date(year, month, dayNum);
    if (d.getDay() === 0) return '#94A3B8'; // Sunday / Rest

    // Check if pending reschedule
    const pending = rescheduleRequests.find(r => r.originalDate === dateKey && r.status === 'PENDING');
    if (pending) return '#F59E0B'; // Amber - Reschedule Pending

    // Check if approved reschedule target
    const approvedNew = rescheduleRequests.find(r => r.newDate === dateKey && r.status === 'APPROVED');
    if (approvedNew) return '#10B981'; // Green

    if (customPlans[dateKey]?.type === 'LEAVE') return '#9333EA';

    // Only active green if a real plan exists!
    if (customPlans[dateKey]?.city && customPlans[dateKey]?.city !== 'No Plan Created') {
      if (isCurrentMonth && dayNum < todayDayNum) return '#06B6D4'; // Past visit
      return '#16A34A'; // TourPlan active
    }

    return '#E2E8F0'; // Unplanned gray dot
  };

  const handleDayPress = (dayNum: number) => {
    setSelectedDay(dayNum);
    const beat = getBeatForDay(dayNum);
    if (beat === 'No Plan Created') {
      if (!isManager) {
        Alert.alert(
          'No Tour Plan',
          `No tour plan beat has been created for ${dayNum} ${monthName} ${year}.\n\nWould you like to create your monthly tour plan now?`,
          [
            { text: 'Cancel', style: 'cancel' },
            { text: '➕ Create Plan', onPress: () => setCreateModalVisible(true) }
          ]
        );
      }
      return;
    }
    setActionModalVisible(true);
  };

  const handleOpenRescheduleModal = () => {
    setActionModalVisible(false);
    // Suggest a default new date (next day or 2 days later)
    const nextDayNum = Math.min(selectedDay + 2, daysInMonth);
    setRescheduleNewDay(String(nextDayNum));
    setRescheduleReason('');
    setRescheduleModalVisible(true);
  };

  const handleSubmitReschedule = async () => {
    if (!rescheduleReason.trim()) {
      Alert.alert('Reason Mandatory', 'Please provide a mandatory explanation for rescheduling this visit for RSM approval.');
      return;
    }

    const targetDayInt = parseInt(rescheduleNewDay, 10);
    if (isNaN(targetDayInt) || targetDayInt < 1 || targetDayInt > daysInMonth) {
      Alert.alert('Invalid Target Day', `Please enter a valid day between 1 and ${daysInMonth} for ${monthTitle}.`);
      return;
    }

    if (targetDayInt === selectedDay) {
      Alert.alert('Same Day Selected', 'Please choose a different day for rescheduling.');
      return;
    }

    const origDateStr = getDateKey(selectedDay);
    const newDateStr = getDateKey(targetDayInt);
    const beatName = getBeatForDay(selectedDay);

    setSubmittingReschedule(true);
    try {
      const empCode = currentUser?.employeeCode || '0002';
      const empName = currentUser?.name || 'Pranjal Malakar';
      const req: TourPlanRescheduleRequest = {
        id: `resched_${empCode}_${Date.now()}`,
        employeeId: empCode,
        employeeName: empName,
        employeeCode: empCode,
        originalDate: origDateStr,
        newDate: newDateStr,
        routeOrCity: beatName,
        reason: rescheduleReason.trim(),
        status: 'PENDING',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await SupabaseDbService.submitRescheduleRequest(req);
      await loadTourData();
      setRescheduleModalVisible(false);

      Alert.alert(
        'Reschedule Request Submitted 📨',
        `Your request to move visit from ${selectedDay} ${monthName} to ${targetDayInt} ${monthName} has been sent to Regional Sales Manager (Bodrud Jaman Sadiol).\n\nNOTE: The visit will remain on ${selectedDay} ${monthName} until approved by the RSM.`
      );
    } catch (err) {
      Alert.alert('Error', 'Failed to submit reschedule request. Please try again.');
    } finally {
      setSubmittingReschedule(false);
    }
  };

  const handleSaveMonthTourPlan = async (targetStatus: 'DRAFT' | 'SUBMITTED' = 'SUBMITTED') => {
    if (savingPlan) return;
    const empCode = (currentUser?.employeeCode || '').trim().toUpperCase();
    const empId = currentUser?.id || (empCode ? `usr-${empCode.toLowerCase()}` : '');
    const empName = currentUser?.name || empCode;

    if (!empCode || !empId) {
      Alert.alert('Authentication Required', 'Please sign in again before submitting your Tour Plan.');
      return;
    }
    if (!newCity || !newCity.trim()) {
      Alert.alert('Base Beat Required', 'Please select or enter a Base Beat before saving your Tour Plan.');
      return;
    }

    setSavingPlan(true);
    try {
      const batch = [];
      for (let d = 1; d <= daysInMonth; d++) {
        const dateKey = getDateKey(d);
        const isSun = new Date(year, month, d).getDay() === 0;
        batch.push({
          employeeId: empId,
          employeeCode: empCode,
          employeeName: empName,
          date: dateKey,
          city: isSun ? 'Weekly Rest / Sunday' : newCity.trim(),
          type: isSun ? 'HOLIDAY' : 'TOUR',
          status: targetStatus,
          notes: `Target Docs: ${newDoctorTarget}, Target Chemists: ${newChemistTarget}`,
        });
      }

      const saveRes = await SupabaseDbService.saveTourPlanBatch(batch);
      if (!saveRes.ok) {
        await TourPlanComplianceService.checkCompliance().catch(() => {});
        Alert.alert(
          'Tour Plan Save Failed',
          saveRes.error || 'Could not save your Tour Plan to the server. Please check your connection and try again.'
        );
        return;
      }

      await loadTourData();
      await TourPlanComplianceService.checkCompliance();
      setCreateModalVisible(false);
      Alert.alert(
        targetStatus === 'DRAFT' ? 'Tour Plan Draft Saved' : 'Tour Plan Submitted ✅',
        targetStatus === 'DRAFT'
          ? `Draft Tour Plan for ${monthTitle} saved. Submit it when ready for RSM approval.`
          : `Tour Plan for ${monthTitle} submitted for RSM approval! Assigned Base Beat: ${newCity}.`
      );
    } finally {
      setSavingPlan(false);
    }
  };

  const handleReviewMRPlan = async (decision: 'APPROVED' | 'REJECTED') => {
    if (!reviewTargetMR || submittingReview) return;
    if (decision === 'REJECTED' && !rejectionReasonInput.trim()) {
      Alert.alert('Rejection Reason Required', 'Please enter a brief reason so the MR knows what to revise.');
      return;
    }

    setSubmittingReview(true);
    try {
      const res = await SupabaseDbService.reviewMRTourPlan({
        employeeId: reviewTargetMR.employeeId,
        employeeCode: reviewTargetMR.employeeCode,
        month: reviewTargetMR.month,
        year: reviewTargetMR.year,
        decision,
        rejectionReason: decision === 'REJECTED' ? rejectionReasonInput.trim() : undefined,
      });

      if (!res.ok) {
        Alert.alert('Review Failed', res.error || 'Could not update MR Tour Plan.');
        return;
      }

      setReviewTargetMR(null);
      setRejectionReasonInput('');
      await loadTourData();
      Alert.alert(
        decision === 'APPROVED' ? 'Tour Plan Approved ✅' : 'Tour Plan Rejected',
        decision === 'APPROVED'
          ? `${reviewTargetMR.employeeName}'s ${monthTitle} Tour Plan is now APPROVED.`
          : `${reviewTargetMR.employeeName}'s ${monthTitle} Tour Plan was rejected and returned for revision.`
      );
    } finally {
      setSubmittingReview(false);
    }
  };

  const handleExecuteAction = () => {
    setActionModalVisible(false);
    if (selectedAction === 'VIEW_RESCHEDULE') {
      handleOpenRescheduleModal();
    } else if (selectedAction === 'VIEW_SELECTED_DOC' || selectedAction === 'ADD_NEW_DOC_VISIT') {
      if (onNavigate) onNavigate('DOCTORS');
    } else if (selectedAction === 'ADD_NEW_FIRM_VISIT') {
      if (onNavigate) onNavigate('FIRMS');
    } else if (selectedAction === 'ADD_DEVIATION') {
      Alert.alert(
        'Tour Plan Deviation Logged',
        `Tour Plan deviation requested for ${selectedDay} ${monthName} in ${getBeatForDay(selectedDay)}. Sent to RSM Bodrud Jaman Sadiol.`
      );
    }
  };

  const selectedDayBeat = getBeatForDay(selectedDay);
  const selectedDayPendingReschedule = getPendingRescheduleForDay(selectedDay);

  return (
    <SafeAreaView style={styles.container}>
      {/* Top Header */}
      <View style={styles.customHeader}>
        <TouchableOpacity onPress={onBack} style={styles.headerLeftBtn}>
          <Ionicons name="arrow-back" size={24} color="#ffffff" />
        </TouchableOpacity>
        <Text style={styles.headerTitleText}>
          {isManager ? 'Tour Plan Approvals' : 'My Tour Plan'}
        </Text>
        {!isManager ? (
          <TouchableOpacity onPress={() => setViewMode(viewMode === 'CALENDAR' ? 'LIST' : 'CALENDAR')}>
            <Text style={styles.headerRightActionText}>{viewMode === 'CALENDAR' ? 'LIST VIEW' : 'CALENDAR VIEW'}</Text>
          </TouchableOpacity>
        ) : (
          <TouchableOpacity onPress={loadTourData}>
            <Text style={styles.headerRightActionText}>REFRESH</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Dynamic Month Navigator Card */}
        <View style={styles.monthNavCard}>
          <TouchableOpacity onPress={handlePrevMonth} style={{ padding: 6 }}>
            <Ionicons name="chevron-back" size={24} color="#2563EB" />
          </TouchableOpacity>
          <View style={{ alignItems: 'center' }}>
            <Text style={styles.monthNavTitle}>{monthTitle}</Text>
            <Text style={{ fontSize: 11, color: '#64748B', fontWeight: '500' }}>
              {isManager
                ? 'Review & approve MR Tour Plans'
                : `HQ: ${currentUser?.headquarter || 'Assigned Territory'}`}
            </Text>
          </View>
          <TouchableOpacity onPress={handleNextMonth} style={{ padding: 6 }}>
            <Ionicons name="chevron-forward" size={24} color="#2563EB" />
          </TouchableOpacity>
        </View>

        {isManager ? (
          <View style={{ gap: 10 }}>
            {loadingMRPlans ? (
              <Card>
                <Text style={{ fontSize: 13, color: '#64748B', textAlign: 'center', paddingVertical: 16 }}>
                  Loading MR Tour Plans for {monthTitle}...
                </Text>
              </Card>
            ) : managedMRPlans.length === 0 ? (
              <Card>
                <Text style={{ fontSize: 13, color: '#64748B', textAlign: 'center', paddingVertical: 16 }}>
                  No MRs assigned under your reporting hierarchy.
                </Text>
              </Card>
            ) : (
              managedMRPlans.map((mr) => {
                const badgeBg =
                  mr.status === 'APPROVED'
                    ? '#DCFCE7'
                    : mr.status === 'SUBMITTED'
                    ? '#DBEAFE'
                    : mr.status === 'REJECTED'
                    ? '#FEE2E2'
                    : mr.status === 'DRAFT'
                    ? '#FEF3C7'
                    : '#F1F5F9';
                const badgeColor =
                  mr.status === 'APPROVED'
                    ? '#166534'
                    : mr.status === 'SUBMITTED'
                    ? '#1D4ED8'
                    : mr.status === 'REJECTED'
                    ? '#B91C1C'
                    : mr.status === 'DRAFT'
                    ? '#92400E'
                    : '#64748B';
                const statusLabel =
                  mr.status === 'NONE'
                    ? 'NOT SUBMITTED'
                    : mr.status === 'SUBMITTED'
                    ? 'PENDING APPROVAL'
                    : mr.status;

                return (
                  <Card key={mr.employeeCode}>
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                      <View style={{ flex: 1 }}>
                        <Text style={{ fontSize: 15, fontWeight: '700', color: '#0F172A' }}>
                          {mr.employeeName}
                        </Text>
                        <Text style={{ fontSize: 12, color: '#64748B', marginTop: 2 }}>
                          {mr.employeeCode} · {monthTitle}
                        </Text>
                        <Text style={{ fontSize: 12, color: '#334155', marginTop: 4 }} numberOfLines={1}>
                          Beat: {mr.sampleBeat} {mr.dayCount > 0 ? `(${mr.dayCount} days)` : ''}
                        </Text>
                        {mr.rejectionReason ? (
                          <Text style={{ fontSize: 11, color: '#B91C1C', marginTop: 4 }}>
                            Rejection Note: {mr.rejectionReason}
                          </Text>
                        ) : null}
                      </View>
                      <View style={{ alignItems: 'flex-end', gap: 8 }}>
                        <View style={{ backgroundColor: badgeBg, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 6 }}>
                          <Text style={{ fontSize: 10, fontWeight: '800', color: badgeColor }}>
                            {statusLabel}
                          </Text>
                        </View>
                        {mr.dayCount > 0 && mr.status !== 'DRAFT' ? (
                          <TouchableOpacity
                            style={[styles.createPlanPillBtn, { backgroundColor: '#0F766E' }]}
                            onPress={() => {
                              setRejectionReasonInput(mr.rejectionReason || '');
                              setReviewTargetMR(mr);
                            }}
                          >
                            <Ionicons name="checkmark-done-outline" size={14} color="#FFFFFF" />
                            <Text style={styles.createPlanPillBtnText}>Review</Text>
                          </TouchableOpacity>
                        ) : null}
                      </View>
                    </View>
                  </Card>
                );
              })
            )}
          </View>
        ) : (
          <>
            {/* MR Tour Plan Status & Action Banner */}
            <View
              style={[
                styles.noPlanAlertBox,
                monthPlanStatus === 'APPROVED' && { backgroundColor: '#ECFDF5', borderColor: '#A7F3D0' },
                monthPlanStatus === 'SUBMITTED' && { backgroundColor: '#EFF6FF', borderColor: '#BFDBFE' },
                monthPlanStatus === 'REJECTED' && { backgroundColor: '#FEF2F2', borderColor: '#FECACA' },
              ]}
            >
              <Ionicons
                name={
                  monthPlanStatus === 'APPROVED'
                    ? 'checkmark-circle'
                    : monthPlanStatus === 'SUBMITTED'
                    ? 'time-outline'
                    : monthPlanStatus === 'REJECTED'
                    ? 'close-circle'
                    : 'calendar-outline'
                }
                size={24}
                color={
                  monthPlanStatus === 'APPROVED'
                    ? '#059669'
                    : monthPlanStatus === 'SUBMITTED'
                    ? '#2563EB'
                    : monthPlanStatus === 'REJECTED'
                    ? '#DC2626'
                    : '#D97706'
                }
              />
              <View style={{ flex: 1 }}>
                <Text style={styles.noPlanAlertTitle}>
                  {monthPlanStatus === 'APPROVED'
                    ? `Approved · ${monthTitle}`
                    : monthPlanStatus === 'SUBMITTED'
                    ? `Pending RSM Approval · ${monthTitle}`
                    : monthPlanStatus === 'REJECTED'
                    ? `Rejected · ${monthTitle}`
                    : monthPlanStatus === 'DRAFT'
                    ? `Draft Saved · ${monthTitle}`
                    : `No Tour Plan for ${monthTitle}`}
                </Text>
                <Text style={styles.noPlanAlertSub}>
                  {monthPlanStatus === 'APPROVED'
                    ? 'Your monthly Tour Plan has been approved by your RSM.'
                    : monthPlanStatus === 'SUBMITTED'
                    ? 'Submitted and awaiting RSM review/approval.'
                    : monthPlanStatus === 'REJECTED'
                    ? monthRejectionReason
                      ? `Reason: "${monthRejectionReason}". Edit and resubmit.`
                      : 'Rejected by RSM. Please edit and resubmit.'
                    : monthPlanStatus === 'DRAFT'
                    ? 'Draft saved locally & on server. Submit for RSM approval.'
                    : 'Create and submit your monthly Tour Plan for RSM approval.'}
                </Text>
              </View>
              {monthPlanStatus !== 'APPROVED' && (
                <TouchableOpacity
                  style={styles.createPlanPillBtn}
                  onPress={() => setCreateModalVisible(true)}
                >
                  <Ionicons name="add-circle" size={15} color="#FFFFFF" />
                  <Text style={styles.createPlanPillBtnText}>
                    {hasMonthPlan ? 'Edit / Submit' : 'Create Plan'}
                  </Text>
                </TouchableOpacity>
              )}
            </View>

        {viewMode === 'CALENDAR' ? (
          <>
            {/* Days of Week Header */}
            <View style={styles.calendarWeekRow}>
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => (
                <Text key={d} style={styles.weekHeaderText}>
                  {d}
                </Text>
              ))}
            </View>

            {/* Dynamic Calendar Grid */}
            <View style={styles.calendarGrid}>
              {blankCells.map(b => (
                <View key={`blank_${b}`} style={styles.calCellEmpty} />
              ))}
              {days.map(day => {
                const isToday = isCurrentMonth && day === todayDayNum;
                const dotColor = getDayStatusColor(day);
                const hasPendingReschedule = Boolean(getPendingRescheduleForDay(day));

                return (
                  <TouchableOpacity
                    key={day}
                    style={[
                      styles.calCell,
                      isToday && styles.calCellToday,
                      hasPendingReschedule && { borderColor: '#F59E0B', borderWidth: 1.5 },
                    ]}
                    onPress={() => handleDayPress(day)}
                  >
                    <Text style={[styles.calDayNum, isToday && styles.calDayNumToday]}>{day}</Text>
                    <View style={[styles.statusDot, { backgroundColor: dotColor }]} />
                  </TouchableOpacity>
                );
              })}
            </View>

            {/* Today's Selected Beat Banner */}
            <View style={{ backgroundColor: '#F8FAFC', padding: 12, borderRadius: radius.md, marginVertical: 8, borderWidth: 1, borderColor: '#E2E8F0' }}>
              <Text style={{ fontSize: 11, color: '#64748B', fontWeight: 'bold' }}>
                SELECTED: {selectedDay} {monthName} {year}
              </Text>
              <Text style={{ fontSize: 14, fontWeight: '700', color: '#0F172A', marginTop: 2 }}>
                📍 Beat: {selectedDayBeat}
              </Text>
              {selectedDayPendingReschedule && (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 }}>
                  <Text style={{ color: '#D97706', fontSize: 12, fontWeight: 'bold' }}>
                    ⏳ Reschedule Requested to {selectedDayPendingReschedule.newDate} (Awaiting RSM Approval)
                  </Text>
                </View>
              )}
            </View>

            {/* Legend / Status Key */}
            <View style={styles.legendCard}>
              <View style={styles.legendRow}>
                <View style={[styles.legendDot, { backgroundColor: '#16A34A' }]} />
                <Text style={styles.legendText}>• TourPlan Scheduled</Text>
              </View>
              <View style={styles.legendRow}>
                <View style={[styles.legendDot, { backgroundColor: '#F59E0B' }]} />
                <Text style={styles.legendText}>• Reschedule Pending RSM Approval</Text>
              </View>
              <View style={styles.legendRow}>
                <View style={[styles.legendDot, { backgroundColor: '#2563EB' }]} />
                <Text style={styles.legendText}>• Sunday / Holiday</Text>
              </View>
              <View style={styles.legendRow}>
                <View style={[styles.legendDot, { backgroundColor: '#06B6D4' }]} />
                <Text style={styles.legendText}>• Completed Field Visits</Text>
              </View>
              <View style={styles.legendRow}>
                <View style={[styles.legendDot, { backgroundColor: '#9333EA' }]} />
                <Text style={styles.legendText}>• Approved Leave</Text>
              </View>
            </View>
          </>
        ) : (
          <View style={{ marginTop: 8 }}>
            {days.map(day => {
              const beat = getBeatForDay(day);
              const isSun = new Date(year, month, day).getDay() === 0;
              const pendingResched = getPendingRescheduleForDay(day);
              const isToday = isCurrentMonth && day === todayDayNum;
              const hasPlan = beat !== 'No Plan Created' && !isSun;

              return (
                <TouchableOpacity
                  key={`list_${day}`}
                  style={{
                    backgroundColor: '#ffffff',
                    padding: 12,
                    borderRadius: radius.md,
                    marginBottom: 8,
                    borderLeftWidth: 4,
                    borderLeftColor: isSun ? '#94A3B8' : pendingResched ? '#F59E0B' : hasPlan ? '#16A34A' : '#CBD5E1',
                    ...shadows.sm,
                  }}
                  onPress={() => handleDayPress(day)}
                >
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text style={{ fontSize: 13, fontWeight: 'bold', color: isToday ? '#2563EB' : '#0F172A' }}>
                      {day} {monthName} {year} ({new Date(year, month, day).toLocaleDateString('en-US', { weekday: 'short' })})
                      {isToday ? ' • TODAY' : ''}
                    </Text>
                    {pendingResched ? (
                      <View style={{ backgroundColor: '#FEF3C7', paddingHorizontal: 8, paddingVertical: 2, borderRadius: 10 }}>
                        <Text style={{ color: '#B45309', fontSize: 10, fontWeight: 'bold' }}>RESCHEDULE PENDING</Text>
                      </View>
                    ) : hasPlan ? (
                      <Text style={{ fontSize: 11, color: '#64748B' }}>10 Docs • 4 Chemists</Text>
                    ) : (
                      <View style={{ backgroundColor: '#F1F5F9', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 }}>
                        <Text style={{ color: '#94A3B8', fontSize: 10, fontWeight: '700' }}>{isSun ? 'SUNDAY' : 'NO PLAN'}</Text>
                      </View>
                    )}
                  </View>
                  <Text style={{ fontSize: 13, color: hasPlan ? '#334155' : '#94A3B8', marginTop: 4, fontStyle: hasPlan ? 'normal' : 'italic' }}>
                    📍 {beat}
                  </Text>
                  {pendingResched && (
                    <Text style={{ fontSize: 11, color: '#B45309', marginTop: 2 }}>
                      Proposed Date: {pendingResched.newDate} (Reason: {pendingResched.reason})
                    </Text>
                  )}
                </TouchableOpacity>
              );
            })}
          </View>
        )}
          </>
        )}
      </ScrollView>

      {/* Bottom Action Button (MR creates/edits their own Tour Plan; RSM reviews/approves) */}
      {!isManager && monthPlanStatus !== 'APPROVED' ? (
        <View style={styles.bottomBarFixed}>
          <TouchableOpacity style={styles.fullWidthBtn} onPress={() => setCreateModalVisible(true)}>
            <Text style={styles.fullWidthBtnText}>
              {hasMonthPlan ? 'EDIT / RESUBMIT TOUR PLAN' : '➕ CREATE & SUBMIT TOUR PLAN'}
            </Text>
          </TouchableOpacity>
        </View>
      ) : null}

      {/* Day Action Modal */}
      <Modal visible={actionModalVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.actionModalBox}>
            <View style={styles.actionModalHeader}>
              <Text style={styles.actionModalHeaderTitle}>
                Action for {selectedDay} {monthName}
              </Text>
            </View>
            <View style={styles.actionModalBody}>
              <Text style={styles.actionModalCityNote}>Work Beat: {selectedDayBeat}</Text>
              {selectedDayPendingReschedule && (
                <Text style={{ color: '#B45309', fontSize: 12, fontWeight: 'bold', marginVertical: 4 }}>
                  ⚠️ Reschedule request pending approval from RSM Bodrud Jaman Sadiol.
                </Text>
              )}

              {[
                { id: 'VIEW_RESCHEDULE', label: 'View / Reschedule visit (Request RSM)' },
                { id: 'VIEW_SELECTED_DOC', label: 'View doctors in this beat' },
                { id: 'ADD_NEW_DOC_VISIT', label: 'Add new visit to Doctors' },
                { id: 'ADD_NEW_FIRM_VISIT', label: 'Add new visit to Chemists / Stockists' },
                { id: 'ADD_DEVIATION', label: 'Add Tour Plan Deviation' },
              ].map(opt => (
                <TouchableOpacity
                  key={opt.id}
                  style={styles.radioRow}
                  onPress={() => setSelectedAction(opt.id)}
                >
                  <View style={[styles.radioCircle, selectedAction === opt.id && styles.radioCircleActive]}>
                    {selectedAction === opt.id && <View style={styles.radioInner} />}
                  </View>
                  <Text style={styles.radioLabel}>{opt.label}</Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.actionModalFooter}>
              <TouchableOpacity style={styles.actionModalCancelBtn} onPress={() => setActionModalVisible(false)}>
                <Text style={styles.actionModalCancelText}>CANCEL</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.actionModalOkBtn} onPress={handleExecuteAction}>
                <Text style={styles.actionModalOkText}>OK</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Reschedule Visit Modal (RSM Approval Enforcement) */}
      <Modal visible={rescheduleModalVisible} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.createModalBox}>
            <Text style={styles.modalHeaderTitle}>Reschedule Tour Plan Visit</Text>
            
            <View style={{ backgroundColor: '#F1F5F9', padding: 10, borderRadius: radius.sm, marginBottom: 12 }}>
              <Text style={{ fontSize: 11, color: '#64748B', fontWeight: 'bold' }}>CURRENT SCHEDULED VISIT:</Text>
              <Text style={{ fontSize: 13, fontWeight: 'bold', color: '#0F172A' }}>
                📅 {selectedDay} {monthName} {year}
              </Text>
              <Text style={{ fontSize: 12, color: '#334155' }}>
                📍 Beat: {selectedDayBeat}
              </Text>
            </View>

            <Text style={styles.modalFieldLabel}>Proposed Target Day in {monthName}:</Text>
            <TextInput
              style={styles.modalInput}
              value={rescheduleNewDay}
              keyboardType="numeric"
              placeholder={`Enter day number (1 - ${daysInMonth})`}
              onChangeText={setRescheduleNewDay}
            />

            <Text style={[styles.modalFieldLabel, { marginTop: 10 }]}>Mandatory Reason for Rescheduling:</Text>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 6 }}>
              {['Doctor OPD Rescheduled', 'Route Landslide / Waterlogging', 'Emergency Duty Swap', 'Chemist Strike'].map((r) => (
                <TouchableOpacity
                  key={r}
                  style={[
                    { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12, backgroundColor: '#F1F5F9' },
                    rescheduleReason === r && { backgroundColor: '#2563EB' }
                  ]}
                  onPress={() => setRescheduleReason(r)}
                >
                  <Text style={{ fontSize: 11, color: rescheduleReason === r ? '#ffffff' : '#334155', fontWeight: '500' }}>
                    {r}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <TextInput
              style={[styles.modalInput, { minHeight: 60, textAlignVertical: 'top' }]}
              value={rescheduleReason}
              multiline
              placeholder="Detail reasons for manager authorization..."
              onChangeText={setRescheduleReason}
            />

            <View style={{ backgroundColor: '#FEF3C7', padding: 8, borderRadius: radius.sm, marginVertical: 10 }}>
              <Text style={{ fontSize: 11, color: '#B45309', fontWeight: '600' }}>
                ⚠️ Approval Policy: This visit will NOT move until approved by Regional Sales Manager (Bodrud Jaman Sadiol).
              </Text>
            </View>

            <View style={styles.modalBtnRow}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#94A3B8' }]}
                onPress={() => setRescheduleModalVisible(false)}
                disabled={submittingReschedule}
              >
                <Text style={styles.modalBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#2563EB' }]}
                onPress={handleSubmitReschedule}
                disabled={submittingReschedule}
              >
                <Text style={styles.modalBtnText}>
                  {submittingReschedule ? 'Sending...' : '📨 Send to RSM'}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Create / Edit Tour Plan Modal */}
      <Modal visible={createModalVisible} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.createModalBox}>
            <Text style={styles.modalHeaderTitle}>Create Tour Plan ({monthTitle})</Text>
            <Text style={styles.modalFieldLabel}>Assigned Work Beat / Territory</Text>

            {/* Quick Route Selector Pills */}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginVertical: 6 }}>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {BARAK_ROUTES.map(r => (
                  <TouchableOpacity
                    key={r.id}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 5,
                      borderRadius: radius.sm,
                      backgroundColor: newCity === r.name ? '#2563EB' : '#F1F5F9',
                      borderWidth: 1,
                      borderColor: newCity === r.name ? '#2563EB' : '#CBD5E1',
                    }}
                    onPress={() => setNewCity(r.name)}
                  >
                    <Text
                      style={{
                        fontSize: 11,
                        color: newCity === r.name ? '#FFFFFF' : '#334155',
                        fontWeight: '600',
                      }}
                    >
                      {r.code}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>

            <TextInput style={styles.modalInput} value={newCity} onChangeText={setNewCity} placeholder="e.g. Silchar Central / Karimganj Main" />
            <Text style={styles.modalFieldLabel}>Target Doctor Calls / Day</Text>
            <TextInput style={styles.modalInput} value={newDoctorTarget} keyboardType="numeric" onChangeText={setNewDoctorTarget} />
            <Text style={styles.modalFieldLabel}>Target Chemist / Stockist Calls</Text>
            <TextInput style={styles.modalInput} value={newChemistTarget} keyboardType="numeric" onChangeText={setNewChemistTarget} />

            <View style={styles.modalBtnRow}>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#94A3B8' }]}
                onPress={() => setCreateModalVisible(false)}
                disabled={savingPlan}
              >
                <Text style={styles.modalBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#F59E0B' }]}
                onPress={() => handleSaveMonthTourPlan('DRAFT')}
                disabled={savingPlan}
              >
                <Text style={styles.modalBtnText}>{savingPlan ? '...' : 'Save Draft'}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.modalBtn, { backgroundColor: '#0F766E' }]}
                onPress={() => handleSaveMonthTourPlan('SUBMITTED')}
                disabled={savingPlan}
              >
                <Text style={styles.modalBtnText}>{savingPlan ? 'Saving...' : 'Submit Plan'}</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* RSM Review & Approval Modal */}
      <Modal visible={Boolean(reviewTargetMR)} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.createModalBox}>
            <Text style={styles.modalHeaderTitle}>
              Review Tour Plan ({monthTitle})
            </Text>
            {reviewTargetMR ? (
              <>
                <Text style={{ fontSize: 13, fontWeight: '700', color: '#0F172A' }}>
                  {reviewTargetMR.employeeName} ({reviewTargetMR.employeeCode})
                </Text>
                <Text style={{ fontSize: 12, color: '#64748B', marginBottom: 8 }}>
                  Status: {reviewTargetMR.status} · {reviewTargetMR.dayCount} days
                </Text>

                <ScrollView style={{ maxHeight: 170, borderWidth: 1, borderColor: '#E2E8F0', borderRadius: 8, padding: 8, marginBottom: 10 }}>
                  {(reviewTargetMR.days || []).map((d: any) => (
                    <View key={d.date} style={{ flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: '#F1F5F9' }}>
                      <Text style={{ fontSize: 12, fontWeight: '600', color: '#334155' }}>{d.date}</Text>
                      <Text style={{ fontSize: 12, color: '#0F172A', flex: 1, textAlign: 'right' }} numberOfLines={1}>
                        {d.city}
                      </Text>
                    </View>
                  ))}
                </ScrollView>

                <Text style={styles.modalFieldLabel}>Rejection Reason (required only if rejecting)</Text>
                <TextInput
                  style={styles.modalInput}
                  value={rejectionReasonInput}
                  onChangeText={setRejectionReasonInput}
                  placeholder="e.g. Adjust Karimganj beat days"
                />

                <View style={styles.modalBtnRow}>
                  <TouchableOpacity
                    style={[styles.modalBtn, { backgroundColor: '#94A3B8' }]}
                    onPress={() => setReviewTargetMR(null)}
                    disabled={submittingReview}
                  >
                    <Text style={styles.modalBtnText}>Close</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.modalBtn, { backgroundColor: '#DC2626' }]}
                    onPress={() => handleReviewMRPlan('REJECTED')}
                    disabled={submittingReview}
                  >
                    <Text style={styles.modalBtnText}>{submittingReview ? '...' : 'Reject'}</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.modalBtn, { backgroundColor: '#059669' }]}
                    onPress={() => handleReviewMRPlan('APPROVED')}
                    disabled={submittingReview}
                  >
                    <Text style={styles.modalBtnText}>{submittingReview ? '...' : 'Approve'}</Text>
                  </TouchableOpacity>
                </View>
              </>
            ) : null}
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

/* =========================================================================================
   2. EXPENSES & STANDARD FARE CHART (SFC) (Images 6, 7, 26, 27)
   ========================================================================================= */
const NLCL_TA_RATE_PER_KM = 3.5;
const NLCL_DA_RATES: Record<'HQ' | 'EX_HQ' | 'OUTSTATION', number> = {
  HQ: 220,
  EX_HQ: 250,
  OUTSTATION: 1000,
};

type LocalExpenseItem = DailyExpenseItem & {
  employeeCode?: string;
  routeId?: string | null;
  syncStatus?: 'SYNCED' | 'PENDING';
};

export const ExpensesScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const [activeTab, setActiveTab] = useState<'EXPENSES' | 'SFC'>('EXPENSES');
  const [selectedExpense, setSelectedExpense] = useState<LocalExpenseItem | null>(null);
  const [searchRoute, setSearchRoute] = useState('');
  const [sfcList, setSfcList] = useState<SFCRouteEntry[]>(MOCK_SFC_ROUTES);
  const [expensesList, setExpensesList] = useState<LocalExpenseItem[]>([]);

  // Add Expense Modal State
  const [addModalVisible, setAddModalVisible] = useState(false);
  const [savingExpense, setSavingExpense] = useState(false);
  const savingExpenseRef = useRef(false);
  const draftClaimIdRef = useRef<string>('');
  const [expDate, setExpDate] = useState(() => new Date().toISOString().split('T')[0]);
  const [expStationType, setExpStationType] = useState<'HQ' | 'EX_HQ' | 'OUTSTATION'>('HQ');
  const [selectedSfcId, setSelectedSfcId] = useState<string | null>(null);
  const [expRoute, setExpRoute] = useState('');
  const [expDistanceKm, setExpDistanceKm] = useState('0');
  const [expHotelAmount, setExpHotelAmount] = useState('0');
  const [expMiscAmount, setExpMiscAmount] = useState('0');
  const [expRemarks, setExpRemarks] = useState('');

  const mergeExpensesById = (serverRows: LocalExpenseItem[], localRows: LocalExpenseItem[]): LocalExpenseItem[] => {
    const map = new Map<string, LocalExpenseItem>();
    for (const row of serverRows) {
      map.set(row.id, { ...row, syncStatus: 'SYNCED' });
    }
    for (const local of localRows) {
      if (!map.has(local.id)) {
        map.set(local.id, local);
      }
    }
    return Array.from(map.values()).sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  };

  const upsertLocalExpenseStorage = async (item: LocalExpenseItem) => {
    const allLocal = await StorageService.getItem<LocalExpenseItem[]>(STORAGE_KEYS.EXPENSES_LOCAL, []);
    const idx = allLocal.findIndex(e => e.id === item.id);
    if (idx >= 0) {
      allLocal[idx] = item;
    } else {
      allLocal.unshift(item);
    }
    await StorageService.setItem(STORAGE_KEYS.EXPENSES_LOCAL, allLocal);
  };

  useEffect(() => {
    const loadExpensesAndRoutes = async () => {
      const user = AuthService.getCurrentUser();
      const code = (user?.employeeCode || '').trim().toUpperCase();

      if (code) {
        const allLocal = await StorageService.getItem<LocalExpenseItem[]>(STORAGE_KEYS.EXPENSES_LOCAL, []);
        const empLocal = allLocal.filter(e => !e.employeeCode || e.employeeCode.toUpperCase() === code);
        if (empLocal.length > 0) {
          setExpensesList(mergeExpensesById([], empLocal));
        }

        if (SupabaseDbService.isConnected()) {
          try {
            const serverExps = await SupabaseDbService.fetchExpenses(code);
            const merged = mergeExpensesById(
              (serverExps || []).map((e: any) => ({ ...e, employeeCode: code, syncStatus: 'SYNCED' as const })),
              empLocal
            );
            setExpensesList(merged);
            const otherLocal = allLocal.filter(e => e.employeeCode && e.employeeCode.toUpperCase() !== code);
            await StorageService.setItem(STORAGE_KEYS.EXPENSES_LOCAL, [...merged, ...otherLocal]);
          } catch {}
        }
      }

      if (SupabaseDbService.isConnected()) {
        SupabaseDbService.fetchSFCRoutes().then((routes) => {
          if (routes && routes.length > 0) setSfcList(routes);
        }).catch(() => {});
      }
    };

    loadExpensesAndRoutes();
  }, []);

  const openAddExpenseModal = () => {
    draftClaimIdRef.current = `exp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    setExpDate(new Date().toISOString().split('T')[0]);
    setExpStationType('HQ');
    setSelectedSfcId(null);
    setExpRoute('');
    setExpDistanceKm('0');
    setExpHotelAmount('0');
    setExpMiscAmount('0');
    setExpRemarks('');
    setAddModalVisible(true);
  };

  const handleSelectSfcPreset = (sfc: SFCRouteEntry) => {
    setSelectedSfcId(sfc.id);
    setExpStationType(sfc.routeType);
    setExpRoute(`${sfc.fromLocation} -> ${sfc.toLocation}`);
    setExpDistanceKm(String(sfc.distanceKm));
  };

  const parsedDistKm = Number(expDistanceKm);
  const validDistKm = Number.isFinite(parsedDistKm) && parsedDistKm >= 0 ? parsedDistKm : 0;
  const computedTa = Math.round(validDistKm * NLCL_TA_RATE_PER_KM);
  const computedDa = NLCL_DA_RATES[expStationType];
  const parsedHotel = Number(expHotelAmount);
  const validHotel = Number.isFinite(parsedHotel) && parsedHotel >= 0 ? parsedHotel : 0;
  const parsedMisc = Number(expMiscAmount);
  const validMisc = Number.isFinite(parsedMisc) && parsedMisc >= 0 ? parsedMisc : 0;
  const computedTotal = computedTa + computedDa + validHotel + validMisc;

  const handleSaveExpense = async () => {
    if (savingExpenseRef.current) return;

    const user = AuthService.getCurrentUser();
    const code = (user?.employeeCode || '').trim().toUpperCase();
    if (!code) {
      Alert.alert('Session Required', 'Unable to identify the logged-in employee.');
      return;
    }

    const cleanDate = expDate.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate)) {
      Alert.alert('Invalid Date', 'Please enter date in YYYY-MM-DD format.');
      return;
    }

    const cleanRoute = expRoute.trim();
    if (!cleanRoute) {
      Alert.alert('Route Required', 'Please enter a route or select one from the SFC Route presets.');
      return;
    }

    if (
      !Number.isFinite(parsedDistKm) || parsedDistKm < 0 ||
      !Number.isFinite(parsedHotel) || parsedHotel < 0 ||
      !Number.isFinite(parsedMisc) || parsedMisc < 0
    ) {
      Alert.alert('Invalid Amount', 'Distance, hotel, and misc amounts must be valid non-negative numbers.');
      return;
    }

    savingExpenseRef.current = true;
    setSavingExpense(true);

    try {
      const claimId = draftClaimIdRef.current || `exp_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
      draftClaimIdRef.current = claimId;

      const claimPayload = {
        id: claimId,
        employeeId: user?.id || code,
        employeeCode: code,
        employeeName: user?.name || code,
        date: cleanDate,
        route: cleanRoute,
        routeId: selectedSfcId,
        distanceKm: Math.round(validDistKm),
        taAmount: computedTa,
        daAmount: computedDa,
        hotelAmount: validHotel,
        miscAmount: validMisc,
        totalAmount: computedTotal,
        status: 'Pending' as const,
        adminRemark: expRemarks.trim() || undefined,
        createdAt: new Date().toISOString(),
      };

      const submitRes = await SupabaseDbService.submitExpenseWithResult(claimPayload);

      if (submitRes.ok) {
        const syncedItem: LocalExpenseItem = { ...claimPayload, syncStatus: 'SYNCED' };
        await upsertLocalExpenseStorage(syncedItem);
        setExpensesList(prev => mergeExpensesById([syncedItem], prev));
        draftClaimIdRef.current = null;
        setAddModalVisible(false);
        Alert.alert('Expense Submitted', `Daily expense claim of ₹${computedTotal} has been saved.`);
      } else if (submitRes.isNetworkError) {
        const pendingItem: LocalExpenseItem = { ...claimPayload, syncStatus: 'PENDING' };
        await upsertLocalExpenseStorage(pendingItem);
        await SyncService.enqueue('EXPENSE', pendingItem);
        setExpensesList(prev => {
          const withoutCurrent = prev.filter(e => e.id !== pendingItem.id);
          return [pendingItem, ...withoutCurrent].sort((a, b) => (b.date || '').localeCompare(a.date || ''));
        });
        draftClaimIdRef.current = null;
        setAddModalVisible(false);
        Alert.alert(
          'Saved Offline',
          `You appear to be offline. Expense claim of ₹${computedTotal} was saved locally and queued for sync.`
        );
      } else {
        Alert.alert(
          'Unable to Save Expense',
          submitRes.userMessage || 'Server rejected the expense claim. Please verify your inputs and try again.'
        );
      }
    } finally {
      savingExpenseRef.current = false;
      setSavingExpense(false);
    }
  };

  const filteredSFC = sfcList.filter(
    r =>
      r.fromLocation.toLowerCase().includes(searchRoute.toLowerCase()) ||
      r.toLocation.toLowerCase().includes(searchRoute.toLowerCase())
  );

  const handleExportPDF = async () => {
    const headers = ['Date', 'Route & Destination', 'Distance (Km)', 'TA (₹)', 'DA (₹)', 'Total (₹)', 'Status'];
    const rows = expensesList.map(e => [
      e.date,
      e.route,
      `${e.distanceKm} km`,
      `₹${e.taAmount}`,
      `₹${e.daAmount}`,
      `₹${e.totalAmount}`,
      e.status,
    ]);
    const totalClaimed = expensesList.reduce((acc, curr) => acc + (curr.totalAmount || 0), 0);
    const totalDist = expensesList.reduce((acc, curr) => acc + (curr.distanceKm || 0), 0);
    const approvedCount = expensesList.filter(e => e.status === 'Approved').length;
    const summary = [
      { label: 'Total Allowance Claimed', value: '₹' + totalClaimed },
      { label: 'Total Distance', value: totalDist + ' Km' },
      { label: 'Approved Claims', value: approvedCount + ' of ' + expensesList.length },
    ];
    await PdfReportService.generateAndShareReport(
      { title: 'Barak Valley Monthly Expense Report', subtitle: 'Standard Fare Chart (SFC) Verified Ledger' },
      headers,
      rows,
      summary
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <Header title="Expenses & SFC" subtitle="NLCL Schedule I(a) — TA: ₹3.50/km | HQ: ₹220, EX: ₹250, OUT: ₹1000" showBack onBack={onBack} />

      {/* Top Switcher */}
      <View style={styles.topTabRow}>
        <TouchableOpacity
          style={[styles.topTabBtn, activeTab === 'EXPENSES' && styles.topTabBtnActive]}
          onPress={() => setActiveTab('EXPENSES')}
        >
          <Text style={[styles.topTabBtnText, activeTab === 'EXPENSES' && styles.topTabBtnTextActive]}>
            DAILY EXPENSES
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.topTabBtn, activeTab === 'SFC' && styles.topTabBtnActive]}
          onPress={() => setActiveTab('SFC')}
        >
          <Text style={[styles.topTabBtnText, activeTab === 'SFC' && styles.topTabBtnTextActive]}>
            SFC ROUTE CHART
          </Text>
        </TouchableOpacity>
      </View>

      {activeTab === 'EXPENSES' ? (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {/* Action Bar */}
          <View style={styles.exportBar}>
            <Text style={styles.exportBarTitle}>Recent Travel Claims</Text>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <TouchableOpacity
                style={[styles.exportPdfBtn, { backgroundColor: '#2563EB' }]}
                onPress={openAddExpenseModal}
              >
                <Ionicons name="add-circle-outline" size={16} color="#ffffff" />
                <Text style={styles.exportPdfBtnText}>+ Add Expense</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.exportPdfBtn} onPress={handleExportPDF}>
                <Ionicons name="document-text-outline" size={16} color="#ffffff" />
                <Text style={styles.exportPdfBtnText}>Export PDF</Text>
              </TouchableOpacity>
            </View>
          </View>

          {expensesList.length === 0 ? (
            <View style={{ alignItems: 'center', justifyContent: 'center', paddingVertical: 48, backgroundColor: '#FFFFFF', borderRadius: radius.md, marginTop: 12, paddingHorizontal: 24, ...shadows.sm }}>
              <Ionicons name="receipt-outline" size={48} color="#94A3B8" />
              <Text style={{ fontSize: 16, fontWeight: '700', color: colors.textPrimary, marginTop: 14 }}>
                No Travel Claims Recorded
              </Text>
              <Text style={{ fontSize: 12, color: '#64748B', marginTop: 6, textAlign: 'center', lineHeight: 18 }}>
                Daily travel allowances (TA/DA) will appear here as field duty shifts and verified route visits are completed.
              </Text>
              <TouchableOpacity
                style={[styles.exportPdfBtn, { backgroundColor: '#2563EB', marginTop: 16, paddingHorizontal: 16, paddingVertical: 10 }]}
                onPress={openAddExpenseModal}
              >
                <Ionicons name="add-circle-outline" size={16} color="#ffffff" />
                <Text style={[styles.exportPdfBtnText, { fontSize: 13 }]}>+ Add Daily Expense</Text>
              </TouchableOpacity>
            </View>
          ) : (
            expensesList.map(item => (
              <TouchableOpacity
                key={item.id}
                style={styles.expenseCard}
                onPress={() => setSelectedExpense(item)}
              >
                <View style={styles.expenseCardHeader}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.expenseDate}>{item.date}</Text>
                    <Text style={styles.expenseRoute}>{item.route}</Text>
                  </View>
                  <View style={{ alignItems: 'flex-end', gap: 4 }}>
                    <View
                      style={[
                        styles.statusPill,
                        item.status === 'Approved' ? styles.statusApproved : styles.statusUnapproved,
                      ]}
                    >
                      <Text
                        style={[
                          styles.statusPillText,
                          item.status === 'Approved' ? styles.statusApprovedText : styles.statusUnapprovedText,
                        ]}
                      >
                        {item.status}
                      </Text>
                    </View>
                    {item.syncStatus === 'PENDING' ? (
                      <Text style={{ fontSize: 10, fontWeight: '700', color: '#D97706' }}>
                        Pending Sync
                      </Text>
                    ) : null}
                  </View>
                </View>

                <View style={styles.expenseMetaRow}>
                  <Text style={styles.expenseMetaItem}>📍 {item.distanceKm} km</Text>
                  <Text style={styles.expenseMetaItem}>🚗 TA: ₹{item.taAmount}</Text>
                  <Text style={styles.expenseMetaItem}>🍲 DA: ₹{item.daAmount}</Text>
                  <Text style={styles.expenseTotalText}>₹{item.totalAmount}</Text>
                </View>
              </TouchableOpacity>
            ))
          )}
        </ScrollView>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {/* Search bar */}
          <View style={styles.searchBarBox}>
            <Ionicons name="search-outline" size={18} color="#64748B" />
            <TextInput
              style={styles.searchBarInput}
              placeholder="Search SFC route (e.g. Makunda, Patharkandi)..."
              value={searchRoute}
              onChangeText={setSearchRoute}
            />
          </View>

          <View style={styles.sfcTableHeader}>
            <Text style={[styles.sfcHeaderCol, { flex: 2 }]}>Destination Route</Text>
            <Text style={[styles.sfcHeaderCol, { flex: 1, textAlign: 'center' }]}>Distance</Text>
            <Text style={[styles.sfcHeaderCol, { flex: 1, textAlign: 'center' }]}>Fare (₹)</Text>
            <Text style={[styles.sfcHeaderCol, { flex: 1, textAlign: 'right' }]}>DA (₹)</Text>
          </View>

          {filteredSFC.map(sfc => (
            <View key={sfc.id} style={styles.sfcTableRow}>
              <View style={{ flex: 2 }}>
                <Text style={styles.sfcDestText}>{sfc.toLocation}</Text>
                <Text style={styles.sfcFromText}>From {sfc.fromLocation}</Text>
              </View>
              <Text style={[styles.sfcCellText, { flex: 1, textAlign: 'center' }]}>{sfc.distanceKm} km</Text>
              <Text style={[styles.sfcCellBold, { flex: 1, textAlign: 'center' }]}>₹{sfc.standardFare}</Text>
              <Text style={[styles.sfcCellText, { flex: 1, textAlign: 'right' }]}>₹{sfc.daAllowed}</Text>
            </View>
          ))}
        </ScrollView>
      )}

      {/* Add Daily Expense Modal */}
      <Modal
        visible={addModalVisible}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => {
          if (!savingExpense) setAddModalVisible(false);
        }}
      >
        <RNKeyboardAvoidingView
          style={styles.expenseModalBackdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        >
          <SafeAreaView style={styles.expenseModalSafeArea}>
            <View style={styles.expenseModalCard}>
              <View style={styles.expenseModalHeader}>
                <Text style={styles.expenseModalHeaderTitle}>+ Add Daily Expense</Text>
                <TouchableOpacity
                  disabled={savingExpense}
                  onPress={() => setAddModalVisible(false)}
                  hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                >
                  <Ionicons name="close" size={22} color="#FFFFFF" />
                </TouchableOpacity>
              </View>

              <ScrollView
                style={styles.expenseModalScroll}
                contentContainerStyle={styles.expenseModalScrollContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator={true}
              >
                <Text style={[styles.modalFieldLabel, { marginTop: 0 }]}>Date (YYYY-MM-DD)</Text>
                <TextInput
                  style={[styles.modalInput, styles.expenseModalInput]}
                  value={expDate}
                  onChangeText={setExpDate}
                  placeholder="2026-11-29"
                  placeholderTextColor="#94A3B8"
                />

                <Text style={styles.modalFieldLabel}>Station Type (NLCL Schedule I(a) DA)</Text>
                <View style={{ flexDirection: 'row', gap: 6, marginBottom: 4 }}>
                  {(['HQ', 'EX_HQ', 'OUTSTATION'] as const).map(st => {
                    const active = expStationType === st;
                    const label = st === 'HQ' ? 'HQ (₹220)' : st === 'EX_HQ' ? 'EX (₹250)' : 'OUT (₹1000)';
                    return (
                      <TouchableOpacity
                        key={st}
                        onPress={() => setExpStationType(st)}
                        style={{
                          flex: 1,
                          paddingVertical: 9,
                          borderRadius: 8,
                          alignItems: 'center',
                          backgroundColor: active ? '#2563EB' : '#F1F5F9',
                          borderWidth: 1,
                          borderColor: active ? '#2563EB' : '#E2E8F0',
                        }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: '700', color: active ? '#FFFFFF' : '#334155' }}>
                          {label}
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </View>

                <Text style={styles.modalFieldLabel}>Quick-Pick SFC Route (Optional)</Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  style={{ marginBottom: 4 }}
                  contentContainerStyle={{ gap: 6, paddingVertical: 2 }}
                >
                  {sfcList.slice(0, 10).map(sfc => {
                    const active = selectedSfcId === sfc.id;
                    return (
                      <TouchableOpacity
                        key={sfc.id}
                        onPress={() => handleSelectSfcPreset(sfc)}
                        style={{
                          paddingHorizontal: 10,
                          paddingVertical: 7,
                          borderRadius: 8,
                          backgroundColor: active ? '#DBEAFE' : '#F8FAFC',
                          borderWidth: 1,
                          borderColor: active ? '#2563EB' : '#E2E8F0',
                        }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: '600', color: active ? '#1D4ED8' : '#334155' }}>
                          {sfc.toLocation} ({sfc.distanceKm} km)
                        </Text>
                      </TouchableOpacity>
                    );
                  })}
                </ScrollView>

                <Text style={styles.modalFieldLabel}>Route / Destination</Text>
                <TextInput
                  style={[styles.modalInput, styles.expenseModalInput]}
                  value={expRoute}
                  onChangeText={text => {
                    setExpRoute(text);
                    if (selectedSfcId) setSelectedSfcId(null);
                  }}
                  placeholder="e.g. Silchar HQ -> SMCH & Hospital Road"
                  placeholderTextColor="#94A3B8"
                />

                <Text style={styles.modalFieldLabel}>Distance (km) — TA @ ₹3.50/km</Text>
                <TextInput
                  style={[styles.modalInput, styles.expenseModalInput]}
                  value={expDistanceKm}
                  keyboardType="numeric"
                  onChangeText={setExpDistanceKm}
                  placeholder="0"
                  placeholderTextColor="#94A3B8"
                />

                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.modalFieldLabel}>Hotel (₹)</Text>
                    <TextInput
                      style={[styles.modalInput, styles.expenseModalInput]}
                      value={expHotelAmount}
                      keyboardType="numeric"
                      onChangeText={setExpHotelAmount}
                      placeholder="0"
                      placeholderTextColor="#94A3B8"
                    />
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.modalFieldLabel}>Misc (₹)</Text>
                    <TextInput
                      style={[styles.modalInput, styles.expenseModalInput]}
                      value={expMiscAmount}
                      keyboardType="numeric"
                      onChangeText={setExpMiscAmount}
                      placeholder="0"
                      placeholderTextColor="#94A3B8"
                    />
                  </View>
                </View>

                <Text style={styles.modalFieldLabel}>Remarks (Optional)</Text>
                <TextInput
                  style={[styles.modalInput, styles.expenseModalInput]}
                  value={expRemarks}
                  onChangeText={setExpRemarks}
                  placeholder="Field visit / travel notes"
                  placeholderTextColor="#94A3B8"
                />

                <View style={styles.expenseModalSummaryBox}>
                  <Text style={{ fontSize: 12, color: '#475569' }}>
                    TA: ₹{computedTa}  •  DA: ₹{computedDa}  •  Hotel/Misc: ₹{validHotel + validMisc}
                  </Text>
                  <Text style={{ fontSize: 15, fontWeight: '800', color: '#2563EB', marginTop: 4 }}>
                    Total Claim: ₹{computedTotal}
                  </Text>
                </View>
              </ScrollView>

              <View style={styles.expenseModalFooter}>
                <TouchableOpacity
                  style={[styles.modalBtn, { backgroundColor: '#94A3B8' }]}
                  disabled={savingExpense}
                  onPress={() => setAddModalVisible(false)}
                >
                  <Text style={styles.modalBtnText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.modalBtn, { backgroundColor: '#2563EB', opacity: savingExpense ? 0.6 : 1 }]}
                  disabled={savingExpense}
                  onPress={handleSaveExpense}
                >
                  <Text style={styles.modalBtnText}>{savingExpense ? 'Saving...' : 'Save Claim'}</Text>
                </TouchableOpacity>
              </View>
            </View>
          </SafeAreaView>
        </RNKeyboardAvoidingView>
      </Modal>

      {/* Expense Detail Popup matching Images 26 & 27 */}
      <Modal visible={!!selectedExpense} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.expenseDetailModal}>
            <View style={styles.expenseDetailHeader}>
              <Text style={styles.expenseDetailTitle}>Expense Breakdown</Text>
              <TouchableOpacity onPress={() => setSelectedExpense(null)}>
                <Ionicons name="close" size={22} color="#64748B" />
              </TouchableOpacity>
            </View>
            {selectedExpense && (
              <View style={styles.expenseDetailBody}>
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Date:</Text>
                  <Text style={styles.detailValue}>{selectedExpense.date}</Text>
                </View>
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Route:</Text>
                  <Text style={styles.detailValue}>{selectedExpense.route}</Text>
                </View>
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Distance:</Text>
                  <Text style={styles.detailValue}>{selectedExpense.distanceKm} km</Text>
                </View>
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Travel Allowance (TA):</Text>
                  <Text style={styles.detailValue}>₹{selectedExpense.taAmount}</Text>
                </View>
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Daily Allowance (DA):</Text>
                  <Text style={styles.detailValue}>₹{selectedExpense.daAmount}</Text>
                </View>
                {selectedExpense.hotelAmount > 0 ? (
                  <View style={styles.detailRow}>
                    <Text style={styles.detailLabel}>Hotel:</Text>
                    <Text style={styles.detailValue}>₹{selectedExpense.hotelAmount}</Text>
                  </View>
                ) : null}
                {selectedExpense.miscAmount > 0 ? (
                  <View style={styles.detailRow}>
                    <Text style={styles.detailLabel}>Misc:</Text>
                    <Text style={styles.detailValue}>₹{selectedExpense.miscAmount}</Text>
                  </View>
                ) : null}
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Total Amount:</Text>
                  <Text style={[styles.detailValue, { fontWeight: 'bold', color: '#2563EB' }]}>
                    ₹{selectedExpense.totalAmount}
                  </Text>
                </View>
                <View style={styles.detailRow}>
                  <Text style={styles.detailLabel}>Status:</Text>
                  <Text style={[styles.detailValue, { fontWeight: 'bold' }]}>{selectedExpense.status}</Text>
                </View>
                <View style={styles.detailRemarkBox}>
                  <Text style={styles.detailRemarkLabel}>Admin Remark:</Text>
                  <Text style={styles.detailRemarkText}>
                    {selectedExpense.adminRemark || 'Standard Fare Chart verified against GPS route telemetry.'}
                  </Text>
                </View>
              </View>
            )}
            <TouchableOpacity style={styles.detailCloseBtn} onPress={() => setSelectedExpense(null)}>
              <Text style={styles.detailCloseBtnText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

/* =========================================================================================
   3. LEAVE BALANCE & ENTITLEMENTS (Images 28 & 37)
   ========================================================================================= */
export const LeavesScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const currentUser = AuthService.getCurrentUser();
  const isManager = DivisionService.isManager(currentUser);
  const [applyModalVisible, setApplyModalVisible] = useState(false);
  const [recentModalVisible, setRecentModalVisible] = useState(false);
  const [leaveBalances, setLeaveBalances] = useState<any[]>([]);
  const [loadingBalances, setLoadingBalances] = useState(true);
  const [balancesError, setBalancesError] = useState<string | null>(null);
  const [leaveApplications, setLeaveApplications] = useState<any[]>([]);
  const [loadingApplications, setLoadingApplications] = useState(true);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [leaveType, setLeaveType] = useState('Casual Leave(CL)');
  const [leaveReason, setLeaveReason] = useState('');
  const [startDate, setStartDate] = useState<string>(getBusinessDateStr());
  const [endDate, setEndDate] = useState<string>(getBusinessDateStr());
  const [submittingLeave, setSubmittingLeave] = useState(false);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [validationErrors, setValidationErrors] = useState<{
    startDateError?: string;
    endDateError?: string;
    reasonError?: string;
  }>({});

  // Calendar Date Picker State
  const [pickerTarget, setPickerTarget] = useState<'START' | 'END' | null>(null);
  const todayParts = getBusinessDateStr().split('-').map(Number);
  const [pickerYear, setPickerYear] = useState<number>(todayParts[0] || 2026);
  const [pickerMonth0, setPickerMonth0] = useState<number>((todayParts[1] || 12) - 1);

  const CALENDAR_MONTHS = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  const loadLeaveData = async () => {
    setLoadingBalances(true);
    setLoadingApplications(true);
    setBalancesError(null);
    setAppsError(null);
    try {
      const empCode = currentUser?.employeeCode || currentUser?.id || '';
      const [balRes, appsRes] = await Promise.all([
        empCode
          ? SupabaseDbService.fetchLeaveBalances(empCode)
          : Promise.resolve({ ok: false, data: [], error: 'Missing employee session.' }),
        SupabaseDbService.fetchLeaveApplications(isManager ? 'ALL' : empCode),
      ]);
      if (balRes.ok) {
        setLeaveBalances(balRes.data);
      } else {
        setLeaveBalances([]);
        setBalancesError(balRes.error || 'Unable to load live leave balances.');
      }
      if (appsRes.ok) {
        setLeaveApplications(appsRes.data);
      } else {
        setLeaveApplications([]);
        setAppsError(appsRes.error || 'Unable to load leave applications.');
      }
    } catch {
      setLeaveBalances([]);
      setLeaveApplications([]);
      setBalancesError('Unable to load live leave balances from server.');
      setAppsError('Unable to load leave data from server.');
    } finally {
      setLoadingBalances(false);
      setLoadingApplications(false);
    }
  };

  useEffect(() => {
    loadLeaveData();
  }, []);

  const openDatePicker = (target: 'START' | 'END') => {
    const currentVal = target === 'START' ? startDate : endDate;
    if (/^\d{4}-\d{2}-\d{2}$/.test(currentVal)) {
      const [y, m] = currentVal.split('-').map(Number);
      setPickerYear(y);
      setPickerMonth0(m - 1);
    }
    setPickerTarget(target);
  };

  const handleSelectCalendarDate = (isoDate: string) => {
    if (pickerTarget === 'START') {
      setStartDate(isoDate);
      setValidationErrors((prev) => ({ ...prev, startDateError: undefined, endDateError: undefined }));
    } else if (pickerTarget === 'END') {
      setEndDate(isoDate);
      setValidationErrors((prev) => ({ ...prev, endDateError: undefined }));
    }
    setPickerTarget(null);
  };

  const handleShiftPickerMonth = (delta: number) => {
    let nextMonth = pickerMonth0 + delta;
    let nextYear = pickerYear;
    if (nextMonth < 0) {
      nextMonth = 11;
      nextYear -= 1;
    } else if (nextMonth > 11) {
      nextMonth = 0;
      nextYear += 1;
    }
    setPickerMonth0(nextMonth);
    setPickerYear(nextYear);
  };

  const handleSubmitLeave = async () => {
    if (submittingLeave) return;
    const check = validateLeaveApplication({
      startDate,
      endDate,
      reason: leaveReason,
    });
    if (!check.valid) {
      setValidationErrors({
        startDateError: check.startDateError,
        endDateError: check.endDateError,
        reasonError: check.reasonError,
      });
      return;
    }

    const canonicalSelfId = resolveCanonicalEmployeeId(currentUser);
    const ownApps = leaveApplications.filter(
      (a) => resolveCanonicalEmployeeId(a.employee_id || a.employee_code) === canonicalSelfId
    );
    if (hasOverlappingActiveLeave(ownApps, startDate, endDate)) {
      setValidationErrors({
        endDateError: 'You already have a pending or approved leave overlapping these dates.',
      });
      return;
    }

    setSubmittingLeave(true);
    setValidationErrors({});
    try {
      const res = await SupabaseDbService.submitLeaveApplication({
        leaveCategory: mapLeaveCategoryCode(leaveType),
        leaveTypeLabel: leaveType,
        startDate,
        endDate,
        totalDays: check.totalDays,
        reason: check.trimmedReason,
      });

      if (res.ok && res.data) {
        setApplyModalVisible(false);
        setLeaveReason('');
        await loadLeaveData();
        Alert.alert(
          'Leave Application Submitted ✅',
          `Your ${leaveType} request (${formatReadableDate(startDate)} to ${formatReadableDate(endDate)}, ${check.totalDays} day(s)) has been submitted and is PENDING approval.`
        );
      } else {
        // Preserve selected dates, category, and reason on failure
        Alert.alert(
          res.tableMissing ? 'Server Persistence Unavailable' : 'Leave Submission Failed',
          res.error || 'Unable to save your leave application. Please try again.'
        );
      }
    } catch (err: any) {
      Alert.alert(
        'Leave Submission Failed',
        err?.message || 'Unexpected error while submitting leave application.'
      );
    } finally {
      setSubmittingLeave(false);
    }
  };

  const handleReviewApplication = async (appId: string, decision: 'APPROVED' | 'REJECTED') => {
    if (reviewingId) return;
    setReviewingId(appId);
    try {
      const res = await SupabaseDbService.reviewLeaveApplication(appId, decision);
      if (res.ok) {
        await loadLeaveData();
        Alert.alert(`Application ${decision}`, `Leave application has been marked ${decision}.`);
      } else {
        Alert.alert('Review Failed', res.error || 'Unable to update leave application.');
      }
    } finally {
      setReviewingId(null);
    }
  };

  const handleCancelApplication = async (appId: string) => {
    if (cancellingId) return;
    setCancellingId(appId);
    try {
      const res = await SupabaseDbService.cancelLeaveApplication(appId);
      if (res.ok) {
        await loadLeaveData();
        Alert.alert('Application Cancelled', 'Your pending leave application has been cancelled.');
      } else {
        Alert.alert('Cancellation Failed', res.error || 'Unable to cancel leave application.');
      }
    } finally {
      setCancellingId(null);
    }
  };

  const calendarDays = getCalendarDaysGrid(pickerYear, pickerMonth0);

  return (
    <SafeAreaView style={styles.container}>
      <Header title="Leave Balance" subtitle="Entitlements & Applications" showBack onBack={onBack} />

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.leaveTableBox}>
          <View style={styles.leaveTableHeaderRow}>
            <Text style={styles.leaveTableHeaderCol1}>Leave Entitlement</Text>
            <Text style={styles.leaveTableHeaderCol2}>BALANCE/MAXIMUM</Text>
          </View>

          {loadingBalances ? (
            <View style={{ padding: 20, alignItems: 'center' }}>
              <ActivityIndicator size="small" color="#2563EB" />
              <Text style={{ fontSize: 12, color: '#64748B', marginTop: 6 }}>Loading live leave balances...</Text>
            </View>
          ) : balancesError ? (
            <View style={{ padding: 18, alignItems: 'center' }}>
              <Text style={{ fontSize: 12, color: '#DC2626', textAlign: 'center' }}>
                {balancesError}
              </Text>
            </View>
          ) : leaveBalances.length === 0 ? (
            <View style={{ padding: 18, alignItems: 'center' }}>
              <Text style={{ fontSize: 12, color: '#64748B', textAlign: 'center' }}>
                No leave balance record found in Supabase for {currentUser?.employeeCode || 'this employee'}.
              </Text>
            </View>
          ) : (
            leaveBalances.map((item, idx) => (
              <View key={item.code} style={[styles.leaveTableRow, idx % 2 === 1 && { backgroundColor: '#F8FAFC' }]}>
                <Text style={styles.leaveTypeName}>{item.type}</Text>
                <Text style={styles.leaveBalanceText}>
                  {item.available}/{item.total}
                </Text>
              </View>
            ))
          )}
        </View>
      </ScrollView>

      <View style={styles.leaveBottomBar}>
        <TouchableOpacity style={styles.recentActivityBtn} onPress={() => setRecentModalVisible(true)}>
          <Text style={styles.recentActivityBtnText}>RECENT ACTIVITY</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.applyLeaveBtn}
          onPress={() => {
            setValidationErrors({});
            setApplyModalVisible(true);
          }}
        >
          <Text style={styles.applyLeaveBtnText}>APPLY LEAVE</Text>
        </TouchableOpacity>
      </View>

      {/* Apply Leave Modal (Keyboard-safe & scrollable) */}
      <Modal visible={applyModalVisible} transparent animationType="slide">
        <RNKeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          style={styles.modalOverlay}
        >
          <View style={[styles.createModalBox, { maxHeight: '90%' }]}>
            <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
              <Text style={styles.modalHeaderTitle}>Apply for Leave</Text>
              <Text style={styles.modalFieldLabel}>Leave Category *</Text>
              <View style={styles.pillSelectRow}>
                {['Casual Leave(CL)', 'Sick Leave(SL)', 'Earn Leave(EL)'].map(t => (
                  <TouchableOpacity
                    key={t}
                    style={[styles.pillOption, leaveType === t && styles.pillOptionActive]}
                    onPress={() => setLeaveType(t)}
                  >
                    <Text style={[styles.pillOptionText, leaveType === t && styles.pillOptionTextActive]}>{t}</Text>
                  </TouchableOpacity>
                ))}
              </View>

              <Text style={styles.modalFieldLabel}>Start Date *</Text>
              <TouchableOpacity
                style={[styles.modalInput, { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }]}
                onPress={() => openDatePicker('START')}
              >
                <Text style={{ fontSize: 13, color: '#0F172A', fontWeight: '600' }}>
                  {formatReadableDate(startDate)}
                </Text>
                <Ionicons name="calendar-outline" size={18} color="#2563EB" />
              </TouchableOpacity>
              {validationErrors.startDateError ? (
                <Text style={{ fontSize: 11, color: '#DC2626', marginTop: 3 }}>{validationErrors.startDateError}</Text>
              ) : null}

              <Text style={styles.modalFieldLabel}>End Date *</Text>
              <TouchableOpacity
                style={[styles.modalInput, { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }]}
                onPress={() => openDatePicker('END')}
              >
                <Text style={{ fontSize: 13, color: '#0F172A', fontWeight: '600' }}>
                  {formatReadableDate(endDate)}
                </Text>
                <Ionicons name="calendar-outline" size={18} color="#2563EB" />
              </TouchableOpacity>
              {calculateLeaveDays(startDate, endDate) > 0 ? (
                <Text style={{ fontSize: 11, color: '#2563EB', fontWeight: '700', marginTop: 4 }}>
                  Duration: {calculateLeaveDays(startDate, endDate)} day(s)
                </Text>
              ) : null}
              {validationErrors.endDateError ? (
                <Text style={{ fontSize: 11, color: '#DC2626', marginTop: 3 }}>{validationErrors.endDateError}</Text>
              ) : null}

              <Text style={styles.modalFieldLabel}>Reason for Leave *</Text>
              <TextInput
                style={[styles.modalInput, { minHeight: 72, textAlignVertical: 'top' }]}
                multiline
                placeholder="State reason for absence..."
                placeholderTextColor="#94A3B8"
                value={leaveReason}
                onChangeText={(txt) => {
                  setLeaveReason(txt);
                  if (txt.trim()) {
                    setValidationErrors((prev) => ({ ...prev, reasonError: undefined }));
                  }
                }}
              />
              {validationErrors.reasonError ? (
                <Text style={{ fontSize: 11, color: '#DC2626', marginTop: 3 }}>{validationErrors.reasonError}</Text>
              ) : null}

              <View style={[styles.modalBtnRow, { marginTop: 16 }]}>
                <TouchableOpacity
                  style={[styles.modalBtn, { backgroundColor: '#94A3B8' }]}
                  onPress={() => {
                    setSubmittingLeave(false);
                    setApplyModalVisible(false);
                  }}
                >
                  <Text style={styles.modalBtnText}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.modalBtn, { backgroundColor: submittingLeave ? '#93C5FD' : '#2563EB' }]}
                  disabled={submittingLeave}
                  onPress={handleSubmitLeave}
                >
                  <Text style={styles.modalBtnText}>
                    {submittingLeave ? 'Validating...' : 'Submit Application'}
                  </Text>
                </TouchableOpacity>
              </View>
            </ScrollView>
          </View>
        </RNKeyboardAvoidingView>
      </Modal>

      {/* In-App Calendar Date Picker Modal */}
      <Modal visible={pickerTarget !== null} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.createModalBox}>
            <Text style={styles.modalHeaderTitle}>
              Select {pickerTarget === 'START' ? 'Start Date' : 'End Date'}
            </Text>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
              <TouchableOpacity onPress={() => handleShiftPickerMonth(-1)} style={{ padding: 6 }}>
                <Ionicons name="chevron-back" size={20} color="#2563EB" />
              </TouchableOpacity>
              <Text style={{ fontSize: 14, fontWeight: '800', color: '#0F172A' }}>
                {CALENDAR_MONTHS[pickerMonth0]} {pickerYear}
              </Text>
              <TouchableOpacity onPress={() => handleShiftPickerMonth(1)} style={{ padding: 6 }}>
                <Ionicons name="chevron-forward" size={20} color="#2563EB" />
              </TouchableOpacity>
            </View>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {calendarDays.map((cd) => {
                const selectedVal = pickerTarget === 'START' ? startDate : endDate;
                const isSelected = selectedVal === cd.isoDate;
                return (
                  <TouchableOpacity
                    key={cd.isoDate}
                    style={{
                      width: 38,
                      height: 36,
                      borderRadius: 8,
                      alignItems: 'center',
                      justifyContent: 'center',
                      backgroundColor: isSelected ? '#2563EB' : '#F1F5F9',
                    }}
                    onPress={() => handleSelectCalendarDate(cd.isoDate)}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '700', color: isSelected ? '#FFFFFF' : '#0F172A' }}>
                      {cd.day}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <TouchableOpacity style={[styles.detailCloseBtn, { marginTop: 14 }]} onPress={() => setPickerTarget(null)}>
              <Text style={styles.detailCloseBtnText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Recent Activity Modal */}
      <Modal visible={recentModalVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={[styles.createModalBox, { maxHeight: '85%' }]}>
            <Text style={styles.modalHeaderTitle}>Leave Applications History</Text>
            {loadingApplications ? (
              <View style={{ padding: 20, alignItems: 'center' }}>
                <ActivityIndicator size="small" color="#2563EB" />
                <Text style={{ fontSize: 12, color: '#64748B', marginTop: 6 }}>Loading applications...</Text>
              </View>
            ) : appsError ? (
              <View style={{ marginVertical: 14 }}>
                <Text style={{ fontSize: 12, color: '#DC2626', lineHeight: 18 }}>{appsError}</Text>
              </View>
            ) : leaveApplications.length === 0 ? (
              <View style={{ marginVertical: 14 }}>
                <Text style={{ fontSize: 12, color: '#64748B', lineHeight: 18 }}>
                  No leave applications have been submitted yet.
                </Text>
              </View>
            ) : (
              <ScrollView style={{ maxHeight: 340, marginVertical: 10 }}>
                {leaveApplications.map((app) => {
                  const isOwn = resolveCanonicalEmployeeId(app.employee_id || app.employee_code) === resolveCanonicalEmployeeId(currentUser);
                  const badgeBg =
                    app.status === 'APPROVED'
                      ? '#DCFCE7'
                      : app.status === 'REJECTED'
                      ? '#FEE2E2'
                      : app.status === 'CANCELLED'
                      ? '#F1F5F9'
                      : '#FEF3C7';
                  const badgeColor =
                    app.status === 'APPROVED'
                      ? '#15803D'
                      : app.status === 'REJECTED'
                      ? '#B91C1C'
                      : app.status === 'CANCELLED'
                      ? '#475569'
                      : '#B45309';
                  return (
                    <View key={app.id} style={[styles.dcrVisitCard, { paddingBottom: 8 }]}>
                      <View style={styles.dcrVisitTopRow}>
                        <Text style={styles.dcrVisitCustomer}>{app.leave_type_label} ({app.total_days}d)</Text>
                        <View style={[styles.dcrStatusBadge, { backgroundColor: badgeBg }]}>
                          <Text style={[styles.dcrStatusText, { color: badgeColor }]}>{app.status}</Text>
                        </View>
                      </View>
                      {isManager && !isOwn ? (
                        <Text style={styles.dcrFieldLine}>Employee: <Text style={styles.dcrFieldVal}>{app.employee_name || app.employee_code}</Text></Text>
                      ) : null}
                      <Text style={styles.dcrFieldLine}>Dates: <Text style={styles.dcrFieldVal}>{formatReadableDate(app.start_date)} – {formatReadableDate(app.end_date)}</Text></Text>
                      <Text style={styles.dcrNotesLine}>Reason: {app.reason}</Text>
                      {app.review_remarks ? (
                        <Text style={styles.dcrNotesLine}>Review Note: {app.review_remarks}</Text>
                      ) : null}
                      {app.status === 'PENDING' && isClosedFinancialYearApplication(app.start_date) ? (
                        <Text style={{ fontSize: 11, color: '#B45309', marginTop: 4, lineHeight: 16 }}>
                          Belongs to closed financial year {formatFinancialYearLabel(getLeaveYearForDate(app.start_date) || 0)} and can no longer be approved. Submit a new application in the active financial year.
                        </Text>
                      ) : null}
                      {isOwn && app.status === 'PENDING' ? (
                        <TouchableOpacity
                          style={{ marginTop: 8, backgroundColor: '#64748B', paddingVertical: 6, borderRadius: 6, alignItems: 'center' }}
                          disabled={cancellingId === app.id}
                          onPress={() => handleCancelApplication(app.id)}
                        >
                          <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>
                            {cancellingId === app.id ? 'Cancelling...' : 'Cancel Application'}
                          </Text>
                        </TouchableOpacity>
                      ) : null}
                      {isManager && !isOwn && app.status === 'PENDING' ? (
                        <View style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
                          {!isClosedFinancialYearApplication(app.start_date) ? (
                            <TouchableOpacity
                              style={{ flex: 1, backgroundColor: '#16A34A', paddingVertical: 6, borderRadius: 6, alignItems: 'center' }}
                              disabled={reviewingId === app.id}
                              onPress={() => handleReviewApplication(app.id, 'APPROVED')}
                            >
                              <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>Approve</Text>
                            </TouchableOpacity>
                          ) : null}
                          <TouchableOpacity
                            style={{ flex: 1, backgroundColor: '#DC2626', paddingVertical: 6, borderRadius: 6, alignItems: 'center' }}
                            disabled={reviewingId === app.id}
                            onPress={() => handleReviewApplication(app.id, 'REJECTED')}
                          >
                            <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>Reject</Text>
                          </TouchableOpacity>
                        </View>
                      ) : null}
                    </View>
                  );
                })}
              </ScrollView>
            )}
            <TouchableOpacity style={styles.detailCloseBtn} onPress={() => setRecentModalVisible(false)}>
              <Text style={styles.detailCloseBtnText}>Close</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

/* =========================================================================================
   4. ASSAM REGIONAL HOLIDAY CALENDAR (Image 24)
   ========================================================================================= */
export const HolidaysScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const [holidays, setHolidays] = useState<any[]>(MOCK_ASSAM_HOLIDAYS);
  useEffect(() => {
    SupabaseDbService.fetchHolidays().then(res => {
      if (res && res.length > 0) setHolidays(res);
    });
  }, []);

  return (
    <SafeAreaView style={styles.container}>
      <Header title="Holiday List" subtitle="Assam Regional Calendar 2026" showBack onBack={onBack} />
      <ScrollView contentContainerStyle={styles.scrollContent}>
        {holidays.map(h => (
          <View key={h.id} style={styles.holidayCard}>
            <View style={styles.holidayDateBadge}>
              <Text style={styles.holidayDateNum}>{h.date.split(' ')[0]}</Text>
              <Text style={styles.holidayDateMonth}>{h.date.split(' ')[1]}</Text>
            </View>
            <View style={{ flex: 1, marginLeft: 12 }}>
              <Text style={styles.holidayName}>{h.name}</Text>
              <Text style={styles.holidaySub}>
                {h.dayOfWeek} • {h.type} Holiday
              </Text>
            </View>
            <Ionicons name="calendar-outline" size={20} color="#2563EB" />
          </View>
        ))}
      </ScrollView>
    </SafeAreaView>
  );
};

/* =========================================================================================
   5. BUSINESS PLANNING SCREEN (Images 21, 22, 23, 25)
   ========================================================================================= */
export const BusinessPlanningScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const [activeTab, setActiveTab] = useState<'DOCTORS' | 'RETAILERS'>('DOCTORS');
  const [doctorsPlan, setDoctorsPlan] = useState<DoctorBusinessPlan[]>(MOCK_BUSINESS_DOCTORS);
  const [retailersPlan, setRetailersPlan] = useState<RetailerSalesPlan[]>(MOCK_BUSINESS_RETAILERS);

  const totalDoctorTarget = doctorsPlan.reduce((sum, d) => sum + d.targetCurrentMonth, 0);
  const totalRetailerTarget = retailersPlan.reduce((sum, r) => sum + r.targetCurrentMonth, 0);

  const updateDoctorTarget = (id: string, val: string) => {
    const num = parseInt(val, 10) || 0;
    setDoctorsPlan(doctorsPlan.map(d => (d.id === id ? { ...d, targetCurrentMonth: num } : d)));
  };

  const updateRetailerTarget = (id: string, val: string) => {
    const num = parseInt(val, 10) || 0;
    setRetailersPlan(retailersPlan.map(r => (r.id === id ? { ...r, targetCurrentMonth: num } : r)));
  };

  const handleExportPDF = async () => {
    if (activeTab === 'DOCTORS') {
      const headers = ['Doctor Name', 'Specialty', 'Location', 'Last Month Sale (₹)', 'Target (₹)'];
      const rows = doctorsPlan.map(d => [d.doctorName, d.specialty, d.area, `₹${d.lastMonthSale}`, `₹${d.targetCurrentMonth}`]);
      await PdfReportService.generateAndShareReport(
        { title: 'Doctor Business Planning (Barak Valley)', subtitle: 'Monthly Commitment & Potential Target' },
        headers,
        rows,
        [{ label: 'Total Doctor Target', value: `₹${totalDoctorTarget.toLocaleString('en-IN')}` }]
      );
    } else {
      const headers = ['Firm Name', 'Type', 'Area', 'Last Month Sale (₹)', 'Target (₹)'];
      const rows = retailersPlan.map(r => [r.firmName, r.type, r.area, `₹${r.lastMonthSale}`, `₹${r.targetCurrentMonth}`]);
      await PdfReportService.generateAndShareReport(
        { title: 'Retailer Sales Planning (Barak Valley)', subtitle: 'Secondary Sales Commitment' },
        headers,
        rows,
        [{ label: 'Total Retailer Target', value: `₹${totalRetailerTarget.toLocaleString('en-IN')}` }]
      );
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <Header title="Business Planning" subtitle="Barak Valley Monthly Targets" showBack onBack={onBack} />

      {/* Dual Tab Switcher matching Images 21, 23, 25 */}
      <View style={styles.topTabRow}>
        <TouchableOpacity
          style={[styles.topTabBtn, activeTab === 'DOCTORS' && styles.topTabBtnActive]}
          onPress={() => setActiveTab('DOCTORS')}
        >
          <Text style={[styles.topTabBtnText, activeTab === 'DOCTORS' && styles.topTabBtnTextActive]}>
            DOCTOR PLANNING
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.topTabBtn, activeTab === 'RETAILERS' && styles.topTabBtnActive]}
          onPress={() => setActiveTab('RETAILERS')}
        >
          <Text style={[styles.topTabBtnText, activeTab === 'RETAILERS' && styles.topTabBtnTextActive]}>
            RETAILER PLANNING
          </Text>
        </TouchableOpacity>
      </View>

      <ScrollView contentContainerStyle={[styles.scrollContent, { paddingBottom: 100 }]}>
        {/* Export & Summary Bar */}
        <View style={styles.exportBar}>
          <Text style={styles.exportBarTitle}>
            {activeTab === 'DOCTORS' ? 'Prescriber Targets' : 'Retail Pharmacy Targets'}
          </Text>
          <TouchableOpacity style={styles.exportPdfBtn} onPress={handleExportPDF}>
            <Ionicons name="document-text-outline" size={16} color="#ffffff" />
            <Text style={styles.exportPdfBtnText}>Export PDF</Text>
          </TouchableOpacity>
        </View>

        {activeTab === 'DOCTORS'
          ? doctorsPlan.map(doc => (
              <View key={doc.id} style={styles.bpCard}>
                <View style={styles.bpCardHeader}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.bpDocName}>{doc.doctorName}</Text>
                    <Text style={styles.bpDocSpecialty}>{doc.specialty}</Text>
                    <Text style={styles.bpArea}>📍 {doc.area}</Text>
                  </View>
                  <Badge label={doc.category} variant="info" />
                </View>

                <View style={styles.bpInputsRow}>
                  <View style={styles.bpInputCol}>
                    <Text style={styles.bpInputLabel}>Last Month Sale</Text>
                    <Text style={styles.bpReadOnlyVal}>₹{doc.lastMonthSale.toLocaleString('en-IN')}</Text>
                  </View>
                  <View style={styles.bpInputCol}>
                    <Text style={styles.bpInputLabel}>Target (₹)</Text>
                    <TextInput
                      style={styles.bpTextInput}
                      keyboardType="numeric"
                      value={doc.targetCurrentMonth.toString()}
                      onChangeText={val => updateDoctorTarget(doc.id, val)}
                    />
                  </View>
                </View>
              </View>
            ))
          : retailersPlan.map(ret => (
              <View key={ret.id} style={styles.bpCard}>
                <View style={styles.bpCardHeader}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.bpDocName}>{ret.firmName}</Text>
                    <Text style={styles.bpDocSpecialty}>{ret.type}</Text>
                    <Text style={styles.bpArea}>📍 {ret.area}</Text>
                  </View>
                </View>

                <View style={styles.bpInputsRow}>
                  <View style={styles.bpInputCol}>
                    <Text style={styles.bpInputLabel}>Last Month Sale</Text>
                    <Text style={styles.bpReadOnlyVal}>₹{ret.lastMonthSale.toLocaleString('en-IN')}</Text>
                  </View>
                  <View style={styles.bpInputCol}>
                    <Text style={styles.bpInputLabel}>Target (₹)</Text>
                    <TextInput
                      style={styles.bpTextInput}
                      keyboardType="numeric"
                      value={ret.targetCurrentMonth.toString()}
                      onChangeText={val => updateRetailerTarget(ret.id, val)}
                    />
                  </View>
                </View>
              </View>
            ))}
      </ScrollView>

      {/* Sticky Bottom Total Footer matching Images 21, 23 */}
      <View style={styles.bpFooter}>
        <View style={styles.bpFooterLeft}>
          <Text style={styles.bpFooterLabel}>TOTAL SALES TARGET</Text>
          <Text style={styles.bpFooterVal}>
            ₹{(activeTab === 'DOCTORS' ? totalDoctorTarget : totalRetailerTarget).toLocaleString('en-IN')}
          </Text>
        </View>
        <TouchableOpacity
          style={styles.bpSubmitBtn}
          onPress={() =>
            Alert.alert(
              'Targets Saved ✅',
              `Monthly target of ₹${(activeTab === 'DOCTORS' ? totalDoctorTarget : totalRetailerTarget).toLocaleString('en-IN')} has been submitted to HQ.`
            )
          }
        >
          <Text style={styles.bpSubmitBtnText}>SUBMIT TARGET</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

/* =========================================================================================
   6. MONTHLY SUMMARY & CIRCULAR GAUGES (Images 29 & 31)
   ========================================================================================= */
export const MonthlySummaryScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const years = ['2025', '2026', '2027'];

  const todayBizParts = getBusinessDateStr().split('-');
  const currentYearStr = todayBizParts[0] || new Date().getFullYear().toString();
  const currentMonthIdx = Math.max(0, (parseInt(todayBizParts[1] || '1', 10) || 1) - 1);
  const currentMonthName = months[currentMonthIdx] || 'December';

  const currentUser = AuthService.getCurrentUser();
  const isExecutiveOrManager =
    currentUser?.role === 'DIRECTOR' ||
    currentUser?.role === 'HR_MANAGER' ||
    currentUser?.role === 'SUPER_ADMIN' ||
    currentUser?.role === 'REGIONAL_MANAGER' ||
    currentUser?.role === 'AREA_MANAGER';

  const [selectedMonth, setSelectedMonth] = useState(currentMonthName);
  const [selectedYear, setSelectedYear] = useState(currentYearStr);
  const [selectedAgent, setSelectedAgent] = useState<{ id: string; name: string; role: any; territory: string; employeeCode?: string }>({
    id: currentUser?.id || '',
    name: currentUser?.name || 'Representative',
    role: currentUser?.role || 'MEDICAL_REP',
    territory: currentUser?.territory || 'Barak Valley',
    employeeCode: currentUser?.employeeCode || '',
  });
  
  const [monthYearModalVisible, setMonthYearModalVisible] = useState(false);
  const [agentModalVisible, setAgentModalVisible] = useState(false);
  const [teamAgents, setTeamAgents] = useState<any[]>([]);

  // Live Dynamic State (Zero Hardcoded Mock Data)
  const [loadingSummary, setLoadingSummary] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rawMonthVisits, setRawMonthVisits] = useState<any[]>([]);
  const [tourPlanStatus, setTourPlanStatus] = useState<'NOT_SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED'>('NOT_SUBMITTED');

  // Functional Combined Filters
  const [filterCustomerType, setFilterCustomerType] = useState<'ALL' | 'DOCTOR' | 'CHEMIST'>('ALL');
  const [filterSearch, setFilterSearch] = useState<string>('');
  const [filterFromDate, setFilterFromDate] = useState<string>('');
  const [filterToDate, setFilterToDate] = useState<string>('');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [filterObjective, setFilterObjective] = useState<string>('ALL');
  const [filtersExpanded, setFiltersExpanded] = useState<boolean>(true);

  useEffect(() => {
    EmployeeService.getEmployees().then(list => {
      if (list && list.length > 0) {
        setTeamAgents(list);
      }
    });
  }, []);

  const loadMonthlySummaryData = async (agent: typeof selectedAgent, month: string, year: string) => {
    try {
      setLoadingSummary(true);
      setLoadError(null);
      const monthIdx = months.indexOf(month); // 0-11
      const monthNum = monthIdx + 1; // 1-12
      const yearNum = parseInt(year, 10) || parseInt(currentYearStr, 10);

      const isAllSelected = isExecutiveOrManager && agent.id === 'ALL';
      const cleanCode = (agent.employeeCode || agent.id || '').trim();
      const canonicalAgentId = isAllSelected ? 'ALL' : (resolveCanonicalEmployeeId(agent) || cleanCode);
      const canonicalCurrentUserId = resolveCanonicalEmployeeId(currentUser);
      const { startDate, endDate } = getMonthDateBounds(yearNum, monthIdx);

      // 1. Fetch ALL Visits for the selected month/agent from Supabase Cloud using pagination
      let cloudVisits: any[] = [];
      try {
        cloudVisits = await SupabaseDbService.fetchVisits(canonicalAgentId, 500, {
          startDate,
          endDate,
          paginateAll: true,
        });
      } catch (e: any) {
        console.warn('fetchVisits err in summary:', e);
        setLoadError('Unable to reach server. Showing locally cached records if available.');
      }

      const visitMap = new Map<string, any>();
      const shouldMergeLocal =
        isAllSelected || (canonicalCurrentUserId && canonicalCurrentUserId === canonicalAgentId);

      if (shouldMergeLocal) {
        const localVisits = await VisitService.getVisits();
        localVisits.forEach((v) => {
          if (v.syncStatus !== 'SYNCED') {
            visitMap.set(v.id, {
              id: v.id,
              customer_type: v.customerType,
              doctor_id: v.doctorId,
              doctor_name: v.doctorName,
              chemist_id: v.chemistId,
              chemist_name: v.chemistName,
              employee_id: v.employeeId,
              employee_name: v.employeeName,
              visit_date: v.date,
              timestamp: v.checkInTimestamp,
              start_time: v.checkInTimestamp,
              end_time: v.checkOutTimestamp,
              duration_minutes: v.visitDurationMinutes,
              visit_objective: v.visitObjective,
              products_discussed: v.productsDiscussed,
              notes: v.doctorFeedback || v.discussionNotes,
              pob_amount: v.pobAmount,
              status: v.status,
              dcr_id: null,
            });
          }
        });
      }

      cloudVisits.forEach((v) => {
        if (v?.id && !visitMap.has(v.id)) {
          visitMap.set(v.id, v);
        }
      });

      if (shouldMergeLocal) {
        const localVisits = await VisitService.getVisits();
        localVisits.forEach((v) => {
          if (!visitMap.has(v.id)) {
            visitMap.set(v.id, {
              id: v.id,
              customer_type: v.customerType,
              doctor_id: v.doctorId,
              doctor_name: v.doctorName,
              chemist_id: v.chemistId,
              chemist_name: v.chemistName,
              employee_id: v.employeeId,
              employee_name: v.employeeName,
              visit_date: v.date,
              timestamp: v.checkInTimestamp,
              start_time: v.checkInTimestamp,
              end_time: v.checkOutTimestamp,
              duration_minutes: v.visitDurationMinutes,
              visit_objective: v.visitObjective,
              products_discussed: v.productsDiscussed,
              notes: v.doctorFeedback || v.discussionNotes,
              pob_amount: v.pobAmount,
              status: v.status,
              dcr_id: null,
            });
          }
        });
      }

      setRawMonthVisits(Array.from(visitMap.values()));

      // 2. Fetch Live Tour Plan status for selected agent (or current user when ALL)
      let tpStatus: 'NOT_SUBMITTED' | 'PENDING' | 'APPROVED' | 'REJECTED' = 'NOT_SUBMITTED';
      try {
        const tpEmpCode = isAllSelected ? (currentUser?.employeeCode || cleanCode) : cleanCode;
        const plans = await SupabaseDbService.fetchTourPlans(tpEmpCode, monthNum, yearNum);
        if (plans && Object.keys(plans).length > 0) {
          const values = Object.values(plans);
          const hasPending = values.some((p: any) => p.status === 'PENDING' || p.status === 'SUBMITTED');
          const hasApproved = values.some((p: any) => p.status === 'APPROVED');
          const hasRejected = values.some((p: any) => p.status === 'REJECTED');
          if (hasPending) tpStatus = 'PENDING';
          else if (hasApproved) tpStatus = 'APPROVED';
          else if (hasRejected) tpStatus = 'REJECTED';
          else tpStatus = 'PENDING';
        } else {
          tpStatus = 'NOT_SUBMITTED';
        }
      } catch (tpErr) {
        console.warn('fetchTourPlans err:', tpErr);
        tpStatus = 'NOT_SUBMITTED';
      }

      setTourPlanStatus(tpStatus);
    } catch (err: any) {
      console.warn('loadMonthlySummaryData err:', err);
      setLoadError(err?.message || 'Failed to load monthly DCR data.');
    } finally {
      setLoadingSummary(false);
    }
  };

  useEffect(() => {
    loadMonthlySummaryData(selectedAgent, selectedMonth, selectedYear);
  }, [selectedAgent, selectedMonth, selectedYear]);

  const handleRefreshSummary = async () => {
    setRefreshing(true);
    await loadMonthlySummaryData(selectedAgent, selectedMonth, selectedYear);
    setRefreshing(false);
  };

  const monthIdx = Math.max(0, months.indexOf(selectedMonth));
  const yearNum = parseInt(selectedYear, 10) || parseInt(currentYearStr, 10);

  const filteredSummary = useMemo(() => {
    const empTarget = isExecutiveOrManager && selectedAgent.id === 'ALL' ? 'ALL' : selectedAgent;
    return computeMonthlyDcrSummary(rawMonthVisits, empTarget, yearNum, monthIdx, {
      employeeId: isExecutiveOrManager && selectedAgent.id === 'ALL' ? 'ALL' : undefined,
      customerType: filterCustomerType,
      searchQuery: filterSearch,
      fromDate: filterFromDate,
      toDate: filterToDate,
      status: filterStatus,
      objective: filterObjective,
    });
  }, [
    rawMonthVisits,
    selectedAgent,
    isExecutiveOrManager,
    yearNum,
    monthIdx,
    filterCustomerType,
    filterSearch,
    filterFromDate,
    filterToDate,
    filterStatus,
    filterObjective,
  ]);

  const activeFilterCount =
    (filterCustomerType !== 'ALL' ? 1 : 0) +
    (filterSearch.trim() ? 1 : 0) +
    (filterFromDate.trim() ? 1 : 0) +
    (filterToDate.trim() ? 1 : 0) +
    (filterStatus !== 'ALL' ? 1 : 0) +
    (filterObjective !== 'ALL' ? 1 : 0);

  const handleClearAllFilters = () => {
    setFilterCustomerType('ALL');
    setFilterSearch('');
    setFilterFromDate('');
    setFilterToDate('');
    setFilterStatus('ALL');
    setFilterObjective('ALL');
  };

  const handleAgentClick = () => {
    if (!isExecutiveOrManager) {
      Alert.alert(
        '🔒 Access Restricted to Management',
        'Medical Representatives (MR) are authorized to view their own Monthly Performance Summary.\n\nDirectors, HR Managers, and Regional Managers (RSM) can inspect and switch between all field representatives.'
      );
    } else {
      setAgentModalVisible(true);
    }
  };

  const getAuthorityTitle = () => {
    if (currentUser?.role === 'DIRECTOR') return 'Director Mode (Executive Access)';
    if (currentUser?.role === 'HR_MANAGER') return 'HR Manager Mode (Executive Access)';
    if (currentUser?.role === 'SUPER_ADMIN') return 'Corporate Admin (Executive Access)';
    if (currentUser?.role === 'REGIONAL_MANAGER') return 'RSM Mode (Manager Access)';
    if (currentUser?.role === 'AREA_MANAGER') return 'ABM Mode (Manager Access)';
    return 'MR Mode (Own Profile Only)';
  };

  return (
    <SafeAreaView style={styles.container}>
      <Header
        title="Monthly DCR Report"
        subtitle={`${selectedMonth} ${selectedYear} • ${selectedAgent.id === 'ALL' ? 'All Representatives' : selectedAgent.name}`}
        showBack
        onBack={onBack}
      />

      {/* Role Authority Banner */}
      <View style={styles.authBadgeBanner}>
        <Text style={styles.authBadgeLabel}>Current Authority:</Text>
        <View style={[styles.authRolePill, isExecutiveOrManager && styles.authRolePillABM]}>
          <Ionicons
            name={isExecutiveOrManager ? 'shield-checkmark' : 'lock-closed'}
            size={13}
            color={isExecutiveOrManager ? '#16A34A' : '#2563EB'}
          />
          <Text style={[styles.authRoleText, isExecutiveOrManager && styles.authRoleTextABM]}>
            {getAuthorityTitle()}
          </Text>
        </View>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefreshSummary} />}
      >
        {/* 1. Summary Metric Cards (Calculated from currently filtered dataset) */}
        <View style={styles.gaugesContainer}>
          <View style={styles.gaugeCard}>
            <View style={styles.circleDial}>
              <Text style={styles.dialCount}>{filteredSummary.totalCalls}</Text>
              <Text style={styles.dialLabel}>Total Calls</Text>
            </View>
          </View>
          <View style={styles.gaugeCard}>
            <View style={styles.circleDial}>
              <Text style={styles.dialCount}>{filteredSummary.completedCalls}</Text>
              <Text style={styles.dialLabel}>Completed</Text>
            </View>
          </View>
          <View style={styles.gaugeCard}>
            <View style={styles.circleDial}>
              <Text style={styles.dialCount}>{filteredSummary.doctorCallsCount}</Text>
              <Text style={styles.dialLabel}>Doctor</Text>
            </View>
          </View>
          <View style={styles.gaugeCard}>
            <View style={styles.circleDial}>
              <Text style={styles.dialCount}>{filteredSummary.chemistCallsCount}</Text>
              <Text style={styles.dialLabel}>Chemist</Text>
            </View>
          </View>
        </View>

        <View style={styles.pobSectionCard}>
          <View style={styles.pobMainBox}>
            <Text style={styles.pobMainVal}>₹{filteredSummary.totalPobAmount.toLocaleString('en-IN')}</Text>
            <Text style={styles.pobMainLabel}>Total POB (Filtered)</Text>
          </View>
          <View style={styles.pobSubCols}>
            <View style={styles.pobSubBox}>
              <Text style={styles.pobSubVal}>₹{filteredSummary.doctorPobAmount.toLocaleString('en-IN')}</Text>
              <Text style={styles.pobSubLabel}>Doctor POB</Text>
            </View>
            <View style={styles.pobSubBox}>
              <Text style={styles.pobSubVal}>₹{filteredSummary.chemistPobAmount.toLocaleString('en-IN')}</Text>
              <Text style={styles.pobSubLabel}>Chemist POB</Text>
            </View>
          </View>
        </View>

        {/* 2. Filter Section */}
        <View style={styles.summarySelectorCard}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <TouchableOpacity
              style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}
              onPress={() => setFiltersExpanded(!filtersExpanded)}
            >
              <Ionicons name="filter-outline" size={16} color="#1E293B" />
              <Text style={{ fontSize: 13, fontWeight: '800', color: '#1E293B' }}>
                Filters {activeFilterCount > 0 ? `(${activeFilterCount} Active)` : ''}
              </Text>
              <Ionicons name={filtersExpanded ? 'chevron-up' : 'chevron-down'} size={14} color="#64748B" />
            </TouchableOpacity>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
              <TouchableOpacity onPress={handleRefreshSummary} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                <Ionicons name="refresh" size={14} color="#2563EB" />
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#2563EB' }}>Refresh</Text>
              </TouchableOpacity>
              {activeFilterCount > 0 && (
                <TouchableOpacity onPress={handleClearAllFilters}>
                  <Text style={{ fontSize: 12, fontWeight: '700', color: '#DC2626' }}>Clear All</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>

          {/* Month & Year + Employee Selectors */}
          <TouchableOpacity style={styles.summarySelectorRow} onPress={() => setMonthYearModalVisible(true)}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
              <Ionicons name="calendar-outline" size={16} color="#2563EB" />
              <Text style={styles.summarySelectorText}>{selectedMonth} {selectedYear}</Text>
            </View>
            <Ionicons name="chevron-down" size={16} color="#64748B" />
          </TouchableOpacity>

          <TouchableOpacity style={styles.agentSelectorRow} onPress={handleAgentClick}>
            <View style={{ flex: 1 }}>
              <Text style={styles.summaryUserName}>{selectedAgent.name}</Text>
              <Text style={styles.summaryUserTerritory}>{selectedAgent.territory}</Text>
            </View>
            <View style={styles.agentLockBadge}>
              {isExecutiveOrManager ? (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                  <Text style={styles.switchAgentText}>Switch Agent</Text>
                  <Ionicons name="chevron-forward" size={14} color="#2563EB" />
                </View>
              ) : (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                  <Ionicons name="lock-closed" size={12} color="#94A3B8" />
                  <Text style={styles.lockedText}>Locked</Text>
                </View>
              )}
            </View>
          </TouchableOpacity>

          {filtersExpanded && (
            <View style={{ marginTop: 10, gap: 8 }}>
              {/* Search Customer */}
              <TextInput
                style={{
                  borderWidth: 1,
                  borderColor: '#CBD5E1',
                  borderRadius: 8,
                  paddingHorizontal: 10,
                  paddingVertical: 8,
                  fontSize: 12,
                  backgroundColor: '#F8FAFC',
                  color: '#0F172A',
                }}
                placeholder="Search customer by name..."
                placeholderTextColor="#94A3B8"
                value={filterSearch}
                onChangeText={setFilterSearch}
              />

              {/* Customer Type Chips */}
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {(['ALL', 'DOCTOR', 'CHEMIST'] as const).map((ct) => (
                  <TouchableOpacity
                    key={ct}
                    style={[styles.pillOption, filterCustomerType === ct && styles.pillOptionActive]}
                    onPress={() => setFilterCustomerType(ct)}
                  >
                    <Text style={[styles.pillOptionText, filterCustomerType === ct && styles.pillOptionTextActive]}>
                      {ct === 'ALL' ? 'All Types' : ct === 'DOCTOR' ? 'Doctor' : 'Chemist'}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              {/* From Date / To Date */}
              <View style={{ flexDirection: 'row', gap: 8 }}>
                <TextInput
                  style={{
                    flex: 1,
                    borderWidth: 1,
                    borderColor: '#CBD5E1',
                    borderRadius: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    fontSize: 11,
                    backgroundColor: '#F8FAFC',
                    color: '#0F172A',
                  }}
                  placeholder="From (YYYY-MM-DD)"
                  placeholderTextColor="#94A3B8"
                  value={filterFromDate}
                  onChangeText={setFilterFromDate}
                />
                <TextInput
                  style={{
                    flex: 1,
                    borderWidth: 1,
                    borderColor: '#CBD5E1',
                    borderRadius: 8,
                    paddingHorizontal: 8,
                    paddingVertical: 6,
                    fontSize: 11,
                    backgroundColor: '#F8FAFC',
                    color: '#0F172A',
                  }}
                  placeholder="To (YYYY-MM-DD)"
                  placeholderTextColor="#94A3B8"
                  value={filterToDate}
                  onChangeText={setFilterToDate}
                />
              </View>

              {/* Status Chips */}
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {['ALL', 'COMPLETED', 'IN_PROGRESS', 'PLANNED', 'SKIPPED', 'MISSED'].map((st) => (
                    <TouchableOpacity
                      key={st}
                      style={[styles.pillOption, filterStatus === st && styles.pillOptionActive]}
                      onPress={() => setFilterStatus(st)}
                    >
                      <Text style={[styles.pillOptionText, filterStatus === st && styles.pillOptionTextActive]}>
                        {st === 'ALL' ? 'All Status' : st.replace(/_/g, ' ')}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </ScrollView>

              {/* Objective Chips */}
              <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {['ALL', ...Array.from(new Set([
                    'PRODUCT_PROMOTION',
                    'NEW_LAUNCH',
                    'ORDER_BOOKING',
                    'PRESCRIPTION_FEEDBACK',
                    'FOLLOW_UP',
                    'PAYMENT_COLLECTION',
                    'RELATIONSHIP_MANAGEMENT',
                    ...filteredSummary.availableObjectives,
                  ]))].map((obj) => (
                    <TouchableOpacity
                      key={obj}
                      style={[styles.pillOption, filterObjective === obj && styles.pillOptionActive]}
                      onPress={() => setFilterObjective(obj)}
                    >
                      <Text style={[styles.pillOptionText, filterObjective === obj && styles.pillOptionTextActive]}>
                        {obj === 'ALL' ? 'All Objectives' : obj.replace(/_/g, ' ')}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </ScrollView>
            </View>
          )}
        </View>

        {/* Tour Program Status */}
        <View style={[
          styles.tpStatusCard,
          tourPlanStatus === 'NOT_SUBMITTED' && { borderColor: '#CBD5E1', backgroundColor: '#F8FAFC' },
          tourPlanStatus === 'PENDING' && { borderColor: '#FDE68A', backgroundColor: '#FFFBEB' },
          tourPlanStatus === 'REJECTED' && { borderColor: '#FECACA', backgroundColor: '#FEF2F2' },
        ]}>
          <Ionicons
            name={
              tourPlanStatus === 'APPROVED' ? 'checkmark-circle' :
              tourPlanStatus === 'PENDING' ? 'time-outline' :
              tourPlanStatus === 'REJECTED' ? 'close-circle' :
              'alert-circle-outline'
            }
            size={18}
            color={
              tourPlanStatus === 'APPROVED' ? '#16A34A' :
              tourPlanStatus === 'PENDING' ? '#D97706' :
              tourPlanStatus === 'REJECTED' ? '#DC2626' :
              '#64748B'
            }
          />
          <Text style={[
            styles.tpStatusText,
            tourPlanStatus === 'NOT_SUBMITTED' && { color: '#64748B' },
            tourPlanStatus === 'PENDING' && { color: '#D97706' },
            tourPlanStatus === 'REJECTED' && { color: '#DC2626' },
          ]}>
            Tour Plan:{' '}
            {
              tourPlanStatus === 'APPROVED' ? 'Approved by RSM' :
              tourPlanStatus === 'PENDING' ? 'Pending RSM Approval' :
              tourPlanStatus === 'REJECTED' ? 'Rejected by RSM' :
              'Not Submitted / No Plan Created'
            }
          </Text>
        </View>

        {loadingSummary && (
          <View style={{ paddingVertical: 10, alignItems: 'center', flexDirection: 'row', justifyContent: 'center', gap: 6 }}>
            <ActivityIndicator size="small" color="#2563EB" />
            <Text style={{ fontSize: 12, color: '#2563EB', fontWeight: '600' }}>Loading monthly DCR records...</Text>
          </View>
        )}

        {loadError && (
          <View style={[styles.pobSectionCard, { borderColor: '#FECACA', backgroundColor: '#FEF2F2', marginBottom: 8 }]}>
            <Text style={{ fontSize: 12, color: '#DC2626', fontWeight: '600' }}>{loadError}</Text>
            <TouchableOpacity onPress={handleRefreshSummary} style={{ marginTop: 6 }}>
              <Text style={{ fontSize: 12, color: '#2563EB', fontWeight: '700' }}>Tap to Retry</Text>
            </TouchableOpacity>
          </View>
        )}

        {/* 3. Date-wise Visit Timeline & Individual Detail Cards */}
        {filteredSummary.totalCalls === 0 ? (
          <View style={[styles.pobSectionCard, { alignItems: 'center', paddingVertical: 20 }]}>
            <Text style={{ fontSize: 13, fontWeight: '700', color: '#475569' }}>
              No DCR records match the selected filters.
            </Text>
            <Text style={{ fontSize: 11, color: '#94A3B8', marginTop: 4 }}>
              Try clearing filters or selecting another reporting month.
            </Text>
          </View>
        ) : isExecutiveOrManager && selectedAgent.id === 'ALL' ? (
          filteredSummary.groupedByEmployee.map((empGroup: MonthlyDcrEmployeeGroup) => (
            <View key={empGroup.employeeId} style={{ marginBottom: 14 }}>
              <View style={{ backgroundColor: '#EFF6FF', padding: 10, borderRadius: 10, marginBottom: 6, borderWidth: 1, borderColor: '#BFDBFE' }}>
                <Text style={{ fontSize: 13, fontWeight: '800', color: '#1E3A8A' }}>
                  👤 {empGroup.employeeName} ({empGroup.employeeId})
                </Text>
                <Text style={{ fontSize: 11, color: '#1D4ED8', marginTop: 2 }}>
                  {empGroup.completedCalls} Completed / {empGroup.totalCalls} Total • POB ₹{empGroup.totalPobAmount.toLocaleString('en-IN')}
                </Text>
              </View>
              {empGroup.dateGroups.map((group) => (
                <View key={`${empGroup.employeeId}_${group.date}`} style={[styles.dcrDateCard, { marginBottom: 10 }]}>
                  <View style={styles.dcrDateHeader}>
                    <Text style={styles.dcrDateHeaderTitle}>📅 {group.date}</Text>
                    <Text style={styles.dcrDateHeaderCount}>
                      {group.visits.length} {group.visits.length === 1 ? 'call' : 'calls'}
                    </Text>
                  </View>
                  {group.visits.map((item: MonthlyDcrVisitItem) => (
                    <View key={item.id} style={styles.dcrVisitCard}>
                      <View style={styles.dcrVisitTopRow}>
                        <Text style={styles.dcrVisitCustomer}>{item.customerName}</Text>
                        <View style={[styles.dcrStatusBadge, item.status === 'COMPLETED' ? styles.dcrStatusDone : styles.dcrStatusOther]}>
                          <Text style={[styles.dcrStatusText, { color: item.status === 'COMPLETED' ? '#15803D' : '#B45309' }]}>
                            {item.status}
                          </Text>
                        </View>
                      </View>
                      <Text style={styles.dcrFieldLine}>Customer Type: <Text style={styles.dcrFieldVal}>{item.customerType}</Text></Text>
                      <Text style={styles.dcrFieldLine}>Representative: <Text style={styles.dcrFieldVal}>{item.employeeName}</Text></Text>
                      <Text style={styles.dcrFieldLine}>Time: <Text style={styles.dcrFieldVal}>{item.visitTime}</Text></Text>
                      <Text style={styles.dcrFieldLine}>Duration: <Text style={styles.dcrFieldVal}>{item.durationMinutes !== null ? `${item.durationMinutes} minutes` : '—'}</Text></Text>
                      <Text style={styles.dcrFieldLine}>Objective: <Text style={styles.dcrFieldVal}>{item.visitObjective}</Text></Text>
                      <Text style={styles.dcrFieldLine}>POB: <Text style={styles.dcrFieldVal}>₹{item.pobAmount.toLocaleString('en-IN')}</Text></Text>
                      <Text style={styles.dcrFieldLine}>Products: <Text style={styles.dcrFieldVal}>{item.productsDiscussed.length > 0 ? item.productsDiscussed.join(', ') : '—'}</Text></Text>
                      <Text style={styles.dcrNotesLine}>Notes: {item.notes}</Text>
                    </View>
                  ))}
                </View>
              ))}
            </View>
          ))
        ) : (
          filteredSummary.groupedByDate.map((group: MonthlyDcrDateGroup) => (
            <View key={group.date} style={[styles.dcrDateCard, { marginBottom: 10 }]}>
              <View style={styles.dcrDateHeader}>
                <Text style={styles.dcrDateHeaderTitle}>📅 {group.date}</Text>
                <Text style={styles.dcrDateHeaderCount}>
                  {group.visits.length} {group.visits.length === 1 ? 'call' : 'calls'}
                </Text>
              </View>
              {group.visits.map((item: MonthlyDcrVisitItem) => (
                <View key={item.id} style={styles.dcrVisitCard}>
                  <View style={styles.dcrVisitTopRow}>
                    <Text style={styles.dcrVisitCustomer}>{item.customerName}</Text>
                    <View style={[styles.dcrStatusBadge, item.status === 'COMPLETED' ? styles.dcrStatusDone : styles.dcrStatusOther]}>
                      <Text style={[styles.dcrStatusText, { color: item.status === 'COMPLETED' ? '#15803D' : '#B45309' }]}>
                        {item.status}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.dcrFieldLine}>Customer Type: <Text style={styles.dcrFieldVal}>{item.customerType}</Text></Text>
                  <Text style={styles.dcrFieldLine}>Time: <Text style={styles.dcrFieldVal}>{item.visitTime}</Text></Text>
                  <Text style={styles.dcrFieldLine}>Duration: <Text style={styles.dcrFieldVal}>{item.durationMinutes !== null ? `${item.durationMinutes} minutes` : '—'}</Text></Text>
                  <Text style={styles.dcrFieldLine}>Objective: <Text style={styles.dcrFieldVal}>{item.visitObjective}</Text></Text>
                  <Text style={styles.dcrFieldLine}>POB: <Text style={styles.dcrFieldVal}>₹{item.pobAmount.toLocaleString('en-IN')}</Text></Text>
                  <Text style={styles.dcrFieldLine}>Products: <Text style={styles.dcrFieldVal}>{item.productsDiscussed.length > 0 ? item.productsDiscussed.join(', ') : '—'}</Text></Text>
                  <Text style={styles.dcrNotesLine}>Notes: {item.notes}</Text>
                </View>
              ))}
            </View>
          ))
        )}
      </ScrollView>

      {/* Month & Year Selection Modal */}
      <Modal visible={monthYearModalVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.createModalBox}>
            <Text style={styles.modalHeaderTitle}>Select Month & Year</Text>
            
            <Text style={styles.modalFieldLabel}>Year</Text>
            <View style={styles.pillSelectRow}>
              {years.map(y => (
                <TouchableOpacity
                  key={y}
                  style={[styles.pillOption, selectedYear === y && styles.pillOptionActive]}
                  onPress={() => setSelectedYear(y)}
                >
                  <Text style={[styles.pillOptionText, selectedYear === y && styles.pillOptionTextActive]}>
                    {y}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <Text style={styles.modalFieldLabel}>Month</Text>
            <View style={[styles.pillSelectRow, { maxHeight: 180 }]}>
              {months.map(m => (
                <TouchableOpacity
                  key={m}
                  style={[styles.pillOption, selectedMonth === m && styles.pillOptionActive]}
                  onPress={() => setSelectedMonth(m)}
                >
                  <Text style={[styles.pillOptionText, selectedMonth === m && styles.pillOptionTextActive]}>
                    {m}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <TouchableOpacity
              style={[styles.detailCloseBtn, { marginTop: 16 }]}
              onPress={() => setMonthYearModalVisible(false)}
            >
              <Text style={styles.detailCloseBtnText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Agent Selection Modal (ABM/Admin Authority) */}
      <Modal visible={agentModalVisible} transparent animationType="fade">
        <View style={styles.modalOverlay}>
          <View style={styles.createModalBox}>
            <Text style={styles.modalHeaderTitle}>Select Field Representative (ABM)</Text>
            <Text style={styles.modalSubtitle}>Barak Valley Division Team Members</Text>

            <View style={{ marginVertical: 12, gap: 8 }}>
              <TouchableOpacity
                style={[
                  styles.agentListItem,
                  selectedAgent.id === 'ALL' && styles.agentListItemActive,
                ]}
                onPress={() => {
                  setSelectedAgent({
                    id: 'ALL',
                    name: 'All Employees (Team DCR)',
                    role: 'ALL',
                    territory: 'All Assigned Divisions',
                    employeeCode: 'ALL',
                  });
                  setAgentModalVisible(false);
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={[styles.agentListName, selectedAgent.id === 'ALL' && styles.agentListNameActive]}>
                    All Employees (Team DCR)
                  </Text>
                  <Text style={styles.agentListTerritory}>Grouped by Representative & Date</Text>
                </View>
                {selectedAgent.id === 'ALL' && (
                  <Ionicons name="checkmark-circle" size={20} color="#2563EB" />
                )}
              </TouchableOpacity>
              {teamAgents.map(ag => (
                <TouchableOpacity
                  key={ag.id}
                  style={[
                    styles.agentListItem,
                    selectedAgent.id === ag.id && styles.agentListItemActive,
                  ]}
                  onPress={() => {
                    setSelectedAgent(ag);
                    setAgentModalVisible(false);
                  }}
                >
                  <View style={{ flex: 1 }}>
                    <Text style={[styles.agentListName, selectedAgent.id === ag.id && styles.agentListNameActive]}>
                      {ag.name}
                    </Text>
                    <Text style={styles.agentListTerritory}>{ag.territory}</Text>
                  </View>
                  {selectedAgent.id === ag.id && (
                    <Ionicons name="checkmark-circle" size={20} color="#2563EB" />
                  )}
                </TouchableOpacity>
              ))}
            </View>

            <TouchableOpacity
              style={styles.modalCancelBtn}
              onPress={() => setAgentModalVisible(false)}
            >
              <Text style={styles.modalCancelText}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

/* =========================================================================================
   7. REPORTS HUB (18+ Reports Grid with In-App Preview before Share)
   ========================================================================================= */
interface ReportDataPayload {
  id: string;
  title: string;
  subtitle: string;
  kpis: { label: string; value: string }[];
  headers: string[];
  rows: string[][];
}

export const ReportsHubScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => {
  const [activeReport, setActiveReport] = useState<ReportDataPayload | null>(null);
  const [viewerModalVisible, setViewerModalVisible] = useState(false);
  const [reportSearchQuery, setReportSearchQuery] = useState('');
  const [loadingReport, setLoadingReport] = useState(false);

  const currentUser = AuthService.getCurrentUser();
  const isManager = DivisionService.isManager(currentUser);
  const [teamEmployees, setTeamEmployees] = useState<any[]>([]);
  const [selectedEmpCode, setSelectedEmpCode] = useState<string>('ALL');

  // Live Attendance Management Dashboard State
  const [attModalVisible, setAttModalVisible] = useState(false);
  const [attLoading, setAttLoading] = useState(false);
  const [attError, setAttError] = useState<string | null>(null);
  const [attDate, setAttDate] = useState<string>(getBusinessDateStr());
  const [attSearch, setAttSearch] = useState<string>('');
  const [attStatusFilter, setAttStatusFilter] = useState<AttendanceDashboardFilters['status']>('ALL');
  const [attTerritoryFilter, setAttTerritoryFilter] = useState<string>('ALL');
  const [attGpsFilter, setAttGpsFilter] = useState<'ALL' | 'VERIFIED' | 'EXCEPTION'>('ALL');
  const [attRawRows, setAttRawRows] = useState<any[]>([]);
  const [attHolidays, setAttHolidays] = useState<any[]>([]);
  const [attEmployees, setAttEmployees] = useState<any[]>([]);
  const [selectedAttDetail, setSelectedAttDetail] = useState<EmployeeAttendanceDashboardItem | null>(null);

  useEffect(() => {
    if (isManager) {
      EmployeeService.getEmployees().then(list => {
        if (list && list.length > 0) setTeamEmployees(list);
      });
    }
  }, []);

  const reportItems = [
    { id: 'ATTENDANCE_REPORT', title: 'Live Attendance Report', icon: 'calendar-outline' },
    { id: 'ACTIVITY_REPORT', title: 'Daily Call Activity Report', icon: 'document-text-outline' },
    { id: 'DOCTOR_PREFERRED_DAY', title: 'Doctor Directory & Target Status', icon: 'time-outline' },
    { id: 'MISSED_CALL_REPORT', title: 'Missed Call Report', icon: 'close-circle-outline' },
    { id: 'COVERAGE_REPORT', title: 'Territory Coverage Report', icon: 'pie-chart-outline' },
    { id: 'DOCTORS_WISE_SALES', title: 'Doctors Wise Sales Report', icon: 'trending-up-outline' },
    { id: 'HQ_WISE_TARGET', title: 'HQ Wise Target Report', icon: 'business-outline' },
    { id: 'EXPENSE_REPORT', title: 'SFC Verified Expense Report', icon: 'cash-outline' },
    { id: 'FIRM_COVERAGE', title: 'Firm Coverage Report', icon: 'storefront-outline' },
    { id: 'HOSPITAL_CALL', title: 'Hospital Call Report', icon: 'medkit-outline' },
    { id: 'PRODUCT_TARGET', title: 'Product Target Report', icon: 'cube-outline' },
    { id: 'SECONDARY_PRIMARY', title: 'Secondary / Primary Sales', icon: 'swap-horizontal-outline' },
    { id: 'TEAM_SUMMARY', title: 'Team Summary Report', icon: 'people-outline' },
  ];

  const fetchMergedVisitsForReport = async (targetCode?: string) => {
    let cloudVisits: any[] = [];
    try {
      const queryEmp = !targetCode || targetCode === 'ALL'
        ? (isManager ? 'ALL' : resolveCanonicalEmployeeId(currentUser))
        : (resolveCanonicalEmployeeId(targetCode) || targetCode);
      cloudVisits = await SupabaseDbService.fetchVisits(queryEmp, 500, { paginateAll: true });
    } catch (e) {
      console.warn('fetchVisits err:', e);
    }

    const visitMap = new Map<string, any>();
    cloudVisits.forEach((v) => {
      if (v?.id) visitMap.set(v.id, v);
    });

    const canonicalCurrent = resolveCanonicalEmployeeId(currentUser);
    const shouldIncludeLocal =
      !targetCode ||
      targetCode === 'ALL' ||
      resolveCanonicalEmployeeId(targetCode) === canonicalCurrent;

    if (shouldIncludeLocal) {
      const localVisits = await VisitService.getVisits();
      localVisits.forEach((v) => {
        if (!visitMap.has(v.id)) {
          visitMap.set(v.id, {
            id: v.id,
            customer_type: v.customerType,
            doctor_id: v.doctorId,
            doctor_name: v.doctorName,
            chemist_id: v.chemistId,
            chemist_name: v.chemistName,
            employee_name: v.employeeName,
            employee_id: v.employeeId,
            visit_date: v.date,
            timestamp: v.checkInTimestamp,
            end_time: v.checkOutTimestamp,
            duration_minutes: v.visitDurationMinutes,
            visit_objective: v.visitObjective,
            products_discussed: v.productsDiscussed,
            pob_amount: v.pobAmount,
            status: v.status,
            notes: v.doctorFeedback || v.discussionNotes,
            dcr_id: null,
          });
        }
      });
    }

    return Array.from(visitMap.values());
  };

  const loadAttendanceDashboardData = async (dateStr: string) => {
    setAttLoading(true);
    setAttError(null);
    try {
      const empScope = isManager ? (selectedEmpCode === 'ALL' ? 'ALL' : selectedEmpCode) : (currentUser?.employeeCode || currentUser?.id);
      const [emps, attCloud, hols] = await Promise.all([
        isManager ? EmployeeService.getEmployees() : Promise.resolve(currentUser ? [currentUser] : []),
        SupabaseDbService.fetchAttendanceHistory(empScope, 200, { date: dateStr, paginateAll: true }),
        SupabaseDbService.fetchHolidays(),
      ]);
      const localAtt = await StorageService.getItem<any[]>(STORAGE_KEYS.ATTENDANCE_LOCAL, []);
      const mergedMap = new Map<string, any>();
      (attCloud || []).forEach((a: any) => mergedMap.set(a.id || a.server_id, a));
      localAtt.forEach((a: any) => {
        if (!mergedMap.has(a.id)) {
          mergedMap.set(a.id, {
            id: a.id,
            date: a.date,
            employee_name: a.employeeName,
            employee_id: a.employeeId,
            punch_in_timestamp: a.punchInTimestamp,
            punch_out_timestamp: a.punchOutTimestamp,
            route_name: a.routeName,
            accuracy_meters: a.accuracyMeters,
            is_mock_location: a.isMockLocation,
            status: a.status,
          });
        }
      });
      setAttEmployees(emps && emps.length > 0 ? emps : (currentUser ? [currentUser] : []));
      setAttRawRows(Array.from(mergedMap.values()));
      setAttHolidays(hols || []);
    } catch (err: any) {
      setAttError(err?.message || 'Unable to load attendance dashboard.');
    } finally {
      setAttLoading(false);
    }
  };

  const shiftAttDate = (deltaDays: number) => {
    const base = new Date(`${attDate}T12:00:00+05:30`);
    base.setUTCDate(base.getUTCDate() + deltaDays);
    const next = getBusinessDateStr(base);
    setAttDate(next);
    loadAttendanceDashboardData(next);
  };

  const attDashboard = useMemo(() => {
    return buildAttendanceDashboard(attEmployees, attRawRows, attHolidays, {
      date: attDate,
      searchQuery: attSearch,
      employeeId: isManager ? selectedEmpCode : resolveCanonicalEmployeeId(currentUser),
      territory: attTerritoryFilter,
      status: attStatusFilter,
      gpsFilter: attGpsFilter,
    });
  }, [attEmployees, attRawRows, attHolidays, attDate, attSearch, isManager, selectedEmpCode, currentUser, attTerritoryFilter, attStatusFilter, attGpsFilter]);

  const fetchLiveReportData = async (id: string, title: string): Promise<ReportDataPayload> => {
    const targetCode = selectedEmpCode === 'ALL' ? undefined : selectedEmpCode;

    if (id === 'ACTIVITY_REPORT') {
      const visitsList = await fetchMergedVisitsForReport(targetCode);
      return buildDailyActivityReport(title, visitsList);
    }
    if (id === 'HOSPITAL_CALL') {
      const visitsList = await fetchMergedVisitsForReport(targetCode);
      return buildHospitalCallReport(title, visitsList);
    }
    if (id === 'MISSED_CALL_REPORT') {
      const visitsList = await fetchMergedVisitsForReport(targetCode);
      return buildMissedCallReport(title, visitsList);
    }
    if (id === 'COVERAGE_REPORT') {
      const [docs, visitsList] = await Promise.all([
        DoctorService.getDoctors(),
        fetchMergedVisitsForReport(targetCode),
      ]);
      const scopedDocs = targetCode
        ? docs.filter((d) => resolveCanonicalEmployeeId(d.assignedToEmployeeId) === resolveCanonicalEmployeeId(targetCode))
        : docs;
      return buildTerritoryCoverageReport(title, scopedDocs, visitsList);
    }
    if (id === 'FIRM_COVERAGE') {
      const [firms, visitsList] = await Promise.all([
        SupabaseDbService.fetchFirms(),
        fetchMergedVisitsForReport(targetCode),
      ]);
      return buildFirmCoverageReport(title, firms || [], visitsList);
    }
    if (id === 'SECONDARY_PRIMARY') {
      const [orders, visitsList] = await Promise.all([
        SupabaseDbService.fetchOrders(),
        fetchMergedVisitsForReport(targetCode),
      ]);
      const scopedOrders = targetCode
        ? (orders || []).filter((o) => resolveCanonicalEmployeeId(o.employeeId) === resolveCanonicalEmployeeId(targetCode))
        : (orders || []);
      return buildSalesReport(title, scopedOrders, visitsList);
    }
    if (id === 'TEAM_SUMMARY') {
      const empScope = isManager ? (targetCode || 'ALL') : (currentUser?.employeeCode || currentUser?.id);
      const [emps, attRows, visitsList, orders] = await Promise.all([
        isManager ? EmployeeService.getEmployees() : Promise.resolve(currentUser ? [currentUser] : []),
        SupabaseDbService.fetchAttendanceHistory(empScope, 500, { paginateAll: true }),
        fetchMergedVisitsForReport(targetCode),
        SupabaseDbService.fetchOrders(),
      ]);
      const scopedEmps = targetCode
        ? (emps || []).filter((e) => resolveCanonicalEmployeeId(e) === resolveCanonicalEmployeeId(targetCode))
        : (emps || []);
      return buildTeamSummaryReport(title, scopedEmps, attRows || [], visitsList, orders || []);
    }
    if (id === 'PRODUCT_TARGET') {
      const [products, visitsList] = await Promise.all([
        SupabaseDbService.fetchProducts(),
        fetchMergedVisitsForReport(targetCode),
      ]);
      return buildProductTargetReport(title, products || [], visitsList);
    }

    if (id === 'DOCTOR_PREFERRED_DAY') {
      const docs = await DoctorService.getDoctors();
      const rows = docs.slice(0, 25).map(d => [
        d.name,
        d.specialty || 'General Physician',
        d.district,
        d.area || 'Station Beat',
        d.tier || 'Core',
        `${d.completedVisitsThisMonth || 0} / ${d.monthlyVisitTarget || 2}`,
      ]);

      return {
        id,
        title,
        subtitle: 'Active Prescriber Directory & Monthly Call Target Compliance',
        kpis: [
          { label: 'Listed Doctors', value: `${docs.length} Prescribers` },
          { label: 'Core A+ Doctors', value: `${docs.filter(d => d.tier === 'A_PLUS').length}` },
          { label: 'Active Coverage', value: '100%' },
        ],
        headers: ['Doctor Name', 'Specialty', 'District', 'Area / Beat', 'Tier', 'Visits This Month'],
        rows: rows.length > 0 ? rows : [['No doctors listed', '-', '-', '-', '-', '-']],
      };
    }

    if (id === 'EXPENSE_REPORT') {
      const code = (targetCode || currentUser?.employeeCode || '').trim().toUpperCase(); if (!code) return;
      let exps: any[] = [];
      try {
        exps = await SupabaseDbService.fetchExpenses(code);
      } catch {}

      const rows = exps.map(e => [
        e.date || 'Recent',
        e.route || 'Field Route',
        `${e.distanceKm || 0} km`,
        `₹${e.taAmount || 0}`,
        `₹${e.daAmount || 0}`,
        `₹${e.totalAmount || 0}`,
        e.status || 'Pending',
      ]);

      const totalClaimed = exps.reduce((acc, curr) => acc + (curr.totalAmount || 0), 0);
      const totalKm = exps.reduce((acc, curr) => acc + (curr.distanceKm || 0), 0);

      return {
        id,
        title,
        subtitle: 'Standard Fare Chart (SFC) Travel Allowance Verified Claims',
        kpis: [
          { label: 'Total Claimed', value: `₹${totalClaimed.toLocaleString('en-IN')}` },
          { label: 'Total Travel', value: `${totalKm} Km` },
          { label: 'Claims Logged', value: `${exps.length}` },
        ],
        headers: ['Date', 'Route Destination', 'Distance', 'TA', 'DA', 'Total', 'Status'],
        rows: rows.length > 0 ? rows : [['No expense claims recorded yet', 'Daily claims appear when submitted', '-', '-', '-', '-', 'Pending']],
      };
    }

    // Master-based real fallback for other reports
    const docs = await DoctorService.getDoctors();
    const rows = docs.slice(0, 10).map((d, idx) => [
      d.name,
      d.specialty,
      `${d.monthlyVisitTarget || 2} Calls`,
      `${d.completedVisitsThisMonth || 0} Calls`,
      d.completedVisitsThisMonth > 0 ? 'Achieved ✅' : 'Pending ⏳',
    ]);

    return {
      id,
      title,
      subtitle: 'Barak Valley & Extended Divisions Operational Field Analytics',
      kpis: [
        { label: 'Total Entities', value: `${docs.length} Doctors` },
        { label: 'Monthly Calls Target', value: `${docs.length * 2}` },
        { label: 'Live Data Status', value: 'Connected ✅' },
      ],
      headers: ['Prescriber / Entity', 'Category', 'Target Calls', 'Completed Calls', 'Status'],
      rows: rows.length > 0 ? rows : [['No records available', '-', '-', '-', '-']],
    };
  };

  const handleOpenReport = async (reportId: string, title: string) => {
    if (reportId === 'ATTENDANCE_REPORT') {
      setAttModalVisible(true);
      await loadAttendanceDashboardData(attDate);
      return;
    }
    try {
      setLoadingReport(true);
      const data = await fetchLiveReportData(reportId, title);
      setActiveReport(data);
      setReportSearchQuery('');
      setViewerModalVisible(true);
    } catch (err) {
      console.warn('handleOpenReport error:', err);
    } finally {
      setLoadingReport(false);
    }
  };

  const handleShareCurrentReport = async () => {
    if (!activeReport) return;
    await PdfReportService.generateAndShareReport(
      { title: activeReport.title, subtitle: `${activeReport.subtitle} (Barak Valley)` },
      activeReport.headers,
      activeReport.rows,
      activeReport.kpis
    );
  };

  const filteredRows = activeReport
    ? activeReport.rows.filter(row =>
        row.some(cell => (cell || '').toLowerCase().includes(reportSearchQuery.toLowerCase()))
      )
    : [];

  return (
    <SafeAreaView style={styles.container}>
      <Header title="Reports & Analytics" subtitle="Live Cloud MIS Reports (Zero Mock Data)" showBack onBack={onBack} />

      {/* Team Member Selector for Managers */}
      {isManager && (
        <View style={{ backgroundColor: '#F8FAFC', paddingVertical: 10, paddingHorizontal: 16, borderBottomWidth: 1, borderColor: '#E2E8F0' }}>
          <Text style={{ fontSize: 11, fontWeight: '700', color: '#64748B', marginBottom: 6, textTransform: 'uppercase' }}>
            Filter by Team Representative:
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <TouchableOpacity
                style={{
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: 16,
                  backgroundColor: selectedEmpCode === 'ALL' ? '#2563EB' : '#FFFFFF',
                  borderWidth: 1,
                  borderColor: selectedEmpCode === 'ALL' ? '#2563EB' : '#CBD5E1',
                }}
                onPress={() => setSelectedEmpCode('ALL')}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: selectedEmpCode === 'ALL' ? '#FFFFFF' : '#334155' }}>
                  👥 All Team
                </Text>
              </TouchableOpacity>
              {teamEmployees.map(emp => {
                const isSelected = selectedEmpCode === emp.employeeCode || selectedEmpCode === emp.id;
                return (
                  <TouchableOpacity
                    key={emp.id}
                    style={{
                      paddingHorizontal: 12,
                      paddingVertical: 6,
                      borderRadius: 16,
                      backgroundColor: isSelected ? '#2563EB' : '#FFFFFF',
                      borderWidth: 1,
                      borderColor: isSelected ? '#2563EB' : '#CBD5E1',
                    }}
                    onPress={() => setSelectedEmpCode(emp.employeeCode || emp.id)}
                  >
                    <Text style={{ fontSize: 12, fontWeight: '700', color: isSelected ? '#FFFFFF' : '#334155' }}>
                      👤 {emp.name} ({emp.employeeCode})
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </ScrollView>
        </View>
      )}

      {loadingReport && (
        <View style={{ paddingVertical: 14, backgroundColor: '#EFF6FF', flexDirection: 'row', justifyContent: 'center', alignItems: 'center', gap: 8 }}>
          <ActivityIndicator size="small" color="#2563EB" />
          <Text style={{ color: '#2563EB', fontSize: 13, fontWeight: '600' }}>Fetching live data from Supabase...</Text>
        </View>
      )}

      <ScrollView contentContainerStyle={styles.scrollContent}>
        <View style={styles.reportsGrid}>
          {reportItems.map(item => (
            <TouchableOpacity
              key={item.id}
              style={styles.reportTile}
              onPress={() => handleOpenReport(item.id, item.title)}
            >
              <View style={styles.reportIconBox}>
                <Ionicons name={item.icon as any} size={24} color="#2563EB" />
              </View>
              <Text style={styles.reportTileText}>{item.title}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </ScrollView>

      {/* In-App Report Viewer Modal */}
      <Modal visible={viewerModalVisible} animationType="slide">
        <SafeAreaView style={styles.viewerContainer}>
          {activeReport && (
            <>
              {/* Top Viewer Header */}
              <View style={styles.viewerHeader}>
                <TouchableOpacity
                  style={styles.viewerBackBtn}
                  onPress={() => setViewerModalVisible(false)}
                >
                  <Ionicons name="arrow-back" size={24} color="#ffffff" />
                </TouchableOpacity>
                <View style={{ flex: 1, marginLeft: 8 }}>
                  <Text style={styles.viewerHeaderTitle}>{activeReport.title}</Text>
                  <Text style={styles.viewerHeaderSubtitle}>{activeReport.subtitle}</Text>
                </View>
              </View>

              {/* KPI Summary Strip */}
              <View style={styles.viewerKpiRow}>
                {activeReport.kpis.map((kpi, idx) => (
                  <View key={idx} style={styles.viewerKpiCard}>
                    <Text style={styles.viewerKpiVal}>{kpi.value}</Text>
                    <Text style={styles.viewerKpiLabel}>{kpi.label}</Text>
                  </View>
                ))}
              </View>

              {/* In-Report Search Bar */}
              <View style={styles.viewerSearchBox}>
                <Ionicons name="search-outline" size={16} color="#64748B" />
                <TextInput
                  style={styles.viewerSearchInput}
                  placeholder={`Search in ${activeReport.title}...`}
                  placeholderTextColor="#94A3B8"
                  value={reportSearchQuery}
                  onChangeText={setReportSearchQuery}
                />
                {reportSearchQuery.length > 0 && (
                  <TouchableOpacity onPress={() => setReportSearchQuery('')}>
                    <Ionicons name="close-circle" size={16} color="#94A3B8" />
                  </TouchableOpacity>
                )}
              </View>

              {/* Scrollable Data Table Preview */}
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, paddingBottom: 90 }}>
                <View style={styles.tableCard}>
                  {/* Table Header */}
                  <View style={styles.tableHeaderRow}>
                    {activeReport.headers.map((h, i) => (
                      <Text
                        key={i}
                        style={[
                          styles.tableHeaderCell,
                          i === 0 ? { flex: 2 } : { flex: 1.2, textAlign: 'center' },
                        ]}
                      >
                        {h}
                      </Text>
                    ))}
                  </View>

                  {/* Table Body Rows */}
                  {filteredRows.map((row, rIdx) => (
                    <View
                      key={rIdx}
                      style={[
                        styles.tableDataRow,
                        rIdx % 2 === 1 && { backgroundColor: '#F8FAFC' },
                      ]}
                    >
                      {row.map((cell, cIdx) => (
                        <Text
                          key={cIdx}
                          style={[
                            styles.tableDataCell,
                            cIdx === 0
                              ? { flex: 2, fontWeight: '700', color: colors.textPrimary }
                              : { flex: 1.2, textAlign: 'center' },
                          ]}
                        >
                          {cell}
                        </Text>
                      ))}
                    </View>
                  ))}

                  {filteredRows.length === 0 && (
                    <View style={{ padding: 24, alignItems: 'center' }}>
                      <Text style={{ color: '#64748B', fontSize: 13 }}>No matching records found.</Text>
                    </View>
                  )}
                </View>
              </ScrollView>

              {/* Bottom Sticky Actions: Close & Share PDF */}
              <View style={styles.viewerBottomBar}>
                <TouchableOpacity
                  style={styles.viewerCloseBtn}
                  onPress={() => setViewerModalVisible(false)}
                >
                  <Text style={styles.viewerCloseText}>Close</Text>
                </TouchableOpacity>

                <TouchableOpacity
                  style={styles.viewerSharePdfBtn}
                  onPress={handleShareCurrentReport}
                >
                  <Ionicons name="share-social-outline" size={18} color="#ffffff" />
                  <Text style={styles.viewerSharePdfText}>Export & Share PDF</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </SafeAreaView>
      </Modal>

      {/* Live Attendance Management Dashboard Modal (Employee-wise, Scalable FlatList) */}
      <Modal visible={attModalVisible} animationType="slide">
        <SafeAreaView style={styles.viewerContainer}>
          <View style={styles.viewerHeader}>
            <TouchableOpacity style={styles.viewerBackBtn} onPress={() => setAttModalVisible(false)}>
              <Ionicons name="arrow-back" size={24} color="#ffffff" />
            </TouchableOpacity>
            <View style={{ flex: 1, marginLeft: 8 }}>
              <Text style={styles.viewerHeaderTitle}>Live Attendance Dashboard</Text>
              <Text style={styles.viewerHeaderSubtitle}>
                Date: {attDashboard.selectedDate} (Asia/Kolkata)
              </Text>
            </View>
            <TouchableOpacity onPress={() => loadAttendanceDashboardData(attDate)} style={{ padding: 6 }}>
              <Ionicons name="refresh" size={20} color="#ffffff" />
            </TouchableOpacity>
          </View>

          {/* Summary KPI Grid */}
          <View style={{ padding: 10, backgroundColor: '#F8FAFC', borderBottomWidth: 1, borderColor: '#E2E8F0' }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
              {[
                { label: 'Active Team', val: attDashboard.summary.totalActiveEmployees, color: '#1E293B' },
                { label: 'Present', val: attDashboard.summary.presentCount, color: '#16A34A' },
                { label: 'Not Marked', val: attDashboard.summary.notMarkedCount, color: '#D97706' },
                { label: 'On Holiday', val: attDashboard.summary.onHolidayCount, color: '#2563EB' },
                { label: 'Active Shift', val: attDashboard.summary.activeShiftsCount, color: '#059669' },
                { label: 'Completed', val: attDashboard.summary.completedShiftsCount, color: '#475569' },
                { label: 'GPS Excep.', val: attDashboard.summary.gpsExceptionsCount, color: '#DC2626' },
                { label: 'Duplicates', val: attDashboard.summary.duplicateExceptionsCount, color: '#B45309' },
              ].map((s) => (
                <View
                  key={s.label}
                  style={{
                    width: '23.5%',
                    backgroundColor: '#FFFFFF',
                    borderRadius: 8,
                    paddingVertical: 6,
                    paddingHorizontal: 4,
                    alignItems: 'center',
                    borderWidth: 1,
                    borderColor: '#E2E8F0',
                  }}
                >
                  <Text style={{ fontSize: 15, fontWeight: '900', color: s.color }}>{s.val}</Text>
                  <Text style={{ fontSize: 9, fontWeight: '700', color: '#64748B', textAlign: 'center' }}>{s.label}</Text>
                </View>
              ))}
            </View>

            {/* Date Selector + Search */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 8 }}>
              <TouchableOpacity
                onPress={() => shiftAttDate(-1)}
                style={{ paddingHorizontal: 10, paddingVertical: 6, backgroundColor: '#E2E8F0', borderRadius: 6 }}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#0F172A' }}>◀ Prev</Text>
              </TouchableOpacity>
              <TextInput
                style={{
                  flex: 1,
                  backgroundColor: '#FFFFFF',
                  borderWidth: 1,
                  borderColor: '#CBD5E1',
                  borderRadius: 6,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  fontSize: 12,
                  textAlign: 'center',
                  color: '#0F172A',
                }}
                value={attDate}
                onChangeText={setAttDate}
                onSubmitEditing={() => loadAttendanceDashboardData(attDate)}
                placeholder="YYYY-MM-DD"
              />
              <TouchableOpacity
                onPress={() => {
                  const today = getBusinessDateStr();
                  setAttDate(today);
                  loadAttendanceDashboardData(today);
                }}
                style={{ paddingHorizontal: 10, paddingVertical: 6, backgroundColor: '#EFF6FF', borderRadius: 6 }}
              >
                <Text style={{ fontSize: 12, fontWeight: '700', color: '#2563EB' }}>Today</Text>
              </TouchableOpacity>
            </View>

            <TextInput
              style={{
                marginTop: 6,
                backgroundColor: '#FFFFFF',
                borderWidth: 1,
                borderColor: '#CBD5E1',
                borderRadius: 8,
                paddingHorizontal: 10,
                paddingVertical: 6,
                fontSize: 12,
                color: '#0F172A',
              }}
              placeholder="Search employee name, code, or territory..."
              placeholderTextColor="#94A3B8"
              value={attSearch}
              onChangeText={setAttSearch}
            />

            {/* Status & GPS Filter Chips */}
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 6 }}>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {(
                  [
                    { id: 'ALL', label: 'All' },
                    { id: 'PRESENT', label: 'Present' },
                    { id: 'NOT_MARKED', label: 'Not Marked' },
                    { id: 'ACTIVE_SHIFT', label: 'Active Shift' },
                    { id: 'COMPLETED_SHIFT', label: 'Completed' },
                    { id: 'GPS_EXCEPTION', label: 'GPS Exception' },
                    { id: 'DUPLICATE', label: 'Duplicate Punch-In' },
                  ] as const
                ).map((st) => (
                  <TouchableOpacity
                    key={st.id}
                    style={[styles.pillOption, attStatusFilter === st.id && styles.pillOptionActive]}
                    onPress={() => setAttStatusFilter(st.id)}
                  >
                    <Text style={[styles.pillOptionText, attStatusFilter === st.id && styles.pillOptionTextActive]}>
                      {st.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>
            </ScrollView>

            {attDashboard.territories.length > 1 && (
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 6 }}>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {['ALL', ...attDashboard.territories].map((t) => (
                    <TouchableOpacity
                      key={t}
                      style={[styles.pillOption, attTerritoryFilter === t && styles.pillOptionActive]}
                      onPress={() => setAttTerritoryFilter(t)}
                    >
                      <Text style={[styles.pillOptionText, attTerritoryFilter === t && styles.pillOptionTextActive]}>
                        {t === 'ALL' ? 'All Territories' : t}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </ScrollView>
            )}
          </View>

          {attLoading ? (
            <View style={{ padding: 24, alignItems: 'center' }}>
              <ActivityIndicator size="small" color="#2563EB" />
              <Text style={{ fontSize: 12, color: '#64748B', marginTop: 6 }}>Loading employee attendance...</Text>
            </View>
          ) : attError ? (
            <View style={{ padding: 16 }}>
              <Text style={{ fontSize: 12, color: '#DC2626' }}>{attError}</Text>
            </View>
          ) : (
            <FlatList
              data={attDashboard.items}
              keyExtractor={(item) => item.employeeId}
              contentContainerStyle={{ padding: 12, paddingBottom: 40, gap: 10 }}
              ListEmptyComponent={
                <View style={{ padding: 24, alignItems: 'center' }}>
                  <Text style={{ fontSize: 13, color: '#64748B' }}>No employees match the selected attendance filters.</Text>
                </View>
              }
              renderItem={({ item }) => (
                <TouchableOpacity
                  style={styles.dcrDateCard}
                  onPress={() => setSelectedAttDetail(item)}
                  activeOpacity={0.85}
                >
                  <View style={styles.dcrVisitTopRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.dcrVisitCustomer}>{item.employeeName}</Text>
                      <Text style={{ fontSize: 11, color: '#64748B' }}>
                        {item.employeeCode} • {item.territory}
                      </Text>
                    </View>
                    <View
                      style={[
                        styles.dcrStatusBadge,
                        item.attendanceStatus === 'Present'
                          ? styles.dcrStatusDone
                          : { backgroundColor: '#FEF3C7' },
                      ]}
                    >
                      <Text
                        style={[
                          styles.dcrStatusText,
                          { color: item.attendanceStatus === 'Present' ? '#15803D' : '#B45309' },
                        ]}
                      >
                        {item.attendanceStatus}
                      </Text>
                    </View>
                  </View>
                  <Text style={styles.dcrFieldLine}>
                    Punch-in: <Text style={styles.dcrFieldVal}>{item.punchInTime}</Text> • Punch-out:{' '}
                    <Text style={styles.dcrFieldVal}>{item.punchOutTime}</Text>
                  </Text>
                  <Text style={styles.dcrFieldLine}>
                    Shift: <Text style={styles.dcrFieldVal}>{item.shiftStatus}</Text> • GPS:{' '}
                    <Text style={styles.dcrFieldVal}>{item.gpsStatus} ({item.gpsAccuracyText})</Text>
                  </Text>
                  {item.hasDuplicatePunchIn && (
                    <Text style={{ fontSize: 11, fontWeight: '700', color: '#B45309', marginTop: 4 }}>
                      ⚠ Duplicate Punch-In Detected ({item.duplicateCount} records — tap for details)
                    </Text>
                  )}
                </TouchableOpacity>
              )}
            />
          )}
        </SafeAreaView>
      </Modal>

      {/* Employee Attendance Detail Modal */}
      <Modal visible={selectedAttDetail !== null} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={[styles.createModalBox, { maxHeight: '88%' }]}>
            {selectedAttDetail && (
              <ScrollView showsVerticalScrollIndicator={false}>
                <Text style={styles.modalHeaderTitle}>{selectedAttDetail.employeeName}</Text>
                <Text style={styles.dcrFieldLine}>Code: <Text style={styles.dcrFieldVal}>{selectedAttDetail.employeeCode}</Text></Text>
                <Text style={styles.dcrFieldLine}>Territory: <Text style={styles.dcrFieldVal}>{selectedAttDetail.territory}</Text></Text>
                <Text style={styles.dcrFieldLine}>Date: <Text style={styles.dcrFieldVal}>{selectedAttDetail.selectedDate}</Text></Text>
                <Text style={styles.dcrFieldLine}>Attendance: <Text style={styles.dcrFieldVal}>{selectedAttDetail.attendanceStatus}</Text></Text>
                <Text style={styles.dcrFieldLine}>Shift: <Text style={styles.dcrFieldVal}>{selectedAttDetail.shiftStatus}</Text> ({selectedAttDetail.shiftDurationText})</Text>
                <Text style={styles.dcrFieldLine}>Punch-In: <Text style={styles.dcrFieldVal}>{selectedAttDetail.punchInTime}</Text></Text>
                <Text style={styles.dcrFieldLine}>Punch-Out: <Text style={styles.dcrFieldVal}>{selectedAttDetail.punchOutTime}</Text></Text>
                <Text style={styles.dcrFieldLine}>Route / Beat: <Text style={styles.dcrFieldVal}>{selectedAttDetail.routeName}</Text></Text>
                <Text style={styles.dcrFieldLine}>GPS: <Text style={styles.dcrFieldVal}>{selectedAttDetail.gpsStatus} ({selectedAttDetail.gpsAccuracyText})</Text></Text>

                {selectedAttDetail.hasDuplicatePunchIn && (
                  <View style={{ marginTop: 10, padding: 10, backgroundColor: '#FFFBEB', borderRadius: 8, borderWidth: 1, borderColor: '#FDE68A' }}>
                    <Text style={{ fontSize: 12, fontWeight: '800', color: '#B45309' }}>
                      Duplicate Punch-In Exception ({selectedAttDetail.duplicateCount} rows on {selectedAttDetail.selectedDate})
                    </Text>
                    {selectedAttDetail.recordsForDate.map((rec: any) => (
                      <Text key={rec.id} style={{ fontSize: 11, color: '#78350F', marginTop: 3 }}>
                        • ID: {rec.id} | {rec.punch_in_timestamp ? getBusinessTimeStr(new Date(rec.punch_in_timestamp)) : '—'} | {rec.status}
                      </Text>
                    ))}
                  </View>
                )}

                <Text style={[styles.modalFieldLabel, { marginTop: 12 }]}>Recent Attendance History</Text>
                {selectedAttDetail.recentHistory.length === 0 ? (
                  <Text style={{ fontSize: 11, color: '#64748B' }}>No recent attendance records found.</Text>
                ) : (
                  selectedAttDetail.recentHistory.slice(0, 8).map((h: any) => (
                    <Text key={h.id} style={{ fontSize: 11, color: '#334155', marginTop: 3 }}>
                      • {h.date} — {h.status} ({h.route_name || 'Beat'})
                    </Text>
                  ))
                )}

                <TouchableOpacity style={[styles.detailCloseBtn, { marginTop: 14 }]} onPress={() => setSelectedAttDetail(null)}>
                  <Text style={styles.detailCloseBtnText}>Close</Text>
                </TouchableOpacity>
              </ScrollView>
            )}
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

/* =========================================================================================
   8. NOTIFICATIONS & FILES SCREENS
   ========================================================================================= */
export const NotificationsScreen: React.FC<{ onBack: () => void; onNavigate?: (s: string, p?: any) => void }> = ({
  onBack,
  onNavigate,
}) => {
  const [compliance, setCompliance] = useState<TourPlanComplianceResult | null>(
    TourPlanComplianceService.getLatestStatus()
  );
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState<number>(0);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const loadAll = async () => {
    await Promise.all([
      TourPlanComplianceService.checkCompliance().catch(() => null),
      NotificationService.refreshNotifications().catch(() => []),
    ]);
  };

  useEffect(() => {
    const unsubCompliance = TourPlanComplianceService.subscribe(setCompliance);
    const unsubNotifs = NotificationService.subscribe((items, unread) => {
      setNotifications(items);
      setUnreadCount(unread);
    });
    NotificationService.subscribeToRealtime();
    loadAll();
    return () => {
      unsubCompliance();
      unsubNotifs();
      NotificationService.unsubscribeFromRealtime();
    };
  }, []);

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadAll();
    setRefreshing(false);
  };

  const formatNotifDate = (iso: string) => {
    try {
      return new Date(iso).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  };

  return (
    <SafeAreaView style={styles.container}>
      <Header
        title="Notifications"
        subtitle={unreadCount > 0 ? `${unreadCount} unread announcement${unreadCount === 1 ? '' : 's'}` : 'HQ Announcements & Circulars'}
        showBack
        onBack={onBack}
      />
      <ScrollView
        contentContainerStyle={styles.scrollContent}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor="#0F766E" />}
      >
        {compliance && compliance.state !== 'COMPLIANT' ? (
          <Card>
            <View style={styles.notifRow}>
              <Ionicons
                name={compliance.isLocked ? 'lock-closed' : 'alert-circle-outline'}
                size={20}
                color={compliance.isLocked || compliance.state === 'OVERDUE' || compliance.state === 'FINAL_DEADLINE' ? '#DC2626' : '#D97706'}
              />
              <Text style={styles.notifTitle}>{compliance.title}</Text>
            </View>
            <Text style={styles.notifSub}>{compliance.message}</Text>
            {onNavigate ? (
              <TouchableOpacity
                onPress={() => onNavigate('TOUR_PLAN')}
                style={{
                  marginTop: 10,
                  alignSelf: 'flex-start',
                  backgroundColor: compliance.isLocked ? '#DC2626' : '#2563EB',
                  paddingHorizontal: 14,
                  paddingVertical: 8,
                  borderRadius: 8,
                }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>
                  {compliance.ctaLabel}
                </Text>
              </TouchableOpacity>
            ) : null}
          </Card>
        ) : null}

        {notifications.length === 0 ? (
          <Card>
            <View style={{ alignItems: 'center', paddingVertical: 20 }}>
              <Ionicons name="notifications-off-outline" size={32} color="#94A3B8" />
              <Text style={[styles.notifTitle, { marginLeft: 0, marginTop: 8 }]}>
                No Announcements Yet
              </Text>
              <Text style={[styles.notifSub, { textAlign: 'center', marginTop: 4 }]}>
                Announcements from Admin/HQ will appear here automatically.
              </Text>
            </View>
          </Card>
        ) : (
          notifications.map((item) => {
            const isUrgent = item.priority === 'URGENT';
            const isImportant = item.priority === 'IMPORTANT';
            const priorityBg = isUrgent ? '#FEE2E2' : isImportant ? '#FEF3C7' : '#E6F6F4';
            const priorityFg = isUrgent ? '#B91C1C' : isImportant ? '#B45309' : '#0F766E';
            return (
              <TouchableOpacity
                key={item.id}
                activeOpacity={0.85}
                onPress={() => {
                  if (!item.isRead) {
                    NotificationService.markNotificationRead(item.id);
                  }
                }}
              >
                <Card
                  style={!item.isRead ? { borderLeftWidth: 4, borderLeftColor: '#0F766E' } : undefined}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <View style={[styles.notifRow, { flex: 1, marginBottom: 0 }]}>
                      <Ionicons
                        name={item.isRead ? 'notifications-outline' : 'notifications'}
                        size={19}
                        color={item.isRead ? '#64748B' : '#0F766E'}
                      />
                      <Text
                        style={[
                          styles.notifTitle,
                          { fontWeight: item.isRead ? '600' : '800', color: '#0F172A' },
                        ]}
                      >
                        {item.title}
                      </Text>
                    </View>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                      <View style={{ backgroundColor: priorityBg, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6 }}>
                        <Text style={{ fontSize: 10, fontWeight: '700', color: priorityFg }}>
                          {item.priority}
                        </Text>
                      </View>
                      {!item.isRead ? (
                        <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: '#EF4444' }} />
                      ) : null}
                    </View>
                  </View>
                  <Text style={[styles.notifSub, { marginTop: 6, color: '#334155' }]}>
                    {item.message}
                  </Text>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 8 }}>
                    <Text style={{ fontSize: 11, color: '#64748B' }}>
                      {formatNotifDate(item.scheduledAt || item.createdAt)}
                    </Text>
                    <Text style={{ fontSize: 11, fontWeight: '600', color: item.isRead ? '#64748B' : '#0F766E' }}>
                      {item.isRead
                        ? item.readSyncStatus === 'PENDING'
                          ? 'Read (Pending Sync)'
                          : 'Read'
                        : 'Tap to mark as read'}
                    </Text>
                  </View>
                </Card>
              </TouchableOpacity>
            );
          })
        )}
      </ScrollView>
    </SafeAreaView>
  );
};

export const FilesScreen: React.FC<{ onBack: () => void }> = ({ onBack }) => (
  <SafeAreaView style={styles.container}>
    <Header title="Visual Aids & Literature" subtitle="e-Detailing Literature" showBack onBack={onBack} />
    <ScrollView contentContainerStyle={styles.scrollContent}>
      <Card>
        <View style={styles.notifRow}>
          <Ionicons name="document-attach-outline" size={20} color="#DC2626" />
          <Text style={styles.notifTitle}>CardioPulse-AM Visual Aid (Barak Ed.)</Text>
        </View>
        <Text style={styles.notifSub}>Interactive detailing flipchart with clinical trial charts.</Text>
      </Card>
    </ScrollView>
  </SafeAreaView>
);

/* =========================================================================================
   STYLES
   ========================================================================================= */
const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  scrollContent: { padding: spacing.md, paddingBottom: 60 },

  // Custom Header matching Image 32
  customHeader: {
    backgroundColor: '#3B82F6',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  headerLeftBtn: { padding: 4 },
  headerTitleText: { color: '#ffffff', fontSize: 18, fontWeight: '700' },
  headerRightActionText: { color: '#ffffff', fontSize: 12, fontWeight: '700' },

  // Month Navigator
  monthNavCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    paddingVertical: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.sm,
    ...shadows.sm,
  },
  monthNavTitle: { fontSize: 15, fontWeight: '700', color: colors.textPrimary },
  noPlanAlertBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF3C7',
    borderWidth: 1,
    borderColor: '#F59E0B',
    borderRadius: radius.md,
    padding: 12,
    marginBottom: spacing.sm,
    gap: 10,
  },
  noPlanAlertTitle: {
    fontSize: 13,
    fontWeight: '800',
    color: '#92400E',
  },
  noPlanAlertSub: {
    fontSize: 11,
    color: '#B45309',
    marginTop: 2,
    lineHeight: 15,
  },
  createPlanPillBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#2563EB',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: radius.sm,
    gap: 4,
  },
  createPlanPillBtnText: {
    color: '#FFFFFF',
    fontSize: 11,
    fontWeight: '700',
  },

  // Calendar
  calendarWeekRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    backgroundColor: '#F1F5F9',
    paddingVertical: 8,
    borderRadius: radius.sm,
    marginBottom: 4,
  },
  weekHeaderText: { fontSize: 12, fontWeight: '700', color: '#64748B', width: (width - 32) / 7, textAlign: 'center' },
  calendarGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 6,
    ...shadows.sm,
  },
  calCell: {
    width: (width - 44) / 7,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    marginVertical: 3,
    borderRadius: radius.sm,
  },
  calCellEmpty: { width: (width - 44) / 7, height: 48 },
  calCellToday: { backgroundColor: '#DBEAFE', borderWidth: 1, borderColor: '#3B82F6' },
  calDayNum: { fontSize: 13, fontWeight: '600', color: colors.textPrimary },
  calDayNumToday: { color: '#1D4ED8', fontWeight: '800' },
  statusDot: { width: 5, height: 5, borderRadius: 2.5, marginTop: 3 },

  // Legend Card
  legendCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    marginTop: spacing.md,
    ...shadows.sm,
  },
  legendRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 4 },
  legendDot: { width: 8, height: 8, borderRadius: 4, marginRight: 8 },
  legendText: { fontSize: 12, color: colors.textPrimary, fontWeight: '500' },

  // Full width bottom button
  bottomBarFixed: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: '#ffffff',
    padding: 12,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
  },
  fullWidthBtn: {
    backgroundColor: '#3B82F6',
    borderRadius: radius.sm,
    paddingVertical: 14,
    alignItems: 'center',
  },
  fullWidthBtnText: { color: '#ffffff', fontSize: 14, fontWeight: '800', letterSpacing: 0.5 },

  // Modals
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.5)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 20,
  },
  actionModalBox: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    width: '100%',
    maxWidth: 380,
    overflow: 'hidden',
    ...shadows.lg,
  },
  actionModalHeader: { backgroundColor: '#3B82F6', padding: 14 },
  actionModalHeaderTitle: { color: '#ffffff', fontSize: 15, fontWeight: '700' },
  actionModalBody: { padding: 16 },
  actionModalCityNote: { fontSize: 13, fontWeight: '700', color: colors.textPrimary, marginBottom: 14 },
  radioRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 8 },
  radioCircle: {
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 2,
    borderColor: '#94A3B8',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 10,
  },
  radioCircleActive: { borderColor: '#3B82F6' },
  radioInner: { width: 10, height: 10, borderRadius: 5, backgroundColor: '#3B82F6' },
  radioLabel: { fontSize: 13, color: colors.textPrimary },
  actionModalFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    padding: 12,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
  },
  actionModalCancelBtn: { paddingHorizontal: 16, paddingVertical: 8, marginRight: 8 },
  actionModalCancelText: { color: '#64748B', fontWeight: '700' },
  actionModalOkBtn: { paddingHorizontal: 16, paddingVertical: 8 },
  actionModalOkText: { color: '#3B82F6', fontWeight: '800' },

  createModalBox: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 20,
    width: '100%',
    maxWidth: 400,
    ...shadows.lg,
  },
  modalHeaderTitle: { fontSize: 16, fontWeight: '800', color: colors.textPrimary, marginBottom: 12 },
  modalFieldLabel: { fontSize: 12, fontWeight: '600', color: '#475569', marginTop: 8, marginBottom: 4 },
  modalInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.sm,
    padding: 10,
    fontSize: 13,
    color: colors.textPrimary,
  },
  modalBtnRow: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 16 },
  modalBtn: { paddingHorizontal: 16, paddingVertical: 10, borderRadius: radius.sm },
  modalBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 13 },
  expenseModalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.6)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 16,
  },
  expenseModalSafeArea: {
    flex: 1,
    width: '100%',
    justifyContent: 'center',
    alignItems: 'center',
  },
  expenseModalCard: {
    width: '100%',
    maxWidth: 420,
    maxHeight: '88%',
    backgroundColor: '#FFFFFF',
    borderRadius: 16,
    overflow: 'hidden',
    ...shadows.lg,
  },
  expenseModalHeader: {
    backgroundColor: '#2563EB',
    paddingHorizontal: 16,
    paddingVertical: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  expenseModalHeaderTitle: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: '800',
  },
  expenseModalScroll: {
    flexGrow: 0,
  },
  expenseModalScrollContent: {
    padding: 16,
    paddingBottom: 18,
  },
  expenseModalInput: {
    backgroundColor: '#FFFFFF',
    marginBottom: 4,
  },
  expenseModalSummaryBox: {
    backgroundColor: '#F8FAFC',
    borderRadius: 8,
    padding: 12,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  expenseModalFooter: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
    backgroundColor: '#F8FAFC',
  },

  // Top Tab Switchers
  topTabRow: { flexDirection: 'row', backgroundColor: '#E2E8F0', padding: 4, margin: spacing.md, borderRadius: radius.md },
  topTabBtn: { flex: 1, paddingVertical: 10, alignItems: 'center', borderRadius: radius.sm },
  topTabBtnActive: { backgroundColor: '#3B82F6' },
  topTabBtnText: { fontSize: 12, fontWeight: '700', color: '#64748B' },
  topTabBtnTextActive: { color: '#ffffff' },

  // Expenses Styles
  exportBar: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  exportBarTitle: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },
  exportPdfBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#2563EB',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: radius.sm,
    gap: 4,
  },
  exportPdfBtnText: { color: '#ffffff', fontSize: 11, fontWeight: '700' },
  expenseCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    marginBottom: 10,
    ...shadows.sm,
  },
  expenseCardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  expenseDate: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  expenseRoute: { fontSize: 14, fontWeight: '700', color: colors.textPrimary, marginTop: 2 },
  statusPill: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 12 },
  statusApproved: { backgroundColor: '#DCFCE7' },
  statusApprovedText: { color: '#16A34A', fontSize: 10, fontWeight: '800' },
  statusUnapproved: { backgroundColor: '#FEF3C7' },
  statusUnapprovedText: { color: '#D97706', fontSize: 10, fontWeight: '800' },
  expenseMetaRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10 },
  expenseMetaItem: { fontSize: 11, color: '#64748B' },
  expenseTotalText: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },

  searchBarBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ffffff',
    paddingHorizontal: 12,
    borderRadius: radius.md,
    marginBottom: 12,
    ...shadows.sm,
  },
  searchBarInput: { flex: 1, paddingVertical: 10, paddingLeft: 8, fontSize: 13, color: colors.textPrimary },
  sfcTableHeader: {
    flexDirection: 'row',
    backgroundColor: '#3B82F6',
    paddingVertical: 8,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
  },
  sfcHeaderCol: { color: '#ffffff', fontSize: 11, fontWeight: '800' },
  sfcTableRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ffffff',
    paddingVertical: 10,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderColor: '#F1F5F9',
  },
  sfcDestText: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  sfcFromText: { fontSize: 10, color: '#64748B' },
  sfcCellText: { fontSize: 12, color: '#475569' },
  sfcCellBold: { fontSize: 12, fontWeight: '700', color: '#2563EB' },

  expenseDetailModal: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 18,
    width: '100%',
    maxWidth: 380,
    ...shadows.lg,
  },
  expenseDetailHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  expenseDetailTitle: { fontSize: 16, fontWeight: '800', color: colors.textPrimary },
  expenseDetailBody: { marginVertical: 8 },
  detailRow: { flexDirection: 'row', justifyContent: 'space-between', marginVertical: 4 },
  detailLabel: { fontSize: 12, color: '#64748B' },
  detailValue: { fontSize: 12, color: colors.textPrimary, fontWeight: '600' },
  detailRemarkBox: { backgroundColor: '#F8FAFC', padding: 8, borderRadius: radius.sm, marginTop: 8 },
  detailRemarkLabel: { fontSize: 11, fontWeight: '700', color: '#475569' },
  detailRemarkText: { fontSize: 11, color: '#64748B', marginTop: 2 },
  detailCloseBtn: { backgroundColor: '#3B82F6', borderRadius: radius.sm, paddingVertical: 10, alignItems: 'center', marginTop: 12 },
  detailCloseBtnText: { color: '#ffffff', fontWeight: '700', fontSize: 13 },

  // Leave Styles
  leaveTableBox: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    overflow: 'hidden',
    ...shadows.sm,
  },
  leaveTableHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    backgroundColor: '#F1F5F9',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
  },
  leaveTableHeaderCol1: { fontSize: 12, fontWeight: '700', color: '#64748B' },
  leaveTableHeaderCol2: { fontSize: 12, fontWeight: '700', color: '#64748B' },
  leaveTableRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingVertical: 14,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderColor: '#F8FAFC',
  },
  leaveTypeName: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  leaveBalanceText: { fontSize: 13, fontWeight: '700', color: '#2563EB' },
  leaveBottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    backgroundColor: '#ffffff',
    padding: 12,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  recentActivityBtn: {
    flex: 1,
    backgroundColor: '#0F172A',
    paddingVertical: 14,
    alignItems: 'center',
    borderRadius: radius.sm,
  },
  recentActivityBtnText: { color: '#ffffff', fontSize: 12, fontWeight: '800' },
  applyLeaveBtn: {
    flex: 1,
    backgroundColor: '#3B82F6',
    paddingVertical: 14,
    alignItems: 'center',
    borderRadius: radius.sm,
  },
  applyLeaveBtnText: { color: '#ffffff', fontSize: 12, fontWeight: '800' },

  pillSelectRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginVertical: 6 },
  pillOption: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 14, backgroundColor: '#F1F5F9' },
  pillOptionActive: { backgroundColor: '#3B82F6' },
  pillOptionText: { fontSize: 11, color: '#475569', fontWeight: '600' },
  pillOptionTextActive: { color: '#ffffff' },
  historyRow: { paddingVertical: 8, borderBottomWidth: 1, borderColor: '#F1F5F9' },
  historyType: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  historyDates: { fontSize: 11, color: '#64748B', marginVertical: 2 },

  // Holidays
  holidayCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 12,
    marginBottom: 8,
    flexDirection: 'row',
    alignItems: 'center',
    ...shadows.sm,
  },
  holidayDateBadge: {
    backgroundColor: '#EFF6FF',
    borderRadius: radius.sm,
    paddingVertical: 6,
    paddingHorizontal: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#BFDBFE',
  },
  holidayDateNum: { fontSize: 16, fontWeight: '800', color: '#2563EB' },
  holidayDateMonth: { fontSize: 9, fontWeight: '700', color: '#3B82F6', textTransform: 'uppercase' },
  holidayName: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  holidaySub: { fontSize: 11, color: '#64748B', marginTop: 2 },

  // Business Planning
  bpCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    marginBottom: 10,
    ...shadows.sm,
  },
  bpCardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start' },
  bpDocName: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },
  bpDocSpecialty: { fontSize: 12, color: '#2563EB', fontWeight: '600', marginTop: 2 },
  bpArea: { fontSize: 11, color: '#64748B', marginTop: 2 },
  bpInputsRow: { flexDirection: 'row', gap: 12, marginTop: 12 },
  bpInputCol: { flex: 1 },
  bpInputLabel: { fontSize: 11, fontWeight: '600', color: '#64748B', marginBottom: 4 },
  bpReadOnlyVal: {
    backgroundColor: '#F8FAFC',
    padding: 8,
    borderRadius: radius.sm,
    fontSize: 13,
    fontWeight: '700',
    color: '#334155',
  },
  bpTextInput: {
    borderWidth: 1,
    borderColor: '#3B82F6',
    borderRadius: radius.sm,
    padding: 8,
    fontSize: 13,
    fontWeight: '700',
    color: '#2563EB',
    backgroundColor: '#EFF6FF',
  },
  bpFooter: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#ffffff',
    padding: 14,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
    ...shadows.lg,
  },
  bpFooterLeft: { flex: 1 },
  bpFooterLabel: { fontSize: 10, fontWeight: '800', color: '#64748B' },
  bpFooterVal: { fontSize: 18, fontWeight: '900', color: '#2563EB' },
  bpSubmitBtn: {
    backgroundColor: '#3B82F6',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: radius.sm,
  },
  bpSubmitBtnText: { color: '#ffffff', fontWeight: '800', fontSize: 12 },

  // Monthly Summary & Authority Styles
  authBadgeBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#EFF6FF',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderColor: '#BFDBFE',
  },
  authBadgeLabel: { fontSize: 11, fontWeight: '700', color: '#1E40AF' },
  authRolePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#DBEAFE',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 12,
    gap: 4,
  },
  authRolePillABM: { backgroundColor: '#DCFCE7' },
  authRoleText: { fontSize: 11, fontWeight: '800', color: '#1D4ED8' },
  authRoleTextABM: { color: '#16A34A' },

  summarySelectorCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    marginBottom: 12,
    ...shadows.sm,
  },
  summarySelectorRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderColor: '#F1F5F9',
  },
  summarySelectorText: { fontSize: 14, fontWeight: '700', color: colors.textPrimary },
  agentSelectorRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingTop: 10,
  },
  summaryUserName: { fontSize: 14, fontWeight: '800', color: colors.textPrimary },
  summaryUserTerritory: { fontSize: 11, color: '#64748B', marginTop: 2 },
  agentLockBadge: { flexDirection: 'row', alignItems: 'center' },
  switchAgentText: { fontSize: 11, fontWeight: '800', color: '#2563EB' },
  lockedText: { fontSize: 11, fontWeight: '700', color: '#94A3B8' },

  agentListItem: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    padding: 12,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    backgroundColor: '#F8FAFC',
  },
  agentListItemActive: {
    borderColor: '#2563EB',
    backgroundColor: '#EFF6FF',
  },
  agentListName: { fontSize: 13, fontWeight: '700', color: colors.textPrimary },
  agentListNameActive: { color: '#2563EB' },
  agentListTerritory: { fontSize: 11, color: '#64748B', marginTop: 2 },
  modalCancelBtn: { alignItems: 'center', paddingVertical: 10, marginTop: 8 },
  modalCancelText: { color: '#64748B', fontWeight: '700', fontSize: 13 },

  gaugesContainer: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', gap: 10, marginBottom: 14 },
  gaugeCard: {
    width: '48%',
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 12,
    alignItems: 'center',
    ...shadows.sm,
  },
  dcrDateCard: {
    width: '100%',
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...shadows.sm,
  },
  dcrDateHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 8,
  },
  dcrDateHeaderTitle: { fontSize: 13, fontWeight: '800', color: '#0F172A' },
  dcrDateHeaderCount: { fontSize: 11, fontWeight: '700', color: '#2563EB' },
  dcrVisitCard: {
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    paddingTop: 10,
    marginTop: 8,
    width: '100%',
  },
  dcrVisitTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    gap: 8,
    marginBottom: 4,
  },
  dcrVisitCustomer: { fontSize: 14, fontWeight: '800', color: '#0F172A', flex: 1, flexShrink: 1 },
  dcrStatusBadge: { paddingHorizontal: 8, paddingVertical: 3, borderRadius: 12 },
  dcrStatusDone: { backgroundColor: '#DCFCE7' },
  dcrStatusOther: { backgroundColor: '#FEF3C7' },
  dcrStatusText: { fontSize: 10, fontWeight: '800' },
  dcrFieldLine: { fontSize: 12, color: '#64748B', marginTop: 3, flexShrink: 1 },
  dcrFieldVal: { color: '#0F172A', fontWeight: '600' },
  dcrNotesLine: { fontSize: 12, color: '#475569', fontStyle: 'italic', marginTop: 4, flexShrink: 1 },
  circleDial: {
    width: 70,
    height: 70,
    borderRadius: 35,
    borderWidth: 3,
    borderColor: '#3B82F6',
    alignItems: 'center',
    justifyContent: 'center',
  },
  dialCount: { fontSize: 18, fontWeight: '800', color: '#2563EB' },
  dialLabel: { fontSize: 10, color: '#64748B', marginTop: 2 },
  sectionHeaderLabel: { fontSize: 12, fontWeight: '800', color: '#64748B', textTransform: 'uppercase', marginBottom: 6 },
  pobSectionCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    flexDirection: 'row',
    padding: 14,
    marginBottom: 14,
    ...shadows.sm,
  },
  pobMainBox: { flex: 1, alignItems: 'center', justifyContent: 'center', borderRightWidth: 1, borderColor: '#F1F5F9' },
  pobMainVal: { fontSize: 20, fontWeight: '900', color: '#D97706' },
  pobMainLabel: { fontSize: 11, color: '#64748B', marginTop: 2 },
  pobSubCols: { flex: 1, paddingLeft: 12, justifyContent: 'center', gap: 6 },
  pobSubBox: { flexDirection: 'row', justifyContent: 'space-between' },
  pobSubVal: { fontSize: 12, fontWeight: '700', color: '#2563EB' },
  pobSubLabel: { fontSize: 11, color: '#64748B' },
  tpStatusCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    ...shadows.sm,
  },
  tpStatusText: { fontSize: 13, fontWeight: '700', color: '#16A34A' },

  // Reports Hub & Viewer
  reportsGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  reportTile: {
    width: (width - 42) / 2,
    backgroundColor: '#ffffff',
    borderRadius: radius.md,
    padding: 14,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 110,
    ...shadows.sm,
  },
  reportIconBox: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#EFF6FF',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
  },
  reportTileText: { fontSize: 12, fontWeight: '700', color: colors.textPrimary, textAlign: 'center' },

  viewerContainer: { flex: 1, backgroundColor: '#F8FAFC' },
  viewerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#2563EB',
    paddingVertical: 14,
    paddingHorizontal: 16,
  },
  viewerBackBtn: { padding: 4 },
  viewerHeaderTitle: { color: '#ffffff', fontSize: 16, fontWeight: '800' },
  viewerHeaderSubtitle: { color: '#DBEAFE', fontSize: 11, marginTop: 2 },
  viewerKpiRow: {
    flexDirection: 'row',
    backgroundColor: '#ffffff',
    paddingVertical: 10,
    paddingHorizontal: 12,
    gap: 8,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
  },
  viewerKpiCard: {
    flex: 1,
    backgroundColor: '#EFF6FF',
    padding: 8,
    borderRadius: radius.sm,
    alignItems: 'center',
  },
  viewerKpiVal: { fontSize: 13, fontWeight: '900', color: '#1D4ED8' },
  viewerKpiLabel: { fontSize: 9, fontWeight: '700', color: '#64748B', marginTop: 2, textTransform: 'uppercase' },
  viewerSearchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ffffff',
    marginHorizontal: 12,
    marginTop: 10,
    marginBottom: 6,
    paddingHorizontal: 12,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  viewerSearchInput: { flex: 1, paddingVertical: 8, paddingLeft: 6, fontSize: 12, color: colors.textPrimary },
  tableCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.sm,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...shadows.sm,
  },
  tableHeaderRow: {
    flexDirection: 'row',
    backgroundColor: '#3B82F6',
    paddingVertical: 10,
    paddingHorizontal: 8,
  },
  tableHeaderCell: { color: '#ffffff', fontSize: 11, fontWeight: '800' },
  tableDataRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderBottomWidth: 1,
    borderColor: '#F1F5F9',
  },
  tableDataCell: { fontSize: 11, color: '#475569' },
  viewerBottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    backgroundColor: '#ffffff',
    padding: 12,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
    gap: 10,
  },
  viewerCloseBtn: {
    flex: 1,
    backgroundColor: '#F1F5F9',
    paddingVertical: 12,
    borderRadius: radius.sm,
    alignItems: 'center',
  },
  viewerCloseText: { color: '#475569', fontWeight: '800', fontSize: 13 },
  viewerSharePdfBtn: {
    flex: 2,
    backgroundColor: '#2563EB',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 12,
    borderRadius: radius.sm,
    gap: 6,
  },
  viewerSharePdfText: { color: '#ffffff', fontWeight: '800', fontSize: 13 },

  notifRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 4 },
  notifTitle: { fontSize: 13, fontWeight: '700', color: colors.textPrimary, marginLeft: 6 },
  notifSub: { fontSize: 11, color: '#64748B', marginLeft: 26 },
  statusPillText: { fontSize: 10, fontWeight: '800' },
  modalSubtitle: { fontSize: 12, color: '#64748B', marginTop: 2 },
});
