import { Router, type RequestHandler } from 'express';
import {
  createRecipeRequestSchema,
  deleteRecipeRequestSchema,
  restoreRecipeRequestSchema,
  updateRecipeRequestSchema,
  recipeIdSchema,
  SEED_CATEGORY_IDS,
} from '@recipe-manager/shared';
import type { ZodType } from 'zod';
import { AppError, RequestExpiredError } from '../../core/errors';
import { requireClientVersionForCustomCategory } from '../../core/middleware/clientVersion';
import { noStore } from '../../core/middleware/noStore';
import { requireAuth } from '../../core/middleware/requireAuth';
import {
  RECIPE_FEED_DEFAULT_LIMIT,
  RECIPE_FEED_MAX_LIMIT,
  RECIPE_LIST_DEFAULT_LIMIT,
  RECIPE_LIST_MAX_LIMIT,
  createRecipe,
  deleteRecipe,
  getChanges,
  getRecipe,
  getSyncHead,
  listRecipes,
  restoreRecipe,
  updateRecipe,
} from './recipes.service';
import { toPublicRecipe } from './recipe.model';
import { getPhotoProvider, type PhotoProvider } from '../photos/photo-provider';
import { registerPhotoRoutes } from '../photos/photos.routes';

/**
 * /api/v1/recipes — Phase 4A (+4B photo subroutes). Every route is
 * owner-scoped (`ownerId = req.auth.userId`) — a foreign id returns
 * 404, never a leak. Recipe payloads are account data → noStore.
 * Mutating verbs sit behind the per-user write limiter.
 */
export function createRecipesRouter(
  writeLimiter: RequestHandler,
  photoProvider?: PhotoProvider,
): Router {
  const router = Router();
  router.use(noStore, requireAuth);

  /** Liveness gate — a dead socket/timed-out request must not consume a reply. */
  const alive = (req: Parameters<RequestHandler>[0], res: Parameters<RequestHandler>[1]) =>
    res.locals.responseTimedOut !== true && req.aborted !== true && !req.socket.destroyed;

  /**
   * Recipe-module validation — same zod discipline as `validateBody`,
   * but the contract's dedicated code/status (422
   * RECIPE_VALIDATION_FAILED, design §4.1). Details expose
   * paths+messages only, never submitted values.
   */
  const validateRecipe = <T>(schema: ZodType<T>): RequestHandler => {
    return (req, _res, next) => {
      const result = schema.safeParse(req.body);
      if (!result.success) {
        next(
          new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid recipe request body', {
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

  const paramId = (req: Parameters<RequestHandler>[0]): string => {
    const parsed = recipeIdSchema.safeParse(req.params.id);
    if (!parsed.success) throw new AppError(404, 'RECIPE_NOT_FOUND', 'Recipe not found');
    return parsed.data;
  };

  const intParam = (raw: unknown, fallback: number, max: number): number => {
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > max) {
      throw new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid pagination parameter');
    }
    return n;
  };

  // Static routes MUST be declared before /:id.
  router.get('/sync-head', async (req, res) => {
    const head = await getSyncHead(req.auth!.userId);
    if (!alive(req, res)) throw new RequestExpiredError();
    res.json(head);
  });

  router.get('/changes', async (req, res) => {
    const sinceRaw = req.query.since;
    const since = sinceRaw === undefined ? 0 : Number(sinceRaw);
    if (!Number.isInteger(since) || since < 0) {
      throw new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid since parameter');
    }
    const limit = intParam(req.query.limit, RECIPE_FEED_DEFAULT_LIMIT, RECIPE_FEED_MAX_LIMIT);
    const page = await getChanges(req.auth!.userId, since, limit);
    if (!alive(req, res)) throw new RequestExpiredError();
    res.json(page);
  });

  router.get('/', async (req, res) => {
    const limit = intParam(req.query.limit, RECIPE_LIST_DEFAULT_LIMIT, RECIPE_LIST_MAX_LIMIT);
    const favoriteRaw = req.query.favorite;
    const favorite =
      favoriteRaw === undefined
        ? undefined
        : favoriteRaw === 'true'
          ? true
          : favoriteRaw === 'false'
            ? false
            : (() => {
                throw new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid favorite filter');
              })();
    const categoryRaw = req.query.category;
    const category =
      categoryRaw === undefined
        ? undefined
        : // Widened in Phase 5.1a — customs are valid filter values; the
          // query is a read-only equality match, so format validation
          // suffices (a nonexistent id simply matches nothing).
          String(categoryRaw).trim().length >= 1 && String(categoryRaw).length <= 64
          ? String(categoryRaw)
          : (() => {
              throw new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid category filter');
            })();
    const cursor = req.query.cursor === undefined ? undefined : String(req.query.cursor);
    const q = req.query.q === undefined ? undefined : String(req.query.q).slice(0, 200);
    const page = await listRecipes(req.auth!.userId, {
      limit,
      cursor,
      q,
      favorite,
      category,
    });
    if (!alive(req, res)) throw new RequestExpiredError();
    res.json(page);
  });

  router.post(
    '/',
    writeLimiter,
    validateRecipe(createRecipeRequestSchema),
    requireClientVersionForCustomCategory(SEED_CATEGORY_IDS),
    async (req, res) => {
      // Liveness gate BEFORE the mutation — a dead request must not dispatch a write (3E hygiene).
      if (!alive(req, res)) throw new RequestExpiredError();
      const { recipe, replayed } = await createRecipe(req.auth!.userId, req.body);
      if (!alive(req, res)) throw new RequestExpiredError();
      if (replayed) {
        res.status(200).json({ recipe: toPublicRecipe(recipe), meta: { replayed: true } });
      } else {
        res.status(201).json({ recipe: toPublicRecipe(recipe) });
      }
    },
  );

  router.get('/:id', async (req, res) => {
    const id = paramId(req);
    const recipe = await getRecipe(req.auth!.userId, id);
    if (!alive(req, res)) throw new RequestExpiredError();
    res.json({ recipe: toPublicRecipe(recipe) });
  });

  router.patch(
    '/:id',
    writeLimiter,
    validateRecipe(updateRecipeRequestSchema),
    requireClientVersionForCustomCategory(SEED_CATEGORY_IDS),
    async (req, res) => {
      const id = paramId(req);
      if (!alive(req, res)) throw new RequestExpiredError();
      const recipe = await updateRecipe(req.auth!.userId, id, req.body);
      if (!alive(req, res)) throw new RequestExpiredError();
      res.json({ recipe: toPublicRecipe(recipe) });
    },
  );

  router.delete(
    '/:id',
    writeLimiter,
    validateRecipe(deleteRecipeRequestSchema),
    async (req, res) => {
      const id = paramId(req);
      if (!alive(req, res)) throw new RequestExpiredError();
      await deleteRecipe(req.auth!.userId, id, req.body.baseRev);
      if (!alive(req, res)) throw new RequestExpiredError();
      res.status(204).end();
    },
  );

  router.post(
    '/:id/restore',
    writeLimiter,
    validateRecipe(restoreRecipeRequestSchema),
    async (req, res) => {
      const id = paramId(req);
      if (!alive(req, res)) throw new RequestExpiredError();
      const recipe = await restoreRecipe(req.auth!.userId, id, req.body.baseRev);
      if (!alive(req, res)) throw new RequestExpiredError();
      res.json({ recipe: toPublicRecipe(recipe) });
    },
  );

  // Phase 4B — /:id/photos/sign | /:id/photos | /:id/photos/:photoId
  registerPhotoRoutes(router, writeLimiter, photoProvider ?? getPhotoProvider());

  return router;
}
