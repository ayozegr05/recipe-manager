import type { RequestHandler } from 'express';
import { AppError } from '../errors';

/**
 * Writer-side client-version gate (Phase 5.1a, design §3.3a layer 2).
 * Category mutations and custom-category-assigning recipe writes
 * require the `X-RecipMe-Client` header advertising ≥ the 5.1 train.
 * Missing/older → honest UPGRADE_REQUIRED. This does NOT protect
 * readers — it only narrows the window in which customs can be created
 * while a stale device is still active. Accepted for the controlled
 * private beta ONLY.
 *
 * Header format: `recipme/<semver>` (e.g. `recipme/1.1.0`). The
 * comparison is semver-numeric, not lexical.
 */
export const CATEGORY_WRITE_MIN_CLIENT_VERSION = '1.1.0';

export function parseClientVersion(header: unknown): [number, number, number] | null {
  if (typeof header !== 'string') return null;
  const match = /^recipme\/(\d+)\.(\d+)\.(\d+)$/.exec(header.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function semverGte(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!;
  }
  return true;
}

/**
 * Express middleware factory — rejects with 422 UPGRADE_REQUIRED when
 * the request does not carry a sufficient `X-RecipMe-Client` header.
 */
export function requireClientVersion(
  minVersion = CATEGORY_WRITE_MIN_CLIENT_VERSION,
): RequestHandler {
  const min = parseClientVersion(`recipme/${minVersion}`);
  return (req, _res, next) => {
    const parsed = parseClientVersion(req.headers['x-recipme-client']);
    if (!parsed || !min || !semverGte(parsed, min)) {
      next(
        new AppError(
          422,
          'UPGRADE_REQUIRED',
          'This action requires a newer version of RecipMe — update the app on this device',
        ),
      );
      return;
    }
    next();
  };
}

/**
 * Recipe-write variant (design §3.3a layer 2): the gate applies only
 * when the payload ASSIGNS A NON-SEED category — seed-assigning writes
 * are the pre-5.1 behavior of every released client and must keep
 * working. Mounted after validation so `req.body.categoryId` is the
 * parsed value.
 */
export function requireClientVersionForCustomCategory(
  seedIds: readonly string[],
  minVersion = CATEGORY_WRITE_MIN_CLIENT_VERSION,
): RequestHandler {
  const min = parseClientVersion(`recipme/${minVersion}`);
  return (req, _res, next) => {
    const categoryId = (req.body as { categoryId?: unknown })?.categoryId;
    if (typeof categoryId !== 'string' || seedIds.includes(categoryId)) {
      next();
      return;
    }
    const parsed = parseClientVersion(req.headers['x-recipme-client']);
    if (!parsed || !min || !semverGte(parsed, min)) {
      next(
        new AppError(
          422,
          'UPGRADE_REQUIRED',
          'This action requires a newer version of RecipMe — update the app on this device',
        ),
      );
      return;
    }
    next();
  };
}
