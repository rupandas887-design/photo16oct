import type { SupabaseClient } from '@supabase/supabase-js';

export const SHARED_LOOKUP_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export const SHARED_LOOKUP_TABLES = new Set<string>([
  'packages',
  'custom_roles',
  'custom_deliverables',
  'operations_staff',
  'production_staff',
  'unlock_requests',
]);

interface CachedHttpPayload {
  status: number;
  statusText: string;
  headers: Array<[string, string]>;
  bodyText: string;
  cachedAt: number;
  table: string;
}

interface CachedRowsEntry<T = any> {
  rows: T[];
  cachedAt: number;
}

const httpLookupCache = new Map<string, CachedHttpPayload>();
const inFlightHttpLookups = new Map<string, Promise<CachedHttpPayload>>();

const tableRowsCache = new Map<string, CachedRowsEntry>();
const inFlightTableRows = new Map<string, Promise<any[]>>();

let cachedPackageCategoryColumnCheck: { checkedAt: number; error: any | null } | null = null;
let inFlightPackageCategoryColumnCheck: Promise<any | null> | null = null;

export function extractSharedLookupTableFromRestUrl(url: string): string | null {
  try {
    const match = String(url || '').match(/\/rest\/v1\/([a-zA-Z0-9_]+)(?:\?|$)/);
    if (!match?.[1]) return null;
    const table = match[1].toLowerCase();
    return SHARED_LOOKUP_TABLES.has(table) ? table : null;
  } catch {
    return null;
  }
}

function normalizeRestLookupCacheKey(url: string, table: string): string {
  try {
    const qIdx = url.indexOf('?');
    if (qIdx === -1) return `rest:${table}:`;
    const params = new URLSearchParams(url.slice(qIdx + 1));
    const sortedEntries = Array.from(params.entries()).sort((a, b) =>
      a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])
    );
    const canonicalQuery = sortedEntries.map(([k, v]) => `${k}=${v}`).join('&');
    return `rest:${table}:${canonicalQuery}`;
  } catch {
    return `rest:${table}:${url}`;
  }
}

function buildClonedResponse(payload: CachedHttpPayload): Response {
  return new Response(payload.bodyText, {
    status: payload.status,
    statusText: payload.statusText,
    headers: payload.headers,
  });
}

/**
 * Deduplicates concurrent GET requests and caches successful (2xx) lookup responses
 * for 5 minutes across `packages`, `custom_roles`, `custom_deliverables`,
 * `operations_staff`, `production_staff`, and `unlock_requests`.
 */
function hasActiveErpClientSession(): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false;
    return Boolean(
      window.localStorage.getItem('erp_current_user') ||
      window.localStorage.getItem('erp_manager_token')
    );
  } catch {
    return false;
  }
}

export async function executeDeduplicatedLookupFetch(
  url: string,
  table: string,
  fetcher: () => Promise<Response>,
  ttlMs: number = SHARED_LOOKUP_CACHE_TTL_MS
): Promise<Response> {
  const key = normalizeRestLookupCacheKey(url, table);
  const now = Date.now();

  const existing = httpLookupCache.get(key);
  if (existing && now - existing.cachedAt < ttlMs) {
    return buildClonedResponse(existing);
  }

  const activePromise = inFlightHttpLookups.get(key);
  if (activePromise) {
    const sharedPayload = await activePromise;
    return buildClonedResponse(sharedPayload);
  }

  const fetchPromise = (async (): Promise<CachedHttpPayload> => {
    const res = await fetcher();
    const bodyText = await res.text();
    const headerPairs: Array<[string, string]> = [];
    res.headers.forEach((value, name) => {
      headerPairs.push([name, value]);
    });

    const snapshot: CachedHttpPayload = {
      status: res.status,
      statusText: res.statusText,
      headers: headerPairs,
      bodyText,
      cachedAt: Date.now(),
      table,
    };

    const isEmptyJsonArray = bodyText.trim() === '[]';
    if (res.ok && (!isEmptyJsonArray || hasActiveErpClientSession())) {
      httpLookupCache.set(key, snapshot);
    }

    return snapshot;
  })();

  inFlightHttpLookups.set(key, fetchPromise);
  try {
    const payload = await fetchPromise;
    return buildClonedResponse(payload);
  } finally {
    inFlightHttpLookups.delete(key);
  }
}

/**
 * Invalidates cached entries for a specific lookup table (or all lookup tables when omitted)
 * whenever a mutation or Realtime event occurs.
 */
