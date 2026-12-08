import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  SafeAreaView,
  BackHandler,
  ActivityIndicator,
  ToastAndroid,
  Platform,
  Image,
  AppState,
  AppStateStatus,
  Alert,
} from 'react-native';
import { colors, typography, spacing } from '../constants/theme';
import { AuthService } from '../services/authService';
import { AttendanceService } from '../services/attendanceService';
import { SyncService } from '../services/sync/syncService';
import { TelemetryRecoveryManager } from '../services/location/telemetryRecoveryManager';
import { NetworkBanner } from '../components/common/NetworkBanner';
import { DrawerMenu } from '../components/navigation/DrawerMenu';

// Screens
import { LoginScreen } from '../screens/auth/LoginScreen';
import { DashboardScreen } from '../screens/dashboard/DashboardScreen';
import { AttendanceScreen } from '../screens/attendance/AttendanceScreen';
import { DoctorListScreen } from '../screens/doctors/DoctorListScreen';
import { DoctorDetailsScreen } from '../screens/doctors/DoctorDetailsScreen';
import { VisitListScreen } from '../screens/visits/VisitListScreen';
import { VisitExecutionScreen } from '../screens/visits/VisitExecutionScreen';
import { POBBookingScreen } from '../screens/orders/POBBookingScreen';
import { SyncCenterScreen } from '../screens/sync/SyncCenterScreen';
import { ProfileScreen } from '../screens/profile/ProfileScreen';
import { RoutePlanScreen } from '../screens/routes/RoutePlanScreen';
import { HospitalDirectoryScreen } from '../screens/hospitals/HospitalDirectoryScreen';
import { FirmDirectoryScreen } from '../screens/firms/FirmDirectoryScreen';
import { CommandsScreen } from '../screens/commands/CommandsScreen';
import { AuxScreen } from '../screens/auxiliary/AuxScreens';
import { TeamManagementScreen } from '../screens/team/TeamManagementScreen';

import { Doctor, UserProfile } from '../types';

export type ScreenName =
  | 'LOGIN'
  | 'DASHBOARD'
  | 'ATTENDANCE'
  | 'DOCTORS'
  | 'DOCTOR_DETAILS'
  | 'VISIT_EXECUTION'
  | 'VISIT_EXECUTION_LIST'
  | 'ORDERS'
  | 'SYNC'
  | 'SYNC_CENTER'
  | 'PROFILE'
  | 'ROUTES'
  | 'HOSPITALS'
  | 'FIRMS'
  | 'COMMANDS'
  | 'NOTIFICATIONS'
  | 'EXPENSES'
  | 'LEAVES'
  | 'FILES'
  | 'TOUR_PLAN'
  | 'HOLIDAYS'
  | 'BUSINESS_PLAN'
  | 'REPORTS'
  | 'MONTHLY_SUMMARY'
  | 'TEAM_MANAGEMENT';

interface StackEntry {
  screen: ScreenName;
  params?: any;
}

