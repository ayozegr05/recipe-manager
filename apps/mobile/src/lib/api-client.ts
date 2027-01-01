/**
 * Credential-bearing HTTP client (Phase 3D design §4–§5).
 *
 *  - Status-first parsing: the body is read ONCE under the request deadline;
 *    2xx → success schema, non-2xx → status + strict error envelope.
 *  - `ApiError.code` is the envelope code ONLY when the COMPLETE envelope
 *    `{error:{code,message,details}}` parsed; anything shorter → `UNPARSEABLE_ERROR`,
 *    so a truncated fragment can never be mistaken for a definitive verdict.
 *  - HTTPS is mandatory outside dev builds. HTTP is accepted only for `__DEV__`
 *    with loopback / private-LAN hosts. No env flag can relax a release build.
 *  - Credentials travel over `expo/fetch` with `redirect: 'error'`: the native
 *    transport rejects ANY redirect before retransmitting body or headers.
 *  - One absolute deadline covers dispatch + headers + body. Timers and abort
 *    listeners are cleaned on every settlement path.
 *  - Error messages never contain response content.
 */

import { CLIENT_VERSION_HEADER, RECIPME_CLIENT_VERSION } from './api-client-version';

export const DEFAULT_DEADLINE_MS = 15_000;

export class ApiError extends Error {
  override name = 'ApiError';
  constructor(
    readonly status: number,
    readonly code: string,
    /** Parsed `Retry-After` seconds when the server sent one (429/503). */
    readonly retryAfterSec?: number,
    /** The COMPLETE envelope's `details` object — e.g. the current record a 409 carries. */
    readonly details?: Record<string, unknown>,
  ) {
    super(`HTTP ${status} ${code}`);
  }
}

/** Transport failure (offline, DNS, TLS, refused redirect…). Carries no response data. */
export class ApiNetworkError extends Error {
  override name = 'ApiNetworkError';
  constructor() {
    super('Network request failed');
  }
}

export class ApiTimeoutError extends Error {
  override name = 'ApiTimeoutError';
  constructor(readonly deadlineMs: number) {
    super(`Request exceeded its ${deadlineMs} ms deadline`);
  }
}

/** Raised for credential requests that violate the origin/scheme policy — never dispatched. */
export class ApiConfigError extends Error {
  override name = 'ApiConfigError';
}

export function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

const PRIVATE_LAN = [
  /^localhost$/i,
  /^127\.\d+\.\d+\.\d+$/,
  /^10\.\d+\.\d+\.\d+$/,
  /^192\.168\.\d+\.\d+$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,
];

export type CredentialBase =
  { ok: true; base: string; origin: string } | { ok: false; reason: string };

/** HTTPS everywhere; HTTP only for dev builds against loopback/private-LAN hosts. */
export function assertCredentialBase(
  raw: string | undefined,
  opts: { dev: boolean },
): CredentialBase {
  if (!raw) return { ok: false, reason: 'EXPO_PUBLIC_API_BASE_URL is not set' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: 'API base URL is not a valid URL' };
  }
  const base = raw.replace(/\/+$/, '');
  if (url.protocol === 'https:') return { ok: true, base, origin: url.origin };
  if (url.protocol === 'http:' && opts.dev && PRIVATE_LAN.some((re) => re.test(url.hostname))) {
    return { ok: true, base, origin: url.origin };
  }
  return {
    ok: false,
    reason:
      'Credential requests require HTTPS (HTTP is permitted only for dev builds on a private network)',
  };
}

export interface TransportInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  redirect: 'error';
  signal: AbortSignal;
}
export interface TransportResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}
export type Transport = (url: string, init: TransportInit) => Promise<TransportResponse>;

/** Default transport: `expo/fetch` (built into the installed `expo` package — not a dependency). */
export const expoTransport: Transport = async (url, init) => {
  const { fetch: expoFetch } = await import('expo/fetch');
  return (await expoFetch(url, init)) as unknown as TransportResponse;
};

