import 'dotenv/config';
import { z } from 'zod';
import { isCanonicalBase64Url } from './secrets';

/**
 * Environment variables validated at startup. The process fails fast on
 * invalid config instead of misbehaving at runtime.
 *
 * Blank env values (`VAR=`) are treated as unset — they fall through to
 * defaults instead of producing invalid configuration (e.g. an empty
 * `AUTH_RATE_LIMIT_MAX=` coercing to 0).
 */
const blankIsUnset = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema);

/**
 * Trusted-proxy chain (plan §8 — Phase 3B audit finding 1).
 * Default OFF: the API also accepts direct clients, and an unconditionally
 * trusted hop would let any direct client spoof `X-Forwarded-For` and
 * defeat per-IP rate limiting. Valid values:
 *   '' / 'none'  → false (default; forwarded headers are ignored)
 *   'loopback'   → Express 'loopback' (local reverse proxy only)
 *   '1'..'5'     → exact hop count to the edge (e.g. one TLS terminator)
 * Production topology: TLS-terminating reverse proxy in front of the API
 * → set TRUST_PROXY to the exact hop count; the proxy must overwrite —
 * never append to — the client's X-Forwarded-For.
 */
const trustProxySchema = z
  .enum(['none', 'loopback', '1', '2', '3', '4', '5'])
  .default('none')
  .transform((v): boolean | string | number => {
    if (v === 'none') return false;
    if (v === 'loopback') return 'loopback';
    return Number(v);
  });

export const envSchema = z.object({
  NODE_ENV: blankIsUnset(z.enum(['development', 'test', 'production']).default('development')),
  PORT: blankIsUnset(z.coerce.number().int().min(1).max(65535).default(3000)),
  APP_VERSION: blankIsUnset(z.string().min(1).default('0.0.0')),
  LOG_LEVEL: blankIsUnset(
    z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  ),
  /**
   * Mongo connection string. Optional in the schema so tests and tooling
   * can build the app without a database; `connectDatabase()` refuses to
   * boot the server without it — there is no insecure default.
   */
  MONGODB_URI: blankIsUnset(z.string().url().optional()),
  /**
   * HS256 signing secret — canonical unpadded base64url decoding to
   * ≥32 bytes of key material (see core/secrets.ts; string length is
   * not entropy). Optional at schema level so tooling and the app
   * factory can boot without credentials; `bootstrap()` refuses to
   * start the real API server without it — no insecure default exists.
   */
  JWT_SECRET: blankIsUnset(
    z
      .string()
      .refine(isCanonicalBase64Url, 'JWT_SECRET must be canonical, unpadded base64url')
      .refine((v) => Buffer.from(v, 'base64url').length >= 32, {
        message: 'JWT_SECRET must decode to at least 32 bytes of key material',
      })
      .optional(),
  ),
  /**
   * Comma-separated browser origins allowed by CORS. The API targets
   * native clients (Bearer tokens, no cookies) — the default is an
   * empty allowlist, i.e. no cross-origin browser access.
   */
  CORS_ORIGINS: blankIsUnset(
    z
      .string()
      .default('')
      .transform((v) =>
        v
          .split(',')
          .map((o) => o.trim())
          .filter(Boolean),
      ),
  ),
  TRUST_PROXY: blankIsUnset(trustProxySchema),
  /** Auth-endpoint limiter ceiling per 15 min per IP (plan §8: 10). */
  AUTH_RATE_LIMIT_MAX: blankIsUnset(z.coerce.number().int().min(1).max(100_000).default(10)),
  /** Refresh-rotation limiter per 15 min per IP (plan §8: 60). */
  REFRESH_RATE_LIMIT_MAX: blankIsUnset(z.coerce.number().int().min(1).max(100_000).default(60)),
  /** Sessions list/revoke limiter per 15 min per authenticated user (plan §8: 60). */
  SESSIONS_RATE_LIMIT_MAX: blankIsUnset(z.coerce.number().int().min(1).max(100_000).default(60)),
  /** Recipe-write limiter per 15 min per authenticated user (Phase 4A declared bound). */
  RECIPES_WRITE_RATE_LIMIT_MAX: blankIsUnset(
    z.coerce.number().int().min(1).max(100_000).default(120),
  ),
  /**
   * Photo provider selection (Phase 4B). Unset → 'cloudinary' (prod
   * semantics: missing creds make every photo call fail 503, never
   * silently fall back). 'local' is a dev/test seam — it must NEVER be
   * enabled implicitly.
   */
  PHOTO_PROVIDER: blankIsUnset(z.enum(['cloudinary', 'local']).optional()),
  CLOUDINARY_CLOUD_NAME: blankIsUnset(z.string().min(1).optional()),
  CLOUDINARY_API_KEY: blankIsUnset(z.string().min(1).optional()),
  /** Server-side secret — used only for signature computation, never serialized or logged. */
  CLOUDINARY_API_SECRET: blankIsUnset(z.string().min(1).optional()),
  /** Dev/test only: directory the LocalPhotoProvider confines writes to. */
  UPLOADS_DIR: blankIsUnset(z.string().min(1).optional()),
  /** Dev/test only: absolute base URL the local provider hands to clients for upload/verify. */
  PHOTO_LOCAL_BASE_URL: blankIsUnset(z.string().url().optional()),
  /** Dev/test only: HMAC key for local upload/read capabilities (falls back to JWT_SECRET). */
  PHOTO_LOCAL_SECRET: blankIsUnset(z.string().min(16).optional()),
  /** Socket inactivity bound while no request is in-flight — reaps stalled
   * reception and idle sockets via a safe close (see applyServerTimeouts). */
  SERVER_HEADERS_TIMEOUT_MS: blankIsUnset(z.coerce.number().int().min(100).default(15_000)),
  /** Native whole-request deadline on runtimes that enforce it. */
  SERVER_REQUEST_TIMEOUT_MS: blankIsUnset(z.coerce.number().int().min(100).default(30_000)),
  /** Deadline for response production once a request is dispatched — 503. */
  SERVER_RESPONSE_TIMEOUT_MS: blankIsUnset(z.coerce.number().int().min(100).default(30_000)),
});

export type Config = z.infer<typeof envSchema>;

export const config: Config = envSchema.parse(process.env);