export const RootNavigator: React.FC = () => {
  const [isAuthenticated, setIsAuthenticated] = useState<boolean | null>(null);
  const [currentUser, setCurrentUser] = useState<UserProfile | null>(null);
  const [currentScreen, setCurrentScreen] = useState<ScreenName>('DASHBOARD');
  const [currentParams, setCurrentParams] = useState<any>(null);
  const [drawerVisible, setDrawerVisible] = useState(false);

  // Explicit LIFO Navigation History Stack to fix the Auto-Back bug permanently
  const historyRef = useRef<StackEntry[]>([]);
  const lastBackPressRef = useRef<number>(0);

  useEffect(() => {
    const initSession = async () => {
      const user = await AuthService.restoreSession();
      setIsAuthenticated(!!user);
      setCurrentUser(user);

      // Auto-flush any pending offline calls, attendance, or orders in background
      SyncService.processQueue().catch(() => {});

      // Recover active GPS background tracking & flush telemetry queue on startup
      TelemetryRecoveryManager.recoverTrackingAndFlush('STARTUP').catch(() => {});
      TelemetryRecoveryManager.startForegroundConnectivityMonitor();

      // If user is a field representative and has not punched in today, require Start Working
      if (user && user.role === 'MEDICAL_REP') {
        const att = await AttendanceService.getTodayAttendance();
        if (!att.isPunchedIn) {
          setCurrentScreen('ATTENDANCE');
        }
      }
    };

    initSession();

    // Check for auto-logout every 30 seconds
    const timer = setInterval(async () => {
      const check = await AuthService.checkAutoLogout();
      if (check.autoLoggedOut) {
        setIsAuthenticated(false);
        setCurrentUser(null);
        historyRef.current = [];
        if (Platform.OS === 'android') {
          ToastAndroid.show(check.reason || 'Shift Concluded. Automatically logged out.', ToastAndroid.LONG);
        }
      }
    }, 30000);

    // AppState listener: Check session immediately whenever app becomes active
    const appStateSub = AppState.addEventListener('change', async (nextState: AppStateStatus) => {
      if (nextState === 'active') {
        // Auto-flush pending queue whenever app resumes
        SyncService.processQueue().catch(() => {});
        TelemetryRecoveryManager.recoverTrackingAndFlush('FOREGROUND_RESUME').catch(() => {});

        const check = await AuthService.checkAutoLogout();
        if (check.autoLoggedOut) {
          setIsAuthenticated(false);
          setCurrentUser(null);
          historyRef.current = [];
          if (Platform.OS === 'android') {
            ToastAndroid.show('Daily duty shift concluded. Please login again.', ToastAndroid.LONG);
          }
        }
      }
    });

    return () => {
      clearInterval(timer);
      appStateSub.remove();
      TelemetryRecoveryManager.stopForegroundConnectivityMonitor();
    };
  }, []);

  // Hardware Back Button Handler
  useEffect(() => {
    const onHardwareBack = () => {
      if (drawerVisible) {
        setDrawerVisible(false);
        return true;
      }

      if (!isAuthenticated) return false;

      // If MR has not started working, keep them on ATTENDANCE
      if (currentUser?.role === 'MEDICAL_REP' && currentScreen === 'ATTENDANCE') {
        AttendanceService.getTodayAttendance().then(att => {
          if (!att.isPunchedIn) {
            Alert.alert(
              'Start Working Required ⚠️',
              'Please capture your selfie and select your designated working route to start field duty.'
            );
          }
        });
        return true;
      }

      // If we have screen history to pop
      if (historyRef.current.length > 0) {
        pop();
        return true;
      }

      // If we are on DASHBOARD with empty history, double-tap to exit
      if (currentScreen === 'DASHBOARD') {
        const now = Date.now();
        if (now - lastBackPressRef.current < 2000) {
          BackHandler.exitApp();
          return false;
        }
        lastBackPressRef.current = now;
        if (Platform.OS === 'android') {
          ToastAndroid.show('Press back again to exit RepPulse', ToastAndroid.SHORT);
        }
        return true;
      }

      // Fallback: Return to Dashboard
      replace('DASHBOARD');
      return true;
    };

    const handler = BackHandler.addEventListener('hardwareBackPress', onHardwareBack);
    return () => handler.remove();
  }, [currentScreen, isAuthenticated, drawerVisible]);

  const push = (screen: ScreenName, params?: any) => {
    if (screen === currentScreen && JSON.stringify(params) === JSON.stringify(currentParams)) {
      return;
    }
    historyRef.current.push({ screen: currentScreen, params: currentParams });
    setCurrentScreen(screen);
    setCurrentParams(params || null);
  };

  const pop = () => {
    if (historyRef.current.length > 0) {
      const prev = historyRef.current.pop();
      if (prev) {
        setCurrentScreen(prev.screen);
        setCurrentParams(prev.params || null);
      }
    } else {
      setCurrentScreen('DASHBOARD');
      setCurrentParams(null);
    }
  };

  const replace = (screen: ScreenName, params?: any) => {
    historyRef.current = [];
    setCurrentScreen(screen);
    setCurrentParams(params || null);
  };

  const handleNavigate = async (screen: string, params?: any) => {
    // If MR has not started working, protect field screens
    if (
      currentUser?.role === 'MEDICAL_REP' &&
      screen !== 'ATTENDANCE' &&
      screen !== 'LOGIN' &&
      screen !== 'PROFILE'
    ) {
      const att = await AttendanceService.getTodayAttendance();
      if (!att.isPunchedIn) {
        Alert.alert(
          'Start Working Required ⚠️',
          'You must mark attendance and select your working route before accessing field tools.',
          [{ text: 'Start Working Now', onPress: () => replace('ATTENDANCE') }]
        );
        replace('ATTENDANCE');
        return;
      }
    }

    if (screen === 'DASHBOARD') {
      replace('DASHBOARD');
      return;
    }
    push(screen as ScreenName, params);
  };

  if (isAuthenticated === null) {
    return (
      <View style={styles.loadingContainer}>
        <Image
          source={require('../../assets/icon.png')}
          style={{ width: 84, height: 84, borderRadius: 22, marginBottom: 18 }}
          resizeMode="contain"
        />
        <ActivityIndicator size="large" color={colors.primary} />
        <Text style={styles.loadingText}>Initializing RepPulse Enterprise SFA...</Text>
      </View>
    );
  }

  if (!isAuthenticated) {
    return (
      <LoginScreen
        onLoginSuccess={async () => {
          setIsAuthenticated(true);
          const user = AuthService.getCurrentUser();
          setCurrentUser(user);

          if (user && user.role === 'MEDICAL_REP') {
            const att = await AttendanceService.getTodayAttendance();
            if (!att.isPunchedIn) {
              replace('ATTENDANCE');
              return;
            }
          }
          replace('DASHBOARD');
        }}
        onForgotPassword={() => alert('Password reset link sent to your registered regional manager.')}
      />
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <NetworkBanner />

      {/* Slide-in Drawer Menu matching Screenshot 2 */}
      <DrawerMenu
        visible={drawerVisible}
        user={currentUser}
        activeScreen={currentScreen}
        onClose={() => setDrawerVisible(false)}
        onNavigate={handleNavigate}
        onLogout={() => {
          AuthService.logout().then(() => {
            setIsAuthenticated(false);
            setCurrentUser(null);
          });
        }}
      />

      {/* Screen Viewport */}
      <View style={styles.screenContainer}>
        {currentScreen === 'DASHBOARD' && (
          <DashboardScreen
            onNavigate={handleNavigate}
            onOpenDrawer={() => setDrawerVisible(true)}
          />
        )}

        {currentScreen === 'ATTENDANCE' && (
          <AttendanceScreen
            onBack={() => {
              if (historyRef.current.length > 0) {
                pop();
              } else {
                replace('DASHBOARD');
              }
            }}
            isMandatoryStart={currentUser?.role === 'MEDICAL_REP'}
          />
        )}

        {currentScreen === 'DOCTORS' && (
          <DoctorListScreen
            mode="MASTER"
            onBack={pop}
            onOpenDrawer={() => setDrawerVisible(true)}
            onNavigateToFirms={() => push('FIRMS')}
            onSelectDoctor={docId => push('DOCTOR_DETAILS', { doctorId: docId })}
          />
        )}

        {currentScreen === 'DOCTOR_DETAILS' && currentParams?.doctorId && (
          <DoctorDetailsScreen
            doctorId={currentParams.doctorId}
            onBack={pop}
            onStartVisit={(doc, ok, dist, chamber) =>
              push('VISIT_EXECUTION', {
                doctor: doc,
                isGeofenceOk: ok,
                distanceMeters: dist,
                matchedChamber: chamber,
              })
            }
          />
        )}

        {currentScreen === 'VISIT_EXECUTION' && currentParams && (
          <VisitExecutionScreen
            doctor={currentParams.doctor}
            chemist={currentParams.chemist}
            customerType={currentParams.customerType}
            isGeofenceVerified={currentParams.isGeofenceOk ?? true}
            distanceMeters={currentParams.distanceMeters ?? 0}
            matchedChamber={currentParams.matchedChamber}
            onBack={pop}
            onVisitComplete={() => replace('DASHBOARD')}
          />
        )}

        {currentScreen === 'VISIT_EXECUTION_LIST' && (
          <VisitListScreen
            onBack={pop}
            onOpenDrawer={() => setDrawerVisible(true)}
            onSelectDoctor={docId => push('DOCTOR_DETAILS', { doctorId: docId })}
            onStartChemistVisit={chem => push('VISIT_EXECUTION', {
              chemist: chem,
              customerType: 'CHEMIST',
              isGeofenceOk: true,
              distanceMeters: 0,
            })}
          />
        )}

        {currentScreen === 'ORDERS' && (
          <POBBookingScreen
            onBack={pop}
            onOrderSuccess={() => replace('DASHBOARD')}
          />
        )}

        {currentScreen === 'ROUTES' && (
          <RoutePlanScreen onBack={pop} />
        )}

        {currentScreen === 'HOSPITALS' && (
          <HospitalDirectoryScreen onBack={pop} />
        )}

        {currentScreen === 'FIRMS' && (
          <FirmDirectoryScreen onBack={pop} />
        )}

        {currentScreen === 'COMMANDS' && (
          <CommandsScreen onBack={pop} />
        )}

        {(currentScreen === 'SYNC' || currentScreen === 'SYNC_CENTER') && (
          <SyncCenterScreen onBack={pop} />
        )}

        {currentScreen === 'PROFILE' && (
          <ProfileScreen
            onBack={pop}
            onLogout={() => {
              AuthService.logout().then(() => {
                setIsAuthenticated(false);
                setCurrentUser(null);
              });
            }}
          />
        )}

        {currentScreen === 'EXPENSES' && (
          <AuxScreen
            title="Daily Expenses & TA/DA"
            subtitle="Barak Division Allowance Claims"
            onBack={pop}
            type="EXPENSES"
          />
        )}

        {currentScreen === 'LEAVES' && (
          <AuxScreen
            title="Leave Management"
            subtitle="Casual & Sick Leave Balance"
            onBack={pop}
            type="LEAVES"
          />
        )}

        {currentScreen === 'TOUR_PLAN' && (
          <AuxScreen
            title="Tour Plan Calendar"
            subtitle="Barak Valley Monthly Programme"
            onBack={pop}
            type="TOUR_PLAN"
            onNavigate={handleNavigate}
          />
        )}

        {currentScreen === 'HOLIDAYS' && (
          <AuxScreen
            title="Holiday List"
            subtitle="Assam Regional Calendar 2026"
            onBack={pop}
            type="HOLIDAYS"
          />
        )}

        {currentScreen === 'BUSINESS_PLAN' && (
          <AuxScreen
            title="Business Planning"
            subtitle="Barak Valley Monthly Targets"
            onBack={pop}
            type="BUSINESS_PLAN"
          />
        )}

        {currentScreen === 'REPORTS' && (
          <AuxScreen
            title="Reports & Analytics"
            subtitle="18+ Strategic MIS Reports"
            onBack={pop}
            type="REPORTS"
          />
        )}

        {currentScreen === 'MONTHLY_SUMMARY' && (
          <AuxScreen
            title="Monthly Summary"
            subtitle="Barak Division Field Performance"
            onBack={pop}
            type="MONTHLY_SUMMARY"
          />
        )}

        {currentScreen === 'FILES' && (
          <AuxScreen
            title="Product Literature"
            subtitle="Visual Aids & Clinical Brochures"
            onBack={pop}
            type="FILES"
          />
        )}

        {currentScreen === 'NOTIFICATIONS' && (
          <AuxScreen
            title="Field Notifications"
            subtitle="Regional HQ Announcements"
            onBack={pop}
            type="NOTIFICATIONS"
          />
        )}

        {currentScreen === 'TEAM_MANAGEMENT' && (
          <TeamManagementScreen onBack={pop} />
        )}
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#FFFFFF',
  },
  loadingContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#FFFFFF',
  },
  loadingText: {
    color: colors.textSecondary,
    fontSize: typography.fontSize.sm,
    marginTop: spacing.md,
  },
  screenContainer: {
    flex: 1,
  },
});
