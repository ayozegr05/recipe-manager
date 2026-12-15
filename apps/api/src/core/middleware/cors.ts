import type { RequestHandler } from 'express';

/**
 * Explicit CORS policy (docs/phase-3-plan.md §8). The API serves native
 * mobile clients — no cookies, Bearer-only — so the default is *deny*:
 * only origins listed in `CORS_ORIGINS` (comma-separated env) get CORS
 * headers at all; everything else receives none.
 */
export function corsMiddleware(allowedOrigins: string[]): RequestHandler {
  const allowed = new Set(allowedOrigins.map((o) => o.trim()).filter(Boolean));
  return (req, res, next) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && allowed.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type');
      res.setHeader('Access-Control-Max-Age', '600');
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }
    }
    next();
  };
}
