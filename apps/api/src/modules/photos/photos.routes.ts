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
import type { LocalPhotoProvider } from './local-provider';
import { parseMultipartFile, sniffImageMime, validateImageBytes } from './multipart';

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

/** Hard cap for the extracted image bytes (the envelope cap lives in express.raw). */
const LOCAL_MAX_UPLOAD_BYTES = 12 * 1024 * 1024;

const forbidden = () => new AppError(403, 'PHOTO_UPLOAD_INVALID', 'Forbidden');
const notFoundPhoto = () => new AppError(404, 'PHOTO_NOT_FOUND', 'Photo not found');

/**
 * Dev-only binary receiver for LocalPhotoProvider — the API acts AS
 * the provider for local flows (the "never proxy binary" rule applies
 * to third-party providers; the local seam IS the provider). Mounted
 * only when PHOTO_PROVIDER=local AND NODE_ENV!=='production'.
 *
 * Security (P1-02): every request carries an unforgeable
 * generation-bound HMAC capability; POST additionally requires the
 * server-side grant to still be pending for that exact publicId, so
 * no arbitrary file can be planted. The multipart envelope is parsed
 * and ONLY the image bytes reach disk (P2-01).
 */
export function localUploadReceiver(
  provider: LocalPhotoProvider,
  isGrantEligible: (publicId: string) => Promise<boolean>,
): RequestHandler {
  return async (req, res) => {
    const publicId = decodeURIComponent(req.path.replace(/^\//, '').split('?')[0] ?? '');
    if (!publicId) throw notFoundPhoto();
    const cap = typeof req.query.cap === 'string' ? req.query.cap : undefined;

    if (req.method === 'GET') {
      if (!provider.checkCap('read', publicId, cap)) throw forbidden();
      const bytes = await provider.readAsset(publicId);
      if (!bytes) throw notFoundPhoto();
      res
        .status(200)
        .setHeader('content-type', sniffImageMime(bytes) ?? 'application/octet-stream')
        .send(bytes);
      return;
    }

    if (req.method === 'POST') {
      if (!provider.checkCap('upload', publicId, cap)) throw forbidden();
      if (!(await isGrantEligible(publicId))) {
        throw new AppError(409, 'PHOTO_GENERATION_RETIRED', 'Upload generation was retired');
      }
      const part = parseMultipartFile(
        req.body as Buffer,
        String(req.headers['content-type'] ?? ''),
      );
      if (!part || part.data.length === 0) {
        throw new AppError(422, 'PHOTO_UPLOAD_INVALID', 'Multipart file part missing');
      }
      if (part.data.length > LOCAL_MAX_UPLOAD_BYTES) {
        throw new AppError(413, 'PHOTO_UPLOAD_INVALID', 'Upload exceeds the size limit');
      }
      // Magic bytes alone do not establish validity — the container
      // must structurally parse (CRC-verified PNG chunks, JPEG walk to
      // EOI, exact-length RIFF/BMFF boxes) or the write is refused.
      if (!validateImageBytes(part.data)) {
        throw new AppError(422, 'PHOTO_UPLOAD_INVALID', 'File bytes are not a supported image');
      }
      await provider.receiveUpload(publicId, part.data);
      res.status(201).json({ publicId });
      return;
    }

    throw new AppError(405, 'PHOTO_UPLOAD_INVALID', 'Method not allowed');
  };
}
