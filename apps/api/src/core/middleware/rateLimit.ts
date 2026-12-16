import { rateLimit, type Options } from 'express-rate-limit';
import type { RequestHandler } from 'express';

/**
 * Rate limits per docs/phase-3-plan.md §8. Generic 429 shape matching
 * the API error contract — no enumeration hints in the payload.
 *
 * The limiter keys on `req.ip`, which is only as honest as the app's
 * `trust proxy` setting — keep the default OFF so a direct client can't
 * rotate X-Forwarded-For to mint unlimited identities.
 */

const tooMany = { code: 'RATE_LIMITED', message: 'Too many requests — try again later' };

export function createRateLimiter(opts: Pick<Options, 'limit' | 'windowMs'>): RequestHandler {
  return rateLimit({
    standardHeaders: true,
    legacyHeaders: false,
    ...opts,
    handler: (_req, res) => {
      res.status(429).json({ error: { ...tooMany, details: {} } });
    },
  });
}
