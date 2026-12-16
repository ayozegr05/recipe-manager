import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';
import { AppError } from '../errors';

/**
 * Zod body validation — replaces `req.body` with the parsed output so
 * downstream handlers see normalized data (trimmed/lowercased).
 * Error details expose paths+messages only, never submitted values.
 */
export function validateBody<T>(schema: ZodType<T>): RequestHandler {
  return (req, _res, next) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      next(
        new AppError(400, 'VALIDATION_ERROR', 'Invalid request body', {
          issues: result.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
        }),
      );
      return;
    }
    req.body = result.data;
    next();
  };
}
