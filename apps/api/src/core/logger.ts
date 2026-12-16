import type { IncomingMessage } from 'node:http';
import { pino, type LoggerOptions } from 'pino';
import { config } from './config';

const SAFE_REQUEST_HEADERS = new Set(['content-type', 'content-length', 'host']);

/**
 * Explicitly selected request metadata — NOT the full serialized
 * request (Phase 3B re-audit finding 1). Emitted per request by
 * pino-http:
 *   { id, method, path, httpVersion, remoteAddress, remotePort,
 *     headers: {content-type?, content-length?, host?} }
 *
 * The URL is cut at '?' — query strings are NEVER logged (they can
 * carry credentials). Headers are a fixed allowlist of transport
 * metadata; nothing else (auth, cookies, UA, referer) is emitted.
 * Assigned to pino-http as `serializers.req` — see app.ts.
 */
export function serializeRequest(req: IncomingMessage & { id?: unknown }) {
  const url = typeof req.url === 'string' ? req.url : '';
  const headers: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (SAFE_REQUEST_HEADERS.has(k)) headers[k] = v;
  }
  return {
    id: req.id,
    method: req.method,
    path: url.split('?')[0],
    httpVersion: req.httpVersion,
    remoteAddress: req.socket?.remoteAddress,
    remotePort: req.socket?.remotePort,
    headers,
  };
}

/**
 * Redaction applies to the serialized req/res objects pino-http logs per
 * request — credentials must never reach log output.
 */
export const loggerOptions: LoggerOptions = {
  level: config.LOG_LEVEL,
  base: { service: 'recipe-manager-api' },
  serializers: { req: serializeRequest },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'req.headers["set-cookie"]',
      'res.headers["set-cookie"]',
      'req.body.password',
      'req.body.refreshToken',
      'req.body.token',
      'req.body.secret',
    ],
    censor: '[Redacted]',
  },
};

export const logger = pino(loggerOptions);
