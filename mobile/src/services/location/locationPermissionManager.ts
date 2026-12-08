import * as Location from 'expo-location';
import { Platform } from 'react-native';

const PermissionsAndroid: any = (require('react-native') as any).PermissionsAndroid;

export interface LocationPermissionSnapshot {
  foregroundGranted: boolean;
  backgroundGranted: boolean;
  notificationsGranted: boolean;
  locationServicesEnabled: boolean;
  canStartTracking: boolean;
  limitations: string[];
  checkedAt: string;
}

export class LocationPermissionManager {
  public static async isLocationServicesEnabled(): Promise<boolean> {
    try {
      const status = await (Location as any).getProviderStatusAsync?.();
      if (status && typeof status.locationServicesEnabled === 'boolean') {
        return status.locationServicesEnabled;
      }
      return true;
    } catch {
      return true;
    }
  }

  public static async checkNotificationPermission(): Promise<boolean> {
    if (Platform.OS !== 'android') return true;
    const apiLevel = typeof Platform.Version === 'number' ? Platform.Version : parseInt(String(Platform.Version), 10) || 0;
    if (apiLevel < 33) return true;
    try {
      return await PermissionsAndroid.check('android.permission.POST_NOTIFICATIONS' as any);
    } catch {
      return false;
    }
  }

  public static async requestNotificationPermission(): Promise<boolean> {
    if (Platform.OS !== 'android') return true;
    const apiLevel = typeof Platform.Version === 'number' ? Platform.Version : parseInt(String(Platform.Version), 10) || 0;
    if (apiLevel < 33) return true;
    try {
      const already = await this.checkNotificationPermission();
      if (already) return true;
      const result = await PermissionsAndroid.request('android.permission.POST_NOTIFICATIONS' as any, {
        title: 'RepPulse Field Duty Notification',
        message: 'Allow notifications so Android shows the active field tracking indicator during duty.',
        buttonPositive: 'Allow',
        buttonNegative: 'Later',
      });
      return result === PermissionsAndroid.RESULTS.GRANTED;
    } catch {
      return false;
    }
  }

  public static async checkPermissions(): Promise<LocationPermissionSnapshot> {
    const limitations: string[] = [];

    let foregroundGranted = false;
    try {
      const fg = await (Location as any).getForegroundPermissionsAsync?.();
      foregroundGranted = fg?.status === 'granted';
    } catch {
      foregroundGranted = false;
    }

    let backgroundGranted = false;
    try {
      const bg = await (Location as any).getBackgroundPermissionsAsync?.();
      backgroundGranted = bg?.status === 'granted';
    } catch {
      backgroundGranted = false;
    }

    const notificationsGranted = await this.checkNotificationPermission();
    const locationServicesEnabled = await this.isLocationServicesEnabled();

    if (!foregroundGranted) {
      limitations.push('Foreground location permission is missing.');
    }
    if (!backgroundGranted) {
      limitations.push('Background location ("Allow all the time") permission is missing.');
    }
    if (!locationServicesEnabled) {
      limitations.push('Device GPS / Location Services are turned off.');
    }
    if (!notificationsGranted) {
      limitations.push('Notification permission is off; the persistent duty indicator may be hidden on Android 13+.');
    }

    return {
      foregroundGranted,
      backgroundGranted,
      notificationsGranted,
      locationServicesEnabled,
      canStartTracking: foregroundGranted && backgroundGranted && locationServicesEnabled,
      limitations,
      checkedAt: new Date().toISOString(),
    };
  }

  public static async requestTrackingPermissions(options?: {
    requestNotifications?: boolean;
  }): Promise<LocationPermissionSnapshot> {
    const existing = await this.checkPermissions();

    if (!existing.foregroundGranted) {
      await Location.requestForegroundPermissionsAsync().catch(() => null);
    }

    const afterFg = await (Location as any).getForegroundPermissionsAsync?.().catch(() => null);
    if (afterFg?.status === 'granted' && !existing.backgroundGranted) {
      await Location.requestBackgroundPermissionsAsync().catch(() => null);
    }

    if (options?.requestNotifications !== false && !existing.notificationsGranted) {
      await this.requestNotificationPermission();
    }

    return await this.checkPermissions();
  }
}
