import 'dotenv/config';
import { z } from 'zod';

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
   * HS256 signing secret — required to be ≥32 chars (~256 bits of
   * entropy) whenever present. Phase 3B makes it mandatory at the auth
   * module level; it stays optional here so a pre-auth boot surface
   * (health-only tooling) can still validate the rest of the env.
   */
  JWT_SECRET: z
    .string()
    .min(32, 'JWT_SECRET must be at least 32 characters (~256 bits)')
    .optional(),
});

export type Config = z.infer<typeof envSchema>;

export const config: Config = envSchema.parse(process.env);
