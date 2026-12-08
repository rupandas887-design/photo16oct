import {
  getRawGlobalFetch,
  refreshSupabaseSessionOnce,
  supabaseClient,
} from '../supabaseClient';
import {
  INTERNAL_WRITE_GUARD_HEADER,
  registerResilientFetchDispatcher,
} from './asyncTimeout';
import {
  WRITE_UPLOAD_MAX_RETRIES,
  WRITE_UPLOAD_TIMEOUT_MS,
  computeRetryDelayMs,
  isTransientHttpStatus,
  isTransientOrRateLimitError,
  sleepMs,
} from './runtimeResilience';
import {
  classifyEndpointModuleAndAction,
  isSystemHealthTelemetryUrl,
  recordAuthRefreshFailure,
  recordSlowScreenOrQuery,
  recordStorageUploadFailure,
  recordSystemHealthEvent,
  SYSTEM_HEALTH_SLOW_THRESHOLD_MS,
} from './systemHealthLogger';
import {
  SHARED_LOOKUP_TABLES,
  invalidateSharedLookupCache,
} from './sharedLookupCache';

const MANAGER_SESSION_TOKEN_KEY = 'erp_manager_token';
const MANAGER_ROLES = new Set<string>([
  'Business Owner',
  'Operations Team',
  'Production Team',
  'Sales Team',
]);

const PUBLIC_NO_REFRESH_AUTH_PATHS = [
  '/api/auth/login',
  '/api/auth/login-lookup',
  '/api/auth/resolve-login-email',
  '/api/auth/logout',
];

const AUTH_BOOTSTRAP_PATHS = [
  ...PUBLIC_NO_REFRESH_AUTH_PATHS,
  '/api/auth/verify-session',
  '/api/auth/manager-session',
];

const API_WRITE_UPLOAD_PATHS = [
  '/api/upload-proof',
  '/api/db/insert',
  '/api/db/update',
  '/api/db/upsert',
  '/api/db/delete',
  '/api/equipment/add',
  '/api/notes/add',
  '/api/client-acceptance/upsert',
  '/api/client-approval/progress',
  '/api/production/validate-edited-files',
  '/api/auth/create-user',
  '/api/auth/delete-user',
  '/api/auth/update-user',
  '/api/sheets-backup',
];

function extractProxiedWriteTableName(apiPath: string, body: unknown): string | null {
  if (
    !apiPath.startsWith('/api/db/insert') &&
    !apiPath.startsWith('/api/db/update') &&
    !apiPath.startsWith('/api/db/upsert') &&
    !apiPath.startsWith('/api/db/delete')
  ) {
    return null;
  }
  if (typeof body !== 'string' || !body.trim().startsWith('{')) return null;
  try {
    const parsed = JSON.parse(body);
    const table = typeof parsed?.table === 'string' ? parsed.table.trim().toLowerCase() : '';
    return SHARED_LOOKUP_TABLES.has(table) ? table : null;
  } catch {
    return null;
  }
}

let inMemoryAccessToken: string | null = null;
let explicitLoginAccessToken: string | null = null;
let explicitLoginTokenSetAt = 0;
let inFlightErpSessionRefresh: Promise<ErpSessionRefreshResult> | null = null;
let lastSessionRecoveredEventAt = 0;
let latestRefreshedAccessToken: string | null = null;
let latestRefreshedManagerToken: string | null = null;

export interface ErpSessionRefreshResult {
  authenticated: boolean;
  accessToken: string | null;
  managerToken: string | null;
}

export function setInMemoryAccessToken(token: string | null, fromExplicitLogin = false): void {
  inMemoryAccessToken = token && token.trim() ? token.trim() : null;
  if (!inMemoryAccessToken) {
    explicitLoginAccessToken = null;
    explicitLoginTokenSetAt = 0;
    latestRefreshedAccessToken = null;
    latestRefreshedManagerToken = null;
  } else if (fromExplicitLogin) {
    explicitLoginAccessToken = inMemoryAccessToken;
    explicitLoginTokenSetAt = Date.now();
  }
}

