/**
 * JWT signing-secret contract (Phase 3A audit refinement).
 *
 * Encoding: **base64url** (JWT-ecosystem convention, no padding).
 * Strength: the *decoded* key material must be ≥32 bytes (~256 bits).
 * String length is NOT entropy — a 32-char password-style string can
 * decode to far less; only byte length after decoding counts.
 *
 * Generate per environment, never commit:
 *   node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
 *   openssl rand -base64 48 | tr '+/' '-_' | tr -d '='
 */

export class StartupConfigError extends Error {
  override name = 'StartupConfigError';
}

export const JWT_SECRET_MIN_BYTES = 32;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

/** Decodes and validates the secret — throws StartupConfigError on any failure. */
export function decodeJwtSecret(secret: string | undefined): Buffer {
  if (!secret) {
    throw new StartupConfigError(
      'JWT_SECRET is not set — required to start the API server (no insecure default)',
    );
  }
  if (!BASE64URL_PATTERN.test(secret)) {
    throw new StartupConfigError(
      'JWT_SECRET must be base64url-encoded (A–Z a–z 0–9 - _) — ' +
        'generate with `openssl rand -base64 48` or crypto.randomBytes(48)',
    );
  }
  const decoded = Buffer.from(secret, 'base64url');
  if (decoded.length < JWT_SECRET_MIN_BYTES) {
    throw new StartupConfigError(
      `JWT_SECRET decodes to ${decoded.length} bytes — at least ${JWT_SECRET_MIN_BYTES} bytes ` +
        'of key material are required (string length is not entropy)',
    );
  }
  return decoded;
}