/** Structural stand-in for a zod schema — the shared contracts satisfy it without a direct zod dependency. */
export interface ResponseSchema<T> {
  safeParse(input: unknown): { success: true; data: T } | { success: false };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Returns `{code, details}` ONLY for the COMPLETE `{error:{code,message,details}}` shape. */
function strictEnvelope(json: unknown): { code: string; details: Record<string, unknown> } | null {
  if (!isRecord(json) || !isRecord(json.error)) return null;
  const { code, message, details } = json.error;
  return typeof code === 'string' && typeof message === 'string' && isRecord(details)
    ? { code, details }
    : null;
}

export interface SendRequest<T> {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  /** Path under the API base, e.g. `/auth/login`. */
  path: string;
  body?: unknown;
  /** Present only for authenticated calls. */
  bearer?: string;
  /** Applied to 2xx bodies only. */
  schema?: ResponseSchema<T>;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface ApiClientConfig {
  baseUrl: string | undefined;
  dev: boolean;
  transport?: Transport;
}

export interface ApiClient {
  send<T = unknown>(req: SendRequest<T>): Promise<T>;
  /**
   * Same exchange with the HTTP status exposed. Evidence-grade callers
   * (the CREATE direct-evidence gate) must distinguish a fresh execution
   * (201) from a dedup replay (200 + meta.replayed) — a bare 2xx body
   * cannot tell them apart. Optional so structural test doubles keep
   * compiling; its absence means the status is UNKNOWN, which evidence
   * gates treat as no evidence (fail-closed).
   */
  sendWithStatus?<T = unknown>(req: SendRequest<T>): Promise<{ status: number; data: T }>;
}

export function createApiClient(config: ApiClientConfig): ApiClient {
  const transport = config.transport ?? expoTransport;

  const sendWithStatus = async <T>(req: SendRequest<T>): Promise<{ status: number; data: T }> => {
    const gate = assertCredentialBase(config.baseUrl, { dev: config.dev });
    if (!gate.ok) throw new ApiConfigError(gate.reason);
    if (!req.path.startsWith('/') || req.path.startsWith('//'))
      throw new ApiConfigError('Invalid API path');
    const url = `${gate.base}${req.path}`;
    // exact-origin confinement: the final URL may never leave the configured origin
    if (new URL(url).origin !== gate.origin) throw new ApiConfigError('Request origin mismatch');

    if (req.signal?.aborted) throw abortError();
    const deadlineMs = req.deadlineMs ?? DEFAULT_DEADLINE_MS;
    const controller = new AbortController();
    const onExternalAbort = () => controller.abort();
    req.signal?.addEventListener('abort', onExternalAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ApiTimeoutError(deadlineMs));
      }, deadlineMs);
    });
    timedOut.catch(() => {}); // never an unhandled rejection when the request settles first

    const headers: Record<string, string> = {
      Accept: 'application/json',
      // Client-train announcement (Phase 5.1b) — a truthful capability
      // property of the binary, sent on every request; the server's
      // writer gate reads it on category mutations and custom-category-
      // assigning recipe writes and ignores it everywhere else.
      [CLIENT_VERSION_HEADER]: RECIPME_CLIENT_VERSION,
    };
    if (req.body !== undefined) headers['Content-Type'] = 'application/json';
    if (req.bearer) headers.Authorization = `Bearer ${req.bearer}`;

    try {
      const exchange = async () => {
        let res: TransportResponse;
        try {
          res = await transport(url, {
            method: req.method,
            headers,
            body: req.body === undefined ? undefined : JSON.stringify(req.body),
            redirect: 'error',
            signal: controller.signal,
          });
        } catch (err) {
          if (req.signal?.aborted) throw abortError();
          throw err instanceof ApiTimeoutError ? err : new ApiNetworkError();
        }
        let text: string;
        try {
          text = await res.text();
        } catch {
          if (req.signal?.aborted) throw abortError();
          throw new ApiNetworkError();
        }
        return { res, text };
      };
      const { res, text } = await Promise.race([exchange(), timedOut]);

      if (res.status >= 200 && res.status < 300) {
        if (!req.schema) return { status: res.status, data: undefined as T };
        let json: unknown;
        try {
          json = JSON.parse(text);
        } catch {
          throw new ApiError(res.status, 'INVALID_RESPONSE');
        }
        const parsed = req.schema.safeParse(json);
        if (!parsed.success) throw new ApiError(res.status, 'INVALID_RESPONSE');
        return { status: res.status, data: parsed.data };
      }

      let code = 'UNPARSEABLE_ERROR';
      let details: Record<string, unknown> | undefined;
      try {
        const env = strictEnvelope(JSON.parse(text));
        if (env) {
          code = env.code;
          details = env.details;
        }
      } catch {
        /* keep UNPARSEABLE_ERROR */
      }
      const retryAfter = Number(res.headers.get('retry-after'));
      throw new ApiError(
        res.status,
        code,
        Number.isFinite(retryAfter) && retryAfter >= 0 ? retryAfter : undefined,
        details,
      );
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    send: async <T>(req: SendRequest<T>): Promise<T> => (await sendWithStatus<T>(req)).data,
    sendWithStatus,
  };
}

let defaultClient: ApiClient | null = null;
/** App-wide client bound to EXPO_PUBLIC_API_BASE_URL + `expo/fetch`. */
export function getDefaultApiClient(): ApiClient {
  defaultClient ??= createApiClient({
    baseUrl: process.env.EXPO_PUBLIC_API_BASE_URL,
    dev: typeof __DEV__ !== 'undefined' && __DEV__,
  });
  return defaultClient;
}
