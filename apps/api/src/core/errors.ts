import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { Logger } from 'pino';
import { isDatabaseUnavailableError } from './db';
import { logger } from './logger';
import { toLogSafeError } from './logsafe';

/**
 * Domain error with an HTTP status and a machine-readable code, matching
 * the API contract: { error: { code, message, details } }.
 */
export class AppError extends Error {
  constructor(
    public readonly statusCode: number,
    public readonly code: string,
    message: string,
    public readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

/**
 * Raised by service code when a request expired (processing deadline)
 * or disconnected BEFORE a mutation was dispatched — the mutation is
 * skipped entirely. The error handler answers only when no response
 * was started; it never attempts a second write into a used stream.
 */
export class RequestExpiredError extends Error {
  constructor() {
    super('Request expired before mutation dispatch');
    this.name = 'RequestExpiredError';
  }
}

/** Any request that matched no route — keeps 404s inside the error contract. */
export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', `Route not found: ${req.method} ${req.path}`));
};

/**
 * body-parser / framework client errors keyed by their `type` property.
 * Their `err.body` field contains the raw payload — it is never logged
 * nor echoed back.
 */
const CLIENT_ERRORS: Record<string, { status: number; code: string; message: string }> = {
  'entity.parse.failed': {
    status: 400,
    code: 'INVALID_JSON',
    message: 'Malformed JSON in request body',
  },
  'entity.too.large': {
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Request body exceeds the size limit',
  },
  'request.aborted': {
    status: 400,
    code: 'REQUEST_ABORTED',
    message: 'Request was aborted before completion',
  },
  'charset.unsupported': {
    status: 415,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Unsupported request charset',
  },
  'encoding.unsupported': {
    status: 415,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Unsupported content encoding',
  },
  'parameter.unsupported': {
    status: 415,
    code: 'UNSUPPORTED_MEDIA_TYPE',
    message: 'Unsupported media type parameter',
  },
};

/** Factory so the app can inject the same logger pino-http uses (tests capture it). */
export function createErrorHandler(log: Logger): ErrorRequestHandler {
  return (err, req, res, _next) => {
    // Response already started or finished: NEVER delegate to the
    // Express default handler — it would write the RAW error (message,
    // stack, properties) to stderr. Record it in the allowlisted shape
    // instead and terminate the connection; no second response is ever
    // attempted into a partially used stream.
    if (res.headersSent || res.writableEnded) {
      log.error({ err: toLogSafeError(err) }, 'error after response started');
      req.socket.destroy();
      return;
    }

    // Request expired/disconnected before a mutation was dispatched —
    // the 503 deadline already owns the wire in the timeout case; this
    // branch also covers disconnect-before-dispatch where the response
    // was never started.
    if (err instanceof RequestExpiredError) {
      res.status(503).json({
        error: { code: 'REQUEST_EXPIRED', message: 'Request is no longer active', details: {} },
      });
      req.socket.end();
      return;
    }

    if (err instanceof AppError) {
      res
        .status(err.statusCode)
        .json({ error: { code: err.code, message: err.message, details: err.details } });
      return;
    }

    const client = typeof err?.type === 'string' ? CLIENT_ERRORS[err.type] : undefined;
    if (client) {
      // Expected client failure — log sanitized fields only (never err.body,
      // which holds the raw payload and may contain sensitive content).
      log.warn({ errType: err.type, status: client.status }, client.message);
      res
        .status(client.status)
        .json({ error: { code: client.code, message: client.message, details: {} } });
      return;
    }

    // Genuine database unavailability → stable 503 contract. The check is
    // an explicit allowlist (driver/network error names, or a mongoose
    // error while disconnected) so unrelated programming errors still
    // surface as 500.
    if (isDatabaseUnavailableError(err)) {
      res.status(503).json({
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service temporarily unavailable — please retry',
          details: {},
        },
      });
      return;
    }

    log.error({ err: toLogSafeError(err) }, 'unhandled error');
    res
      .status(500)
      .json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error', details: {} } });
  };
}

/** Production handler bound to the shared logger. */
export const errorHandler: ErrorRequestHandler = createErrorHandler(logger);
