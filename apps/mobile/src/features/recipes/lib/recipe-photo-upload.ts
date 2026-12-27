import { File } from 'expo-file-system';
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

/**
 * Size-proportional upload deadline (Phase 4E follow-up, analysis
 * `phase-4e-upload-timeout-analysis.md`). The fixed 15 s deadline is
 * blind to payload size: a photo needing more than ~95 KB/s of real
 * bandwidth can NEVER finish inside it, so on slow networks every
 * attempt timed out identically until `MAX_PHOTO_ATTEMPTS` exhaustion
 * — a permanent dead end for large photos, with orphaned provider
 * bytes per failed attempt.
 *
 * Budget decomposition — every term explicit and auditable:
 *  - `UPLOAD_FLOOR_BANDWIDTH_BPS` 20 KB/s: worst-case still-usable
 *    mobile link (congested edge / poor signal). Slower than that,
 *    multi-MB transfers are effectively impossible anyway and the
 *    honest failure path (bounded retries) is the right outcome.
 *  - `UPLOAD_DEADLINE_MARGIN_MS` 5 s: multipart framing, server-side
 *    receive+write time and the response round-trip over the same
 *    slow link — the transfer estimate covers payload bytes only.
 *  - `UPLOAD_MIN_DEADLINE_MS` 15 s: never less than the legacy fixed
 *    deadline — zero regression for small payloads or fast networks.
 *  - `UPLOAD_MAX_DEADLINE_MS` 120 s: the deadline must stay a real
 *    bound — a stalled connection may not hold a photo hostage.
 *    Photos up to ~2.3 MB are fully covered at floor bandwidth;
 *    larger ones get best-effort within the same hard cap. Worst-case
 *    hold per photo is 3 attempts × 120 s, still far inside the
 *    server-side grant TTL (1 h), so grant expiry semantics are
 *    untouched.
 *
 * Applies ONLY to the provider-upload leg: sign/register are small
 * JSON RPCs that keep the shared api-client deadline.
 */
export const UPLOAD_FLOOR_BANDWIDTH_BPS = 20 * 1024;
export const UPLOAD_DEADLINE_MARGIN_MS = 5_000;
export const UPLOAD_MIN_DEADLINE_MS = 15_000;
export const UPLOAD_MAX_DEADLINE_MS = 120_000;

/**
 * Deadline for a payload of `payloadBytes`, clamped into
 * [UPLOAD_MIN_DEADLINE_MS, UPLOAD_MAX_DEADLINE_MS]. Unknown or invalid
 * sizes fall back to the legacy fixed deadline — never worse than the
 * pre-existing contract. Pure, so the math is directly testable.
 */
export function uploadDeadlineMs(payloadBytes: number | null | undefined): number {
  if (payloadBytes == null || !(payloadBytes > 0)) return DEFAULT_DEADLINE_MS;
  const transferMs = Math.ceil((payloadBytes / UPLOAD_FLOOR_BANDWIDTH_BPS) * 1000);
  return Math.min(
    UPLOAD_MAX_DEADLINE_MS,
    Math.max(UPLOAD_MIN_DEADLINE_MS, transferMs + UPLOAD_DEADLINE_MARGIN_MS),
  );
}

/**
 * Exact size of the frozen payload file. The measured file IS the
 * immutable staged/per-attempt blob handed to the transport, so a
 * measurement at dispatch time cannot disagree with the bytes sent.
 * Any failure (missing file, unreadable native handle) degrades to
 * `null` → legacy deadline — measurement must never break an upload
 * that the fixed deadline would have attempted.
 */
