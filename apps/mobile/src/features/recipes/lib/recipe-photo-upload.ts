import {
  recipeSchema,
  signPhotoResponseSchema,
  type Recipe,
  type SignPhotoResponse,
} from '@recipe-manager/shared';
import {
  abortError,
  ApiConfigError,
  ApiError,
  ApiNetworkError,
  ApiTimeoutError,
  DEFAULT_DEADLINE_MS,
  type ApiClient,
  type ResponseSchema,
} from '@/lib/api-client';

/**
 * Recipe photo upload helper (Phase 4B, design §5.3):
 *   sign → POST binary DIRECT to the provider host → register.
 *
 * Guarantees:
 *  - The provider URL returned by sign is validated against an explicit
 *    allowlist of origins BEFORE any byte is dispatched — a tampered
 *    `upload.url` (SSRF-shaped) is rejected client-side (E4B.7).
 *  - Credentials never leave the API: the provider POST carries the
 *    signed form fields only, no Authorization header.
 *  - One deadline covers the provider upload; caller signal aborts both
 *    legs. API legs reuse the api-client deadline/abort discipline.
 *  - Uncertainty is honest: a transport failure or deadline AFTER the
 *    provider accepted bytes means "outcome unknown" — the caller must
 *    reconcile (GET the recipe or retry register; the server-side
 *    register is idempotent by `{photoId, publicId}`).
 */

export interface PhotoFileInput {
  /** Local file URI (e.g. from the picker pipeline) — sent as multipart `file`. */
  uri: string;
  name?: string;
  mimeType?: string;
}

export interface ProviderUploadTransport {
  (
    url: string,
    init: { method: 'POST'; body: FormData; redirect: 'error'; signal: AbortSignal },
  ): Promise<{ status: number }>;
}

/** Default provider transport — `expo/fetch`, no credentials, redirects refused. */
export const expoUploadTransport: ProviderUploadTransport = async (url, init) => {
  const { fetch: expoFetch } = await import('expo/fetch');
  const res = await expoFetch(url, init as never);
  return { status: res.status };
};

export interface UploadRecipePhotoOptions {
  api: ApiClient;
  bearer: string;
  recipeId: string;
  photoId: string;
  baseRev: number;
  file: PhotoFileInput;
  /** Exact origins the provider upload URL may target — required, never inferred. */
  allowedUploadOrigins: readonly string[];
  transport?: ProviderUploadTransport;
  signal?: AbortSignal;
  deadlineMs?: number;
}

export interface UploadRecipePhotoResult {
  recipe: Recipe;
  replayed: boolean;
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

const PRIVATE_LAN_HOST = [
  /^localhost$/i,
  /^127\.\d+\.\d+\.\d+$/,
  /^10\.\d+\.\d+\.\d+$/,
  /^192\.168\.\d+\.\d+$/,
  /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/,
];

/**
 * Validates the server-issued provider URL BEFORE dispatch: HTTPS
 * everywhere (HTTP only for dev builds on private networks — the local
 * provider seam) AND the exact origin must be caller-allowlisted.
 */
export function assertUploadUrl(
  raw: string,
  allowedOrigins: readonly string[],
  opts: { dev: boolean },
): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ApiConfigError('Provider upload URL is not a valid URL');
  }
  const schemeOk =
    url.protocol === 'https:' ||
    (opts.dev && url.protocol === 'http:' && PRIVATE_LAN_HOST.some((re) => re.test(url.hostname)));
  if (!schemeOk) throw new ApiConfigError('Provider upload URL has an untrusted scheme');
  if (!allowedOrigins.includes(url.origin)) {
    throw new ApiConfigError('Provider upload URL targets an untrusted host');
  }
  return url;
}

/**
 * sign → upload → register. The photoId/publicId bound at sign time is
 * echoed verbatim to register — the server re-proves the grant inside
 * its atomic commit, so a stale or foreign upload is rejected there.
 */
export async function uploadRecipePhoto(
  opts: UploadRecipePhotoOptions,
): Promise<UploadRecipePhotoResult> {
  const deadlineMs = opts.deadlineMs ?? DEFAULT_DEADLINE_MS;
  const transport = opts.transport ?? expoUploadTransport;

  const { upload } = await opts.api.send<SignPhotoResponse>({
    method: 'POST',
    path: `/recipes/${opts.recipeId}/photos/sign`,
    body: { photoId: opts.photoId },
    bearer: opts.bearer,
    schema: signPhotoResponseSchema,
    signal: opts.signal,
    deadlineMs,
  });

  const uploadUrl = assertUploadUrl(upload.url, opts.allowedUploadOrigins, {
    dev: typeof __DEV__ !== 'undefined' && __DEV__,
  });

  if (opts.signal?.aborted) throw abortError();
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  opts.signal?.addEventListener('abort', onExternalAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ApiTimeoutError(deadlineMs));
    }, deadlineMs);
  });
  timedOut.catch(() => {});

  try {
    const form = new FormData();
    for (const [key, value] of Object.entries(upload.fields)) form.append(key, value);
    form.append('file', {
      uri: opts.file.uri,
      name: opts.file.name ?? 'photo.jpg',
      type: opts.file.mimeType ?? 'image/jpeg',
    } as unknown as Blob);

    const exchange = async () => {
      try {
        return await transport(uploadUrl.toString(), {
          method: 'POST',
          body: form,
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (err) {
        if (opts.signal?.aborted) throw abortError();
        throw err instanceof ApiTimeoutError ? err : new ApiNetworkError();
      }
    };
    const res = await Promise.race([exchange(), timedOut]);
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError(res.status, 'PHOTO_PROVIDER_REJECTED');
    }
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onExternalAbort);
  }

  const registered = await opts.api.send<{ recipe: Recipe; meta?: { replayed?: boolean } }>({
    method: 'POST',
    path: `/recipes/${opts.recipeId}/photos`,
    body: { photoId: opts.photoId, publicId: upload.publicId, baseRev: opts.baseRev },
    bearer: opts.bearer,
    schema: recipeEnvelopeSchema,
    signal: opts.signal,
    deadlineMs,
  });
  return { recipe: registered.recipe, replayed: registered.meta?.replayed === true };
}
