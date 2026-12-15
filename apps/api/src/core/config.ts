import 'dotenv/config';
import { z } from 'zod';
import { isCanonicalBase64Url } from './secrets';

/**
 * Environment variables validated at startup. The process fails fast on
 * invalid config instead of misbehaving at runtime.
 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  APP_VERSION: z.string().min(1).default('0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  /**
   * Mongo connection string. Optional in the schema so tests and tooling
   * can build the app without a database; `connectDatabase()` refuses to
   * boot the server without it — there is no insecure default.
   */
  MONGODB_URI: z.string().url().optional(),
  /**
   * HS256 signing secret — canonical unpadded base64url decoding to
   * ≥32 bytes of key material (see core/secrets.ts; string length is
   * not entropy). Optional at schema level so tooling and the app
   * factory can boot without credentials; `bootstrap()` refuses to
   * start the real API server without it — no insecure default exists.
   */
  JWT_SECRET: z
    .string()
    .refine(isCanonicalBase64Url, 'JWT_SECRET must be canonical, unpadded base64url')
    .refine((v) => Buffer.from(v, 'base64url').length >= 32, {
      message: 'JWT_SECRET must decode to at least 32 bytes of key material',
    })
    .optional(),
  /**
   * Comma-separated browser origins allowed by CORS. The API targets
   * native clients (Bearer tokens, no cookies) — the default is an
   * empty allowlist, i.e. no cross-origin browser access.
   */
  CORS_ORIGINS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    ),
  /** Auth-endpoint limiter ceiling per 15 min per IP (plan §8: 10). */
  RATE_LIMIT_AUTH: z.coerce.number().int().min(1).max(100_000).default(10),
});

export type Config = z.infer<typeof envSchema>;

export const config: Config = envSchema.parse(process.env);