export function measurePayloadBytes(uri: string): number | null {
  try {
    const size = new File(uri).size;
    return typeof size === 'number' && size > 0 ? size : null;
  } catch {
    return null;
  }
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
 * Builds the signed multipart payload with a bytes-capable file part.
 *
 * Why not the React Native `{ uri, name, type }` convention: expo/fetch
 * converts FormData through `convertFormDataAsync`, which supports
 * strings, Blobs and objects exposing a `bytes()` method (expo's own
 * converter contract, exercised in expo's test suite). The RN `{uri}`
 * shape is rejected with `Unsupported FormDataPart implementation`
 * BEFORE any network access — bytes never leave the device
 * (expo/expo#33134, physical-acceptance finding 4D.7 3-A).
 *
 * The part is a plain object implementing that contract: `bytes()`
 * lazily streams the REAL file bytes through expo-file-system at
 * dispatch time — never a copy detached from the frozen per-attempt
 * payload — while `name`/`type` control the multipart framing exactly
 * as before. Nothing here downgrades failures: a read error rejects
 * the dispatch promise like any transport failure.
 */
export function buildPhotoUploadFormData(
  fields: Record<string, string>,
  file: { uri: string; name: string; mimeType: string },
): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  const filePart = {
    bytes: (): Promise<Uint8Array> => new File(file.uri).bytes(),
    name: file.name,
    type: file.mimeType,
  };
  form.append('file', filePart as unknown as Blob);
  return form;
}

/**
 * Provider upload dispatch — a THREE-way race between the transport,
 * the deadline timer and the caller's abort signal as independent
 * promises (audit P2, PR #48). Cancellation and the deadline must
 * never depend on the transport honouring the AbortSignal it was
 * handed: a transport that ignores the signal can no longer hold the
 * operation hostage until the deadline — with the size-proportional
 * deadline that could mean up to 120 s — nor convert a cancelled
 * operation into a late success, because the signal is re-checked
 * before any result is accepted and a resolution landing after
 * cancellation is vetoed into `abortError()`.
 *
 * The abort is still propagated to the transport's own signal
 * (best-effort socket teardown — bytes already in flight are exactly
 * why outcomes after the handoff stay uncertain server-side and are
 * reconciled, never assumed). Timers and listeners are cleaned up on
 * every path and losing promises are swallow-guarded, so no unhandled
 * rejection can escape. Outcome classification is unchanged:
 * `ApiTimeoutError` on the deadline, `ApiNetworkError` on transport
 * failure, `ApiError(PHOTO_PROVIDER_REJECTED)` on a non-2xx provider
 * answer, `abortError()` on caller cancellation.
 */
export async function dispatchProviderUpload(d: {
  transport: ProviderUploadTransport;
  url: string;
  form: FormData;
  signal?: AbortSignal;
  deadlineMs: number;
}): Promise<void> {
  if (d.signal?.aborted) throw abortError();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onExternalAbort: (() => void) | undefined;

  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new ApiTimeoutError(d.deadlineMs));
    }, d.deadlineMs);
  });
  timedOut.catch(() => {});

  const externallyAborted = new Promise<never>((_, reject) => {
    onExternalAbort = () => {
      controller.abort();
      reject(abortError());
    };
    d.signal?.addEventListener('abort', onExternalAbort, { once: true });
  });
  externallyAborted.catch(() => {});

  try {
    const exchange = (async () => {
      try {
        return await d.transport(d.url, {
          method: 'POST',
          body: d.form,
          redirect: 'error',
          signal: controller.signal,
        });
      } catch (err) {
        if (d.signal?.aborted) throw abortError();
        throw err instanceof ApiTimeoutError ? err : new ApiNetworkError();
      }
    })();
    exchange.catch(() => {});
    const res = await Promise.race([exchange, timedOut, externallyAborted]);
    // Late-result veto: a transport resolving after the caller
    // cancelled must never convert the operation into a success.
    if (d.signal?.aborted) throw abortError();
    if (res.status < 200 || res.status >= 300) {
      throw new ApiError(res.status, 'PHOTO_PROVIDER_REJECTED');
    }
  } finally {
    clearTimeout(timer);
    if (onExternalAbort) d.signal?.removeEventListener('abort', onExternalAbort);
  }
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
  // Upload leg only: proportional to the frozen payload size — an
  // explicit `deadlineMs` override still wins verbatim (seam contract).
  const uploadLegDeadlineMs =
    opts.deadlineMs ?? uploadDeadlineMs(measurePayloadBytes(opts.file.uri));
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
  const form = buildPhotoUploadFormData(upload.fields, {
    uri: opts.file.uri,
    name: opts.file.name ?? 'photo.jpg',
    mimeType: opts.file.mimeType ?? 'image/jpeg',
  });
  await dispatchProviderUpload({
    transport,
    url: uploadUrl.toString(),
    form,
    signal: opts.signal,
    deadlineMs: uploadLegDeadlineMs,
  });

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
