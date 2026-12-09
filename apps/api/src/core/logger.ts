import { pino, type LoggerOptions } from 'pino';
import { config } from './config';

/**
 * Redaction applies to the serialized req/res objects pino-http logs per
 * request — credentials must never reach log output.
 */
export const loggerOptions: LoggerOptions = {
  level: config.LOG_LEVEL,
  base: { service: 'recipe-manager-api' },
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers.cookie',
      'req.headers["x-api-key"]',
      'res.headers["set-cookie"]',
    ],
    censor: '[Redacted]',
  },
};

export const logger = pino(loggerOptions);
