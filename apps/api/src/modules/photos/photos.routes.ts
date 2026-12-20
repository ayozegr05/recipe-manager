import type { Request, RequestHandler, Response, Router } from 'express';
import {
  deletePhotoRequestSchema,
  photoIdSchema,
  recipeIdSchema,
  registerPhotoRequestSchema,
  signPhotoRequestSchema,
} from '@recipe-manager/shared';
import type { ZodType } from 'zod';
import { AppError, RequestExpiredError } from '../../core/errors';
import { toPublicRecipe } from '../recipes/recipe.model';
import type { PhotoProvider } from './photo-provider';
import { deletePhoto, registerPhoto, signPhotoUpload } from './photos.service';
import type { createLocalPhotoProvider } from './local-provider';

/**
 * Photo routes mounted inside the recipes router (Phase 4B) —
 * `/recipes/:id/photos[...]`, inheriting `noStore` + `requireAuth` and
 * the per-user write limiter from the parent. Provider is injected so
 * tests can substitute a deterministic fake.
 */
export function registerPhotoRoutes(
  router: Router,
  writeLimiter: RequestHandler,
  provider: PhotoProvider,
): void {
  const alive = (req: Request, res: Response) =>
    res.locals.responseTimedOut !== true && req.aborted !== true && !req.socket.destroyed;

  const validatePhoto = <T>(schema: ZodType<T>): RequestHandler => {
    return (req, _res, next) => {
      const result = schema.safeParse(req.body);
      if (!result.success) {
        next(
          new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid photo request body', {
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

  const paramPhotoId = (req: Request): string => {
    const parsed = photoIdSchema.safeParse(req.params.photoId);
    if (!parsed.success) throw new AppError(404, 'PHOTO_NOT_FOUND', 'Photo not found');
    return parsed.data;
  };

  const paramRecipeId = (req: Request): string => {
    const parsed = recipeIdSchema.safeParse(req.params.id);
    if (!parsed.success) throw new AppError(404, 'RECIPE_NOT_FOUND', 'Recipe not found');
    return parsed.data;
  };

  router.post(
    '/:id/photos/sign',
    writeLimiter,
    validatePhoto(signPhotoRequestSchema),
    async (req, res) => {
      if (!alive(req, res)) throw new RequestExpiredError();
      const { upload } = await signPhotoUpload(
        provider,
        req.auth!.userId,
        paramRecipeId(req),
        req.body.photoId,
      );
      if (!alive(req, res)) throw new RequestExpiredError();
      res.status(201).json({ upload });
    },
  );

  router.post(
    '/:id/photos',
    writeLimiter,
    validatePhoto(registerPhotoRequestSchema),
    async (req, res) => {
      if (!alive(req, res)) throw new RequestExpiredError();
      const { recipe, replayed } = await registerPhoto(
        provider,
        req.auth!.userId,
        paramRecipeId(req),
        req.body,
      );
      if (!alive(req, res)) throw new RequestExpiredError();
      if (replayed) {
        res.status(200).json({ recipe: toPublicRecipe(recipe), meta: { replayed: true } });
      } else {
        res.status(201).json({ recipe: toPublicRecipe(recipe) });
      }
    },
  );

  router.delete(
    '/:id/photos/:photoId',
    writeLimiter,
    validatePhoto(deletePhotoRequestSchema),
    async (req, res) => {
      if (!alive(req, res)) throw new RequestExpiredError();
      const photoId = paramPhotoId(req);
      await deletePhoto(provider, req.auth!.userId, paramRecipeId(req), photoId, req.body.baseRev);
      if (!alive(req, res)) throw new RequestExpiredError();
      res.status(204).end();
    },
  );
}

type LocalProvider = ReturnType<typeof createLocalPhotoProvider>;

/**
 * Dev-only binary receiver for LocalPhotoProvider — the API acts AS
 * the provider for local flows (the "never proxy binary" rule applies
 * to third-party providers; the local seam IS the provider). Mounted
 * only when PHOTO_PROVIDER=local; every write is path-confined by the
 * provider itself. `req.path` carries the URL-encoded publicId.
 */
export function localUploadReceiver(provider: LocalProvider): RequestHandler {
  return async (req, res) => {
    const publicId = decodeURIComponent(req.path.replace(/^\//, ''));
    if (!publicId) throw new AppError(404, 'PHOTO_NOT_FOUND', 'Photo not found');
    await provider.receiveUpload(publicId, req.body as Buffer);
    res.status(201).json({ publicId });
  };
}
