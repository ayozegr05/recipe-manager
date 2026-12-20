import { config } from '../../core/config';
import { AppError } from '../../core/errors';
import { createCloudinaryPhotoProvider } from './cloudinary-provider';
import { createLocalPhotoProvider, type LocalPhotoProvider } from './local-provider';

/**
 * `PhotoProvider` port (design §5.2). The server OWNS the storage
 * identity — `signUpload` receives the fully derived generation-scoped
 * publicId and returns only what the client needs to POST to the
 * provider host. Verified provider metadata (`verify`) is the ONLY
 * source of `url`/dimensions/bytes — never client input. `destroy` is
 * best-effort cleanup, always addressed to the exact generation.
 */
export interface SignedUploadTarget {
  url: string;
  fields: Record<string, string>;
}

export interface PhotoAssetMeta {
  url: string;
  width?: number | undefined;
  height?: number | undefined;
  bytes?: number | undefined;
}

export interface PhotoProvider {
  readonly name: 'cloudinary' | 'local';
  /** Signed upload params for the EXACT generation-scoped publicId — never a client path. */
  signUpload(p: { publicId: string }): Promise<SignedUploadTarget>;
  /** Provider-verified metadata for the asset at `publicId`, or null when absent. */
  verify(p: { publicId: string }): Promise<PhotoAssetMeta | null>;
  /** Best-effort asset removal; must tolerate "already gone" (destroy replay is a no-op). */
  destroy(p: { publicId: string }): Promise<void>;
}

/**
 * Generation-scoped storage identity (design §5.1): every upload
 * attempt gets its own immutable path, so a delayed destroy can only
 * ever hit the superseded generation — never a live replacement.
 */
export function derivePhotoPublicId(
  ownerId: string,
  recipeId: string,
  photoId: string,
  generation: string,
): string {
  return `recipme/${ownerId}/${recipeId}/${photoId}/${generation}`;
}

/** The recipe-scoped prefix a register payload must match before any provider lookup. */
export function photoBindingPrefix(ownerId: string, recipeId: string, photoId: string): string {
  return `recipme/${ownerId}/${recipeId}/${photoId}/`;
}

const providerUnavailable = (): AppError =>
  new AppError(
    503,
    'PHOTO_PROVIDER_UNAVAILABLE',
    'Photo provider is not configured on this deployment',
  );

/** Safe-fail provider: every method throws 503 — no silent fallback, no half-configured calls. */
function unavailableProvider(): PhotoProvider {
  const fail = () => Promise.reject(providerUnavailable());
  return { name: 'cloudinary', signUpload: fail, verify: fail, destroy: fail };
}

/**
 * Resolve the configured provider. `PHOTO_PROVIDER=local` selects the
 * env-gated dev impl (requires `UPLOADS_DIR`); anything else is
 * Cloudinary, which requires all three credentials. Missing config →
 * an unavailable provider that fails loudly per call, never silently.
 */
/**
 * Dev/test local seam — returns null when the provider is not local,
 * when NODE_ENV is production (hard refusal even with full config,
 * P1-02), or when the required env is incomplete. Single source for
 * both the service provider and the dev receiver mount.
 */
export function getLocalPhotoProvider(): LocalPhotoProvider | null {
  if (config.PHOTO_PROVIDER !== 'local' || config.NODE_ENV === 'production') return null;
  const secret = config.PHOTO_LOCAL_SECRET ?? config.JWT_SECRET;
  if (!config.UPLOADS_DIR || !config.PHOTO_LOCAL_BASE_URL || !secret) return null;
  return createLocalPhotoProvider({
    dir: config.UPLOADS_DIR,
    baseUrl: config.PHOTO_LOCAL_BASE_URL,
    secret,
  });
}

export function getPhotoProvider(): PhotoProvider {
  if (config.PHOTO_PROVIDER === 'local') {
    // The local dev seam can NEVER run in production — refuse loudly
    // even if every other env var is present (P1-02).
    return getLocalPhotoProvider() ?? unavailableProvider();
  }
  const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = config;
  if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) {
    return unavailableProvider();
  }
  return createCloudinaryPhotoProvider({
    cloudName: CLOUDINARY_CLOUD_NAME,
    apiKey: CLOUDINARY_API_KEY,
    apiSecret: CLOUDINARY_API_SECRET,
  });
}
