import { rateLimit, type Options } from 'express-rate-limit';
import type { RequestHandler } from 'express';
import { config } from '../config';

/**
 * Rate limits per docs/phase-3-plan.md §8. Generic 429 shape matching
 * the API error contract — no enumeration hints in the payload.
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

/** Register + login: RATE_LIMIT_AUTH (default 10) requests / 15 min / IP. */
export const authLimiter: RequestHandler = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  limit: config.RATE_LIMIT_AUTH,
});
