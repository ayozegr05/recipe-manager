import { pino, stdSerializers, type LoggerOptions } from 'pino';
import { config } from './config';
import { scrubText } from './logsafe';

const SENSITIVE_QUERY_KEY =
  /pass|secret|token|authorization|cookie|credential|apikey|api[-_]?key|sig|session|refresh/i;

/**
 * pino-http serializes req with stdSerializers.req — url/query can carry
 * credentials supplied in the query string (?token=…), so both are
 * scrubbed: query values under sensitive keys are masked outright and
 * everything else passes through the generic secret scrubber.
 * Exported so pino-http receives it as its request serializer (the
 * framework wraps it — the logger-level copy alone never runs).
 */
export function serializeRequest(req: Parameters<typeof stdSerializers.req>[0]) {
  const serialized = stdSerializers.req(req) as unknown as Record<string, unknown>;
  if (typeof serialized.url === 'string') serialized.url = scrubText(serialized.url);
  const q = serialized.query;
  if (typeof q === 'string') {
    serialized.query = scrubText(q);
  } else if (q && typeof q === 'object') {
    serialized.query = Object.fromEntries(
      Object.entries(q as Record<string, unknown>).map(([k, v]) => [
        k,
        SENSITIVE_QUERY_KEY.test(k) ? '<redacted>' : scrubText(String(v)),
      ]),
    );
  }
  return serialized;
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
