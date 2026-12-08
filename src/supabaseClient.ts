import { createClient, type Session, type SupabaseClient } from '@supabase/supabase-js';
import {
  WRITE_UPLOAD_MAX_RETRIES,
  WRITE_UPLOAD_TIMEOUT_MS,
  computeRetryDelayMs,
  installLocalCacheExpiryGuard,
  isTransientHttpStatus,
  isTransientOrRateLimitError,
  sleepMs,
} from './utils/runtimeResilience';

import {
  classifyEndpointModuleAndAction,
  isSystemHealthTelemetryUrl,
  recordAuthRefreshFailure,
  recordSlowScreenOrQuery,
  recordStorageUploadFailure,
  recordSystemHealthEvent,
  SYSTEM_HEALTH_SLOW_THRESHOLD_MS,
} from './utils/systemHealthLogger';
import {
  executeDeduplicatedLookupFetch,
  extractSharedLookupTableFromRestUrl,
  invalidateSharedLookupCache,
} from './utils/sharedLookupCache';

const supabaseUrl = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_URL) || (typeof process !== 'undefined' && process.env?.VITE_SUPABASE_URL) || 'https://aqifyxsimhqayfjwzzwj.supabase.co';
const supabaseAnonKey = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_SUPABASE_ANON_KEY) || (typeof process !== 'undefined' && process.env?.VITE_SUPABASE_ANON_KEY) || 'sb_publishable_Qdmf44q1ASJboY1_AZoOVQ_YfYrWvcB';

export function getRawGlobalFetch(): typeof fetch {
  const current = globalThis.fetch as any;
  const underlying = current?.__erpRawFetch || current;
  return underlying.bind(globalThis);
}

if (typeof window !== 'undefined') {
  installLocalCacheExpiryGuard();
}

let supabaseClientInstance: SupabaseClient | null = null;
let inFlightSupabaseRefresh: Promise<Session | null> | null = null;

/**
 * Deduplicates concurrent Supabase session refresh requests across 50+ tab components
 * so parallel 401s or visibility wakeups never race on refresh-token rotation.
 * Only logs an Auth Drop incident when `supabase.auth.refreshSession()` itself fails.
 */
export async function refreshSupabaseSessionOnce(force: boolean = false): Promise<Session | null> {
  if (!supabaseClientInstance) return null;
  if (inFlightSupabaseRefresh) {
    return inFlightSupabaseRefresh;
  }

  inFlightSupabaseRefresh = (async () => {
    const refreshStart = Date.now();
    let hadRefreshableSession = false;
    try {
      const { data: currentData } = await supabaseClientInstance!.auth.getSession();
      const existingSession = currentData?.session ?? null;
      hadRefreshableSession = Boolean(existingSession?.refresh_token);

      if (!force && existingSession?.access_token) {
        const expiresAtMs = (existingSession.expires_at ?? 0) * 1000;
        if (expiresAtMs > Date.now() + 90_000) {
          return existingSession;
        }
      }

      if (!existingSession?.refresh_token && !force) {
        return existingSession;
      }

      const { data: refreshed, error } = await supabaseClientInstance!.auth.refreshSession();
      if (!error && refreshed?.session?.access_token) {
        return refreshed.session;
      }

      if (hadRefreshableSession && (error || !refreshed?.session?.access_token)) {
        try {
          recordAuthRefreshFailure(
            'Refresh Supabase Auth Token',
            error?.message || 'Supabase refreshSession failed to issue a new access token',
            Date.now() - refreshStart,
            (error as any)?.status ?? 401
          );
        } catch {
          // silent guard
        }
      }

      return !force &&
        existingSession &&
        (!existingSession.expires_at || existingSession.expires_at * 1000 > Date.now())
        ? existingSession
        : null;
    } catch (err: any) {
      if (hadRefreshableSession) {
        try {
          recordAuthRefreshFailure(
            'Refresh Supabase Auth Token',
            err?.message || 'Unexpected exception while refreshing Supabase session',
            Date.now() - refreshStart,
            401
          );
        } catch {
          // silent guard
        }
      }
      return null;
    } finally {
      inFlightSupabaseRefresh = null;
    }
  })();

  return inFlightSupabaseRefresh;
}

