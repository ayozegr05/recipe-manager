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

export interface FetchHealthOptions {
  /** Per-call timeout; defaults to 10 s. */
  timeoutMs?: number;
  /** Optional caller-owned signal (e.g. screen unmount) — forwarded to the fetch. */
  signal?: AbortSignal;
}

export async function fetchHealth(options: FetchHealthOptions = {}): Promise<HealthResponse> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal } = options;

  // RN/Hermes has AbortController but no AbortSignal.timeout/any — compose
  // timeout + caller signal manually.
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (signal?.aborted) {
    // Already-aborted signals never fire 'abort' — short-circuit now or
    // the request would only die by timeout.
    controller.abort();
  } else {
    signal?.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetch(`${apiBaseUrl()}/health`, { signal: controller.signal });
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
