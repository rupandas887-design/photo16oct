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
  const controller = new AbortController();
  let timedOut = false;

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
    if (timedOut) {
      throw new AsyncTimeoutError(`Network request timed out after ${Math.round(timeoutMs / 1000)}s. Please check your connection and try again.`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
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
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const wrapped = Promise.resolve(promiseOrThenable);
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new AsyncTimeoutError(`${label} timed out after ${Math.round(timeoutMs / 1000)}s. Please try again.`));
      }, timeoutMs);
    });
    return await Promise.race([wrapped, timeoutPromise]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}
