import { Router, type RequestHandler } from 'express';
import {
  createCategoryRequestSchema,
  updateCategoryRequestSchema,
  categoryStableIdSchema,
} from '@recipe-manager/shared';
import type { ZodType } from 'zod';
import { AppError } from '../../core/errors';
import { noStore } from '../../core/middleware/noStore';
import { requireAuth } from '../../core/middleware/requireAuth';
import { requireClientVersion } from '../../core/middleware/clientVersion';
import {
  createCategory,
  deleteCategory,
  listCategories,
  renameCategory,
} from './categories.service';
import { toPublicCategory } from './category.model';

/**
 * /api/v1/categories — Phase 5.1a (design §3.2). Owner-scoped exactly
 * like recipes: a foreign or seed stableId is indistinguishable from a
 * missing one on mutations (404, no existence leak). Mutations sit
 * behind the same per-user write limiter as the recipes lane and the
 * writer-side client-version gate (design §3.3a layer 2).
 */
export function createCategoriesRouter(writeLimiter: RequestHandler): Router {
  const router = Router();
  router.use(noStore, requireAuth);

  const validate = <T>(schema: ZodType<T>): RequestHandler => {
    return (req, _res, next) => {
      const result = schema.safeParse(req.body);
      if (!result.success) {
        next(
          new AppError(422, 'CATEGORY_VALIDATION_FAILED', 'Invalid category request body', {
            issues: result.error.issues.map((i) => ({
              path: i.path.join('.'),
              message: i.message,
            })),
          }),
        );
        return;
      }
      req.body = result.data;
      next();
    };
  };

  const paramStableId = (req: Parameters<RequestHandler>[0]): string => {
    const parsed = categoryStableIdSchema.safeParse(req.params.stableId);
    if (!parsed.success) throw new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');
    return parsed.data;
  };

  router.get('/', async (req, res, next) => {
    try {
      const items = await listCategories(req.auth!.userId);
      res.json({ items: items.map(toPublicCategory) });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/',
    writeLimiter,
    requireClientVersion(),
    validate(createCategoryRequestSchema),
    async (req, res, next) => {
      try {
        const doc = await createCategory(req.auth!.userId, req.body.name);
        res.status(201).json({ category: toPublicCategory(doc) });
      } catch (err) {
        next(err);
      }
    },
  );

  router.patch(
    '/:stableId',
    writeLimiter,
    requireClientVersion(),
    validate(updateCategoryRequestSchema),
    async (req, res, next) => {
      try {
        const doc = await renameCategory(req.auth!.userId, paramStableId(req), req.body.name);
        res.json({ category: toPublicCategory(doc) });
      } catch (err) {
        next(err);
      }
    },
  );

  router.delete('/:stableId', writeLimiter, requireClientVersion(), async (req, res, next) => {
    try {
      const reassignTo = typeof req.query.reassignTo === 'string' ? req.query.reassignTo : '';
      const result = await deleteCategory(req.auth!.userId, paramStableId(req), reassignTo);
      res.json({ reassigned: result.reassigned });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
