/**
 * Granular migration photo transfer (Phase 4D.6, design §6) — the
 * migration-facing view over the NEUTRAL photo legs extracted in
 * Phase 4F.1 (`recipes/lib/recipe-photo-legs.ts`). The migration
 * engine consumes the same single implementation as the remote
 * store's photo ops: allowlisted provider origin, size-proportional
 * upload deadline, caller signal aborts every leg, honest
 * uncertainty. This module only re-exports under the migration
 * vocabulary — zero behavior change, zero duplicated logic.
 *
 * Nothing here decides state transitions — the engine owns the
 * journal; the legs only move bytes and report outcomes.
 */

import {
  fetchRecipePhotoStateLeg,
  generationOfPublicId,
  registerPhotoLeg,
  signPhotoLeg,
  uploadPhotoLeg,
  type PhotoLegGrant,
  type PhotoLegRegisterInput,
  type PhotoLegRegisterResult,
  type PhotoLegSignInput,
  type PhotoLegUploadInput,
} from '../recipes/lib/recipe-photo-legs';

export { generationOfPublicId };

export type MigrationPhotoSignInput = PhotoLegSignInput;
export type MigrationPhotoGrant = PhotoLegGrant;
export type MigrationPhotoUploadInput = PhotoLegUploadInput;
export type MigrationPhotoRegisterInput = PhotoLegRegisterInput;
export type MigrationPhotoRegisterResult = PhotoLegRegisterResult;

/** sign — allocates a fresh server-side generation + pending grant. */
export const signMigrationPhoto = signPhotoLeg;

/**
 * upload — POSTs the frozen payload to the allowlisted provider host.
 * Resolves ONLY on a 2xx acceptance; rejects `ApiError(
 * PHOTO_PROVIDER_REJECTED)` on a provider refusal, `ApiTimeoutError`
 * on the deadline, abortError on the caller signal and
 * `ApiNetworkError` otherwise — every non-2xx outcome after the
 * handoff is potentially uncertain server-side and must be
 * reconciled, never assumed either way.
 */
export const uploadMigrationPhoto = uploadPhotoLeg;

/**
 * register — binds the verified provider asset inside the server's
 * atomic commit. Rejections the engine discriminates: `ApiError` 409
 * `PHOTO_GENERATION_RETIRED` (grant consumed/retired — re-sign within
 * the attempt bound), 409 `RECIPE_VERSION_CONFLICT` carrying the
 * current recipe in `details` (foreign-vs-own subdoc reconcile), 422
 * `PHOTO_UPLOAD_INVALID` (verify failed — terminal for these bytes),
 * timeout/network — outcome unknown, reconcile by probe.
 */
export const registerMigrationPhoto = registerPhotoLeg;

/**
 * The reconcile probe — a plain authenticated GET. Read-only: it may
 * run even for a revoked run (evidence gathering never mutates
 * anything server-side).
 */
export const fetchMigrationRecipePhotoState = fetchRecipePhotoStateLeg;
