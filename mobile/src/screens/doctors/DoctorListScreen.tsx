import React, { useState, useEffect } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  FlatList,
  TouchableOpacity,
  TextInput,
  Modal,
  ScrollView,
  Alert,
  ActivityIndicator,
  Linking,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { colors, typography, spacing, radius, shadows } from '../../constants/theme';
import { DoctorService } from '../../services/doctorService';
import { SupabaseDbService } from '../../services/supabase/supabaseDbService';
import { RouteService } from '../../services/routeService';
import { PdfReportService } from '../../services/pdfReportService';
import { AuthService } from '../../services/authService';
import { DivisionService, DivisionType, DIVISIONS } from '../../services/divisionService';
import { Doctor, RoutePlan, UserProfile } from '../../types';
import { resolveDoctorRouteId } from '../../utils/routeResolutionUtils';

interface DoctorListScreenProps {
  onBack: () => void;
  onSelectDoctor: (doctorId: string) => void;
  onOpenDrawer?: () => void;
  onNavigateToFirms?: () => void;
  mode?: 'VISITS' | 'MASTER';
}

const COMMON_SPECIALTIES = [
  'Cardiologist',
  'Diabetologist',
  'General Physician',
  'Pediatrician',
  'Orthopedic',
  'Gynecologist',
  'Dermatologist',
  'ENT Specialist',
];

