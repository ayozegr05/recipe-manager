import type { RequestHandler } from 'express';

/**
 * Response-production deadline (Phase 3B audit finding 3).
 *
 * Node's `requestTimeout`/`headersTimeout` only bound *receiving* the
 * request; they say nothing about how long a handler may take to
 * produce a response. This middleware bounds that third phase:
 *
 * - If the deadline fires before any response bytes were sent, a single
 *   `503 RESPONSE_TIMEOUT` is emitted.
 * - If headers were already sent, the response can't be replaced — the
 *   request is marked timed-out and the socket's own guard applies:
 *   `res.writableEnded`/`headersSent` prevent any late duplicate
 *   response, and a late `res.json()` fails into the error handler
 *   which delegates to the framework default (no second write).
 * - Handler-side work is NOT cancelled — a timed-out handler may keep
 *   running; it simply can never produce a second response.
 */
export function responseTimeout(ms: number): RequestHandler {
  return (_req, res, next) => {
    const timer = setTimeout(() => {
      res.locals.responseTimedOut = true;
      if (!res.headersSent && !res.writableEnded) {
        res.status(503).json({
          error: {
            code: 'RESPONSE_TIMEOUT',
            message: 'Request processing exceeded the time limit',
            details: {},
          },
        });
      }
    }, ms);
    const stop = () => clearTimeout(timer);
    res.once('finish', stop);
    res.once('close', stop);
    next();
  };
}
