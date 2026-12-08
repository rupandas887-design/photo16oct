/**
 * Bounded async timeout and retry helpers for network requests and Supabase SDK calls.
 * Prevents intermittent infinite loading spinners and transient write/upload failures
 * under multi-day usage or heavy concurrent traffic (50+ users).
 */

import {
  WRITE_UPLOAD_MAX_RETRIES,
  WRITE_UPLOAD_TIMEOUT_MS,
  computeRetryDelayMs,
  isTransientHttpStatus,
  isTransientOrRateLimitError,
  sleepMs,
} from './runtimeResilience';

export const INTERNAL_WRITE_GUARD_HEADER = 'X-ERP-Write-Guard';

let customFetchDispatcher: typeof fetch | null = null;

export function registerResilientFetchDispatcher(fn: typeof fetch | null): void {
  customFetchDispatcher = fn;
}

export class AsyncTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AsyncTimeoutError';
  }
}

export async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs: number = 20000
): Promise<Response> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AsyncTimeoutError('Connection lost. Please check your internet.');
  }

  const controller = new AbortController();
  let timedOut = false;
  let slowTimer: ReturnType<typeof setTimeout> | null = null;

  if (typeof window !== 'undefined') {
    slowTimer = setTimeout(() => {
      window.dispatchEvent(new CustomEvent('erp-network-slow', { detail: { message: 'Slow connection. Please wait...' } }));
    }, 2000);
  }

  const externalSignal = init.signal;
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
    controller.abort(new AsyncTimeoutError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
  }, timeoutMs);

  try {
    const activeFetch =
      customFetchDispatcher && (globalThis.fetch as any) !== customFetchDispatcher
        ? customFetchDispatcher
        : fetch;
    return await activeFetch(input, {
      ...init,
      signal: controller.signal,
    });
  } catch (err: any) {
    if (timedOut || /aborted|timeout/i.test(err?.message || '')) {
      throw new AsyncTimeoutError('Network request timed out or connection is unstable. Please check your internet and try again.');
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new AsyncTimeoutError('Connection lost. Please check your internet.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    if (slowTimer) clearTimeout(slowTimer);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('erp-network-recovered'));
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

export async function withTimeout<T>(
  promiseOrThenable: PromiseLike<T>,
  timeoutMs: number = 20000,
  label: string = 'Operation'
): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new AsyncTimeoutError('Connection lost. Please check your internet.');
  }

  let timer: ReturnType<typeof setTimeout> | null = null;
  let slowTimer: ReturnType<typeof setTimeout> | null = null;

  if (typeof window !== 'undefined') {
    slowTimer = setTimeout(() => {
      window.dispatchEvent(new CustomEvent('erp-network-slow', { detail: { message: 'Slow connection. Please wait...' } }));
    }, 2000);
  }

  try {
    const wrapped = Promise.resolve(promiseOrThenable);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new AsyncTimeoutError(`${label} timed out after ${Math.round(timeoutMs / 1000)}s. Please check your connection and try again.`));
      }, timeoutMs);
    });
    return await Promise.race([wrapped, timeoutPromise]);
  } catch (err: any) {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new AsyncTimeoutError('Connection lost. Please check your internet.');
    }
    throw err;
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
    if (slowTimer !== null) {
      clearTimeout(slowTimer);
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('erp-network-recovered'));
    }
  }
}

export interface WriteRetryOptions {
  timeoutMs?: number;
  maxRetries?: number;
  label?: string;
}

/**
 * Executes a database write or storage upload fetch with a 15-second per-attempt
 * timeout and up to 2 automatic retries on transient network or rate-limit errors.
 */
export async function fetchWriteWithRetry(
  input: RequestInfo | URL,
  initOrFactory: RequestInit | (() => Promise<RequestInit> | RequestInit) = {},
  options: WriteRetryOptions = {}
): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? WRITE_UPLOAD_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? WRITE_UPLOAD_MAX_RETRIES;

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const baseInit =
        typeof initOrFactory === 'function' ? await initOrFactory() : initOrFactory;

      if (baseInit.signal?.aborted) {
        throw (baseInit.signal as any).reason || new Error('Request aborted');
      }

      const headers = new Headers(baseInit.headers || undefined);
      headers.set(INTERNAL_WRITE_GUARD_HEADER, '1');

      const res = await fetchWithTimeout(
        input,
        {
          ...baseInit,
          headers,
        },
        timeoutMs
      );

      if (isTransientHttpStatus(res.status) && attempt < maxRetries) {
        const retryAfter = res.headers?.get?.('Retry-After') ?? null;
        // Drain response body quietly so underlying connection pool slot can be reused
        try {
          await res.arrayBuffer();
        } catch {
          // ignore drain error
        }
        await sleepMs(computeRetryDelayMs(attempt, retryAfter));
        continue;
      }

      return res;
    } catch (err: any) {
      lastError = err;
      const externallyAborted =
        typeof initOrFactory !== 'function' && Boolean(initOrFactory?.signal?.aborted);
      if (
        !externallyAborted &&
        attempt < maxRetries &&
        isTransientOrRateLimitError(err)
      ) {
        await sleepMs(computeRetryDelayMs(attempt));
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error('Network write failed after automatic retries');
}

/**
 * Wraps an async write or storage upload operation in a 15-second per-attempt timeout
 * with up to 2 automatic retries on transient network, timeout, or rate-limit errors.
 * Also handles SDK responses shaped like `{ data, error, status }`.
 */
export async function withWriteTimeoutAndRetry<T>(
  operationFactory: (attempt: number) => PromiseLike<T>,
  options: WriteRetryOptions = {}
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? WRITE_UPLOAD_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? WRITE_UPLOAD_MAX_RETRIES;
  const label = options.label || 'Write operation';

  let lastError: unknown;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const result = await withTimeout(operationFactory(attempt), timeoutMs, label);

      if (result && typeof result === 'object' && 'error' in (result as any)) {
        const sdkError = (result as any).error;
        const sdkStatus =
          typeof (result as any).status === 'number' ? (result as any).status : undefined;
        if (
          sdkError &&
          attempt < maxRetries &&
          isTransientOrRateLimitError(sdkError, sdkStatus)
        ) {
          await sleepMs(computeRetryDelayMs(attempt));
          continue;
        }
      }

      return result;
    } catch (err: any) {
      lastError = err;
      if (attempt < maxRetries && isTransientOrRateLimitError(err)) {
        await sleepMs(computeRetryDelayMs(attempt));
        continue;
      }
      throw err;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(`${label} failed after automatic retries`);
}
