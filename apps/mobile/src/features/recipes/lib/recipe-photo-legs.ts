import {
  recipeSchema,
  signPhotoResponseSchema,
  type Recipe,
  type SignPhotoResponse,
} from '@recipe-manager/shared';
import {
  abortError,
  DEFAULT_DEADLINE_MS,
  type ApiClient,
  type ResponseSchema,
} from '@/lib/api-client';
import {
  assertUploadUrl,
  buildPhotoUploadFormData,
  dispatchProviderUpload,
  expoUploadTransport,
  measurePayloadBytes,
  uploadDeadlineMs,
  type ProviderUploadTransport,
} from './recipe-photo-upload';

/**
 * Neutral photo-transfer legs (Phase 4F.1, design 4F §4) — the
 * sign/upload/register/delete/probe steps as SEPARATE operations,
 * extracted verbatim from the migration transfer module so BOTH the
 * migration engine and the remote store's photo ops consume the same
 * transport guarantees (PR #48): allowlisted provider origin, one
 * size-proportional deadline on the upload leg, caller signal aborts
 * every leg, uncertainty is honest — a transport failure or deadline
 * after bytes may have landed means "outcome unknown" and the caller
 * reconciles, never assumes.
 *
 * Nothing here decides state transitions — callers own their journals
 * and intents; this module only moves bytes and reports outcomes.
 */