export const DoctorListScreen: React.FC<DoctorListScreenProps> = ({
  onBack,
  onSelectDoctor,
  onOpenDrawer,
  onNavigateToFirms,
  mode = 'VISITS',
}) => {
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(AuthService.getCurrentUser());
  const [doctors, setDoctors] = useState<Doctor[]>([]);
  const [topTab, setTopTab] = useState<'DOCTORS' | 'FIRMS'>('DOCTORS');
  const isManager = DivisionService.isManager(currentUser);
  const userDivision = DivisionService.getUserDivision(currentUser);
  const [subTab, setSubTab] = useState<'TODAY' | 'ALL'>(
    mode === 'MASTER' || isManager ? 'ALL' : 'TODAY'
  );
  const currentMonthIdx = new Date().getMonth();
  const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear().toString());
  const [selectedMonth, setSelectedMonth] = useState(MONTH_NAMES[currentMonthIdx] || 'November');
  const [statusFilter, setStatusFilter] = useState('All');
  const [searchQuery, setSearchQuery] = useState('');
  const [activeRoute, setActiveRoute] = useState<RoutePlan | null>(null);
  const [routesList, setRoutesList] = useState<RoutePlan[]>([]);
  const [newDocRouteId, setNewDocRouteId] = useState<string>('');
  const [diagStatus, setDiagStatus] = useState<string>('');

  // Division Filter State
  const [selectedDivision, setSelectedDivision] = useState<DivisionType>(
    isManager ? 'ALL' : userDivision
  );

  // Add Doctor Modal State
  const [addModalVisible, setAddModalVisible] = useState(false);
  const [newDocName, setNewDocName] = useState('');
  const [newDocQualification, setNewDocQualification] = useState('MBBS');
  const [newDocSpecialty, setNewDocSpecialty] = useState('General Physician');
  const [newDocClinic, setNewDocClinic] = useState('');
  const [newDocPhone, setNewDocPhone] = useState('');
  const [newDocTier, setNewDocTier] = useState<'A_PLUS' | 'A' | 'B' | 'C'>('A');
  const [newDocDistrict, setNewDocDistrict] = useState<'Cachar' | 'Karimganj' | 'Hailakandi' | 'Aizawl' | 'Agartala' | 'Dharmanagar' | 'Tripura'>(
    userDivision === 'Hailakandi' ? 'Hailakandi' : userDivision === 'Karimganj' ? 'Karimganj' : userDivision === 'Aizawl' ? 'Aizawl' : userDivision === 'Agartala' ? 'Agartala' : userDivision === 'Dharmanagar' ? 'Dharmanagar' : 'Cachar'
  );
  const [newDocArea, setNewDocArea] = useState('');
  const [gpsLoading, setGpsLoading] = useState(false);
  const [capturedCoords, setCapturedCoords] = useState<{ lat: number; lng: number }>({
    lat: 24.8215,
    lng: 92.7970,
  });

  useEffect(() => {
    const user = AuthService.getCurrentUser();
    setCurrentUser(user);
    if (DivisionService.isManager(user)) {
      setSelectedDivision('ALL');
      setSubTab('ALL');
    } else {
      setSelectedDivision(DivisionService.getUserDivision(user));
      if (mode === 'MASTER') {
        setSubTab('ALL');
      }
    }
    loadData();
  }, [mode]);

  const loadData = async () => {
    const docs = await DoctorService.getDoctors();
    setDoctors(docs);
    setDiagStatus(SupabaseDbService.lastDoctorsFetchStatus);
    const [route, allRoutes] = await Promise.all([
      RouteService.getActiveRoute(),
      RouteService.getRoutes(),
    ]);
    setActiveRoute(route);
    setRoutesList(allRoutes || []);
  };

  const handleAutoDetectArea = async () => {
    const { LocationService } = require('../../services/location/locationService');
    setGpsLoading(true);
    try {
      const loc = await LocationService.getCurrentLocation({
        forceFresh: true,
        highAccuracy: true,
        timeoutMs: 10000,
      });
      if (!loc) {
        Alert.alert(
          'GPS Location Required',
          'RepPulse could not obtain a fresh GPS location.\n\nPlease enable Location/GPS and move to an area with a clear GPS signal, then try again.'
        );
        return;
      }
      if (loc.isMockLocation) {
        LocationService.validateAuthenticGps(loc, 'Doctor Clinic Geotagging');
        return;
      }
      setCapturedCoords({ lat: loc.latitude, lng: loc.longitude });
      const detectedDist = DivisionService.detectDistrictFromGps(loc.latitude, loc.longitude);
      if (detectedDist) {
        setNewDocDistrict(detectedDist as any);
      }
      const autoArea = await LocationService.reverseGeocodeArea(loc.latitude, loc.longitude);
      if (autoArea) setNewDocArea(autoArea);
    } catch (err) {
      console.warn('GPS area detection error:', err);
      Alert.alert(
        'GPS Location Required',
        'RepPulse could not obtain a fresh GPS location.\n\nPlease enable Location/GPS and move to an area with a clear GPS signal, then try again.'
      );
    } finally {
      setGpsLoading(false);
    }
  };

  const handleOpenAddDoctorModal = async () => {
    setNewDocName('');
    setNewDocQualification('MBBS');
    setNewDocSpecialty('General Physician');
    setNewDocClinic('');
    setNewDocPhone('');
    setNewDocTier('A');
    
    // Auto-lock district for MR, allow choice for Manager (defaults to active tab)
    const activeTabDist = selectedDivision && selectedDivision !== 'ALL' ? selectedDivision : null;
    const defaultDist = activeTabDist || (userDivision === 'Hailakandi' ? 'Hailakandi' : userDivision === 'Karimganj' ? 'Karimganj' : userDivision === 'Aizawl' ? 'Aizawl' : userDivision === 'Agartala' ? 'Agartala' : userDivision === 'Dharmanagar' ? 'Dharmanagar' : 'Cachar');
    setNewDocDistrict(defaultDist as any);
    setNewDocArea('');
    setAddModalVisible(true);

    // Read safe OS-cached GPS on modal open (avoids native GPS crash while typing)
    const { LocationService } = require('../../services/location/locationService');
    setGpsLoading(true);
    try {
      const loc = await LocationService.getLastKnownLocationOnly();
      if (loc && !loc.isMockLocation) {
        setCapturedCoords({ lat: loc.latitude, lng: loc.longitude });
        const detectedDist = DivisionService.detectDistrictFromGps(loc.latitude, loc.longitude);
        if (detectedDist) {
          setNewDocDistrict(detectedDist as any);
        }
        const detectedArea = await LocationService.reverseGeocodeArea(loc.latitude, loc.longitude);
        if (detectedArea) {
          setNewDocArea(detectedArea);
        }
      }
    } catch {
      // fallback to default division coords
    } finally {
      setGpsLoading(false);
    }
  };

  const handleOpenDirections = (doc: Doctor, e?: any) => {
    if (e && e.stopPropagation) {
      e.stopPropagation();
    }
    let url = '';
    if (doc.latitude && doc.longitude && (doc.latitude !== 0 || doc.longitude !== 0)) {
      url = `https://www.google.com/maps/dir/?api=1&destination=${doc.latitude},${doc.longitude}`;
    } else {
      const query = encodeURIComponent(`${doc.name} ${doc.clinicName} ${doc.clinicAddress || doc.area} ${doc.district}`);
      url = `https://www.google.com/maps/search/?api=1&query=${query}`;
    }
    Linking.openURL(url).catch(() => {
      Alert.alert('Unable to Open Navigation', 'Could not open map navigation on this device.');
    });
  };

  const handleToggleAddToVisit = async (doc: Doctor, e?: any) => {
    if (e && e.stopPropagation) {
      e.stopPropagation();
    }
    if (doc.todayVisitStatus === 'COMPLETED') {
      Alert.alert('Visit Completed', `You have already completed the visit for ${doc.name} today.`);
      return;
    }
    if (doc.todayVisitStatus === 'PENDING') {
      Alert.alert(
        'Remove from Today\'s Visits',
        `Do you want to remove ${doc.name} from today's visit list?`,
        [
          { text: 'Keep in List', style: 'cancel' },
          {
            text: 'Remove',
            style: 'destructive',
            onPress: async () => {
              await DoctorService.updateDoctorTodayStatus(doc.id, 'MISSED');
              await loadData();
            },
          },
        ]
      );
      return;
    }

    // Add to today's visit
    await DoctorService.updateDoctorTodayStatus(doc.id, 'PENDING');
    await loadData();
    Alert.alert(
      'Added to Today\'s Visit Plan ✅',
      `${doc.name} has been added to your Daily Visit Plan. Switch to the 'Visits' tab to execute and record your call.`
    );
  };

  const handleSaveDoctor = async () => {
    if (!newDocName.trim()) {
      Alert.alert('Required Field', 'Please enter Doctor Full Name.');
      return;
    }
    if (!newDocQualification.trim()) {
      Alert.alert('Required Field', 'Please enter Doctor Qualification (e.g. MBBS, MD).');
      return;
    }
    if (!newDocClinic.trim()) {
      Alert.alert('Required Field', 'Please enter Clinic / Hospital / Chamber Name.');
      return;
    }
    if (!newDocArea.trim()) {
      Alert.alert('Required Field', 'Please enter Area / Street / Landmark.');
      return;
    }
    let formattedPhone = '';
    const cleanPhoneDigits = newDocPhone.trim().replace(/\D/g, '');
    if (cleanPhoneDigits.length > 0) {
      if (cleanPhoneDigits.length === 10) {
        formattedPhone = `+91 ${cleanPhoneDigits}`;
      } else {
        formattedPhone = cleanPhoneDigits;
      }
    }

    const formattedName = newDocName.trim().startsWith('Dr.')
      ? newDocName.trim()
      : `Dr. ${newDocName.trim()}`;

    // Target District: Respect user selected or GPS auto-detected district
    const targetDist = newDocDistrict || 'Cachar';

    const tierDisplayName = newDocTier === 'A_PLUS' ? 'Prime Core' : newDocTier === 'A' ? 'Core' : 'General';

    const user = currentUser || AuthService.getCurrentUser();
    if (!user?.id && !user?.employeeCode) {
      console.error('[DoctorCreation] Employee identity unavailable');
      Alert.alert(
        'Session Error',
        'Your employee identity could not be verified. Please sign in again before registering a doctor.'
      );
      return;
    }

    const activeUserId = user.id || user.employeeCode;
    const activeUserName = user.name || 'Representative';
    const targetClinicAddress = newDocArea.trim().endsWith(targetDist)
      ? `${newDocClinic.trim()}, ${newDocArea.trim()}`
      : `${newDocClinic.trim()}, ${newDocArea.trim()}, ${targetDist}`;

    const resolution = resolveDoctorRouteId(
      {
        explicitRouteId: newDocRouteId || undefined,
        district: targetDist,
        area: newDocArea.trim(),
        clinicAddress: targetClinicAddress,
        clinicName: newDocClinic.trim(),
        headquarter: user.headquarter,
      },
      routesList
    );

    if (resolution.status !== 'RESOLVED' || !resolution.routeId) {
      Alert.alert(
        'Route Selection Required',
        resolution.error || 'Please select an active route for this doctor before saving.'
      );
      return;
    }

    try {
      await DoctorService.addDoctor({
        name: formattedName,
        qualification: newDocQualification.trim(),
        specialty: newDocSpecialty.trim() || 'General Physician',
        clinicName: newDocClinic.trim(),
        phone: formattedPhone,
        tier: newDocTier,
        district: targetDist,
        area: newDocArea.trim(),
        clinicAddress: targetClinicAddress,
        routeId: resolution.routeId,
        latitude: capturedCoords.lat,
        longitude: capturedCoords.lng,
        monthlyVisitTarget: newDocTier === 'A_PLUS' ? 12 : newDocTier === 'A' ? 8 : 4,
        todayVisitStatus: 'PENDING',
        assignedToEmployeeId: activeUserId,
        assignedToEmployeeName: activeUserName,
        createdBy: activeUserId,
        isAssignedToMe: true,
      });
    } catch (err: any) {
      Alert.alert('Unable to Save Doctor', err?.message || 'Could not validate doctor route.');
      return;
    }

    setNewDocRouteId('');

    setAddModalVisible(false);
    setSubTab('TODAY');
    setSearchQuery(formattedName);
    await loadData();

    Alert.alert(
      'Doctor Added ✅',
      `${formattedName} (${tierDisplayName}) registered in ${targetDist} Division with Auto-GPS Geofence!`
    );
  };

  const handleShareVisits = async () => {
    const headers = ['Doctor Name', 'Qualification', 'Specialty', 'Tier', 'Phone', 'Location', 'Division', 'Target', 'Status'];
    const rows = filteredDoctors.map((d) => [
      d.name,
      d.qualification || 'MBBS',
      d.specialty,
      d.tier === 'A_PLUS' ? 'Prime Core' : d.tier === 'A' ? 'Core' : d.tier === 'B' ? 'General' : (d.tier || 'Core'),
      d.phone || 'N/A',
      `${d.area}, ${d.district}`,
      d.district,
      `${d.completedVisitsThisMonth}/${d.monthlyVisitTarget}`,
      d.todayVisitStatus,
    ]);
    await PdfReportService.generateAndShareReport(
      {
        title: mode === 'VISITS' ? 'Completed Doctor Visits & DCR Report' : 'Doctor Directory Report',
        subtitle: isManager
          ? `Barak Valley Division (${DivisionService.getDivisionLabel(selectedDivision)})`
          : `${DivisionService.getDivisionLabel(userDivision)} Division MR Report`,
      },
      headers,
      rows,
      [
        { label: mode === 'VISITS' ? 'Total Visits Marked' : 'Total Doctors', value: filteredDoctors.length },
        { label: 'Completed Visits', value: filteredDoctors.filter((d) => d.todayVisitStatus === 'COMPLETED').length },
      ]
    );
  };

  // 1. Division Filter (Strict for MR, Selectable for Manager)
  const divisionScopedDocs = DivisionService.filterDoctorsByDivision(
    doctors,
    selectedDivision,
    currentUser
  );

  // 2. Search & Tab Filter
  const filteredDoctors = divisionScopedDocs.filter((doc) => {
    const query = searchQuery.trim().toLowerCase();
    const matchesSearch =
      !query ||
      doc.name.toLowerCase().includes(query) ||
      doc.specialty.toLowerCase().includes(query) ||
      doc.clinicName.toLowerCase().includes(query) ||
      (doc.phone && doc.phone.includes(query)) ||
      doc.area.toLowerCase().includes(query) ||
      doc.district.toLowerCase().includes(query);

    // When user types a search query, search all matching doctors regardless of TODAY vs ALL subTab
    if (query.length > 0) {
      return matchesSearch;
    }

    if (mode === 'VISITS') {
      if (!isManager && currentUser) {
        const isMyDoc = DivisionService.isDoctorAssignedToOrOwnedByEmployee(doc, currentUser);
        if (!isMyDoc) {
          return false;
        }
      }
      if (subTab === 'TODAY') {
        return matchesSearch && (doc.todayVisitStatus === 'PENDING' || doc.todayVisitStatus === 'COMPLETED');
      }
      // On ALL subtab in VISITS mode: display ALL doctors belonging to this MR!
      return matchesSearch;
    }

    if (subTab === 'TODAY') {
      return matchesSearch && (doc.todayVisitStatus === 'COMPLETED' || doc.todayVisitStatus === 'PENDING' || doc.todayVisitStatus === 'MISSED');
    }
    return matchesSearch;
  });

  return (
    <SafeAreaView style={styles.container}>
      {/* Header Banner */}
      <View style={styles.headerBanner}>
        <View style={styles.headerTopRow}>
          <TouchableOpacity style={styles.menuBtn} onPress={onOpenDrawer || onBack}>
            <Ionicons name="menu-outline" size={24} color="#ffffff" />
          </TouchableOpacity>
          <View style={{ flex: 1, marginLeft: 8 }}>
            <Text style={styles.headerTitle}>{mode === 'VISITS' ? 'Visits' : 'Doctors'}</Text>
            <Text style={styles.headerSubtitleText}>
              {currentUser?.name || 'Representative'} ({currentUser?.role === 'DIRECTOR' ? 'Director' : currentUser?.role === 'HR_MANAGER' ? 'HR Manager' : currentUser?.role === 'SUPER_ADMIN' ? 'Corporate Admin' : isManager ? 'RSM' : 'MR'})
            </Text>
          </View>
          <TouchableOpacity style={styles.refreshPill} onPress={loadData}>
            <Text style={styles.refreshPillText}>Refresh</Text>
          </TouchableOpacity>
        </View>

        {/* Top Toggle Switcher: DOCTORS | FIRM'S */}
        <View style={styles.segmentedRow}>
          <TouchableOpacity
            style={[styles.segmentBtn, topTab === 'DOCTORS' && styles.segmentBtnActive]}
            onPress={() => setTopTab('DOCTORS')}
          >
            <Text style={[styles.segmentText, topTab === 'DOCTORS' && styles.segmentTextActive]}>
              DOCTORS
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.segmentBtn, topTab === 'FIRMS' && styles.segmentBtnActive]}
            onPress={() => {
              setTopTab('FIRMS');
              if (onNavigateToFirms) onNavigateToFirms();
            }}
          >
            <Text style={[styles.segmentText, topTab === 'FIRMS' && styles.segmentTextActive]}>
              FIRM'S
            </Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Sub-Tabs: TODAY | ALL */}
      <View style={styles.subTabRow}>
        <TouchableOpacity
          style={[styles.subTabItem, subTab === 'TODAY' && styles.subTabItemActive]}
          onPress={() => setSubTab('TODAY')}
        >
          <Text style={[styles.subTabText, subTab === 'TODAY' && styles.subTabTextActive]}>TODAY</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.subTabItem, subTab === 'ALL' && styles.subTabItemActive]}
          onPress={() => setSubTab('ALL')}
        >
          <Text style={[styles.subTabText, subTab === 'ALL' && styles.subTabTextActive]}>ALL</Text>
        </TouchableOpacity>
      </View>

      {/* Division Isolation Banner & Controls */}
      <View style={styles.divisionSelectorContainer}>
        <View style={styles.divisionHeaderRow}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Ionicons name="business" size={14} color="#1D4ED8" />
            <Text style={styles.divisionHeaderTitle}>
              {isManager
                ? `SELECT DIVISION (${currentUser?.role === 'DIRECTOR' ? 'DIRECTOR' : currentUser?.role === 'HR_MANAGER' ? 'HR MANAGER' : 'MANAGEMENT'} ACCESS):`
                : `ASSIGNED BEATS (${currentUser?.name || 'MR'} - ${DivisionService.getDivisionLabel(userDivision)} HQ):`}
            </Text>
          </View>
          <Text style={styles.divisionCountBadge}>{filteredDoctors.length} Doctors</Text>
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.divisionPillScroll}>
          {(isManager ? DIVISIONS : DIVISIONS.filter((d) => DivisionService.getUserAllowedDivisions(currentUser).includes(d.id))).map((div) => {
            const isActive = selectedDivision === div.id;
            const isPrimary = div.id === userDivision;
            return (
              <TouchableOpacity
                key={div.id}
                style={[styles.divisionPill, isActive && styles.divisionPillActive]}
                onPress={() => setSelectedDivision(div.id)}
              >
                <Text style={[styles.divisionPillText, isActive && styles.divisionPillTextActive]}>
                  {div.id === 'ALL' ? '🌐 ' : '📍 '}
                  {div.label}
                  {!isManager && isPrimary ? ' (Primary HQ)' : !isManager ? ' (Extended)' : ''}
                </Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
      </View>

      {/* Filters Bar: Year | Month | Status */}
      <View style={styles.filterDropdownsRow}>
        <View style={styles.dropdownBox}>
          <Text style={styles.dropdownText}>{selectedYear}</Text>
          <Ionicons name="chevron-down" size={14} color="#64748B" />
        </View>
        <View style={[styles.dropdownBox, { flex: 1.5 }]}>
          <Text style={styles.dropdownText}>{selectedMonth}</Text>
          <Ionicons name="chevron-down" size={14} color="#64748B" />
        </View>
        <View style={styles.dropdownBox}>
          <Text style={styles.dropdownText}>{statusFilter}</Text>
          <Ionicons name="chevron-down" size={14} color="#64748B" />
        </View>
      </View>

      {/* Search Input Bar */}
      <View style={styles.searchBarBox}>
        <Ionicons name="search-outline" size={18} color="#64748B" />
        <TextInput
          style={styles.searchInput}
          placeholder={`Search ${isManager ? 'all divisions' : DivisionService.getDivisionLabel(userDivision)} doctors...`}
          placeholderTextColor="#94A3B8"
          value={searchQuery}
          onChangeText={setSearchQuery}
        />
        {searchQuery.length > 0 && (
          <TouchableOpacity onPress={() => setSearchQuery('')}>
            <Ionicons name="close-circle" size={18} color="#94A3B8" />
          </TouchableOpacity>
        )}
      </View>

      {/* List of Doctor Visit Cards */}
      <FlatList
        data={filteredDoctors}
        keyExtractor={(item) => item.id}
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={() => (
          <View style={styles.emptyBox}>
            <Text style={{ fontSize: 36 }}>{mode === 'VISITS' ? '📋' : '👨‍⚕️'}</Text>
            <Text style={styles.emptyTitle}>
              {mode === 'VISITS' ? "No Visits Scheduled for Today" : "No Doctors Found"}
            </Text>
            <Text style={styles.emptyText}>
              {mode === 'VISITS'
                ? "No doctor visits are currently queued for today.\n\nTo log a visit, switch to the Doctors directory and tap '+ Add to Visit' or open a doctor to start a DCR call."
                : `No doctors found for ${isManager ? DivisionService.getDivisionLabel(selectedDivision) : DivisionService.getDivisionLabel(userDivision)} division.`}
            </Text>
            <Text style={{ fontSize: 11, color: '#64748B', marginTop: 10, textAlign: 'center' }}>
              {`Sync: ${diagStatus || 'Checking...'} | Loaded: ${doctors.length} | Tab: ${subTab} | Div: ${selectedDivision}`}
            </Text>
          </View>
        )}
        renderItem={({ item }) => {
          const cleanName = item.name.replace(/^Dr\.\s*/i, '');
          const initial = cleanName.length > 0 ? cleanName.charAt(0).toUpperCase() : 'D';

          const tierLabel = item.tier === 'A_PLUS' ? 'Prime Core' : item.tier === 'A' ? 'Core' : item.tier === 'B' ? 'General' : item.tier ? item.tier : 'Core';
          const tierBg = item.tier === 'A_PLUS' ? '#FEF3C7' : item.tier === 'A' ? '#EFF6FF' : '#F1F5F9';
          const tierColor = item.tier === 'A_PLUS' ? '#B45309' : item.tier === 'A' ? '#1D4ED8' : '#475569';
          const tierIcon = item.tier === 'A_PLUS' ? '👑 ' : item.tier === 'A' ? '⭐ ' : '⚪ ';

          return (
            <TouchableOpacity
              style={styles.docCard}
              activeOpacity={0.8}
              onPress={() => onSelectDoctor(item.id)}
            >
              <View style={styles.docCardContent}>
                {/* Avatar Initial Circle */}
                <View style={styles.avatarCircle}>
                  <Text style={styles.avatarText}>{initial}</Text>
                </View>

                {/* Details Column */}
                <View style={styles.docInfoCol}>
                  <View style={styles.docNameRow}>
                    <Text style={styles.docNameText}>
                      {item.name} ({item.completedVisitsThisMonth}/{item.monthlyVisitTarget})
                    </Text>
                    <View style={styles.divisionPillBadge}>
                      <Text style={styles.divisionPillBadgeText}>{item.district}</Text>
                    </View>
                  </View>

                  <Text style={styles.docCodeText}>ID #{item.id.replace(/\D/g, '') || '1833'} • {item.clinicName}</Text>
                  <Text style={styles.docLocationText}>📍 {item.area}, {item.district}</Text>

                  {/* Assigned Rep & Chambers Count */}
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginVertical: 3, flexWrap: 'wrap' }}>
                    <View style={[styles.assignedRepBadge, !item.assignedToEmployeeName && { backgroundColor: '#F1F5F9' }]}>
                      <Ionicons
                        name={item.assignedToEmployeeName ? "person" : "person-outline"}
                        size={11}
                        color={item.assignedToEmployeeName ? "#0369A1" : "#64748B"}
                      />
                      <Text style={[styles.assignedRepBadgeText, !item.assignedToEmployeeName && { color: '#64748B' }]}>
                        {item.assignedToEmployeeName ? `Rep: ${item.assignedToEmployeeName}` : 'Unassigned'}
                      </Text>
                    </View>
                    {item.clinics && item.clinics.length > 1 && (
                      <View style={styles.chambersCountBadge}>
                        <Ionicons name="business" size={11} color="#15803D" />
                        <Text style={styles.chambersCountBadgeText}>{item.clinics.length} Chambers</Text>
                      </View>
                    )}
                  </View>

                  {item.phone ? (
                    <Text style={styles.docPhoneText}>📞 {item.phone}</Text>
                  ) : null}

                  <View style={styles.docTagsRow}>
                    <Text style={[styles.tierBadge, { backgroundColor: tierBg, color: tierColor }]}>
                      {tierIcon}{tierLabel}
                    </Text>
                    <Text style={styles.specialtyTag}>✨ {item.specialty.toUpperCase()}</Text>
                    <Text style={styles.potentialTag}>💰 ₹ 0-5000</Text>
                  </View>

                  <View style={styles.cardBottomRow}>
                    <TouchableOpacity onPress={() => Alert.alert('Preferred Time', `Dr. ${cleanName} prefers visits between 11:30 AM - 01:30 PM.`)}>
                      <Text style={styles.prefDayLink}>Pref Day/Time</Text>
                    </TouchableOpacity>

                    {/* Directions on Map Button */}
                    <TouchableOpacity
                      style={styles.directionsPill}
                      onPress={(e) => handleOpenDirections(item, e)}
                    >
                      <Ionicons name="navigate-outline" size={12} color="#2563EB" />
                      <Text style={styles.directionsPillText}>Directions</Text>
                    </TouchableOpacity>

                    {/* Quick Visit Action Button */}
                    {item.todayVisitStatus === 'COMPLETED' && item.todayCompletionState === 'COMPLETED_CONFIRMED' ? (
                      <View style={styles.statusClosedBadge}>
                        <Text style={styles.statusClosedText}>✔ Visited</Text>
                      </View>
                    ) : item.todayCompletionState === 'PENDING_SYNC' ? (
                      <View style={styles.inPlanPill}>
                        <Ionicons name="time-outline" size={13} color="#D97706" />
                        <Text style={[styles.inPlanPillText, { color: '#D97706' }]}>Pending Sync</Text>
                      </View>
                    ) : item.todayVisitStatus === 'PENDING' ? (
                      <TouchableOpacity
                        style={styles.inPlanPill}
                        onPress={(e) => handleToggleAddToVisit(item, e)}
                      >
                        <Ionicons name="checkmark-circle" size={13} color="#16A34A" />
                        <Text style={styles.inPlanPillText}>In Today's Plan</Text>
                      </TouchableOpacity>
                    ) : (
                      <TouchableOpacity
                        style={styles.addToVisitPill}
                        onPress={(e) => handleToggleAddToVisit(item, e)}
                      >
                        <Ionicons name="add-circle-outline" size={13} color="#2563EB" />
                        <Text style={styles.addToVisitPillText}>+ Add to Visit</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                </View>
              </View>
            </TouchableOpacity>
          );
        }}
      />

      {/* Floating Add Doctor Button - Only shown in Doctors Master Tab, NOT in Visits tab */}
      {mode === 'MASTER' && (
        <TouchableOpacity
          style={styles.fabBtn}
          onPress={handleOpenAddDoctorModal}
          activeOpacity={0.85}
        >
          <Ionicons name="add" size={28} color="#ffffff" />
        </TouchableOpacity>
      )}

      {/* Bottom Share Bar */}
      <View style={styles.bottomBar}>
        <TouchableOpacity style={styles.shareBtn} onPress={handleShareVisits}>
          <Ionicons name="share-social-outline" size={16} color="#2563EB" />
          <Text style={styles.shareBtnText}>
            Share {isManager ? DivisionService.getDivisionLabel(selectedDivision) : DivisionService.getDivisionLabel(userDivision)} PDF Report
          </Text>
        </TouchableOpacity>
      </View>

      {/* Add Doctor Modal */}
      <Modal visible={addModalVisible} transparent animationType="slide">
        <View style={styles.modalOverlay}>
          <View style={styles.modalCard}>
            <View style={styles.modalHeaderRow}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Ionicons name="person-add" size={20} color="#F97316" />
                <Text style={styles.modalHeaderTitle}>Add Doctor to Division</Text>
              </View>
              <TouchableOpacity onPress={() => setAddModalVisible(false)}>
                <Ionicons name="close-circle" size={24} color="#64748B" />
              </TouchableOpacity>
            </View>

            <ScrollView style={styles.modalBody} showsVerticalScrollIndicator={false}>
              {/* Division Locking Notice */}
              <View style={styles.modalDivisionNotice}>
                <Ionicons name="location" size={16} color="#1E40AF" />
                <Text style={styles.modalDivisionNoticeText}>
                  Target Division: <Text style={{ fontWeight: 'bold' }}>{isManager ? newDocDistrict : DivisionService.getDivisionLabel(userDivision)}</Text>
                  {!isManager ? ' (Locked to your assigned territory)' : ''}
                </Text>
              </View>

              {/* District Picker for Managers */}
              {isManager && (
                <View style={{ marginBottom: 10 }}>
                  <Text style={styles.inputLabel}>Division / District</Text>
                  <View style={styles.districtChipsRow}>
                    {(['Cachar', 'Hailakandi', 'Karimganj', 'Aizawl', 'Agartala', 'Dharmanagar'] as const).map((dist) => (
                      <TouchableOpacity
                        key={dist}
                        style={[styles.districtChip, newDocDistrict === dist && styles.districtChipActive]}
                        onPress={() => setNewDocDistrict(dist)}
                      >
                        <Text style={[styles.districtChipText, newDocDistrict === dist && styles.districtChipTextActive]}>
                          {dist === 'Cachar' ? 'Silchar' : dist === 'Aizawl' ? 'Aizawl (MZ)' : dist === 'Agartala' ? 'Agartala HQ' : dist === 'Dharmanagar' ? 'Dharmanagar HQ' : dist}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                </View>
              )}

              {/* Doctor Name */}
              <Text style={styles.inputLabel}>Doctor Full Name *</Text>
              <TextInput
                style={styles.formInput}
                placeholder="e.g. Dr. Sudip Paul"
                placeholderTextColor="#94A3B8"
                value={newDocName}
                onChangeText={setNewDocName}
              />

              {/* Doctor Qualification */}
              <Text style={styles.inputLabel}>Doctor Qualification *</Text>
              <TextInput
                style={styles.formInput}
                placeholder="e.g. MBBS, MD (Medicine), MS, DNB, BAMS"
                placeholderTextColor="#94A3B8"
                value={newDocQualification}
                onChangeText={setNewDocQualification}
              />
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 4, marginBottom: 8 }}>
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {['MBBS', 'MBBS, MD', 'MBBS, MS', 'MD', 'MS', 'DNB', 'BAMS', 'BDS'].map((q) => (
                    <TouchableOpacity
                      key={q}
                      style={[styles.qualChip, newDocQualification === q && styles.qualChipActive]}
                      onPress={() => setNewDocQualification(q)}
                    >
                      <Text style={[styles.qualChipText, newDocQualification === q && styles.qualChipTextActive]}>
                        {q}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </ScrollView>

              {/* Specialty */}
              <Text style={styles.inputLabel}>Medical Specialty</Text>
              <View style={styles.chipsContainer}>
                {COMMON_SPECIALTIES.map((spec) => (
                  <TouchableOpacity
                    key={spec}
                    style={[styles.chipItem, newDocSpecialty === spec && styles.chipItemActive]}
                    onPress={() => setNewDocSpecialty(spec)}
                  >
                    <Text style={[styles.chipText, newDocSpecialty === spec && styles.chipTextActive]}>
                      {spec}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              {/* Clinic / Hospital */}
              <Text style={styles.inputLabel}>Clinic / Chamber Name *</Text>
              <TextInput
                style={styles.formInput}
                placeholder="e.g. City Care Polyclinic / Chamber"
                placeholderTextColor="#94A3B8"
                value={newDocClinic}
                onChangeText={setNewDocClinic}
              />

              {/* Area with Geofencing Auto-Detect */}
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 10, marginBottom: 4 }}>
                <Text style={[styles.inputLabel, { marginTop: 0, marginBottom: 0 }]}>Area / Street / Landmark *</Text>
                <TouchableOpacity
                  onPress={handleAutoDetectArea}
                  disabled={gpsLoading}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#EFF6FF', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 12, opacity: gpsLoading ? 0.6 : 1 }}
                >
                  <Ionicons name="navigate" size={12} color="#2563EB" />
                  <Text style={{ fontSize: 11, color: '#2563EB', fontWeight: 'bold' }}>
                    {gpsLoading ? 'Detecting GPS...' : '📍 Auto-Detect (GPS)'}
                  </Text>
                </TouchableOpacity>
              </View>
              <TextInput
                style={styles.formInput}
                placeholder={gpsLoading ? 'Detecting address via GPS...' : 'e.g. Radhamadhab Rd, Bilpar, Silchar'}
                placeholderTextColor="#94A3B8"
                value={newDocArea}
                onChangeText={setNewDocArea}
              />

              {/* Phone (Optional) */}
              <Text style={styles.inputLabel}>Doctor Contact Mobile (Optional)</Text>
              <View style={styles.inputWithIcon}>
                <Text style={{ paddingLeft: 10, color: '#64748B', fontWeight: 'bold' }}>+91</Text>
                <TextInput
                  style={styles.innerTextInput}
                  placeholder="Optional 10-digit mobile number"
                  placeholderTextColor="#94A3B8"
                  value={newDocPhone}
                  onChangeText={(val) => setNewDocPhone(val.replace(/\D/g, '').slice(0, 10))}
                  keyboardType="phone-pad"
                  maxLength={10}
                />
              </View>

              {/* Operational Division / HQ Selector */}
              <Text style={styles.inputLabel}>Operational Division / HQ *</Text>
              <View style={styles.chipRow}>
                {[
                  { id: 'Cachar', label: 'Silchar (Cachar)' },
                  { id: 'Karimganj', label: 'Karimganj' },
                  { id: 'Hailakandi', label: 'Hailakandi' },
                  { id: 'Aizawl', label: 'Aizawl' },
                  { id: 'Agartala', label: 'Agartala' },
                  { id: 'Dharmanagar', label: 'Dharmanagar' },
                ].map((div) => (
                  <TouchableOpacity
                    key={div.id}
                    style={[styles.chipItem, newDocDistrict === div.id && styles.chipItemActive]}
                    onPress={() => {
                      setNewDocDistrict(div.id as any);
                      setNewDocRouteId('');
                    }}
                  >
                    <Text style={[styles.chipText, newDocDistrict === div.id && styles.chipTextActive]}>
                      {div.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              {/* Canonical Route Selector */}
              <Text style={styles.inputLabel}>Assigned Route *</Text>
              <View style={styles.chipRow}>
                {routesList
                  .filter((r) => (r.district || '').toLowerCase() === (newDocDistrict || '').toLowerCase())
                  .map((rt) => (
                    <TouchableOpacity
                      key={rt.id}
                      style={[styles.chipItem, newDocRouteId === rt.id && styles.chipItemActive]}
                      onPress={() => setNewDocRouteId(rt.id)}
                    >
                      <Text style={[styles.chipText, newDocRouteId === rt.id && styles.chipTextActive]}>
                        {rt.name}
                      </Text>
                    </TouchableOpacity>
                  ))}
              </View>

              {/* Tier Selection */}
              <Text style={styles.inputLabel}>Doctor Strategic Tier</Text>
              <View style={styles.tierSelectorRow}>
                {[
                  { id: 'A_PLUS', label: 'Prime Core' },
                  { id: 'A', label: 'Core' },
                  { id: 'B', label: 'General' },
                ].map((t) => (
                  <TouchableOpacity
                    key={t.id}
                    style={[styles.tierOptionBtn, newDocTier === t.id && styles.tierOptionBtnActive]}
                    onPress={() => setNewDocTier(t.id as any)}
                  >
                    <Text style={[styles.tierOptionLabel, newDocTier === t.id && styles.tierOptionLabelActive]}>
                      {t.label}
                    </Text>
                  </TouchableOpacity>
                ))}
              </View>

              {/* GPS Geotag Status */}
              <View style={styles.gpsBanner}>
                {gpsLoading ? (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                    <ActivityIndicator size="small" color="#F97316" />
                    <Text style={styles.gpsBannerText}>Capturing GPS coordinates...</Text>
                  </View>
                ) : (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Ionicons name="location" size={18} color="#16A34A" />
                    <Text style={styles.gpsBannerText}>
                      GPS Geofence: {capturedCoords.lat.toFixed(4)}° N, {capturedCoords.lng.toFixed(4)}° E (100m Radius)
                    </Text>
                  </View>
                )}
              </View>

              {/* Save Button */}
              <TouchableOpacity style={styles.saveBtn} onPress={handleSaveDoctor}>
                <Text style={styles.saveBtnText}>Save Doctor Record</Text>
              </TouchableOpacity>
            </ScrollView>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background },
  headerBanner: {
    backgroundColor: '#0F172A',
    paddingTop: spacing.xs,
    paddingHorizontal: spacing.md,
    paddingBottom: spacing.sm,
  },
  headerTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: spacing.xs,
  },
  menuBtn: { padding: 4 },
  headerTitle: {
    color: '#ffffff',
    fontSize: typography.fontSize.lg,
    fontWeight: typography.fontWeight.black,
  },
  headerSubtitleText: {
    color: '#94A3B8',
    fontSize: 11,
    fontWeight: '600',
    marginTop: 1,
  },
  refreshPill: {
    backgroundColor: 'rgba(255, 255, 255, 0.15)',
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: radius.full,
  },
  refreshPillText: { color: '#ffffff', fontSize: 11, fontWeight: '700' },
  segmentedRow: {
    flexDirection: 'row',
    borderBottomWidth: 2,
    borderColor: '#334155',
    marginTop: spacing.xs,
  },
  segmentBtn: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
  },
  segmentBtnActive: {
    borderBottomWidth: 3,
    borderColor: '#F97316',
  },
  segmentText: {
    color: '#94A3B8',
    fontSize: 13,
    fontWeight: '800',
    letterSpacing: 0.5,
  },
  segmentTextActive: {
    color: '#ffffff',
  },
  subTabRow: {
    flexDirection: 'row',
    backgroundColor: '#ffffff',
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
  },
  subTabItem: {
    flex: 1,
    paddingVertical: 10,
    alignItems: 'center',
  },
  subTabItemActive: {
    borderBottomWidth: 2.5,
    borderColor: '#2563EB',
  },
  subTabText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#64748B',
  },
  subTabTextActive: {
    color: '#2563EB',
    fontWeight: '800',
  },

  // Division Controls
  divisionSelectorContainer: {
    backgroundColor: '#EFF6FF',
    borderBottomWidth: 1,
    borderColor: '#BFDBFE',
    paddingVertical: 8,
    paddingHorizontal: 12,
  },
  divisionHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 6,
  },
  divisionHeaderTitle: {
    fontSize: 11,
    fontWeight: '800',
    color: '#1E40AF',
    letterSpacing: 0.5,
  },
  divisionCountBadge: {
    fontSize: 11,
    fontWeight: '700',
    color: '#2563EB',
    backgroundColor: '#DBEAFE',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  divisionPillScroll: {
    flexDirection: 'row',
    gap: 6,
  },
  divisionPill: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.full,
    paddingHorizontal: 12,
    paddingVertical: 4,
  },
  divisionPillActive: {
    backgroundColor: '#2563EB',
    borderColor: '#1D4ED8',
  },
  divisionPillText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
  },
  divisionPillTextActive: {
    color: '#FFFFFF',
  },

  // MR Division Locked Banner
  mrDivisionLockedBanner: {
    backgroundColor: '#F0FDF4',
    borderBottomWidth: 1,
    borderColor: '#BBF7D0',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  mrDivisionHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  mrDivisionTitle: {
    fontSize: 11,
    fontWeight: '800',
    color: '#15803D',
    letterSpacing: 0.5,
  },
  mrDivisionNotice: {
    fontSize: 10,
    color: '#166534',
    marginTop: 2,
    lineHeight: 14,
  },

  // Filters Bar
  filterDropdownsRow: {
    flexDirection: 'row',
    backgroundColor: '#F8FAFC',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  dropdownBox: {
    flex: 1,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#ffffff',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.sm,
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  dropdownText: { fontSize: 11, color: '#334155', fontWeight: '600' },
  searchBarBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ffffff',
    marginHorizontal: 12,
    marginTop: 8,
    marginBottom: 4,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.md,
    paddingHorizontal: 10,
    height: 38,
  },
  searchInput: {
    flex: 1,
    fontSize: 13,
    color: '#1E293B',
    marginLeft: 6,
  },
  listContent: {
    padding: 12,
    paddingBottom: 90,
  },

  // Doctor Card Styles
  docCard: {
    backgroundColor: '#ffffff',
    borderRadius: radius.lg,
    padding: 12,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    ...shadows.sm,
  },
  docCardContent: { flexDirection: 'row', gap: 10 },
  avatarCircle: {
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#DBEAFE',
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatarText: { fontSize: 16, fontWeight: '800', color: '#2563EB' },
  docInfoCol: { flex: 1 },
  docNameRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  docNameText: { fontSize: 14, fontWeight: '800', color: colors.textPrimary, flex: 1 },
  divisionPillBadge: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  divisionPillBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#475569',
  },
  docCodeText: { fontSize: 11, color: '#64748B', marginTop: 2 },
  docLocationText: { fontSize: 12, color: '#475569', marginTop: 2 },
  docPhoneText: { fontSize: 12, color: '#0369A1', marginTop: 2, fontWeight: '600' },
  docTagsRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 },
  tierBadge: { fontSize: 10, fontWeight: '800', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
  specialtyTag: { fontSize: 10, fontWeight: '700', color: '#7C3AED', backgroundColor: '#F3E8FF', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },
  potentialTag: { fontSize: 10, fontWeight: '700', color: '#059669', backgroundColor: '#D1FAE5', paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4 },

  cardBottomRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginTop: 10,
    paddingTop: 8,
    borderTopWidth: 1,
    borderColor: '#F8FAFC',
  },
  prefDayLink: { fontSize: 11, fontWeight: '700', color: '#2563EB' },
  addToVisitPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
  },
  addToVisitPillText: { fontSize: 11, fontWeight: '700', color: '#2563EB' },
  directionsPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
    backgroundColor: '#F0FDF4',
    borderWidth: 1,
    borderColor: '#BBF7D0',
    paddingHorizontal: 7,
    paddingVertical: 3,
    borderRadius: 8,
  },
  directionsPillText: { fontSize: 11, fontWeight: '700', color: '#166534' },
  inPlanPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#DCFCE7',
    borderWidth: 1,
    borderColor: '#86EFAC',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 8,
  },
  inPlanPillText: { fontSize: 11, fontWeight: '800', color: '#16A34A' },
  statusClosedBadge: { backgroundColor: '#F1F5F9', paddingHorizontal: 8, paddingVertical: 3, borderRadius: 10 },
  statusClosedText: { fontSize: 10, fontWeight: '700', color: '#475569' },

  emptyBox: { alignItems: 'center', justifyContent: 'center', paddingVertical: 40 },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: '#1E293B', marginTop: 12 },
  emptyText: { fontSize: 13, color: '#64748B', marginTop: 6, textAlign: 'center', paddingHorizontal: 20, lineHeight: 18 },
  qualChip: {
    paddingHorizontal: 10,
    paddingVertical: 5,
    backgroundColor: '#F1F5F9',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  qualChipActive: {
    backgroundColor: '#EFF6FF',
    borderColor: '#2563EB',
  },
  qualChipText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#475569',
  },
  qualChipTextActive: {
    color: '#2563EB',
    fontWeight: '700',
  },

  // Floating Action Button
  fabBtn: {
    position: 'absolute',
    bottom: 58,
    right: 18,
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: '#F97316',
    alignItems: 'center',
    justifyContent: 'center',
    ...shadows.lg,
    elevation: 8,
    zIndex: 99,
  },

  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    backgroundColor: '#ffffff',
    paddingVertical: 10,
    paddingHorizontal: 16,
    borderTopWidth: 1,
    borderColor: '#E2E8F0',
  },
  shareBtn: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  shareBtnText: { color: '#2563EB', fontSize: 13, fontWeight: '700' },

  // Modal Styles
  modalOverlay: {
    flex: 1,
    backgroundColor: 'rgba(15, 23, 42, 0.7)',
    justifyContent: 'flex-end',
  },
  modalCard: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    maxHeight: '90%',
    padding: 20,
    ...shadows.card,
  },
  modalHeaderRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 14,
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderColor: '#E2E8F0',
  },
  modalHeaderTitle: {
    fontSize: 17,
    fontWeight: '800',
    color: colors.textPrimary,
  },
  modalBody: {
    marginBottom: 10,
  },
  modalDivisionNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    padding: 8,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: '#BFDBFE',
    gap: 6,
    marginBottom: 10,
  },
  modalDivisionNoticeText: {
    fontSize: 12,
    color: '#1E40AF',
  },
  districtChipsRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 4,
  },
  districtChip: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    backgroundColor: '#F1F5F9',
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: '#CBD5E1',
    alignItems: 'center',
  },
  districtChipActive: {
    backgroundColor: '#2563EB',
    borderColor: '#1D4ED8',
  },
  districtChipText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#475569',
  },
  districtChipTextActive: {
    color: '#FFFFFF',
  },
  inputLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: colors.textPrimary,
    marginBottom: 4,
    marginTop: 8,
  },
  formInput: {
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.md,
    paddingHorizontal: 12,
    paddingVertical: 9,
    fontSize: 14,
    color: colors.textPrimary,
  },
  inputWithIcon: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.md,
  },
  innerTextInput: {
    flex: 1,
    paddingHorizontal: 10,
    paddingVertical: 9,
    fontSize: 14,
    color: colors.textPrimary,
  },
  chipsContainer: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    marginTop: 6,
    marginBottom: 4,
  },
  chipItem: {
    backgroundColor: '#F1F5F9',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: '#CBD5E1',
  },
  chipItemActive: {
    backgroundColor: '#EFF6FF',
    borderColor: '#2563EB',
  },
  chipText: {
    fontSize: 11,
    fontWeight: '600',
    color: '#475569',
  },
  chipTextActive: {
    color: '#2563EB',
    fontWeight: '700',
  },
  tierSelectorRow: {
    flexDirection: 'row',
    gap: 6,
    marginTop: 4,
    marginBottom: 4,
  },
  tierOptionBtn: {
    flex: 1,
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: radius.md,
    paddingVertical: 8,
    paddingHorizontal: 4,
    alignItems: 'center',
  },
  tierOptionBtnActive: {
    backgroundColor: '#FEF3C7',
    borderColor: '#F59E0B',
  },
  tierOptionLabel: {
    fontSize: 12,
    fontWeight: '700',
    color: '#475569',
  },
  tierOptionLabelActive: {
    color: '#B45309',
    fontWeight: '800',
  },
  gpsBanner: {
    backgroundColor: '#F0FDF4',
    borderRadius: radius.md,
    padding: 10,
    marginTop: 12,
    borderWidth: 1,
    borderColor: '#BBF7D0',
  },
  gpsBannerText: {
    fontSize: 11,
    color: '#166534',
    fontWeight: '600',
  },
  saveBtn: {
    backgroundColor: '#F97316',
    paddingVertical: 12,
    borderRadius: radius.lg,
    alignItems: 'center',
    marginTop: 16,
    marginBottom: 20,
    ...shadows.sm,
  },
  saveBtnText: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '800',
  },

  assignedRepBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#E0F2FE',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.full,
  },
  assignedRepBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#0369A1',
  },
  chambersCountBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#DCFCE7',
    paddingHorizontal: 7,
    paddingVertical: 2,
    borderRadius: radius.full,
  },
  chambersCountBadgeText: {
    fontSize: 10,
    fontWeight: '700',
    color: '#15803D',
  },
  chipRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    marginBottom: 12,
  },
});
