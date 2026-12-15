import type { ErrorRequestHandler, RequestHandler } from 'express';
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

export const errorHandler: ErrorRequestHandler = (err, _req, res, next) => {
  // Headers already sent: delegate to the Express default handler, which
  // closes the connection without writing a second response.
  if (res.headersSent) {
    next(err);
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
    logger.warn({ errType: err.type, status: client.status }, client.message);
    res
      .status(client.status)
      .json({ error: { code: client.code, message: client.message, details: {} } });
    return;
  }

  logger.error({ err: toLogSafeError(err) }, 'unhandled error');
  res
    .status(500)
    .json({ error: { code: 'INTERNAL_ERROR', message: 'Internal server error', details: {} } });
};
