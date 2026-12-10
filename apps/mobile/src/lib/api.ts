import { healthResponseSchema, type HealthResponse } from '@recipe-manager/shared';

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Base URL of the API, e.g. http://192.168.1.20:3000/api/v1
 * Loaded from apps/mobile/.env (EXPO_PUBLIC_* is inlined at bundle time
 * by Expo — no dotenv plugin required). Only non-secret values allowed.
 *
 * Resolved lazily and validated on every call: an unset or malformed
 * value fails loudly instead of silently falling back to `localhost`,
 * which on a physical device means "the phone itself" and produces
 * confusing timeouts.
 */
function apiBaseUrl(): string {
  const raw = process.env.EXPO_PUBLIC_API_BASE_URL;
  if (!raw) {
    throw new Error(
      'EXPO_PUBLIC_API_BASE_URL is not set. Copy apps/mobile/.env.example ' +
        'to apps/mobile/.env and point it at your PC LAN IP.',
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`EXPO_PUBLIC_API_BASE_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`EXPO_PUBLIC_API_BASE_URL must use http(s), got: ${url.protocol}`);
  }
  return raw.replace(/\/+$/, '');
}

/**
 * Rejected when the per-call timeout elapses. Deliberately NOT an
 * AbortError: callers distinguish request timeouts (a real failure →
 * error state) from lifecycle aborts (screen unmount → silent cancel).
 */
export class FetchTimeoutError extends Error {
  override name = 'FetchTimeoutError';
  constructor(timeoutMs: number) {
    super(`Request timed out after ${timeoutMs} ms`);
  }
}

/** DOMException parity for environments lacking it. */
function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

export interface FetchHealthOptions {
  /** Per-call timeout; defaults to 10 s. */
  timeoutMs?: number;
  /** Optional caller-owned signal (e.g. screen unmount) — forwarded to the fetch. */
  signal?: AbortSignal;
}

export async function fetchHealth(options: FetchHealthOptions = {}): Promise<HealthResponse> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options;

  // Already-aborted caller signals reject BEFORE invoking fetch — an
  // already-aborted signal never fires 'abort', and issuing the request
  // would waste a socket on a result nobody can consume.
  if (signal?.aborted) {
    throw abortError();
  }

  // RN/Hermes has AbortController but no AbortSignal.timeout/any — compose
  // timeout + caller signal manually.
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  signal?.addEventListener('abort', onExternalAbort, { once: true });

  // The timeout rejects with FetchTimeoutError, NOT by aborting the
  // controller alone — otherwise it surfaces as AbortError, which callers
  // cannot tell apart from a screen-unmount cancel.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(); // release the underlying socket
      reject(new FetchTimeoutError(timeoutMs));
    }, timeoutMs);
  });

  try {
    const res = await Promise.race([
      fetch(`${apiBaseUrl()}/health`, { signal: controller.signal }),
      timedOut,
    ]);
    if (!res.ok) {
      throw new Error(`API responded with status ${res.status}`);
    }
    // Contract check: the response must match the shared schema.
    return healthResponseSchema.parse(await res.json());
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExternalAbort);
  }
}
