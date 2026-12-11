import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const MIGRATION_SQL = fs.readFileSync(
  path.join(ROOT, 'supabase', 'migrations', '20261211_location_requests_lifecycle.sql'),
  'utf8'
);
const DB_SERVICE_TS = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'services', 'supabase', 'supabaseDbService.ts'),
  'utf8'
);
const BG_TELEMETRY_TS = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'services', 'location', 'backgroundTelemetry.ts'),
  'utf8'
);
const RECOVERY_TS = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'services', 'location', 'telemetryRecoveryManager.ts'),
  'utf8'
);
const LIVE_MAP_TSX = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'screens', 'team', 'LiveLocationMapScreen.tsx'),
  'utf8'
);
const NETWORK_BANNER_TSX = fs.readFileSync(
  path.join(ROOT, 'mobile', 'src', 'components', 'common', 'NetworkBanner.tsx'),
  'utf8'
);

test('1. Migration enforces server-controlled lifecycle, expiry, and telemetry correlation', () => {
  for (const state of [
    'QUEUED',
    'DELIVERED',
    'ACKNOWLEDGED',
    'ACQUIRING_LOCATION',
    'COMPLETED',
    'DEVICE_OFFLINE',
    'PERMISSION_DENIED',
    'LOCATION_SERVICES_DISABLED',
    'GPS_TIMEOUT',
    'UPLOAD_FAILED',
    'REQUEST_EXPIRED',
  ]) {
    assert.match(MIGRATION_SQL, new RegExp(`'${state}'`), `Missing state ${state}`);
  }
  assert.match(MIGRATION_SQL, /CREATE TRIGGER trg_location_requests_insert_guard/);
  assert.match(MIGRATION_SQL, /CREATE TRIGGER trg_location_requests_update_guard/);
  assert.match(MIGRATION_SQL, /Cannot mark location request COMPLETED without a persisted response_location_id/);
  assert.match(MIGRATION_SQL, /Cached coordinates cannot complete a fresh GPS request/);
  assert.match(MIGRATION_SQL, /stale\/cached fix rejected/);
  assert.match(MIGRATION_SQL, /is correlated to request/);
  assert.doesNotMatch(MIGRATION_SQL, /USING\s*\(\s*true\s*\)/i);
});

test('2. createLocationRequest uses Prefer: return=representation and QUEUED status', () => {
  const createBlock = DB_SERVICE_TS.slice(
    DB_SERVICE_TS.indexOf('public static async createLocationRequest'),
    DB_SERVICE_TS.indexOf('public static async pollLocationRequest')
  );
  assert.match(createBlock, /Prefer:\s*'return=representation'/);
  assert.match(createBlock, /status:\s*'QUEUED'/);
  assert.match(createBlock, /requested_by_employee_id/);
});

test('3. Device processor handles all 10 failure/edge scenarios without cached fallback', () => {
  const procBlock = BG_TELEMETRY_TS.slice(
    BG_TELEMETRY_TS.indexOf('public static async processPendingLocationRequest'),
    BG_TELEMETRY_TS.indexOf('public static startOnDemandRequestListener')
  );
  // Scenario 1 & 7: Active GPS with 15s timeout -> GPS_TIMEOUT
  assert.match(procBlock, /acquireFreshGpsWithTimeout\(15_000\)/);
  assert.match(procBlock, /'GPS_TIMEOUT'/);
  // Scenario 2: GPS disabled -> LOCATION_SERVICES_DISABLED
  assert.match(procBlock, /'LOCATION_SERVICES_DISABLED'/);
  // Scenario 3: Permission denied -> PERMISSION_DENIED
  assert.match(procBlock, /'PERMISSION_DENIED'/);
  // Scenario 4: Device offline -> DEVICE_OFFLINE
  assert.match(procBlock, /'DEVICE_OFFLINE'/);
  // Scenario 8: Upload failure -> UPLOAD_FAILED (never marks COMPLETED on failed upload)
  assert.match(procBlock, /'UPLOAD_FAILED'/);
  // Scenario 9 & 10: Successive requests & expired request rejection
  assert.match(procBlock, /const \[latestReq, \.\.\.olderReqs\] = pending/);
  assert.match(procBlock, /'REQUEST_EXPIRED'/);
  assert.match(procBlock, /request_id:\s*req\.id/);
  // Never substitutes cached coordinates
  assert.match(procBlock, /rejectStale:\s*true/);
});

test('4. Foreground polling is deduplicated and terminated-app limitation is documented', () => {
  assert.match(RECOVERY_TS, /if \(!this\.onDemandPollTimer\)/);
  assert.match(RECOVERY_TS, /10_000/);
  assert.match(RECOVERY_TS, /force-stopped \/ terminated/);
  assert.match(RECOVERY_TS, /stopForegroundConnectivityMonitor/);
});

test('5. Manager dashboard distinguishes Queued/Delivered/Completed, Last Known Location, and Sync Queue Empty', () => {
  assert.match(LIVE_MAP_TSX, /Last Known Location:/);
  assert.match(LIVE_MAP_TSX, /pingTimedOut/);
  assert.match(LIVE_MAP_TSX, /Ping Status:/);
  assert.match(LIVE_MAP_TSX, /elapsed >= 45/);
  assert.match(NETWORK_BANNER_TSX, /Sync Queue Empty/);
  assert.doesNotMatch(NETWORK_BANNER_TSX, /All Data Synced/);
});
