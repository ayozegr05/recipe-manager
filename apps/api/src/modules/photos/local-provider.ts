import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../../core/errors';
import type { PhotoAssetMeta, PhotoProvider, SignedUploadTarget } from './photo-provider';

/**
 * LocalPhotoProvider — env-gated dev/test seam (design §5.2, E4B.6):
 * enabled ONLY by explicit `PHOTO_PROVIDER=local` + `UPLOADS_DIR` +
 * `PHOTO_LOCAL_BASE_URL`. The API itself acts as the provider through
 * the dev-only receiver route; every publicId is confined inside
 * `UPLOADS_DIR` (path traversal is rejected before touching disk).
 */
interface LocalConfig {
  dir: string;
  baseUrl: string;
}

/** publicId chars are already constrained by the shared schema; keep a defense-in-depth check. */
const SAFE_PUBLIC_ID = /^[A-Za-z0-9_/-]+$/;

export function createLocalPhotoProvider(cfg: LocalConfig): PhotoProvider & {
  receiveUpload(publicId: string, body: Buffer): Promise<void>;
} {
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

  return {
    name: 'local',

    async signUpload({ publicId }): Promise<SignedUploadTarget> {
      // The upload URL is bound to the same generation-scoped path —
      // the receiver refuses any other shape. No secret fields exist
      // for the local provider; the binding is the path itself.
      confinedPath(publicId);
      return {
        url: `${base}/api/v1/dev-photo-uploads/${encodeURIComponent(publicId)}`,
        fields: {},
      };
    },

    /** Dev-only receiver target — accepts the raw binary, confined to UPLOADS_DIR. */
    async receiveUpload(publicId: string, body: Buffer): Promise<void> {
      if (body.length === 0) throw new AppError(422, 'PHOTO_UPLOAD_INVALID', 'Empty upload');
      const file = confinedPath(publicId);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, body, { flag: 'wx' }); // create-only: mirrors overwrite=false
    },

    async verify({ publicId }): Promise<PhotoAssetMeta | null> {
      try {
        const info = await stat(confinedPath(publicId));
        if (!info.isFile()) return null;
        return {
          url: `${base}/api/v1/dev-photo-uploads/${encodeURIComponent(publicId)}`,
          bytes: info.size,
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
