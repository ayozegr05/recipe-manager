import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { AppError } from './errors';
import { decodeJwtSecret } from './secrets';

/**
 * Token primitives (Phase 3B, normative spec docs/phase-3-plan.md).
 *
 * - Access: HS256 JWT, 15-minute lifetime, required claims
 *   `sub`, `sid`, `exp`, `iss`, `aud`, `typ='access'`.
 * - Refresh: opaque `{sid}.{secret}` — a 24-hex session id plus a
 *   256-bit url-safe secret; only `sha256(secret)` is persisted.
 */

export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
export const SESSION_SLIDING_DAYS = 30;
export const SESSION_ABSOLUTE_DAYS = 180;

export const JWT_ISSUER = 'recipme-api';
export const JWT_AUDIENCE = 'recipme-client';
const HS256 = 'HS256' as const;

/** Decoded HS256 key — validated ≥32 bytes by decodeJwtSecret. */
function secretKey(jwtSecret: string | undefined): Uint8Array {
  return decodeJwtSecret(jwtSecret);
}

export interface AccessTokenClaims {
  sub: string;
  sid: string;
  typ: 'access';
}

/** Issues a 15-minute HS256 access token bound to user `sub` + session `sid`. */
export async function signAccessToken(
  jwtSecret: string | undefined,
  userId: string,
  sessionId: string,
): Promise<string> {
  return new SignJWT({ sid: sessionId, typ: 'access' })
    .setProtectedHeader({ alg: HS256 })
    .setSubject(userId)
    .setIssuer(JWT_ISSUER)
    .setAudience(JWT_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(`${ACCESS_TOKEN_TTL_SECONDS}s`)
    .sign(secretKey(jwtSecret));
}

/**
 * Verifies an access token: explicit HS256 allowlist, issuer, audience,
 * expiry, required claims (sub/sid/typ) and claim *shape* (24-hex ids,
 * typ === 'access'). Throws AppError 401 on any failure — the reason is
 * never disclosed to the client.
 */
export async function verifyAccessToken(
  jwtSecret: string | undefined,
  token: string,
): Promise<AccessTokenClaims> {
  let payload;
  try {
    ({ payload } = await jwtVerify(token, secretKey(jwtSecret), {
      algorithms: [HS256],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
      requiredClaims: ['sub', 'sid', 'exp', 'iss', 'aud'],
    }));
  } catch {
    throw invalidCredentials('Invalid or expired access token');
  }
  if (
    payload.typ !== 'access' ||
    typeof payload.sid !== 'string' ||
    !isHexId(payload.sid) ||
    typeof payload.sub !== 'string' ||
    !isHexId(payload.sub)
  ) {
    throw invalidCredentials('Malformed access token claims');
  }
  return { sub: payload.sub, sid: payload.sid, typ: 'access' };
}

// --- Opaque refresh tokens ---------------------------------------------------

/** `{sid}.{secret}` — sid is the 24-hex session _id; secret is 256-bit. */
export function generateRefreshSecret(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRefreshSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export interface ParsedRefreshToken {
  sid: string;
  secret: string;
}

const REFRESH_RE = /^([0-9a-f]{24})\.([A-Za-z0-9_-]{16,512})$/;

/** Splits `{sid}.{secret}` — returns null when malformed (401, no mutation). */
export function parseRefreshToken(raw: unknown): ParsedRefreshToken | null {
  if (typeof raw !== 'string') return null;
  const m = REFRESH_RE.exec(raw);
  if (!m) return null;
  return { sid: m[1]!, secret: m[2]! };
}

/** Constant-time comparison of a presented secret against a stored hash. */
export function refreshSecretMatches(presentedHash: string, storedHash: string): boolean {
  const a = Buffer.from(presentedHash, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

// --- helpers -----------------------------------------------------------------

export function isHexId(value: string): boolean {
  return /^[0-9a-f]{24}$/i.test(value);
}

export function invalidCredentials(message = 'Invalid credentials'): AppError {
  return new AppError(401, 'INVALID_CREDENTIALS', message);
}
