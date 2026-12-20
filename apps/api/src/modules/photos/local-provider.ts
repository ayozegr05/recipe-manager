import { createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../core/errors';
import { validateImageBytes } from './multipart';
import type { PhotoAssetMeta, PhotoProvider, SignedUploadTarget } from './photo-provider';

/**
 * LocalPhotoProvider — env-gated dev/test seam (design §5.2, E4B.6):
 * enabled ONLY by explicit `PHOTO_PROVIDER=local` + `UPLOADS_DIR` +
 * `PHOTO_LOCAL_BASE_URL` and NEVER in production (see
 * `getPhotoProvider`). The API acts as the provider through a
 * dev-only receiver; every publicId is confined inside `UPLOADS_DIR`.
 *
 * Uploads and reads carry an unforgeable, generation-bound HMAC
 * capability (`upload`/`read` scoped to the exact publicId, which
 * already contains owner/recipe/photoId/generation). The receiver
 * additionally requires the server-side grant to still be pending
 * — the capability alone cannot create arbitrary files (P1-02).
 *
 * READ-CAPABILITY LIFETIME: `read.<hmac>` is embedded in the stored
 * asset URL by verify() and lives as long as the asset itself — it
 * has no expiry and there is deliberately NO refresh protocol in
 * Phase 4B (destroying the photo removes the file; the token then
 * just 404s). This is acceptable because the seam is dev/test-only
 * and hard-refused in production; production reads use the provider's
 * own CDN URLs. Upload capabilities, by contrast, are additionally
 * bound by the pending-grant lifecycle (consume/retire/expire).
 */
export interface LocalProviderConfig {
  dir: string;
  baseUrl: string;
  /** HMAC key for capabilities — `PHOTO_LOCAL_SECRET` or `JWT_SECRET`. */
  secret: string;
}

export interface LocalPhotoProvider extends PhotoProvider {
  /** Dev receiver target — stores bytes create-only, confined to dir. */
  receiveUpload(publicId: string, body: Buffer): Promise<void>;
  /** Dev receiver read — returns stored bytes or null. */
  readAsset(publicId: string): Promise<Buffer | null>;
  /** Verify a capability token of `kind` ('upload'|'read') for publicId. */
  checkCap(kind: 'upload' | 'read', publicId: string, cap: string | undefined): boolean;
}

/** publicId chars are already constrained by the shared schema; keep a defense-in-depth check. */
const SAFE_PUBLIC_ID = /^[A-Za-z0-9_/-]+$/;

const b64url = (buf: Buffer): string =>
  buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function createLocalPhotoProvider(cfg: LocalProviderConfig): LocalPhotoProvider {
  const root = path.resolve(cfg.dir);
  const base = cfg.baseUrl.replace(/\/+$/, '');

  /** Resolve `publicId` to a file strictly inside UPLOADS_DIR — or refuse. */
  const confinedPath = (publicId: string): string => {
    if (!SAFE_PUBLIC_ID.test(publicId) || publicId.includes('..')) {
      throw new AppError(422, 'PHOTO_UPLOAD_INVALID', 'Invalid publicId');
    }
    const file = path.resolve(root, `${publicId}.bin`);
    if (file !== root && !file.startsWith(root + path.sep)) {
      throw new AppError(422, 'PHOTO_UPLOAD_INVALID', 'Invalid publicId');
    }
    return file;
  };

  const capFor = (kind: 'upload' | 'read', publicId: string): string =>
    `${kind}.${b64url(createHmac('sha256', cfg.secret).update(`${kind}.${publicId}`).digest())}`;

  const assetUrl = (publicId: string): string =>
    `${base}/api/v1/dev-photo-uploads/${encodeURIComponent(publicId)}`;

  return {
    name: 'local',

    async signUpload({ publicId }): Promise<SignedUploadTarget> {
      confinedPath(publicId);
      // The upload capability is bound to the exact generation-scoped
      // publicId — unforgeable without the server secret (P1-02).
      return {
        url: `${assetUrl(publicId)}?cap=${encodeURIComponent(capFor('upload', publicId))}`,
        fields: {},
      };
    },

    checkCap(kind, publicId, cap): boolean {
      if (!cap || !cap.startsWith(`${kind}.`)) return false;
      const expected = capFor(kind, publicId);
      const a = Buffer.from(cap);
      const b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    },

    /** Create-only store — mirrors `overwrite=false`. An existing file is left untouched. */
    async receiveUpload(publicId: string, body: Buffer): Promise<void> {
      if (body.length === 0) throw new AppError(422, 'PHOTO_UPLOAD_INVALID', 'Empty upload');
      const file = confinedPath(publicId);
      await mkdir(path.dirname(file), { recursive: true });
      try {
        await writeFile(file, body, { flag: 'wx' });
      } catch (err) {
        // Re-upload of the same generation is an idempotent retry —
        // the stored bytes are already the create-only target.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
    },

    async readAsset(publicId: string): Promise<Buffer | null> {
      try {
        return await readFile(confinedPath(publicId));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },

    async verify({ publicId }): Promise<PhotoAssetMeta | null> {
      try {
        const bytes = await readFile(confinedPath(publicId));
        // A stored asset must ALSO survive real decode — bytes that
        // reached disk by any path (planted file, pre-validation
        // upload) can never be registered (P2-01).
        if (!validateImageBytes(bytes)) return null;
        return {
          url: `${assetUrl(publicId)}?cap=${encodeURIComponent(capFor('read', publicId))}`,
          bytes: bytes.length,
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
      }
    },

    async destroy({ publicId }): Promise<void> {
      try {
        await unlink(confinedPath(publicId));
      } catch (err) {
        // Already gone is a successful cleanup (idempotent destroy).
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
    },
  };
}
