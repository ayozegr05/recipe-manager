import { createHash } from 'node:crypto';
import type { PhotoAssetMeta, PhotoProvider, SignedUploadTarget } from './photo-provider';

/**
 * CloudinaryPhotoProvider — signed direct uploads, Admin API
 * verify/destroy (design §5.2). The API secret is used ONLY inside
 * signature computation and HTTP Basic auth — it is never logged,
 * returned, or placed in a signed-upload field.
 *
 * Upload signature (per Cloudinary docs): SHA-1 hex of all params to
 * sign, alphabetized `k=v` joined with `&`, with the API secret
 * appended — NOT sent to the client separately. `overwrite=false`
 * makes every signed upload create-only: a replayed signature can
 * never replace an existing asset (E4B.16).
 */

interface CloudinaryConfig {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

const API_TIMEOUT_MS = 10_000;

function cloudinarySignature(params: Record<string, string>, apiSecret: string): string {
  const toSign =
    Object.keys(params)
      .sort()
      .map((k) => `${k}=${params[k]}`)
      .join('&') + apiSecret;
  return createHash('sha1').update(toSign).digest('hex');
}

export function createCloudinaryPhotoProvider(cfg: CloudinaryConfig): PhotoProvider {
  const apiBase = `https://api.cloudinary.com/v1_1/${encodeURIComponent(cfg.cloudName)}`;
  const basicAuth = `Basic ${Buffer.from(`${cfg.apiKey}:${cfg.apiSecret}`).toString('base64')}`;

  return {
    name: 'cloudinary',

    async signUpload({ publicId }): Promise<SignedUploadTarget> {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const toSign: Record<string, string> = {
        overwrite: 'false',
        public_id: publicId,
        timestamp,
      };
      return {
        url: `${apiBase}/image/upload`,
        fields: {
          ...toSign,
          api_key: cfg.apiKey,
          signature: cloudinarySignature(toSign, cfg.apiSecret),
        },
      };
    },

    async verify({ publicId }): Promise<PhotoAssetMeta | null> {
      const res = await fetch(`${apiBase}/resources/image/upload/${encodeURIComponent(publicId)}`, {
        headers: { Authorization: basicAuth, Accept: 'application/json' },
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Cloudinary verify failed: HTTP ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      // Bind the returned metadata to the requested path — a provider
      // response describing a DIFFERENT asset is treated as absent.
      if (body.public_id !== publicId || typeof body.secure_url !== 'string') return null;
      return {
        url: body.secure_url,
        ...(typeof body.width === 'number' ? { width: body.width } : {}),
        ...(typeof body.height === 'number' ? { height: body.height } : {}),
        ...(typeof body.bytes === 'number' ? { bytes: body.bytes } : {}),
      };
    },

    async destroy({ publicId }): Promise<void> {
      const res = await fetch(`${apiBase}/image/destroy`, {
        method: 'POST',
        headers: {
          Authorization: basicAuth,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ public_id: publicId, invalidate: true }),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`Cloudinary destroy failed: HTTP ${res.status}`);
      const body = (await res.json()) as Record<string, unknown>;
      // 'ok' and 'not found' both settle the cleanup — destroy replay
      // is an idempotent no-op, never an error escalation.
      if (body.result !== 'ok' && body.result !== 'not found') {
        throw new Error('Cloudinary destroy returned an unexpected result');
      }
    },
  };
}
