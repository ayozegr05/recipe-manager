/**
 * JWT signing-secret contract (Phase 3A + 3B audit refinements).
 *
 * Encoding: **canonical base64url, unpadded** — the decode → re-encode
 * round-trip must be lossless, rejecting padded, truncated or
 * non-canonical spellings of the same bytes.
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

/** True iff `s` is unpadded base64url whose decode→encode round-trip is identity. */
export function isCanonicalBase64Url(s: string): boolean {
  if (!BASE64URL_PATTERN.test(s)) return false;
  return Buffer.from(s, 'base64url').toString('base64url') === s;
}

/** Decodes and validates the secret — throws StartupConfigError on any failure. */
export function decodeJwtSecret(secret: string | undefined): Buffer {
  if (!secret) {
    throw new StartupConfigError(
      'JWT_SECRET is not set — required to start the API server (no insecure default)',
    );
  }
  if (!isCanonicalBase64Url(secret)) {
    throw new StartupConfigError(
      'JWT_SECRET must be canonical, unpadded base64url (A–Z a–z 0–9 - _) — ' +
        'generate with `crypto.randomBytes(48).toString("base64url")`',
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
