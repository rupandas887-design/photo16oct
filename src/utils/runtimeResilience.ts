/**
 * Runtime resilience utilities for multi-day uptime and 50+ concurrent users:
 * - 15-second write/upload timeout & 2-retry transient/rate-limit classification
 * - 15-minute localStorage state cache expiration (preserving auth & form drafts)
 * - Safe revocation of temporary blob: Object URLs
 * - Leak-free Supabase Realtime channel unsubscription and removal
 */

export const WRITE_UPLOAD_TIMEOUT_MS = 15_000;
export const WRITE_UPLOAD_MAX_RETRIES = 2;
export const LOCAL_CACHE_TTL_MS = 15 * 60 * 1000;

const CACHE_TIMESTAMPS_STORAGE_KEY = '__erp_cache_timestamps_v1__';

const EXACT_EXPIRABLE_CACHE_KEYS = new Set<string>([
  'erp_equipment',
  'erp_editor_assignments',
  'erp_quotations',
  'erp_staff_assignments',
  'erp_unlocked_records',
  'pending_payment_approvals',
  'approved_payment_history_ids',
  'rejected_payment_history_ids',
  'staff_event_statuses_v2',
  'staff_equipment_proofs_v2',
  'erp_deleted_notifications',
  'erp_deleted_package_ids',
  'erp_custom_roles_data',
  'erp_custom_deliverables_data',
  'erp_deleted_custom_role_ids',
  'erp_deleted_custom_deliverable_ids',
  'erp_custom_package_categories',
  'erp_custom_equipment_categories',
  'equipment_categories',
  'erp_equipment_category_renames',
]);

const PROTECTED_EXACT_KEYS = new Set<string>([
  CACHE_TIMESTAMPS_STORAGE_KEY,
  'erp_current_user',
  'erp_role',
  'erp_user_name',
  'erp_manager_token',
  'erp_admin_token',
  'erp_session_token',
  'erp_auth_token',
  'erp_sidebar_state',
  'theme',
  'darkMode',
]);

const PROTECTED_KEY_PREFIXES = [
  'sb-',
  'supabase.',
  'erp_quote_services_',
  'crm_last_step_',
  'follow_up_date_',
  'follow_up_notes_',
  'draft_',
  'form_',
];

const EXPIRABLE_KEY_PREFIXES = [
  'erp_local_',
  'erp_deleted_',
  'erp_cache_',
  'cache_',
];

export function isExpirableCacheKey(key: string): boolean {
  if (!key || typeof key !== 'string') return false;
  if (PROTECTED_EXACT_KEYS.has(key)) return false;
  for (const prefix of PROTECTED_KEY_PREFIXES) {
    if (key.startsWith(prefix)) return false;
  }
  if (EXACT_EXPIRABLE_CACHE_KEYS.has(key)) return true;
  for (const prefix of EXPIRABLE_KEY_PREFIXES) {
    if (key.startsWith(prefix)) return true;
  }
  return false;
}

export function isTransientHttpStatus(status?: number | null): boolean {
  if (typeof status !== 'number') return false;
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    (status >= 520 && status <= 524)
  );
}

export function isTransientOrRateLimitError(
  errOrErrorObj: unknown,
  responseStatus?: number | null
): boolean {
  if (isTransientHttpStatus(responseStatus)) {
    return true;
  }

  if (typeof errOrErrorObj === 'number') {
    return isTransientHttpStatus(errOrErrorObj);
  }

  if (!errOrErrorObj) return false;

  const err = errOrErrorObj as Record<string, any>;
  const status =
    typeof err.status === 'number'
      ? err.status
      : typeof err.statusCode === 'number'
        ? err.statusCode
        : undefined;

  if (typeof status === 'number') {
    if (isTransientHttpStatus(status)) return true;
    // Deterministic client/validation/auth/conflict statuses should not retry
    if (
      status === 400 ||
      status === 401 ||
      status === 403 ||
      status === 404 ||
      status === 409 ||
      status === 422
    ) {
      return false;
    }
  }

  const code = String(err.code || '').trim();
  if (code) {
    // PostgreSQL deterministic constraint violations must never retry
    if (
      code === '23505' ||
      code === '23503' ||
      code === '23502' ||
      code === '23514' ||
      code === '42501' ||
      code === '42P01' ||
      code === '42703' ||
      code === 'PGRST116'
    ) {
      return false;
    }
    // PostgreSQL / Node transient network & statement timeout / connection pool exhaustion codes
    if (
      code === '57014' ||
      code === '53300' ||
      code === '08000' ||
      code === '08003' ||
      code === '08006' ||
      code === '40001' ||
      code === '40P01' ||
      code === 'ECONNRESET' ||
      code === 'ETIMEDOUT' ||
      code === 'ECONNREFUSED' ||
      code === 'EAI_AGAIN' ||
      code === 'UND_ERR_CONNECT_TIMEOUT' ||
      code === 'UND_ERR_SOCKET'
    ) {
      return true;
    }
  }

  const name = String(err.name || '');
  if (name === 'AsyncTimeoutError' || name === 'TimeoutError' || name === 'AbortError') {
    return true;
  }

  const msg = String(err.message || err.details || err || '').toLowerCase();
  if (!msg) return false;

  return (
    msg.includes('timed out') ||
    msg.includes('timeout') ||
    msg.includes('rate limit') ||
    msg.includes('too many requests') ||
    msg.includes('429') ||
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('load failed') ||
    msg.includes('connection lost') ||
    msg.includes('connection is unstable') ||
    msg.includes('socket hang up') ||
    msg.includes('econnreset') ||
    msg.includes('bad gateway') ||
    msg.includes('service unavailable') ||
    msg.includes('gateway timeout') ||
    msg.includes('temporarily unavailable') ||
    msg.includes('fetch failed')
  );
}

