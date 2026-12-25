/**
 * Production wiring for the migration engine (Phase 4D.7) — binds the
 * granular transfer steps and the byte-provenance staging to the
 * engine's seams. Zero logic of its own: every handoff goes through
 * `authedRequest` so the owner fence, the 401 retry discipline and
 * the abort propagation come from the auth stack exactly like every
 * other authed call.
 *
 * The transcode seam is present ONLY under the dev flag
 * `EXPO_PUBLIC_PHOTO_UPLOAD_FORMAT=png` (design §6 P2-03) — it reads
 * the immutable staged snapshot, never the mutable original.
 */
import { getDefaultApiClient, type ApiClient } from '@/lib/api-client';
import { allowedUploadOrigins } from '../recipes/lib/photo-upload-config';
import {
  fetchMigrationRecipePhotoState,
  registerMigrationPhoto,
  signMigrationPhoto,
  uploadMigrationPhoto,
} from './recipe-photo-transfer';
import {
  createMigrationPhotoStaging,
  sha256Hex,
  transcodeSnapshotToPng,
  type MigrationPhotoStaging,
} from './migration-photo-staging';
import type { MigrationPhotoDeps } from './migration-engine';

export interface MigrationPhotosWiringOptions {
  api?: ApiClient;
  /** Bearer-bound request runner — the auth seam's `authedRequest`. */
  authedRequest<T>(run: (bearer: string) => Promise<T>): Promise<T>;
  staging?: MigrationPhotoStaging;
  uploadOrigins?: readonly string[];
  /** Test seam — override the dev-flag detection. */
  pngTranscodeEnabled?: boolean;
}

export function createMigrationPhotoDeps(opts: MigrationPhotosWiringOptions): MigrationPhotoDeps {
  const api = opts.api ?? getDefaultApiClient();
  const staging = opts.staging ?? createMigrationPhotoStaging();
  const origins = opts.uploadOrigins ?? allowedUploadOrigins();
  const pngEnabled =
    opts.pngTranscodeEnabled ?? process.env.EXPO_PUBLIC_PHOTO_UPLOAD_FORMAT === 'png';

  return {
    transfer: {
      sign: (input) =>
        opts.authedRequest((bearer) =>
          signMigrationPhoto({
            api,
            bearer,
            recipeId: input.recipeId,
            photoId: input.photoId,
            signal: input.signal,
          }),
        ),
      upload: (input) =>
        uploadMigrationPhoto({
          url: input.url,
          fields: input.fields,
          file: input.file,
          signal: input.signal,
          allowedUploadOrigins: origins,
        }),
      register: (input) =>
        opts.authedRequest((bearer) =>
          registerMigrationPhoto({
            api,
            bearer,
            recipeId: input.recipeId,
            photoId: input.photoId,
            publicId: input.publicId,
            baseRev: input.baseRev,
            signal: input.signal,
          }),
        ),
      getRecipe: (input) =>
        opts.authedRequest((bearer) =>
          fetchMigrationRecipePhotoState({
            api,
            bearer,
            recipeId: input.recipeId,
            signal: input.signal,
          }),
        ),
    },
    staging,
    sha256: sha256Hex,
    ...(pngEnabled
      ? {
          transcodeToPng: (input: { snapshotRef: string }) =>
            transcodeSnapshotToPng({ staging, snapshotRef: input.snapshotRef }),
        }
      : {}),
  };
}
