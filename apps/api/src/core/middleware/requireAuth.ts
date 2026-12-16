import type { RequestHandler } from 'express';
import { AppError } from '../errors';
import { Session } from '../../modules/auth/session.model';
import { User } from '../../modules/users/user.model';
import { config } from '../config';
import { verifyAccessToken } from '../tokens';

const SESSION_ABSOLUTE_MS = 180 * 24 * 60 * 60 * 1000;

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: { userId: string; sessionId: string };
    }
  }
}

const unauthorized = () => new AppError(401, 'INVALID_CREDENTIALS', 'Authentication required');

/**
 * Authentication guard (normative: docs/phase-3-plan.md §4 D-C).
 *
 * On EVERY request, with no cached authorization decisions:
 *   1. Bearer JWT verified — HS256 allowlist, iss/aud, exp, required
 *      claims (sub/sid/typ='access'), 24-hex identifier shapes.
 *   2. Live session lookup — must exist, not revoked, `expiresAt`
 *      (idle) and `createdAt + 180d` (absolute cap) both in the
 *      future; TTL index is cleanup-only, never authorization.
 *   3. Identity binding — `session.userId === jwt.sub`.
 *   4. Live user lookup — must exist and not be soft-deleted.
 *
 * Fail-closed: any database error → 503 AUTH_UNAVAILABLE.
 */
export const requireAuth: RequestHandler = async (req, _res, next) => {
  try {
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined;
    if (!token) throw unauthorized();

    const claims = await verifyAccessToken(config.JWT_SECRET, token);

    let session;
    let user;
    try {
      session = await Session.findById(claims.sid).lean();
      if (session) user = await User.findById(claims.sub).lean();
    } catch {
      // Database unavailable — fail closed, never fall back to the JWT alone.
      throw new AppError(503, 'AUTH_UNAVAILABLE', 'Authentication service unavailable');
    }

    const now = Date.now();
    if (
      !session ||
      session.revokedAt !== null ||
      session.expiresAt.getTime() <= now ||
      session.createdAt.getTime() + SESSION_ABSOLUTE_MS <= now ||
      session.userId.toString() !== claims.sub
    ) {
      throw unauthorized();
    }
    if (!user || user.deletedAt != null) {
      throw unauthorized();
    }

    req.auth = { userId: claims.sub, sessionId: claims.sid };
    next();
  } catch (err) {
    next(err instanceof AppError ? err : unauthorized());
  }
};
