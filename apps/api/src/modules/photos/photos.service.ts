import { randomUUID } from 'node:crypto';
import type { RegisterPhotoRequest, SignedUpload } from '@recipe-manager/shared';
import { AppError } from '../../core/errors';
import { logger } from '../../core/logger';
import { Recipe, toPublicRecipe, type RecipeDocument } from '../recipes/recipe.model';
import { classifyActiveMiss, commitRecipeWrite } from '../recipes/recipes.service';
import { derivePhotoPublicId, photoBindingPrefix, type PhotoProvider } from './photo-provider';

/**
 * Photo lifecycle service (Phase 4B, design §5). Every mutating step
 * shares the recipe commit unit — the generation grant is eligibility
 * state INSIDE the document, so registration and cleanup can never
 * disagree about which generation is attachable or destroyable.
 */

export const RECIPE_PHOTO_LIMIT = 3;
/** Bound on the grant array — photos are capped at 3, grants are cheap bookkeeping. */
const MAX_PENDING_GRANTS = 8;

const gone = () => new AppError(410, 'RECIPE_GONE', 'Recipe was deleted');
const notFound = () => new AppError(404, 'RECIPE_NOT_FOUND', 'Recipe not found');
const retired = () =>
  new AppError(409, 'PHOTO_GENERATION_RETIRED', 'Upload generation was retired');
const invalid = () => new AppError(422, 'PHOTO_UPLOAD_INVALID', 'Upload could not be verified');

export interface RegisterPhotoResult {
  recipe: RecipeDocument;
  replayed: boolean;
}

/**
 * Sign — allocates an immutable generation and persists a `pending`
 * grant atomically (older pending grants for the same photoId retire
 * in the same update). BOOKKEEPING ONLY: `timestamps:false` — no rev,
 * updatedAt or changeSeq movement, no feed event (design §5.1, Rev
 * 4.4). The signed params authorize exactly the derived
 * generation-scoped publicId, create-only (overwrite=false).
 */
export async function signPhotoUpload(
  provider: PhotoProvider,
  ownerId: string,
  recipeId: string,
  photoId: string,
): Promise<{ upload: SignedUpload }> {
  const doc = await Recipe.findOne({ _id: recipeId, ownerId }).select(
    'deletedAt photos pendingUploads',
  );
  if (!doc) throw notFound();
  if (doc.deletedAt != null) throw gone();
  if (doc.photos.length >= RECIPE_PHOTO_LIMIT) {
    throw new AppError(422, 'PHOTO_LIMIT_REACHED', 'A recipe holds at most 3 photos');
  }

  const generation = randomUUID();
  const grantAt = new Date();
  const publicId = derivePhotoPublicId(ownerId, recipeId, photoId, generation);
  // Pipeline update: retire older pending grants for this photoId AND
  // append the new one in a single atomic write (a $push + arrayFilter
  // $set on the same root path is a Mongo conflict). `timestamps:false`
  // keeps this bookkeeping invisible to updatedAt (Rev 4.4).
  const granted = await Recipe.updateOne(
    {
      _id: recipeId,
      ownerId,
      deletedAt: null,
      [`pendingUploads.${MAX_PENDING_GRANTS - 1}`]: { $exists: false },
    },
    [
      {
        $set: {
          pendingUploads: {
            $concatArrays: [
              {
                $map: {
                  input: '$pendingUploads',
                  as: 'g',
                  in: {
                    $cond: [
                      {
                        $and: [
                          { $eq: ['$$g.photoId', photoId] },
                          { $eq: ['$$g.status', 'pending'] },
                        ],
                      },
                      { $mergeObjects: ['$$g', { status: 'retired' }] },
                      '$$g',
                    ],
                  },
                },
              },
              [{ photoId, generation, publicId, status: 'pending', at: grantAt }],
            ],
          },
        },
      },
    ],
    { updatePipeline: true, timestamps: false },
  );
  if (granted.matchedCount === 0) {
    // Lost a delete race between the pre-read and the grant write.
    await classifyActiveMiss(ownerId, recipeId);
  }

  const target = await provider.signUpload({ publicId });
  return { upload: { url: target.url, fields: target.fields, publicId } };
}

/**
 * Register — binds a provider-VERIFIED asset to the recipe inside the
 * atomic commit. Grant eligibility is re-proven in the conditional
 * write itself, so a verify that finishes after a second sign retired
 * the generation still fails `PHOTO_GENERATION_RETIRED` at commit —
 * never at verify time (Rev 4.4). `url`/dims come from `verify()`,
 * never the payload. Replay of the SAME `{photoId, publicId}` is
 * idempotent; a different publicId for an existing photoId conflicts.
 */
