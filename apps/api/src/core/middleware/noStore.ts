import type { RequestHandler } from 'express';

/**
 * `Cache-Control: no-store` for token-bearing and account-sensitive
 * responses (plan §8): auth endpoints and authenticated profile routes
 * must never be cached by intermediaries or the client's HTTP layer.
 */
export const noStore: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
};
