import {
  recipeSchema,
  signPhotoResponseSchema,
  type Recipe,
  type SignPhotoResponse,
} from '@recipe-manager/shared';
import {
  abortError,
  ApiError,
  ApiNetworkError,
  ApiTimeoutError,
  DEFAULT_DEADLINE_MS,
  type ApiClient,
  type ResponseSchema,
} from '@/lib/api-client';
import {
  assertUploadUrl,
  buildPhotoUploadFormData,
  expoUploadTransport,
  measurePayloadBytes,
  uploadDeadlineMs,
  type ProviderUploadTransport,
} from '../recipes/lib/recipe-photo-upload';

/**
 * Granular migration photo transfer (Phase 4D.6, design §6) — the
 * sign/upload/register steps as SEPARATE operations so the migration
 * engine can re-evaluate its live authorization predicate immediately
 * before EVERY transport handoff and journal every boundary in
 * between. Same transport guarantees as `uploadRecipePhoto`:
 * allowlisted provider origin, one deadline per leg, caller signal
 * aborts both legs, uncertainty is honest — a transport failure or
 * deadline after bytes may have landed means "outcome unknown" and
 * the caller reconciles through the journaled attempts, never
 * assumes.
 *
 * Nothing here decides state transitions — the engine owns the
 * journal; this module only moves bytes and reports outcomes.
 */

export interface MigrationPhotoSignInput {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  photoId: string;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface MigrationPhotoGrant {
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
export async function signMigrationPhoto(
  input: MigrationPhotoSignInput,
): Promise<MigrationPhotoGrant> {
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

export interface MigrationPhotoUploadInput {
  /** Exact origins the provider upload URL may target — required. */
  allowedUploadOrigins: readonly string[];
  url: string;
  fields: Record<string, string>;
  /**
   * The frozen per-attempt payload — a private per-attempt file whose
   * content is immutable for the whole transport read BY CONSTRUCTION
   * (written once, never rewritten; design §6 URI fallback).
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
export async function uploadMigrationPhoto(input: MigrationPhotoUploadInput): Promise<void> {
  // Proportional to the frozen payload size (see uploadDeadlineMs) —
  // this deadline covers ONLY the provider-upload leg; sign/register
  // keep their own api-client deadlines. An explicit override wins.
  const deadlineMs = input.deadlineMs ?? uploadDeadlineMs(measurePayloadBytes(input.file.uri));
  const transport = input.transport ?? expoUploadTransport;
  const uploadUrl = assertUploadUrl(input.url, input.allowedUploadOrigins, {
    dev: typeof __DEV__ !== 'undefined' && __DEV__,
  });

  if (input.signal?.aborted) throw abortError();
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  input.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ApiTimeoutError(deadlineMs));
    }, deadlineMs);
  });
  timedOut.catch(() => {});

  try {
    const form = buildPhotoUploadFormData(input.fields, input.file);

    const exchange = async () => {
      try {
        return await transport(uploadUrl.toString(), {
          method: 'POST',
          body: form,
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (err) {
        if (input.signal?.aborted) throw abortError();
        throw err instanceof ApiTimeoutError ? err : new ApiNetworkError();
      }
    };
    const res = await Promise.race([exchange(), timedOut]);
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError(res.status, 'PHOTO_PROVIDER_REJECTED');
    }
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onExternalAbort);
  }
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

export interface MigrationPhotoRegisterInput {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  photoId: string;
  publicId: string;
  baseRev: number;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface MigrationPhotoRegisterResult {
  recipe: Recipe;
  replayed: boolean;
}

/**
 * register — binds the verified provider asset inside the server's
 * atomic commit. Rejections the engine discriminates: `ApiError` 409
 * `PHOTO_GENERATION_RETIRED` (grant consumed/retired — re-sign within
 * the attempt bound), 409 `RECIPE_VERSION_CONFLICT` carrying the
 * current recipe in `details` (foreign-vs-own subdoc reconcile), 422
 * `PHOTO_UPLOAD_INVALID` (verify failed — terminal for these bytes),
 * timeout/network — outcome unknown, reconcile by probe.
 */
export async function registerMigrationPhoto(
  input: MigrationPhotoRegisterInput,
): Promise<MigrationPhotoRegisterResult> {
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

/**
 * The reconcile probe — a plain authenticated GET. Read-only: it may
 * run even for a revoked run (evidence gathering never mutates
 * anything server-side).
 */
export async function fetchMigrationRecipePhotoState(input: {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  signal?: AbortSignal;
  deadlineMs?: number;
}): Promise<Recipe> {
  const envelopeSchema: ResponseSchema<{ recipe: Recipe }> = {
    safeParse: (v) => {
      const recipe = recipeSchema.safeParse((v as { recipe?: unknown } | null)?.recipe);
      if (!recipe.success) return { success: false };
      return { success: true, data: { recipe: recipe.data } };
    },
  };
  const out = await input.api.send<{ recipe: Recipe }>({
    method: 'GET',
    path: `/recipes/${input.recipeId}`,
    bearer: input.bearer,
    schema: envelopeSchema,
    signal: input.signal,
    deadlineMs: input.deadlineMs ?? DEFAULT_DEADLINE_MS,
  });
  return out.recipe;
}