function createResilientSupabaseFetch(): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const rawFetch = getRawGlobalFetch();
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : (input as Request)?.url || '';
    const method = (
      init?.method ||
      (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET') ||
      'GET'
    ).toUpperCase();

    const skipHealthTelemetry = isSystemHealthTelemetryUrl(url);
    const isAuthEndpoint = url.includes('/auth/v1/');
    const isLogoutEndpoint = isAuthEndpoint && url.includes('/logout');
    const isPasswordSignInEndpoint =
      isAuthEndpoint && url.includes('/token') && url.includes('grant_type=password');
    const isAuthRefreshEndpoint =
      isAuthEndpoint && url.includes('/token') && url.includes('grant_type=refresh_token');
    const isRestWrite =
      url.includes('/rest/v1/') &&
      (method === 'POST' || method === 'PATCH' || method === 'PUT' || method === 'DELETE');
    const sharedLookupTable = !isAuthEndpoint ? extractSharedLookupTableFromRestUrl(url) : null;
    const isStorageRequest = url.includes('/storage/v1/');
    const isStorageWrite =
      url.includes('/storage/v1/object/') &&
      (method === 'POST' || method === 'PUT' || method === 'DELETE');
    const isWriteOrUpload = !isAuthEndpoint && (isRestWrite || isStorageWrite);

    if (isRestWrite && sharedLookupTable) {
      invalidateSharedLookupCache(sharedLookupTable);
    }

    const body = init?.body;
    const isStreamBody = Boolean(
      body && typeof ReadableStream !== 'undefined' && body instanceof ReadableStream
    );
    const isUsedRequest =
      typeof Request !== 'undefined' && input instanceof Request && input.bodyUsed;

    const maxRetries =
      isWriteOrUpload && !isStreamBody && !isUsedRequest ? WRITE_UPLOAD_MAX_RETRIES : 0;
    const timeoutMs = isWriteOrUpload ? WRITE_UPLOAD_TIMEOUT_MS : 20_000;

    let currentHeaders: HeadersInit | undefined = init?.headers;
    let didRefreshOn401 = false;
    let refreshAttemptSucceeded = false;
    let lastError: unknown;
    const requestStartedAt = Date.now();

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      let timedOut = false;
      const externalSignal = init?.signal;
      const onExternalAbort = () => {
        controller.abort((externalSignal as any)?.reason);
      };

      if (externalSignal) {
        if (externalSignal.aborted) {
          controller.abort((externalSignal as any)?.reason);
        } else {
          externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }

      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort(
          new Error(`Operation timed out after ${Math.round(timeoutMs / 1000)}s`)
        );
      }, timeoutMs);

      try {
        const canUseSharedLookupCache =
          method === 'GET' &&
          Boolean(sharedLookupTable) &&
          !skipHealthTelemetry &&
          !didRefreshOn401;

        const res = canUseSharedLookupCache
          ? await executeDeduplicatedLookupFetch(url, sharedLookupTable!, async () => {
              const sharedController = new AbortController();
              const sharedTimer = setTimeout(() => {
                sharedController.abort(
                  new Error(`Operation timed out after ${Math.round(timeoutMs / 1000)}s`)
                );
              }, timeoutMs);
              try {
                return await rawFetch(input, {
                  ...init,
                  headers: currentHeaders,
                  signal: sharedController.signal,
                });
              } finally {
                clearTimeout(sharedTimer);
              }
            })
          : await rawFetch(input, {
              ...init,
              headers: currentHeaders,
              signal: controller.signal,
            });

        if (isRestWrite && sharedLookupTable && res.ok) {
          invalidateSharedLookupCache(sharedLookupTable);
        }

        if (res.status === 401 && !isAuthEndpoint && !didRefreshOn401 && !isStreamBody && !isUsedRequest) {
          didRefreshOn401 = true;
          const refreshedSession = await refreshSupabaseSessionOnce(true);
          if (refreshedSession?.access_token) {
            refreshAttemptSucceeded = true;
            const mergedHeaders = new Headers(
              currentHeaders ||
                (typeof Request !== 'undefined' && input instanceof Request
                  ? input.headers
                  : undefined)
            );
            mergedHeaders.set('Authorization', `Bearer ${refreshedSession.access_token}`);
            currentHeaders = mergedHeaders;
            try {
              await res.arrayBuffer();
            } catch {
              // ignore body drain error
            }
            attempt--;
            continue;
          }
        }

        if (isWriteOrUpload && isTransientHttpStatus(res.status) && attempt < maxRetries) {
          const retryAfter = res.headers?.get?.('Retry-After') ?? null;
          try {
            await res.arrayBuffer();
          } catch {
            // ignore body drain error
          }
          await sleepMs(computeRetryDelayMs(attempt, retryAfter));
          continue;
        }

        if (!skipHealthTelemetry) {
          try {
            const durationMs = Date.now() - requestStartedAt;
            const classified = classifyEndpointModuleAndAction(url, method);
            if (!res.ok) {
              if (!isPasswordSignInEndpoint && !isLogoutEndpoint) {
                const statusLabel = `HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
                if (isStorageWrite || (isStorageRequest && method !== 'GET')) {
                  recordStorageUploadFailure(
                    classified.actionName,
                    `Storage request failed (${statusLabel})`,
                    durationMs,
                    res.status
                  );
                } else if (isAuthRefreshEndpoint) {
                  // Only log directly if refresh was NOT invoked through refreshSupabaseSessionOnce
                  // (which already logs refresh errors cleanly once).
                  if (!inFlightSupabaseRefresh) {
                    recordAuthRefreshFailure(
                      classified.actionName,
                      `Session refresh token rejected (${statusLabel})`,
                      durationMs,
                      res.status
                    );
                  }
                } else if (res.status === 401) {
                  // Only log if refresh itself failed and did not already log, or if the retried request still failed with 401
                  if (refreshAttemptSucceeded) {
                    recordAuthRefreshFailure(
                      classified.actionName,
                      `Request remained unauthorized after token refresh (${statusLabel})`,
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
                    errorMessage: `Database request failed (${statusLabel})`,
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
                  `Network request timed out after ${Math.round(timeoutMs / 1000)}s. Please check your connection and try again.`
                ),
                { name: 'AsyncTimeoutError' }
              )
            : err;

        lastError = normalizedErr;

        if (
          isWriteOrUpload &&
          attempt < maxRetries &&
          isTransientOrRateLimitError(normalizedErr)
        ) {
          await sleepMs(computeRetryDelayMs(attempt));
          continue;
        }

        if (!skipHealthTelemetry) {
          try {
            const durationMs = Date.now() - requestStartedAt;
            const classified = classifyEndpointModuleAndAction(url, method);
            const errMsg = normalizedErr?.message || 'Supabase network request failed';
            if (isStorageWrite || (isStorageRequest && method !== 'GET')) {
              recordStorageUploadFailure(classified.actionName, errMsg, durationMs);
            } else if (isAuthRefreshEndpoint) {
              if (!inFlightSupabaseRefresh) {
                recordAuthRefreshFailure(classified.actionName, errMsg, durationMs);
              }
            } else if (!isPasswordSignInEndpoint && !isLogoutEndpoint) {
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
        }

        throw normalizedErr;
      } finally {
        clearTimeout(timer);
        if (externalSignal) {
          externalSignal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error('Database or storage operation failed after automatic retries');
  };
}

export const supabaseClient = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
  },
  global: {
    fetch: createResilientSupabaseFetch(),
  },
});

supabaseClientInstance = supabaseClient;

// Diagnostic Metrics Store
export interface DiagnosticReport {
  connection: 'connected' | 'disconnected' | 'error' | 'checking';
  auth: 'ok' | 'fail' | 'untested';
  read: 'ok' | 'fail' | 'untested';
  insert: 'ok' | 'fail' | 'untested';
  update: 'ok' | 'fail' | 'untested';
  delete: 'ok' | 'fail' | 'untested';
  realtime: 'ok' | 'fail' | 'untested';
  rls: 'ok' | 'fail' | 'untested';
  lastChecked: string;
  errorMessage?: string;
}

export let currentDiagnosticReport: DiagnosticReport = {
  connection: 'checking',
  auth: 'untested',
  read: 'untested',
  insert: 'untested',
  update: 'untested',
  delete: 'untested',
  realtime: 'untested',
  rls: 'untested',
  lastChecked: new Date().toISOString()
};

export const updateDiagnosticMetric = (key: keyof Omit<DiagnosticReport, 'lastChecked' | 'errorMessage'>, status: any, error?: string) => {
  (currentDiagnosticReport as any)[key] = status;
  currentDiagnosticReport.lastChecked = new Date().toISOString();
  if (error) {
    currentDiagnosticReport.errorMessage = error;
  }
};
