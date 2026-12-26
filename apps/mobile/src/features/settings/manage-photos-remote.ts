import { type ApiClient } from '@/lib/api-client';
import { fetchMigrationRecipePhotoState } from '../sync/recipe-photo-transfer';
import type { RemotePhotoVerifier } from './manage-photos';

/**
 * Production remote verification for "Manage local photos" (Phase
 * 4D.8, design §7.2 4D.5r2): recipe metadata alone is NEVER
 * sufficient — the concrete remote RESOURCE must be reachable.
 *
 * Two legs, both must pass:
 *
 *  (a) IDENTITY — a FRESH authed fetch of the recipe carries a photo
 *      whose `id` AND `publicId` both match the proof exactly. A
 *      deleted/replaced photo, a recipe owned by another user, or any
 *      fetch failure fails this leg.
 *
 *  (b) AVAILABILITY — a bounded probe of the photo's resolved URL: a
 *      range GET (`bytes=0-0`) with an explicit timeout. 2xx succeeds;
 *      any other status, network error or timeout fails. The body is
 *      never consumed — the probe reads headers only, so the transfer
 *      stays bounded even when the server ignores the range.
 *
 * There is no "metadata says it exists" shortcut, and the check is
 * freshness — never a lock on the server (design's honest limitation:
 * the remote photo could still be deleted after our last probe; the
 * user copy explains the deletion removes the LOCAL copy).
 */

export const PHOTO_PROBE_TIMEOUT_MS = 8_000;

/** Injectable probe transport — production uses expo/fetch. */
export type AssetProbe = (input: {
  url: string;
  timeoutMs: number;
}) => Promise<'ok' | 'unavailable'>;

export const expoAssetProbe: AssetProbe = async ({ url, timeoutMs }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { fetch: expoFetch } = await import('expo/fetch');
    const response = await expoFetch(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-0' },
      redirect: 'error',
      signal: controller.signal,
    });
    // 200 (range ignored) or 206 (range honored) — the asset is there.
    // Headers only: the body stream is never consumed.
    return response.status === 200 || response.status === 206 ? 'ok' : 'unavailable';
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
};

export function createRemotePhotoVerifier(opts: {
  api: ApiClient;
  /** Bearer-bound request runner — the auth seam's `authedRequest`. */
  authedRequest<T>(run: (bearer: string) => Promise<T>): Promise<T>;
  probe?: AssetProbe;
  probeTimeoutMs?: number;
}): RemotePhotoVerifier {
  const probe = opts.probe ?? expoAssetProbe;
  const timeoutMs = opts.probeTimeoutMs ?? PHOTO_PROBE_TIMEOUT_MS;
  return async ({ recipeId, remotePhotoId, publicId }) => {
    // Leg (a) — fresh metadata identity. Any failure is unverified.
    let assetUrl: string | null;
    try {
      const recipe = await opts.authedRequest((bearer) =>
        fetchMigrationRecipePhotoState({ api: opts.api, bearer, recipeId }),
      );
      const photo = recipe.photos.find((p) => p.id === remotePhotoId && p.publicId === publicId);
      assetUrl = photo?.url ?? null;
    } catch {
      return false;
    }
    if (assetUrl == null) return false;

    // Leg (b) — bounded availability probe of the concrete asset. A
    // probe transport failure is unavailability, never a rejection:
    // the verifier's contract is boolean, false being the safe side.
    try {
      return (await probe({ url: assetUrl, timeoutMs })) === 'ok';
    } catch {
      return false;
    }
  };
}
