/**
 * Bounded async timeout helpers for network requests and Supabase SDK calls.
 * Prevents intermittent infinite loading spinners when a socket, proxy call,
 * or third-party SDK call stalls silently without settling.
 */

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
    return await fetch(input, {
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