export function getInMemoryAccessToken(): string | null {
  return inMemoryAccessToken;
}

function readStoredManagerToken(): string | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const token = window.localStorage.getItem(MANAGER_SESSION_TOKEN_KEY);
      return token && token.trim() ? token.trim() : null;
    }
  } catch {
    // ignore storage access issues
  }
  return null;
}

function writeStoredManagerToken(token: string | null): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (token && token.trim()) {
        window.localStorage.setItem(MANAGER_SESSION_TOKEN_KEY, token.trim());
      }
    }
  } catch {
    // ignore storage access issues
  }
}

function readStoredUserRole(): string {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const explicitRole = window.localStorage.getItem('erp_role');
      if (explicitRole && explicitRole.trim()) return explicitRole.trim();
      const rawUser = window.localStorage.getItem('erp_current_user');
      if (rawUser) {
        const parsed = JSON.parse(rawUser);
        if (parsed?.role) return String(parsed.role).trim();
      }
    }
  } catch {
    // ignore parse errors
  }
  return '';
}

function hasActiveLocalSessionContext(): boolean {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return Boolean(
        window.localStorage.getItem('erp_current_user') ||
          window.localStorage.getItem(MANAGER_SESSION_TOKEN_KEY) ||
          inMemoryAccessToken
      );
    }
  } catch {
    // ignore storage errors
  }
  return Boolean(inMemoryAccessToken);
}