export async function registerPhoto(
  provider: PhotoProvider,
  ownerId: string,
  recipeId: string,
  payload: RegisterPhotoRequest,
): Promise<RegisterPhotoResult> {
  const { photoId, publicId, baseRev } = payload;
  const doc = await Recipe.findOne({ _id: recipeId, ownerId });
  if (!doc) throw notFound();
  if (doc.deletedAt != null) throw gone();

  const existing = doc.photos.find((p) => p.id === photoId);
  if (existing) {
    if (existing.publicId === publicId) return { recipe: doc, replayed: true };
    throw new AppError(409, 'RECIPE_VERSION_CONFLICT', 'photoId is already registered', {
      recipe: toPublicRecipe(doc),
    });
  }
  // The payload's publicId must target THIS owner/recipe/photo —
  // pattern check before any provider lookup (foreign-asset probe).
  if (!publicId.startsWith(photoBindingPrefix(ownerId, recipeId, photoId))) throw invalid();
  // Early grant read — the authoritative check is inside the commit.
  const grant = doc.pendingUploads.find(
    (g) => g.photoId === photoId && g.publicId === publicId && g.status === 'pending',
  );
  if (!grant) throw retired();

  const meta = await provider.verify({ publicId });
  if (!meta) throw invalid();

  const committed = await commitRecipeWrite({
    ownerId,
    kind: 'updated',
    write: (session) =>
      Recipe.findOneAndUpdate(
        {
          _id: recipeId,
          ownerId,
          rev: baseRev,
          deletedAt: null,
          'photos.id': { $ne: photoId },
          [`photos.${RECIPE_PHOTO_LIMIT - 1}`]: { $exists: false },
          pendingUploads: {
            $elemMatch: { photoId, publicId, status: 'pending' },
          },
        },
        {
          $push: {
            photos: {
              id: photoId,
              url: meta.url,
              publicId,
              provider: provider.name,
              ...(meta.width != null ? { width: meta.width } : {}),
              ...(meta.height != null ? { height: meta.height } : {}),
              ...(meta.bytes != null ? { bytes: meta.bytes } : {}),
            },
          },
          $pull: { pendingUploads: { photoId, publicId } },
          $inc: { rev: 1 },
        },
        { returnDocument: 'after', session },
      ),
  });
  if (committed) return { recipe: committed.recipe, replayed: false };

  // Conditional write missed — classify by re-reading the record.
  const after = await Recipe.findOne({ _id: recipeId, ownerId });
  if (!after) throw notFound();
  if (after.deletedAt != null) throw gone();
  const nowExisting = after.photos.find((p) => p.id === photoId);
  if (nowExisting?.publicId === publicId) return { recipe: after, replayed: true };
  if (nowExisting) {
    throw new AppError(409, 'RECIPE_VERSION_CONFLICT', 'photoId is already registered', {
      recipe: toPublicRecipe(after),
    });
  }
  const stillPending = after.pendingUploads.some(
    (g) => g.photoId === photoId && g.publicId === publicId && g.status === 'pending',
  );
  if (!stillPending) throw retired();
  if (after.photos.length >= RECIPE_PHOTO_LIMIT) {
    throw new AppError(422, 'PHOTO_LIMIT_REACHED', 'A recipe holds at most 3 photos');
  }
  throw new AppError(409, 'RECIPE_VERSION_CONFLICT', 'Recipe was modified concurrently', {
    recipe: toPublicRecipe(after),
  });
}

/**
 * Delete — fenced `$pull` of the subdoc (and any pending grants for the
 * photoId) inside the commit tx. `provider.destroy` runs ONLY after a
 * successful commit, best-effort, addressed to the exact generation's
 * publicId — a delayed destroy can never reach a newer upload, which
 * always lives under a different generation.
 */
export async function deletePhoto(
  provider: PhotoProvider,
  ownerId: string,
  recipeId: string,
  photoId: string,
  baseRev: number,
): Promise<void> {
  const doc = await Recipe.findOne({ _id: recipeId, ownerId }).select(
    'deletedAt photos coverPhotoId',
  );
  if (!doc) throw notFound();
  if (doc.deletedAt != null) throw gone();
  const sub = doc.photos.find((p) => p.id === photoId);
  if (!sub) throw new AppError(404, 'PHOTO_NOT_FOUND', 'Photo not found');

  const committed = await commitRecipeWrite({
    ownerId,
    kind: 'updated',
    write: (session) =>
      Recipe.findOneAndUpdate(
        { _id: recipeId, ownerId, rev: baseRev, deletedAt: null, 'photos.id': photoId },
        {
          $pull: { photos: { id: photoId }, pendingUploads: { photoId } },
          ...(doc.coverPhotoId === photoId ? { $unset: { coverPhotoId: '' } } : {}),
          $inc: { rev: 1 },
        },
        { returnDocument: 'after', session },
      ),
  });
  if (!committed) {
    // Same classification path as register: the photo may already be gone.
    const after = await Recipe.findOne({ _id: recipeId, ownerId });
    if (!after) throw notFound();
    if (after.deletedAt != null) throw gone();
    if (!after.photos.some((p) => p.id === photoId)) {
      throw new AppError(404, 'PHOTO_NOT_FOUND', 'Photo not found');
    }
    throw new AppError(409, 'RECIPE_VERSION_CONFLICT', 'Recipe was modified concurrently', {
      recipe: toPublicRecipe(after),
    });
  }

  try {
    await provider.destroy({ publicId: sub.publicId });
  } catch (err) {
    // Best-effort by contract — the committed delete already happened.
    logger.warn({ err, recipeId, photoId }, 'photo destroy failed after commit (orphan asset)');
  }
}
