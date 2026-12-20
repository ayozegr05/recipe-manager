import type { RequestHandler } from 'express';

/**
 * Processing+response deadline (Phase 3B audit finding 3, corrected in
 * re-audit finding 2).
 *
 * Node's `requestTimeout`/`headersTimeout` only bound *receiving* the
 * request; they say nothing about how long a handler may take to
 * produce a response. This middleware bounds that phase:
 *
 * - Response NOT yet started → a single `503 RESPONSE_TIMEOUT` reply
 *   and `res.locals.responseTimedOut = true` so not-yet-started work
 *   (e.g. a DB mutation) can be skipped by the handler.
 * - Response partially transmitted → the socket is destroyed. A second
 *   HTTP response is NEVER injected into an open response stream.
 * - Already-dispatched async work is NOT cancelled — its outcome is
 *   uncertain (documented, no rollback claimed). Late `res.send` calls
 *   fail into the error handler, which logs the error in the sanitized
 *   shape and destroys the socket after `headersSent` — it NEVER
 *   delegates to the Express default handler (no duplicate write, no
 *   raw error to stderr).
 *
 * The timer is cleared on `finish`/`close` so it can never outlive the
 * request or fire against a reused keep-alive response object.
 */
export function responseTimeout(ms: number): RequestHandler {
  return (req, res, next) => {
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
        // The request stream may be stalled/unconsumed, which defers
        // 'finish' and leaves the socket open — end it gracefully once
        // the reply bytes are flushed (FIN, not RST).
        req.socket.end();
      } else if (!res.writableEnded) {
        // Partial response in flight — terminate the connection rather
        // than appending a second response to the open stream.
        res.socket?.destroy();
      }
    }, ms);
    const stop = () => clearTimeout(timer);
    res.once('finish', stop);
    res.once('close', stop);
    next();
  };
}