async function rawFetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number = 10_000
): Promise<Response> {
  const rawFetch = getRawGlobalFetch();
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Auth refresh timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);
  try {
    return await rawFetch(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Deduplicated auth session refresh for both Supabase JWT and ERP manager session tokens.
 * Safely coalesces concurrent refresh triggers (e.g., returning to an idle tab or parallel 401s).
 * Only records an Auth Drop incident when an active session cannot be refreshed.
 */
export async function refreshErpAuthSession(
  force: boolean = false
): Promise<ErpSessionRefreshResult> {
  if (inFlightErpSessionRefresh) {
    return inFlightErpSessionRefresh;
  }

  inFlightErpSessionRefresh = (async (): Promise<ErpSessionRefreshResult> => {
    const refreshStartedAt = Date.now();
    try {
      const hadLocalSessionBeforeRefresh = hasActiveLocalSessionContext();
      const refreshedSupabaseSession = await refreshSupabaseSessionOnce(force);
      let accessToken = refreshedSupabaseSession?.access_token?.trim() || null;
      if (accessToken) {
        setInMemoryAccessToken(accessToken);
      } else if (!force && inMemoryAccessToken) {
        accessToken = inMemoryAccessToken;
      }

      let managerToken = readStoredManagerToken();
      const storedRole = readStoredUserRole();
      const shouldVerifyServerSession =
        typeof window !== 'undefined' &&
        (Boolean(accessToken) || Boolean(managerToken) || hadLocalSessionBeforeRefresh);

      let serverVerified = false;

      if (shouldVerifyServerSession && (accessToken || managerToken)) {
        try {
          const verifyHeaders: Record<string, string> = {
            'Content-Type': 'application/json',
          };
          if (accessToken) {
            verifyHeaders['Authorization'] = `Bearer ${accessToken}`;
          }
          if (managerToken) {
            verifyHeaders['X-ERP-Session'] = managerToken;
            verifyHeaders['X-ERP-Session-Token'] = managerToken;
          }

          const verifyRes = await rawFetchWithTimeout(
            '/api/auth/verify-session',
            {
              method: 'POST',
              headers: verifyHeaders,
              credentials: 'include',
            },
            10_000
          );

          if (verifyRes.ok) {
            const verifyData = await verifyRes.json().catch(() => null);
            if (verifyData?.valid) {
              serverVerified = true;
              if (typeof verifyData.token === 'string' && verifyData.token.trim()) {
                managerToken = verifyData.token.trim();
                writeStoredManagerToken(managerToken);
              }
            }
          }
        } catch {
          // Network hiccup during verify-session; fall back to refreshed Supabase token if available
        }

        // If verify-session failed due to a stale manager token, re-mint using refreshed Supabase JWT
        if (!serverVerified && accessToken && MANAGER_ROLES.has(storedRole)) {
          try {
            const mintRes = await rawFetchWithTimeout(
              '/api/auth/manager-session',
              {
                method: 'POST',
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${accessToken}`,
                },
                credentials: 'include',
                body: JSON.stringify({ accessToken }),
              },
              10_000
            );

            if (mintRes.ok) {
              const mintData = await mintRes.json().catch(() => null);
              if (mintData?.success && typeof mintData.token === 'string' && mintData.token.trim()) {
                managerToken = mintData.token.trim();
                writeStoredManagerToken(managerToken);
                serverVerified = true;
              }
            }
          } catch {
            // Ignore transient mint error
          }
        }
      }

      const authenticated = Boolean(serverVerified || accessToken);
      if (hadLocalSessionBeforeRefresh && !authenticated) {
        try {
          recordAuthRefreshFailure(
            'Refresh Active Workspace Session',
            'Automatic session refresh failed after idle period or 401 response',
            Date.now() - refreshStartedAt,
            401
          );
        } catch {
          // silent guard
        }
      }
      latestRefreshedAccessToken = authenticated ? accessToken : null;
      latestRefreshedManagerToken = authenticated ? managerToken : null;
      return {
        authenticated,
        accessToken,
        managerToken: authenticated ? managerToken : null,
      };
    } finally {
      inFlightErpSessionRefresh = null;
    }
  })();

  return inFlightErpSessionRefresh;
}

/**
 * Returns authentication headers (`Authorization: Bearer <supabase-jwt>` and
 * `X-ERP-Session: <manager-session-token>`) and proactively refreshes near-expired
 * tokens so backend `/api/*` endpoints never fail after idle tab periods.
 */
export async function getErpAuthHeaders(
  extra: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };

  let accessToken: string | null = null;
  const hasRecentExplicitLoginToken =
    Boolean(explicitLoginAccessToken) && Date.now() - explicitLoginTokenSetAt < 25_000;

  try {
    const { data } = await supabaseClient.auth.getSession();
    const session = data?.session ?? null;
    if (hasRecentExplicitLoginToken && session?.access_token !== explicitLoginAccessToken) {
      // Prefer the newly issued login JWT while browser Supabase storage hydration settles
      accessToken = explicitLoginAccessToken;
    } else if (session?.access_token) {
      if (explicitLoginAccessToken && session.access_token === explicitLoginAccessToken) {
        explicitLoginAccessToken = null;
      }
      const expiresAtMs = (session.expires_at ?? 0) * 1000;
      if (expiresAtMs > 0 && expiresAtMs <= Date.now() + 90_000) {
        const refreshed = await refreshSupabaseSessionOnce(true);
        accessToken = refreshed?.access_token || session.access_token;
      } else {
        accessToken = session.access_token;
      }
      setInMemoryAccessToken(accessToken);
    } else if (inMemoryAccessToken) {
      accessToken = inMemoryAccessToken;
    }
  } catch {
    accessToken = explicitLoginAccessToken || inMemoryAccessToken;
  }

  const managerToken = readStoredManagerToken();
  if (managerToken) {
    headers['X-ERP-Session'] = managerToken;
    if (!headers['X-ERP-Session-Token']) {
      headers['X-ERP-Session-Token'] = managerToken;
    }
  }

  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }

  return headers;
}

function extractApiPathname(input: RequestInfo | URL): string | null {
  try {
    if (typeof input === 'string') {
      if (input.startsWith('/api/')) {
        return input.split('?')[0];
      }
      if (
        (input.startsWith('http://') || input.startsWith('https://')) &&
        typeof window !== 'undefined' &&
        window.location?.origin
      ) {
        const parsed = new URL(input);
        if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/')) {
          return parsed.pathname;
        }
      }
      return null;
    }
    if (typeof URL !== 'undefined' && input instanceof URL) {
      if (
        typeof window !== 'undefined' &&
        window.location?.origin &&
        input.origin === window.location.origin &&
        input.pathname.startsWith('/api/')
      ) {
        return input.pathname;
      }
      return null;
    }
    if (typeof Request !== 'undefined' && input instanceof Request) {
      return extractApiPathname(input.url);
    }
  } catch {
    return null;
  }
  return null;
}

function notifySessionRecoveredOnce(): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return;
  const now = Date.now();
  if (now - lastSessionRecoveredEventAt < 3_000) return;
  lastSessionRecoveredEventAt = now;
  try {
    window.dispatchEvent(new CustomEvent('erp-session-recovered'));
  } catch {
    // ignore dispatch error
  }
}

/**
 * Installs an idempotent global fetch interceptor on `window` / `targetGlobal`:
 * 1. Automatically intercepts 401 responses on `/api/*` endpoints (including idle tab
 *    `/api/auth/verify-session` checks), awaits `supabase.auth.refreshSession()` once,
 *    replays the original request with fresh tokens, and only logs an Auth Drop if refresh fails.
 * 2. Enforces a 15-second per-attempt timeout and 2 automatic retries on transient
 *    network or rate-limit errors for any `/api/*` write/upload call not already wrapped
 *    by `fetchWriteWithRetry`.
 */
export function installErpGlobalFetchInterceptor(
  targetGlobal: typeof globalThis = globalThis
): void {
  if (!targetGlobal || typeof targetGlobal.fetch !== 'function') return;
  if ((targetGlobal.fetch as any).__erpInterceptorInstalled) return;

  const underlyingFetch = targetGlobal.fetch.bind(targetGlobal);

  const interceptedFetch: typeof fetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const apiPath = extractApiPathname(input);
    if (!apiPath || isSystemHealthTelemetryUrl(apiPath)) {
      return underlyingFetch(input, init);
    }

    const incomingHeaders = new Headers(
      init?.headers ||
        (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
    );
    const managedByWriteHelper = incomingHeaders.has(INTERNAL_WRITE_GUARD_HEADER);
    if (managedByWriteHelper) {
      incomingHeaders.delete(INTERNAL_WRITE_GUARD_HEADER);
    }

    const method = (
      init?.method ||
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET') ||
      'GET'
    ).toUpperCase();

    const isPublicNoRefreshAuth = PUBLIC_NO_REFRESH_AUTH_PATHS.some(
      (p) => apiPath === p || apiPath.startsWith(`${p}/`)
    );
    const isAuthBootstrap = AUTH_BOOTSTRAP_PATHS.some(
      (p) => apiPath === p || apiPath.startsWith(`${p}/`)
    );
    const isWriteOrUpload =
      !isAuthBootstrap &&
      (method === 'PUT' ||
        method === 'PATCH' ||
        method === 'DELETE' ||
        (method === 'POST' && API_WRITE_UPLOAD_PATHS.some((p) => apiPath === p || apiPath.startsWith(`${p}/`))));

    const body = init?.body;
    const proxiedLookupWriteTable = extractProxiedWriteTableName(apiPath, body);
    const isStreamBody = Boolean(
      body && typeof ReadableStream !== 'undefined' && body instanceof ReadableStream
    );
    const isUsedRequest =
      typeof Request !== 'undefined' && input instanceof Request && input.bodyUsed;
    const canReplayRequest = !isStreamBody && !isUsedRequest;

    const maxRetries =
      !managedByWriteHelper && isWriteOrUpload && canReplayRequest
        ? WRITE_UPLOAD_MAX_RETRIES
        : 0;
    const applyAttemptTimeout = !managedByWriteHelper && isWriteOrUpload;

    if (!isPublicNoRefreshAuth) {
      const currentMgr = latestRefreshedManagerToken || readStoredManagerToken();
      if (currentMgr && (incomingHeaders.has('X-ERP-Session') || apiPath === '/api/auth/verify-session')) {
        incomingHeaders.set('X-ERP-Session', currentMgr);
        incomingHeaders.set('X-ERP-Session-Token', currentMgr);
      }
      if (latestRefreshedAccessToken && (incomingHeaders.has('Authorization') || apiPath === '/api/auth/verify-session')) {
        incomingHeaders.set('Authorization', `Bearer ${latestRefreshedAccessToken}`);
      }
    }

    let workingHeaders = incomingHeaders;
    let didRefreshOn401 = false;
    let refreshAttemptSucceeded = false;
    let lastError: unknown;
    const apiCallStartedAt = Date.now();

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      let controller: AbortController | null = null;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      const externalSignal = init?.signal;
      const onExternalAbort = () => {
        controller?.abort((externalSignal as any)?.reason);
      };

      if (applyAttemptTimeout) {
        controller = new AbortController();
        if (externalSignal) {
          if (externalSignal.aborted) {
            controller.abort((externalSignal as any)?.reason);
          } else {
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
          }
        }
        timer = setTimeout(() => {
          timedOut = true;
          controller?.abort(
            new Error(`Request timed out after ${Math.round(WRITE_UPLOAD_TIMEOUT_MS / 1000)}s`)
          );
        }, WRITE_UPLOAD_TIMEOUT_MS);
      }

      try {
        const requestInit: RequestInit = {
          ...init,
          headers: workingHeaders,
          credentials: init?.credentials || 'include',
          ...(controller ? { signal: controller.signal } : {}),
        };

        const res = await underlyingFetch(input, requestInit);

        if (proxiedLookupWriteTable && res.ok) {
          invalidateSharedLookupCache(proxiedLookupWriteTable);
        }

        if (res.status === 401 && !isPublicNoRefreshAuth && !didRefreshOn401 && canReplayRequest) {
          didRefreshOn401 = true;
          const refreshed = await refreshErpAuthSession(true);
          if (refreshed.authenticated && (refreshed.accessToken || refreshed.managerToken)) {
            refreshAttemptSucceeded = true;
            const refreshedHeaders = new Headers(workingHeaders);
            if (refreshed.accessToken) {
              refreshedHeaders.set('Authorization', `Bearer ${refreshed.accessToken}`);
            }
            if (refreshed.managerToken) {
              refreshedHeaders.set('X-ERP-Session', refreshed.managerToken);
              refreshedHeaders.set('X-ERP-Session-Token', refreshed.managerToken);
            }
            workingHeaders = refreshedHeaders;
            try {
              await res.arrayBuffer();
            } catch {
              // ignore body drain error
            }
            notifySessionRecoveredOnce();
            attempt--;
            continue;
          }
        }

        if (
          !managedByWriteHelper &&
          isWriteOrUpload &&
          isTransientHttpStatus(res.status) &&
          attempt < maxRetries
        ) {
          const retryAfter = res.headers?.get?.('Retry-After') ?? null;
          try {
            await res.arrayBuffer();
          } catch {
            // ignore body drain error
          }
          await sleepMs(computeRetryDelayMs(attempt, retryAfter));
          continue;
        }

        try {
          const durationMs = Date.now() - apiCallStartedAt;
          const classified = classifyEndpointModuleAndAction(apiPath, method, body);
          const isLoginAttempt = apiPath === '/api/auth/login';
          const isLogoutAttempt = apiPath === '/api/auth/logout';
          if (!res.ok) {
            if (!((isLoginAttempt || isLogoutAttempt) && (res.status === 401 || res.status === 403))) {
              const statusDesc = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
              if (classified.isStorageUpload || apiPath.startsWith('/api/upload-proof')) {
                recordStorageUploadFailure(
                  classified.actionName,
                  `Upload API failed (${statusDesc})`,
                  durationMs,
                  res.status
                );
              } else if (res.status === 401) {
                // Only log if refresh succeeded yet the retried request STILL returned 401;
                // failed refreshes are already logged once inside refreshErpAuthSession.
                if (refreshAttemptSucceeded) {
                  recordAuthRefreshFailure(
                    classified.actionName,
                    `API request remained unauthorized after session refresh (${statusDesc})`,
                    durationMs,
                    401
                  );
                }
              } else {
                recordSystemHealthEvent({
                  severity: 'error',
                  module: classified.module,
                  actionName: classified.actionName,
                  durationMs,
                  errorMessage: `API call to ${apiPath} failed (${statusDesc})`,
                  statusCode: res.status,
                });
              }
            }
          } else if (durationMs > SYSTEM_HEALTH_SLOW_THRESHOLD_MS) {
            recordSlowScreenOrQuery(classified.module, classified.actionName, durationMs);
          }
        } catch {
          // silent guard
        }

        return res;
      } catch (err: any) {
        if (externalSignal?.aborted) {
          throw err;
        }
        const normalizedErr =
          timedOut || /aborted|timeout/i.test(String(err?.message || ''))
            ? Object.assign(
                new Error(
                  'Network request timed out after 15s or connection is unstable. Please check your internet and try again.'
                ),
                { name: 'AsyncTimeoutError' }
              )
            : err;

        lastError = normalizedErr;

        if (
          !managedByWriteHelper &&
          isWriteOrUpload &&
          attempt < maxRetries &&
          isTransientOrRateLimitError(normalizedErr)
        ) {
          await sleepMs(computeRetryDelayMs(attempt));
          continue;
        }

        try {
          const durationMs = Date.now() - apiCallStartedAt;
          const classified = classifyEndpointModuleAndAction(apiPath, method, body);
          const errMsg = normalizedErr?.message || `Network error calling ${apiPath}`;
          if (classified.isStorageUpload || apiPath.startsWith('/api/upload-proof')) {
            recordStorageUploadFailure(classified.actionName, errMsg, durationMs);
          } else {
            recordSystemHealthEvent({
              severity: 'error',
              module: classified.module,
              actionName: classified.actionName,
              durationMs,
              errorMessage: errMsg,
            });
          }
        } catch {
          // silent guard
        }

        throw normalizedErr;
      } finally {
        if (timer !== null) {
          clearTimeout(timer);
        }
        if (controller && externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('API write or upload failed after automatic retries');
  };

  (interceptedFetch as any).__erpInterceptorInstalled = true;
  (interceptedFetch as any).__erpRawFetch = underlyingFetch;

  // Always register with asyncTimeout helpers so fetchWithTimeout / fetchWriteWithRetry
  // get 401 session refresh even if the host iframe locks window.fetch as a read-only getter
  registerResilientFetchDispatcher(interceptedFetch);

  try {
    const ownDesc = Object.getOwnPropertyDescriptor(targetGlobal, 'fetch');
    if (!ownDesc || ownDesc.configurable) {
      Object.defineProperty(targetGlobal, 'fetch', {
        value: interceptedFetch,
        writable: true,
        configurable: true,
        enumerable: ownDesc ? ownDesc.enumerable : true,
      });
      return;
    }
    if (ownDesc.writable || typeof ownDesc.set === 'function') {
      targetGlobal.fetch = interceptedFetch;
      return;
    }
  } catch {
    // Host environment defines window.fetch as a non-configurable getter;
    // registerResilientFetchDispatcher fallback remains active without crashing.
  }
}

if (typeof window !== 'undefined') {
  installErpGlobalFetchInterceptor(window as unknown as typeof globalThis);
}
