import { Router } from 'express';
import { z } from 'zod';
import { loginRequestSchema, registerRequestSchema } from '@recipe-manager/shared';
import { authLimiter } from '../../core/middleware/rateLimit';
import { validateBody } from '../../core/middleware/validate';
import { login, logout, register } from './auth.service';

/**
 * POST /api/v1/auth/{register,login,logout} — Phase 3B.
 * Register/login share the 10 req/15min/IP limiter (plan §8).
 * Logout placed here per §7 (no rotation machinery required).
 */
export const authRouter = Router();

authRouter.post('/register', authLimiter, validateBody(registerRequestSchema), async (req, res) => {
  const body = await register(req.body);
  res.status(201).json(body);
});

authRouter.post('/login', authLimiter, validateBody(loginRequestSchema), async (req, res) => {
  const body = await login(req.body);
  res.status(200).json(body);
});

// §7: malformed refresh tokens are a 401 auth failure, not a 400
// validation error — the route only requires the field to be a string.
const logoutBody = z.object({ refreshToken: z.string() });

authRouter.post('/logout', validateBody(logoutBody), async (req, res) => {
  await logout(req.body.refreshToken);
  res.status(200).json({ status: 'ok' });
});