export interface PhotoLegSignInput {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  photoId: string;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface PhotoLegGrant {
  url: string;
  fields: Record<string, string>;
  publicId: string;
  /** The generation embedded as the publicId's last path segment. */
  generation: string;
}

/** The generation is the last publicId segment by contract (§5.1). */
export function generationOfPublicId(publicId: string): string {
  const idx = publicId.lastIndexOf('/');
  return idx >= 0 ? publicId.slice(idx + 1) : publicId;
}

/** sign — allocates a fresh server-side generation + pending grant. */
export async function signPhotoLeg(input: PhotoLegSignInput): Promise<PhotoLegGrant> {
  const { upload } = await input.api.send<SignPhotoResponse>({
    method: 'POST',
    path: `/recipes/${input.recipeId}/photos/sign`,
    body: { photoId: input.photoId },
    bearer: input.bearer,
    schema: signPhotoResponseSchema,
    signal: input.signal,
    deadlineMs: input.deadlineMs ?? DEFAULT_DEADLINE_MS,
  });
  return {
    url: upload.url,
    fields: upload.fields,
    publicId: upload.publicId,
    generation: generationOfPublicId(upload.publicId),
  };
}

export interface PhotoLegUploadInput {
  /** Exact origins the provider upload URL may target — required. */
  allowedUploadOrigins: readonly string[];
  url: string;
  fields: Record<string, string>;
  /**
   * The frozen per-attempt payload — a private per-attempt file whose
   * content is immutable for the whole transport read BY CONSTRUCTION
   * (written once, never rewritten).
   */
  file: { uri: string; name: string; mimeType: string };
  signal?: AbortSignal;
  deadlineMs?: number;
  transport?: ProviderUploadTransport;
}

/**
 * upload — POSTs the frozen payload to the allowlisted provider host.
 * Resolves ONLY on a 2xx acceptance; rejects `ApiError(
 * PHOTO_PROVIDER_REJECTED)` on a provider refusal, `ApiTimeoutError`
 * on the deadline, abortError on the caller signal and
 * `ApiNetworkError` otherwise — every non-2xx outcome after the
 * handoff is potentially uncertain server-side and must be
 * reconciled, never assumed either way.
 */
export async function uploadPhotoLeg(input: PhotoLegUploadInput): Promise<void> {
  // Proportional to the frozen payload size (see uploadDeadlineMs) —
  // this deadline covers ONLY the provider-upload leg; sign/register
  // keep their own api-client deadlines. An explicit override wins.
  const deadlineMs = input.deadlineMs ?? uploadDeadlineMs(measurePayloadBytes(input.file.uri));
  const transport = input.transport ?? expoUploadTransport;
  const uploadUrl = assertUploadUrl(input.url, input.allowedUploadOrigins, {
    dev: typeof __DEV__ !== 'undefined' && __DEV__,
  });

  if (input.signal?.aborted) throw abortError();
  const form = buildPhotoUploadFormData(input.fields, input.file);
  await dispatchProviderUpload({
    transport,
    url: uploadUrl.toString(),
    form,
    signal: input.signal,
    deadlineMs,
  });
}

const recipeEnvelopeSchema: ResponseSchema<{ recipe: Recipe; meta?: { replayed?: boolean } }> = {
  safeParse: (v) => {
    const envelope = v as { recipe?: unknown; meta?: { replayed?: unknown } } | null;
    const recipe = recipeSchema.safeParse(envelope?.recipe);
    if (!recipe.success) return { success: false };
    return {
      success: true,
      data: {
        recipe: recipe.data,
        ...(envelope?.meta?.replayed === true ? { meta: { replayed: true as const } } : {}),
      },
    };
  },
};

export interface PhotoLegRegisterInput {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  photoId: string;
  publicId: string;
  baseRev: number;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface PhotoLegRegisterResult {
  recipe: Recipe;
  replayed: boolean;
}

/**
 * register — binds the verified provider asset inside the server's
 * atomic commit. Rejections callers discriminate: `ApiError` 409
 * `PHOTO_GENERATION_RETIRED` (grant consumed/retired — re-sign within
 * the attempt bound), 409 `RECIPE_VERSION_CONFLICT` carrying the
 * current recipe in `details` (foreign-vs-own subdoc reconcile), 422
 * `PHOTO_UPLOAD_INVALID` (verify failed — terminal for these bytes),
 * timeout/network — outcome unknown, reconcile by probe.
 */
export async function registerPhotoLeg(
  input: PhotoLegRegisterInput,
): Promise<PhotoLegRegisterResult> {
  const registered = await input.api.send<{ recipe: Recipe; meta?: { replayed?: boolean } }>({
    method: 'POST',
    path: `/recipes/${input.recipeId}/photos`,
    body: { photoId: input.photoId, publicId: input.publicId, baseRev: input.baseRev },
    bearer: input.bearer,
    schema: recipeEnvelopeSchema,
    signal: input.signal,
    deadlineMs: input.deadlineMs ?? DEFAULT_DEADLINE_MS,
  });
  return { recipe: registered.recipe, replayed: registered.meta?.replayed === true };
}

const recipeOnlyEnvelopeSchema: ResponseSchema<{ recipe: Recipe }> = {
  safeParse: (v) => {
    const recipe = recipeSchema.safeParse((v as { recipe?: unknown } | null)?.recipe);
    if (!recipe.success) return { success: false };
    return { success: true, data: { recipe: recipe.data } };
  },
};

/**
 * The reconcile probe — a plain authenticated GET. Read-only: it may
 * run in any state (evidence gathering never mutates anything
 * server-side).
 */
export async function fetchRecipePhotoStateLeg(input: {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  signal?: AbortSignal;
  deadlineMs?: number;
}): Promise<Recipe> {
  const out = await input.api.send<{ recipe: Recipe }>({
    method: 'GET',
    path: `/recipes/${input.recipeId}`,
    bearer: input.bearer,
    schema: recipeOnlyEnvelopeSchema,
    signal: input.signal,
    deadlineMs: input.deadlineMs ?? DEFAULT_DEADLINE_MS,
  });
  return out.recipe;
}

export interface PhotoLegDeleteInput {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  photoId: string;
  baseRev: number;
  signal?: AbortSignal;
  deadlineMs?: number;
}

/**
 * delete — removes the photo subdoc inside the server's atomic fence
 * (`rev: baseRev` in the commit filter, 4B). Rejections callers
 * discriminate: 409 `RECIPE_VERSION_CONFLICT` carrying the current
 * recipe in `details` (foreign write — never auto-replay), 404
 * `PHOTO_NOT_FOUND`/`RECIPE_NOT_FOUND` post-commit (already absent —
 * the desired end state), 410 `RECIPE_GONE`, timeout/network —
 * outcome unknown, reconcile by probe.
 */
export async function deletePhotoLeg(input: PhotoLegDeleteInput): Promise<void> {
  // Contract verified (photos.routes.ts): success is `204` with NO
  // body — the post-delete state is established by probe, never by
  // echo. No schema: the api-client returns undefined for 2xx.
  await input.api.send<void>({
    method: 'DELETE',
    path: `/recipes/${input.recipeId}/photos/${input.photoId}`,
    body: { baseRev: input.baseRev },
    bearer: input.bearer,
    signal: input.signal,
    deadlineMs: input.deadlineMs ?? DEFAULT_DEADLINE_MS,
  });
}

/** The injectable seam the store consumes — production binds the real legs. */
export interface PhotoLegs {
  sign(input: PhotoLegSignInput): Promise<PhotoLegGrant>;
  upload(input: PhotoLegUploadInput): Promise<void>;
  register(input: PhotoLegRegisterInput): Promise<PhotoLegRegisterResult>;
  fetchState(input: {
    api: ApiClient;
    bearer: string;
    recipeId: string;
    signal?: AbortSignal;
    deadlineMs?: number;
  }): Promise<Recipe>;
  delete(input: PhotoLegDeleteInput): Promise<void>;
}

export const productionPhotoLegs: PhotoLegs = {
  sign: signPhotoLeg,
  upload: uploadPhotoLeg,
  register: registerPhotoLeg,
  fetchState: fetchRecipePhotoStateLeg,
  delete: deletePhotoLeg,
};