export function computeRetryDelayMs(
  attempt: number,
  retryAfterHeader?: string | null
): number {
  if (retryAfterHeader) {
    const parsedSeconds = Number(retryAfterHeader);
    if (Number.isFinite(parsedSeconds) && parsedSeconds > 0) {
      return Math.min(4_000, Math.max(300, Math.round(parsedSeconds * 1000)));
    }
  }
  const baseMs = 500 * Math.pow(2, Math.max(0, attempt));
  const jitterMs = Math.floor(Math.random() * 250);
  return Math.min(3_500, baseMs + jitterMs);
}

export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function revokeObjectUrlSafely(url?: string | null): void {
  if (!url || typeof url !== 'string') return;
  if (!url.startsWith('blob:')) return;
  try {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(url);
    }
  } catch {
    // Ignore already-revoked or cross-context URL errors
  }
}

export function scheduleObjectUrlRevoke(
  url?: string | null,
  delayMs: number = 1500
): void {
  if (!url || typeof url !== 'string' || !url.startsWith('blob:')) return;
  setTimeout(() => {
    revokeObjectUrlSafely(url);
  }, Math.max(0, delayMs));
}

export async function cleanupRealtimeChannel(
  client: any,
  channel: any
): Promise<void> {
  if (!channel) return;
  try {
    if (typeof channel.unsubscribe === 'function') {
      await Promise.resolve(channel.unsubscribe()).catch(() => {});
    }
  } catch {
    // Ignore unsubscribe race errors on already-closed sockets
  }
  try {
    if (client && typeof client.removeChannel === 'function') {
      await Promise.resolve(client.removeChannel(channel)).catch(() => {});
    }
  } catch {
    // Ignore removeChannel race errors
  }
}

interface RawStorageBindings {
  getItem: (key: string) => string | null;
  setItem: (key: string, value: string) => void;
  removeItem: (key: string) => void;
  key: (index: number) => string | null;
  getLength: () => number;
}

const GUARD_SYMBOL = Symbol.for('__erpLocalCacheExpiryGuardInstalled__');
const RAW_BINDINGS_SYMBOL = Symbol.for('__erpLocalCacheRawBindings__');

