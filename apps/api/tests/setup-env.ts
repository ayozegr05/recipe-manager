import { randomBytes } from 'node:crypto';

/**
 * Per-suite credentials — every jest module registry gets its own
 * random signing secret so suites can't interfere; nothing real is
 * ever required. Runs before the app/config modules load.
 */
process.env.NODE_ENV ||= 'test';
process.env.JWT_SECRET ||= randomBytes(48).toString('base64url');
// Functional suites exercise far more than the production limit;
// the limiter contract itself is tested in security.test.ts.
process.env.AUTH_RATE_LIMIT_MAX ||= '100000';
process.env.REFRESH_RATE_LIMIT_MAX ||= '100000';
process.env.SESSIONS_RATE_LIMIT_MAX ||= '100000';
process.env.RECIPES_WRITE_RATE_LIMIT_MAX ||= '100000';
