import argon2 from 'argon2';
import type { AuthResponse, LoginRequest, RegisterRequest } from '@recipe-manager/shared';
import { AppError, RequestExpiredError } from '../../core/errors';
import {
  SESSION_ABSOLUTE_DAYS,
  SESSION_SLIDING_DAYS,
  generateRefreshSecret,
  hashRefreshSecret,
  invalidCredentials,
  parseRefreshToken,
  refreshSecretMatches,
  signAccessToken,
} from '../../core/tokens';
import { config } from '../../core/config';
import { Session, type SessionDocument } from './session.model';
import { User, toPublicUser, type UserDocument } from '../users/user.model';

/**
 * Authentication service (Phase 3B, normative: docs/phase-3-plan.md §7–8).
 * - argon2id with OWASP parameters (m=19456 KiB, t=2, p=1).
 * - Identical 401 INVALID_CREDENTIALS for unknown user / wrong
 *   password / deleted user — no enumeration; a dummy verify keeps
 *   timing comparable.
 * - Opaque `{sid}.{secret}` refresh tokens; only sha256(secret) stored.
 * - New session family per login: sliding 30d expiry, 180d absolute cap.
 */

const ARGON2_OPTS = {
  type: argon2.argon2id,
  memoryCost: 19_456, // KiB — OWASP-recommended
  timeCost: 2,
  parallelism: 1,
} as const;

/** Precomputed hash so unknown-user logins still pay a verify. */
let dummyHashPromise: Promise<string> | undefined;
const dummyHash = () => (dummyHashPromise ??= argon2.hash('not-a-real-password', ARGON2_OPTS));

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Request liveness predicate, injected by the route layer. Checked
 * IMMEDIATELY BEFORE every database mutation dispatch — including
 * after awaited reads and argon2 work — so a request that expired or
 * disconnected while async work ran never starts a write. A write
 * already dispatched when liveness flips is NOT rolled back (outcome
 * documented as uncertain; see follow-ups.md).
 */
export type RequestLiveness = () => boolean;

const ALWAYS_ALIVE: RequestLiveness = () => true;

function assertAlive(alive: RequestLiveness): void {
  if (!alive()) throw new RequestExpiredError();
}

export function sessionExpiryFrom(now: Date, createdAt: Date): Date {
  const sliding = now.getTime() + SESSION_SLIDING_DAYS * DAY_MS;
  const absolute = createdAt.getTime() + SESSION_ABSOLUTE_DAYS * DAY_MS;
  return new Date(Math.min(sliding, absolute));
}

/** Creates a session family and returns the `{sid}.{secret}` refresh token. */
async function createSessionFamily(
  userId: UserDocument['_id'],
  alive: RequestLiveness,
): Promise<{ session: SessionDocument; refreshToken: string }> {
  const secret = generateRefreshSecret();
  const now = new Date();
  assertAlive(alive); // Session.create is a mutation — gate on liveness
  const session = await Session.create({
    userId,
    tokenHash: hashRefreshSecret(secret),
    rotatedAt: now,
    expiresAt: sessionExpiryFrom(now, now),
  });
  return { session, refreshToken: `${session._id.toString()}.${secret}` };
}

async function issueAuthResponse(
  user: UserDocument,
  alive: RequestLiveness,
): Promise<AuthResponse> {
  const { session, refreshToken } = await createSessionFamily(user._id, alive);
  const accessToken = await signAccessToken(
    config.JWT_SECRET,
    user._id.toString(),
    session._id.toString(),
  );
  return { user: toPublicUser(user), tokens: { accessToken, refreshToken } };
}

export async function register(
  input: RegisterRequest,
  alive: RequestLiveness = ALWAYS_ALIVE,
): Promise<AuthResponse> {
  const passwordHash = await argon2.hash(input.password, ARGON2_OPTS);
  let user;
  try {
    assertAlive(alive); // gate User.create — hashing may outlive the request
    user = await User.create({
      email: input.email, // normalized by the shared schema + model
      passwordHash,
      displayName: input.displayName,
    });
  } catch (err) {
    // Unique-index violation — covers concurrent duplicate registrations.
    if (typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000) {
      throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw err;
  }
  return issueAuthResponse(user, alive);
}

export async function login(
  input: LoginRequest,
  alive: RequestLiveness = ALWAYS_ALIVE,
): Promise<AuthResponse> {
  const email = input.email.trim().toLowerCase();
  const user = await User.findOne({ email }).select('+passwordHash');
  const hash = user?.passwordHash ?? (await dummyHash());
  const ok = await argon2.verify(hash, input.password);
  // Deleted users get the same generic rejection — no state leak.
  if (!ok || !user || user.deletedAt !== null) {
    throw invalidCredentials();
  }
  return issueAuthResponse(user, alive);
}

/**
 * POST /auth/logout (plan §7 — placed in 3B: revocation needs no
 * rotation machinery). Authenticates with the refresh token in the
 * body and revokes exactly that family. Malformed, unknown, revoked or
 * mismatched → 401 with zero mutation.
 */
export async function logout(
  refreshTokenRaw: string,
  alive: RequestLiveness = ALWAYS_ALIVE,
): Promise<void> {
  const parsed = parseRefreshToken(refreshTokenRaw);
  if (!parsed) throw invalidCredentials();
  const session = await Session.findById(parsed.sid);
  if (
    !session ||
    session.revokedAt !== null ||
    !refreshSecretMatches(hashRefreshSecret(parsed.secret), session.tokenHash)
  ) {
    throw invalidCredentials();
  }
  session.revokedAt = new Date();
  session.revokedReason = 'logout';
  assertAlive(alive); // gate session.save — revocation is a mutation
  await session.save();
}
