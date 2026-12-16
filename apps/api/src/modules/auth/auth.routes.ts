import { Router, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { loginRequestSchema, registerRequestSchema } from '@recipe-manager/shared';
import { RequestExpiredError } from '../../core/errors';
import { noStore } from '../../core/middleware/noStore';
import { validateBody } from '../../core/middleware/validate';
import { login, logout, register } from './auth.service';

/**
 * POST /api/v1/auth/{register,login,logout} — Phase 3B.
 * Register/login share the authLimiter instance — a single budget per
 * IP covers both routes (plan §8). Logout placed here per §7 (no
 * rotation machinery required). Every response is no-store: auth
 * payloads must never be cached.
 */
export function createAuthRouter(authLimiter: RequestHandler): Router {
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
  const logoutBody = z.object({ refreshToken: z.string() });

  router.post('/logout', validateBody(logoutBody), async (req, res) => {
    const alive = livenessOf(req, res);
    if (!alive()) throw new RequestExpiredError();
    await logout(req.body.refreshToken, alive);
    if (!alive()) return;
    res.status(200).json({ status: 'ok' });
  });

  return router;
}
