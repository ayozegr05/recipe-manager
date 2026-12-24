// Shared deterministic harness pieces for photo-transfer tests
// (photo-transfer-test.ts + migration-engine-test.ts integration block).
import { createHash } from 'crypto';
import { ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
import type { FakeRecipesBackend } from '@/test-utils/fake-recipes-backend';
import type { MigrationPhotoDeps } from '@/features/sync/migration-engine';
import type { LocalRecipe } from '@/features/recipes/data/local-recipe';
import { draftToRecipe, emptyDraft } from '@/features/recipes/lib/recipe-draft';

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function bytesOf(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

// ── In-memory provenance staging ─────────────────────────────────────
// originals = the mutable "recipe-photos" directory content; blobs =
// the private per-attempt write-once staging. Tests can substitute or
// tamper either side independently.
export function memoryStaging() {
  const originals = new Map<string, Uint8Array>();
  const blobs = new Map<string, Uint8Array>();
  return {
    originals,
    blobs,
    staging: {
      async readOriginalBytes(fileName: string): Promise<Uint8Array> {
        const bytes = originals.get(fileName);
        if (bytes == null) throw new Error(`missing ${fileName}`);
        return bytes;
      },
      async stage(blobKey: string, bytes: Uint8Array): Promise<void> {
        if (blobs.has(blobKey)) throw new Error('write-once');
        blobs.set(blobKey, bytes);
      },
      async readStaged(blobKey: string): Promise<Uint8Array | null> {
        return blobs.get(blobKey) ?? null;
      },
      stagedUri(blobKey: string): string {
        return `staging://${blobKey}`;
      },
      async discard(blobKey: string): Promise<boolean> {
        blobs.delete(blobKey);
        return true;
      },
      async listStaged(): Promise<readonly string[]> {
        return [...blobs.keys()];
      },
    } as MigrationPhotoDeps['staging'],
  };
}
export type MemoryStaging = ReturnType<typeof memoryStaging>;

// ── Gated transfer seam over the fake backend ────────────────────────
export function fakeTransfer(backend: FakeRecipesBackend, ms: MemoryStaging) {
  const gates = {
    holdUploads: false,
    uploadFailTimes: 0,
    uploadUncertainTimes: 0,
    registerUncertainTimes: 0,
    registerFailWith: null as null | 'network',
    deferRegisterCommitTimes: 0,
    signFailTimes: 0,
    getFailTimes: 0,
    /** Test hook — when set, the upload fake tampers the staged blob
     *  AFTER reading its bytes (a concurrent-writer interleaving). */
    tamperPayloadAfterRead: false,
  };
  /** Server-still-processing simulation: the client gets a timeout
   *  NOW, but the commit only lands when the test releases it — the
   *  late-landing race the probes cannot rule out. */
  const deferredRegisterCommits: (() => void)[] = [];
  const heldUploads: {
    input: { fields: Record<string, string> };
    finish: (mode: 'ok' | 'uncertain') => void;
  }[] = [];
  const calls = {
    sign: [] as { recipeId: string; photoId: string }[],
    upload: [] as { publicId: string; bytes: Uint8Array }[],
    register: [] as { recipeId: string; photoId: string; publicId: string; baseRev: number }[],
    get: 0,
  };
  const bytesForUri = (uri: string): Uint8Array => {
    const key = uri.replace('staging://', '');
    const bytes = ms.blobs.get(key);
    if (bytes == null) throw new Error(`transport read of missing blob ${key}`);
    return bytes;
  };
  const transfer: MigrationPhotoDeps['transfer'] = {
    async sign(input) {
      calls.sign.push({ recipeId: input.recipeId, photoId: input.photoId });
      if (gates.signFailTimes > 0) {
        gates.signFailTimes -= 1;
        throw new ApiNetworkError();
      }
      return backend.signPhotoGrant(input.recipeId, input.photoId);
    },
    async upload(input) {
      const publicId = input.fields.public_id!;
      const bytes = bytesForUri(input.file.uri);
      calls.upload.push({ publicId, bytes });
      if (gates.uploadFailTimes > 0) {
        gates.uploadFailTimes -= 1;
        throw new ApiNetworkError(); // clean refusal — nothing landed
      }
      const land = () => backend.providerAssets.set(publicId, bytes);
      const maybeTamper = () => {
        if (gates.tamperPayloadAfterRead) {
          const key = input.file.uri.replace('staging://', '');
          ms.blobs.set(key, bytesOf('tampered-payload'));
        }
      };
      if (!gates.holdUploads) {
        if (input.signal?.aborted) {
          const err = new Error('aborted');
          err.name = 'AbortError';
          throw err;
        }
        if (gates.uploadUncertainTimes > 0) {
          gates.uploadUncertainTimes -= 1;
          land();
          throw new ApiTimeoutError(5000); // bytes landed, outcome lost
        }
        land();
        maybeTamper();
        return;
      }
      // Held — the test completes the underlying operation explicitly;
      // an abort detaches the waiter while the bytes may still land.
      await new Promise<void>((resolve, reject) => {
        const item = { detached: false, landed: false };
        heldUploads.push({
          input,
          finish: (mode) => {
            if (!item.landed) {
              land();
              item.landed = true;
            }
            if (item.detached) return; // waiter gone — bytes land silently
            if (mode === 'ok') {
              maybeTamper();
              resolve();
            } else {
              reject(new ApiTimeoutError(5000));
            }
          },
        });
        input.signal?.addEventListener(
          'abort',
          () => {
            item.detached = true;
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true },
        );
      });
    },
    async register(input) {
      calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      if (gates.registerFailWith === 'network') {
        throw new ApiNetworkError(); // nothing proven either way
      }
      if (gates.deferRegisterCommitTimes > 0) {
        gates.deferRegisterCommitTimes -= 1;
        // The server is STILL PROCESSING: timeout for the client now,
        // the commit lands only when the test flushes it.
        deferredRegisterCommits.push(() => {
          backend.registerPhoto(input.recipeId, {
            photoId: input.photoId,
            publicId: input.publicId,
            baseRev: input.baseRev,
          });
        });
        throw new ApiTimeoutError(5000);
      }
      const result = backend.registerPhoto(input.recipeId, {
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      if (gates.registerUncertainTimes > 0) {
        gates.registerUncertainTimes -= 1;
        // The commit already happened server-side — only the response
        // is lost (the late-landing scenario).
        throw new ApiTimeoutError(5000);
      }
      return result;
    },
    async getRecipe(input) {
      calls.get += 1;
      if (gates.getFailTimes > 0) {
        gates.getFailTimes -= 1;
        throw new ApiNetworkError();
      }
      const out = await backend.get('bearer', input.recipeId);
      return out.recipe;
    },
  };
  return { transfer, gates, heldUploads, calls, deferredRegisterCommits };
}
export type FakeTransfer = ReturnType<typeof fakeTransfer>;

let n = 0;
export function makePhotoRecipe(
  title: string,
  photoCount: number,
): { recipe: LocalRecipe; files: { fileName: string; bytes: Uint8Array }[] } {
  const body = draftToRecipe({
    ...emptyDraft(),
    title,
    categoryId: 'mains',
    difficulty: 'easy',
    prepMinutes: '10',
    cookMinutes: '',
    ingredients: [{ id: 'i', customName: 'X', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's', text: 'Do it.' }],
  });
  n += 1;
  const id = `local-${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const files: { fileName: string; bytes: Uint8Array }[] = [];
  const photos = [];
  for (let i = 0; i < photoCount; i += 1) {
    const fileName = `${String(n).padStart(8, '0')}-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}.jpg`;
    files.push({ fileName, bytes: bytesOf(`jpeg-bytes-of-${id}-photo-${i}`) });
    photos.push({ id: `${id}-p${i + 1}`, fileName });
  }
  return {
    recipe: {
      ...body,
      id,
      ...(photos.length > 0 ? { photos, coverPhotoId: photos[0]!.id } : {}),
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    },
    files,
  };
}