export function invalidateSharedLookupCache(table?: string): void {
  if (!table) {
    httpLookupCache.clear();
    inFlightHttpLookups.clear();
    tableRowsCache.clear();
    inFlightTableRows.clear();
    cachedPackageCategoryColumnCheck = null;
    return;
  }

  const clean = table.trim().toLowerCase();
  for (const [key, entry] of httpLookupCache.entries()) {
    if (entry.table === clean || key.startsWith(`rest:${clean}:`)) {
      httpLookupCache.delete(key);
    }
  }
  tableRowsCache.delete(clean);
  if (clean === 'packages') {
    cachedPackageCategoryColumnCheck = null;
  }
}

/**
 * Shared canonical `select('*')` loader with in-flight deduplication and 5-minute memory cache
 * so multiple components mounting together share a single database query even if they filter
 * differently in memory.
 */
export async function fetchSharedTableRows<T = any>(
  client: SupabaseClient,
  table: string,
  opts?: { forceRefresh?: boolean; ttlMs?: number }
): Promise<{ data: T[]; error: any | null }> {
  const cleanTable = table.trim().toLowerCase();
  const ttlMs = opts?.ttlMs ?? SHARED_LOOKUP_CACHE_TTL_MS;

  if (opts?.forceRefresh) {
    invalidateSharedLookupCache(cleanTable);
  } else {
    const cached = tableRowsCache.get(cleanTable);
    if (cached && Date.now() - cached.cachedAt < ttlMs) {
      return { data: cached.rows as T[], error: null };
    }
  }

  const existingFlight = inFlightTableRows.get(cleanTable);
  if (existingFlight) {
    try {
      const rows = await existingFlight;
      return { data: rows as T[], error: null };
    } catch (err) {
      return { data: [], error: err };
    }
  }

  const flight = (async (): Promise<any[]> => {
    let hasSession = hasActiveErpClientSession();
    try {
      const { getErpAuthHeaders, getInMemoryAccessToken } = await import('./authHeaders');
      if (getInMemoryAccessToken()) hasSession = true;
      if (hasSession && typeof fetch === 'function') {
        const headers = await getErpAuthHeaders({ 'Content-Type': 'application/json' });
        const proxyRes = await fetch('/api/db/select', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ table: cleanTable }),
        });
        if (proxyRes.ok) {
          const proxyJson = await proxyRes.json().catch(() => null);
          if (proxyJson?.success && Array.isArray(proxyJson.data)) {
            const proxyRows = proxyJson.data;
            if (proxyRows.length > 0 || hasSession) {
              tableRowsCache.set(cleanTable, {
                rows: proxyRows,
                cachedAt: Date.now(),
              });
            }
            return proxyRows;
          }
        }
      }
    } catch {
      // Fall back to Supabase client query below
    }

    const { data, error } = await client.from(cleanTable).select('*');
    if (error) {
      throw error;
    }
    const rows = Array.isArray(data) ? data : [];
    if (rows.length > 0 || hasSession) {
      tableRowsCache.set(cleanTable, {
        rows,
        cachedAt: Date.now(),
      });
    }
    return rows;
  })();

  inFlightTableRows.set(cleanTable, flight);
  try {
    const rows = await flight;
    return { data: rows as T[], error: null };
  } catch (err) {
    return { data: [], error: err };
  } finally {
    inFlightTableRows.delete(cleanTable);
  }
}

/**
 * Deduplicated 5-minute check for the `packages.category` column so Sales hooks
 * do not re-query `packages?select=category&limit=0` on every `packages` state update.
 */
export async function checkSharedPackagesCategoryColumn(
  client: SupabaseClient
): Promise<any | null> {
  const now = Date.now();
  if (
    cachedPackageCategoryColumnCheck &&
    now - cachedPackageCategoryColumnCheck.checkedAt < SHARED_LOOKUP_CACHE_TTL_MS
  ) {
    return cachedPackageCategoryColumnCheck.error;
  }

  if (inFlightPackageCategoryColumnCheck) {
    return inFlightPackageCategoryColumnCheck;
  }

  inFlightPackageCategoryColumnCheck = (async () => {
    try {
      const { error } = await client.from('packages').select('category').limit(0);
      cachedPackageCategoryColumnCheck = {
        checkedAt: Date.now(),
        error: error || null,
      };
      return error || null;
    } finally {
      inFlightPackageCategoryColumnCheck = null;
    }
  })();

  return inFlightPackageCategoryColumnCheck;
}