function getRawStorageBindings(storage: Storage): RawStorageBindings {
  const existing = (storage as any)[RAW_BINDINGS_SYMBOL] as RawStorageBindings | undefined;
  if (existing) return existing;

  const proto =
    typeof Storage !== 'undefined' && storage instanceof Storage
      ? Storage.prototype
      : storage;

  const bindings: RawStorageBindings = {
    getItem: proto.getItem.bind(storage),
    setItem: proto.setItem.bind(storage),
    removeItem: proto.removeItem.bind(storage),
    key: proto.key.bind(storage),
    getLength: () => storage.length,
  };
  try {
    Object.defineProperty(storage, RAW_BINDINGS_SYMBOL, {
      value: bindings,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // Ignore non-extensible storage mocks
  }
  return bindings;
}

function readTimestampMap(raw: RawStorageBindings): Record<string, number> {
  try {
    const json = raw.getItem(CACHE_TIMESTAMPS_STORAGE_KEY);
    if (!json) return {};
    const parsed = JSON.parse(json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, number>;
    }
  } catch {
    // Reset corrupted metadata smoothly
  }
  return {};
}

function writeTimestampMap(
  raw: RawStorageBindings,
  map: Record<string, number>
): void {
  try {
    raw.setItem(CACHE_TIMESTAMPS_STORAGE_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors
  }
}

export function purgeExpiredLocalCaches(
  maxAgeMs: number = LOCAL_CACHE_TTL_MS,
  targetStorage?: Storage | null
): string[] {
  const storage =
    targetStorage ||
    (typeof window !== 'undefined' ? window.localStorage : (globalThis as any)?.localStorage);
  if (!storage) return [];

  const raw = getRawStorageBindings(storage);
  const now = Date.now();
  const timestamps = readTimestampMap(raw);
  let dirty = false;
  const expiredKeys: string[] = [];

  const allKeys: string[] = [];
  try {
    const len = raw.getLength();
    for (let i = 0; i < len; i++) {
      const k = raw.key(i);
      if (k) allKeys.push(k);
    }
  } catch {
    return [];
  }

  const presentKeySet = new Set(allKeys);

  for (const key of allKeys) {
    if (!isExpirableCacheKey(key)) continue;
    const recordedAt = timestamps[key];
    if (typeof recordedAt !== 'number' || !Number.isFinite(recordedAt)) {
      timestamps[key] = now;
      dirty = true;
      continue;
    }
    if (now - recordedAt > maxAgeMs) {
      try {
        raw.removeItem(key);
      } catch {
        // Ignore remove errors
      }
      delete timestamps[key];
      dirty = true;
      expiredKeys.push(key);
    }
  }

  for (const trackedKey of Object.keys(timestamps)) {
    if (!presentKeySet.has(trackedKey) || !isExpirableCacheKey(trackedKey)) {
      delete timestamps[trackedKey];
      dirty = true;
    }
  }

  if (dirty) {
    writeTimestampMap(raw, timestamps);
  }

  if (expiredKeys.length > 0 && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(
        new CustomEvent('erp-local-cache-expired', { detail: { keys: expiredKeys } })
      );
    } catch {
      // Ignore event dispatch errors in headless tests
    }
  }

  return expiredKeys;
}

export function installLocalCacheExpiryGuard(
  ttlMs: number = LOCAL_CACHE_TTL_MS,
  targetStorage?: Storage | null
): void {
  const storage =
    targetStorage ||
    (typeof window !== 'undefined' ? window.localStorage : (globalThis as any)?.localStorage);
  if (!storage) return;

  if ((storage as any)[GUARD_SYMBOL]) {
    purgeExpiredLocalCaches(ttlMs, storage);
    return;
  }

  const raw = getRawStorageBindings(storage);
  let memoryTimestamps: Record<string, number> = readTimestampMap(raw);

  const patchTarget: any =
    typeof Storage !== 'undefined' && storage instanceof Storage
      ? Storage.prototype
      : storage;

  const origGetItem = patchTarget.getItem;
  const origSetItem = patchTarget.setItem;
  const origRemoveItem = patchTarget.removeItem;

  const safeAssignMethod = (target: any, methodName: string, fn: Function): boolean => {
    try {
      const desc = Object.getOwnPropertyDescriptor(target, methodName);
      if (!desc || desc.configurable) {
        Object.defineProperty(target, methodName, {
          value: fn,
          writable: true,
          configurable: true,
          enumerable: desc ? desc.enumerable : false,
        });
        return true;
      }
      if (desc.writable || typeof desc.set === 'function') {
        target[methodName] = fn;
        return true;
      }
    } catch {
      // Ignore read-only host prototype descriptors
    }
    return false;
  };

  const patchedGetItem = function patchedGetItem(this: Storage, key: string): string | null {
    if (this !== storage || !isExpirableCacheKey(key)) {
      return origGetItem.call(this, key);
    }

    const val = raw.getItem(key);
    if (val === null) {
      if (key in memoryTimestamps) {
        delete memoryTimestamps[key];
        writeTimestampMap(raw, memoryTimestamps);
      }
      return null;
    }

    const now = Date.now();
    let recordedAt = memoryTimestamps[key];
    if (typeof recordedAt !== 'number' || !Number.isFinite(recordedAt)) {
      memoryTimestamps = readTimestampMap(raw);
      recordedAt = memoryTimestamps[key];
    }

    if (typeof recordedAt !== 'number' || !Number.isFinite(recordedAt)) {
      memoryTimestamps[key] = now;
      writeTimestampMap(raw, memoryTimestamps);
      return val;
    }

    if (now - recordedAt > ttlMs) {
      // Re-read persisted map once in case another tab refreshed this cache key recently
      const latestMap = readTimestampMap(raw);
      const freshTs = latestMap[key];
      if (typeof freshTs === 'number' && now - freshTs <= ttlMs) {
        memoryTimestamps = latestMap;
        return val;
      }

      raw.removeItem(key);
      delete latestMap[key];
      memoryTimestamps = latestMap;
      writeTimestampMap(raw, memoryTimestamps);
      return null;
    }

    return val;
  };

  const patchedSetItem = function patchedSetItem(this: Storage, key: string, value: string): void {
    origSetItem.call(this, key, value);
    if (this === storage && isExpirableCacheKey(key)) {
      const latestMap = readTimestampMap(raw);
      latestMap[key] = Date.now();
      memoryTimestamps = latestMap;
      writeTimestampMap(raw, memoryTimestamps);
    }
  };

  const patchedRemoveItem = function patchedRemoveItem(this: Storage, key: string): void {
    origRemoveItem.call(this, key);
    if (this === storage && isExpirableCacheKey(key)) {
      const latestMap = readTimestampMap(raw);
      if (key in latestMap) {
        delete latestMap[key];
        memoryTimestamps = latestMap;
        writeTimestampMap(raw, memoryTimestamps);
      }
    }
  };

  safeAssignMethod(patchTarget, 'getItem', patchedGetItem);
  safeAssignMethod(patchTarget, 'setItem', patchedSetItem);
  safeAssignMethod(patchTarget, 'removeItem', patchedRemoveItem);

  try {
    Object.defineProperty(storage, GUARD_SYMBOL, {
      value: true,
      configurable: true,
      enumerable: false,
    });
  } catch {
    // Ignore non-extensible storage mocks
  }

  purgeExpiredLocalCaches(ttlMs, storage);
}
