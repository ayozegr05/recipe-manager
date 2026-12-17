import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { loginRequestSchema, registerRequestSchema } from '@recipe-manager/shared';
import { AppError, RequestExpiredError } from '../../core/errors';
import { noStore } from '../../core/middleware/noStore';
import { requireAuth } from '../../core/middleware/requireAuth';
import { validateBody } from '../../core/middleware/validate';
import { isHexId } from '../../core/tokens';
import { login, logout, register } from './auth.service';
import { listSessions, revokeSession, rotateRefreshToken } from './token-service';

/**
 * POST /api/v1/auth/{register,login,refresh,logout} — Phase 3B/3C.
 * Register/login share the authLimiter instance — a single budget per
 * IP covers both routes (plan §8). Refresh has its own per-IP budget
 * (60/15min). Sessions list/revoke are authenticated endpoints keyed on
 * the user id, mounted AFTER requireAuth so the limiter key always
 * exists. Every response is no-store: auth payloads must never be cached
 * (noStore is also mounted pre-parser in app.ts so pre-router errors
 * carry the header too).
 */
export function createAuthRouter(
  authLimiter: RequestHandler,
  refreshLimiter: RequestHandler,
  sessionsLimiter: RequestHandler,
): Router {
  const router = Router();
  router.use(noStore);

  // Liveness predicate checked at route entry AND injected into the
  // service, which re-checks it immediately before every DB mutation
  // dispatch (post-hashing, post-reads). A request whose processing
  // deadline already fired (or whose socket is gone) never starts a
  // write. NOTE: `req.destroyed` is NOT a liveness signal — Node
  // destroys the IncomingMessage stream once the body is consumed, so
  // it is true for every normal request; use socket + aborted flag.
  const livenessOf = (req: Request, res: Response) => () =>
    res.locals.responseTimedOut !== true && req.aborted !== true && req.socket.destroyed !== true;

  router.post('/register', authLimiter, validateBody(registerRequestSchema), async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    const body = await register(req.body, alive);
    if (!alive()) return; // expired mid-service — the deadline owns the wire
    res.status(201).json(body);
  });

  router.post('/login', authLimiter, validateBody(loginRequestSchema), async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    const body = await login(req.body, alive);
    if (!alive()) return;
    res.status(200).json(body);
  });

  // §7: malformed refresh tokens are a 401 auth failure, not a 400
  // validation error — the route only requires the field to be a string.
  const refreshBody = z.object({ refreshToken: z.string() });

  router.post('/refresh', refreshLimiter, validateBody(refreshBody), async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    const body = await rotateRefreshToken(req.body.refreshToken, alive);
    if (!alive()) return;
    res.status(200).json(body);
  });

  router.post('/logout', validateBody(refreshBody), async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    await logout(req.body.refreshToken, alive);
    if (!alive()) return;
    res.status(200).json({ status: 'ok' });
  });

  const requireSession = (req: Request) => {
    if (!req.auth) throw new AppError(401, 'INVALID_CREDENTIALS', 'Authentication required');
    return req.auth;
  };

  router.get('/sessions', requireAuth, sessionsLimiter, async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    const auth = requireSession(req);
    const body = await listSessions(auth.userId, auth.sessionId);
    if (!alive()) return;
    res.status(200).json(body);
  });

  router.delete('/sessions/:sid', requireAuth, sessionsLimiter, async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    // Validate BEFORE any Mongoose call — query filters cast _id and a
    // malformed value raises CastError → would surface as 500 (§14.A11).
    const sid = req.params.sid;
    if (typeof sid !== 'string' || !isHexId(sid)) {
      throw new AppError(404, 'NOT_FOUND', 'Session not found');
    }
    const auth = requireSession(req);
    await revokeSession(sid, auth.userId, alive);
    if (!alive()) return;
    res.status(200).json({ status: 'ok' });
  });

  return router;
}
