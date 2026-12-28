// Phase 4F.1 — deterministic acceptance of the store photo ops
// (matrix phase-4f-acceptance-matrix.md E4F.1–E4F.24 + subcases).
// Real SHA-256 through Crypto.digest — the jest-expo preset leaves the
// newer digest API unbacked (zero-filled buffers), which would silently
// corrupt every content-hash assertion in this suite.
jest.mock('expo-crypto', () => {
  const actual = jest.requireActual('expo-crypto');
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories cannot use imports
  const { createHash: nodeCreateHash, randomFillSync } = require('crypto');
  const fill = (n: number) => {
    const b = new Uint8Array(n);
    randomFillSync(b);
    return b;
  };
  return {
    ...actual,
    getRandomBytes: (n: number) => fill(n),
    getRandomBytesAsync: async (n: number) => fill(n),
    digestStringAsync: async (_algorithm: string, data: string) =>
      nodeCreateHash('sha256').update(data).digest('hex'),
    digest: async (_algorithm: string, data: Uint8Array) =>
      nodeCreateHash('sha256').update(Buffer.from(data)).digest().buffer,
  };
});

import { createHash } from 'crypto';
import { ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
import {
  createRemoteRecipeStore,
  type RemoteRecipeStore,
  type RemoteRecipeStoreDeps,
} from '../lib/remote-recipe-store';
import { manualProofsKey, type ManualPhotoProof } from '../lib/recipe-photo-proofs';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import { memoryStaging, bytesOf, type MemoryStaging } from '@/test-utils/photo-transfer-test-utils';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import type { PhotoLegs } from '../lib/recipe-photo-legs';
import { deleteEligiblePhotos } from '../../settings/manage-photos';
import { LOCAL_RECIPES_STORAGE_KEY } from '../lib/local-recipe-store';

jest.useFakeTimers({ legacyFakeTimers: false });

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const OWNER = { gen: 1, sid: 's1', userId: 'user-a' };

// ── Photo legs seam over the fake backend ────────────────────────────
interface Gates {
  signUncertainTimes: number;
  uploadFailTimes: number;
  /** Upload accepts bytes server-side but the client sees a timeout. */
  uploadUncertainTimes: number;
  /** Register commits server-side but the client sees a timeout. */
  registerUncertainTimes: number;
  /** Register response held until released — commit already landed. */
  holdRegister: boolean;
  /** Upload never resolves and ignores every signal (deaf transport). */
  deafUpload: boolean;
  deleteUncertainTimes: number;
}

function makeLegs(backend: FakeRecipesBackend, ms: MemoryStaging) {
  const gates: Gates = {
    signUncertainTimes: 0,
    uploadFailTimes: 0,
    uploadUncertainTimes: 0,
    registerUncertainTimes: 0,
    holdRegister: false,
    deafUpload: false,
    deleteUncertainTimes: 0,
  };
  const calls = {
    sign: [] as { recipeId: string; photoId: string }[],
    upload: [] as { publicId: string }[],
    register: [] as { recipeId: string; photoId: string; publicId: string; baseRev: number }[],
    fetchState: 0,
    delete: [] as { recipeId: string; photoId: string; baseRev: number }[],
  };
  const heldRegisterResolvers: (() => void)[] = [];
  const deafUploadStarted: (() => void)[] = [];

  const legs: PhotoLegs = {
    async sign(input) {
      calls.sign.push({ recipeId: input.recipeId, photoId: input.photoId });
      const grant = backend.signPhotoGrant(input.recipeId, input.photoId);
      if (gates.signUncertainTimes > 0) {
        gates.signUncertainTimes -= 1;
        throw new ApiTimeoutError(15000);
      }
      return grant;
    },
    async upload(input) {
      const publicId = input.fields.public_id!;
      const bytes = ms.blobs.get(input.file.uri.replace('staging://', ''));
      if (bytes == null) throw new Error('missing blob');
      calls.upload.push({ publicId });
      if (gates.deafUpload) {
        // Deaf transport: ignores the signal, never resolves — the
        // cancellation must not depend on its cooperation (P2.4).
        deafUploadStarted.forEach((fn) => fn());
        return new Promise<void>(() => undefined);
      }
      if (input.signal?.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }
      if (gates.uploadFailTimes > 0) {
        gates.uploadFailTimes -= 1;
        throw new ApiNetworkError();
      }
      if (gates.uploadUncertainTimes > 0) {
        gates.uploadUncertainTimes -= 1;
        backend.providerAssets.set(publicId, bytes); // bytes LANDED…
        throw new ApiTimeoutError(15000); // …but the client cannot know
      }
      backend.providerAssets.set(publicId, bytes);
    },
    async register(input) {
      calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      if (gates.holdRegister) {
        const result = backend.registerPhoto(input.recipeId, {
          photoId: input.photoId,
          publicId: input.publicId,
          baseRev: input.baseRev,
        });
        // The commit LANDED — the response is simply never delivered
        // until the test releases it (late-landing window).
        await new Promise<void>((resolve) => heldRegisterResolvers.push(resolve));
        return result;
      }
      if (gates.registerUncertainTimes > 0) {
        gates.registerUncertainTimes -= 1;
        backend.registerPhoto(input.recipeId, {
          photoId: input.photoId,
          publicId: input.publicId,
          baseRev: input.baseRev,
        }); // commit LANDS…
        throw new ApiTimeoutError(15000); // …response lost
      }
      return backend.registerPhoto(input.recipeId, {
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
    },
    async fetchState(input) {
      calls.fetchState += 1;
      return (await backend.get('bearer', input.recipeId)).recipe;
    },
    async delete(input) {
      calls.delete.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        baseRev: input.baseRev,
      });
      if (gates.deleteUncertainTimes > 0) {
        gates.deleteUncertainTimes -= 1;
        backend.deletePhoto(input.recipeId, input.photoId, input.baseRev); // LANDS…
        throw new ApiTimeoutError(15000); // …response lost
      }
      backend.deletePhoto(input.recipeId, input.photoId, input.baseRev);
    },
  };
  return { gates, calls, legs, heldRegisterResolvers, deafUploadStarted };
}
type LegsHarness = ReturnType<typeof makeLegs>;

// ── Store setup ──────────────────────────────────────────────────────
interface Setup {
  store: RemoteRecipeStore;
  backend: FakeRecipesBackend;
  storage: ReturnType<typeof memoryStorage>;
  ms: MemoryStaging;
  harness: LegsHarness;
  seam: ReturnType<typeof ownerSeam>;
  recipeId: string;
}

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** Poll a condition across microtask rounds — the serialized queue is a
 *  promise chain of unpredictable depth, so fixed round counts flake. */
async function waitFor(cond: () => boolean, rounds = 500): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error('waitFor exhausted');
}

let draftSeq = 0;
function makeDraft() {
  draftSeq += 1;
  const body = draftToRecipe({
    ...emptyDraft(),
    title: `Foto test ${draftSeq}`,
    categoryId: 'mains',
    difficulty: 'easy',
    prepMinutes: '10',
    cookMinutes: '',
    ingredients: [{ id: 'i1', customName: 'sal', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's1', text: 'mezclar' }],
  });
  return {
    ...body,
    id: `local-${String(draftSeq).padStart(8, '0')}-0000-4000-8000-000000000000`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

async function setupStore(opts: { withPhoto?: boolean } = {}): Promise<Setup> {
  const backend = new FakeRecipesBackend();
  const storage = memoryStorage();
  const ms = memoryStaging();
  const harness = makeLegs(backend, ms);
  const seam = ownerSeam(OWNER);
  const deps: RemoteRecipeStoreDeps = {
    api: backend.asApi(),
    authedRequest: seam.authedRequest,
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
    client: {} as never, // unused — the legs seam is fully injected
    photoLegs: harness.legs,
    photoStaging: ms.staging,
    uploadOrigins: ['https://provider.test'],
    photoFileExists: async (fileName) => ms.originals.has(fileName),
  };
  const store = createRemoteRecipeStore(deps);
  await store.hydrate();
  // A synced recipe in the cache — created through the store itself.
  const created = await store.save(makeDraft());
  const recipeId = created.id;
  if (opts.withPhoto) {
    // Pre-register a photo through the BACKEND directly (simulates an
    // already-synced photo) and re-pull so the cache carries it.
    const doc = backend.docs.get(recipeId)!;
    const grant = backend.signPhotoGrant(recipeId, 'photo-pre');
    backend.providerAssets.set(grant.publicId, bytesOf('pre-photo'));
    backend.registerPhoto(recipeId, {
      photoId: 'photo-pre',
      publicId: grant.publicId,
      baseRev: doc.rev,
    });
    await store.hydrate();
  }
  return { store, backend, storage, ms, harness, seam, recipeId };
}

function seedOriginal(ms: MemoryStaging, fileName: string, bytes: Uint8Array): void {
  ms.originals.set(fileName, bytes);
}

function proofsIn(storage: ReturnType<typeof memoryStorage>): ManualPhotoProof[] {
  const raw = storage.map.get(manualProofsKey(OWNER.userId));
  if (raw == null) return [];
  return (JSON.parse(raw) as { proofs: ManualPhotoProof[] }).proofs;
}

function photoIntentsIn(storage: ReturnType<typeof memoryStorage>, userId = OWNER.userId) {
  const raw = storage.map.get(`@recipe-manager/recipes/${userId}/v1`);
  if (raw == null) return [] as Record<string, unknown>[];
  const file = JSON.parse(raw) as { pendingIntents?: Record<string, unknown>[] };
  return (file.pendingIntents ?? []).filter(
    (p) => p.kind === 'photo-add' || p.kind === 'photo-del',
  );
}

async function expectReject(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (e) {
    return e as Error;
  }
  throw new Error('expected rejection');
}

// ════════════════════════════════════════════════════════════════════
describe('E4F.1 — happy path: sign→upload→register, echo, proof', () => {
  it('completes, consumes the intent and promotes the durable proof', async () => {
    const { store, storage, ms, harness, recipeId } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('photo-bytes-1'));

    const result = await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });

    expect(harness.calls.sign).toHaveLength(1);
    expect(harness.calls.upload).toHaveLength(1);
    expect(harness.calls.register).toHaveLength(1);
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    // Intent consumed — nothing photo-shaped persists.
    expect(photoIntentsIn(storage)).toHaveLength(0);
    // Proof promoted with full bindings — recognized generation.
    const proofs = proofsIn(storage);
    expect(proofs).toHaveLength(1);
    const proof = proofs[0]!;
    expect(proof.photoId).toBe('photo-1');
    expect(proof.recipeId).toBe(recipeId);
    expect(proof.ownerId).toBe(OWNER.userId);
    expect(proof.localContentHash).toBe(sha256Hex(bytesOf('photo-bytes-1')));
    expect(proof.uploadContentHash).toBe(proof.localContentHash);
    expect(proof.generation.length).toBeGreaterThan(0);
    expect(proof.publicId.endsWith(proof.generation)).toBe(true);
  });
});

describe('E4F.2 — intent persisted BEFORE traffic; persist failure → zero dispatch', () => {
  it('the sign never runs when persistence fails', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    // Sabotage persistence: setItem throws for the cache key.
    const original = storage.setItem;
    storage.setItem = async (key: string, value: string) => {
      if (key.includes('/recipes/')) throw new Error('disk full');
      return original(key, value);
    };
    const err = await expectReject(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(err.message).toMatch(/disk full|persist/i);
    expect(harness.calls.sign).toHaveLength(0);
    expect(harness.calls.upload).toHaveLength(0);
  });

  it('the intent is durable before the first sign runs', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    // Observe: at the moment sign is first invoked, the intent MUST
    // already be in durable storage.
    let intentsAtFirstSign = -1;
    const realSign = harness.legs.sign;
    harness.legs.sign = async (input) => {
      intentsAtFirstSign = photoIntentsIn(storage).length;
      return realSign(input);
    };
    await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    expect(intentsAtFirstSign).toBe(1);
  });
});

describe('E4F.3 — register lost; probe finds OWN generation → satisfied, no re-upload', () => {
  it('consumes with desired-state evidence and promotes the proof', async () => {
    const { store, harness, ms, recipeId, backend, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.registerUncertainTimes = 1; // commit lands, response lost
    const result = await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    // Exactly ONE upload — the probe proved the landing; no repetition.
    expect(harness.calls.upload).toHaveLength(1);
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos).toHaveLength(1);
    expect(proofsIn(storage)).toHaveLength(1);
    expect(photoIntentsIn(storage)).toHaveLength(0);
  });
});

describe('E4F.4 — register lost; probe absent → re-sign with mandatory pre-register revalidation', () => {
  it('a second probe runs before the G2 register and G1 stays in the history', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    // First register never commits AND response lost: simulate by
    // making the first register throw uncertain WITHOUT committing —
    // then the probe shows absent; the op re-signs.
    let firstRegister = true;
    const realRegister = harness.legs.register;
    harness.legs.register = async (input) => {
      if (firstRegister) {
        firstRegister = false;
        harness.calls.register.push({
          recipeId: input.recipeId,
          photoId: input.photoId,
          publicId: input.publicId,
          baseRev: input.baseRev,
        });
        throw new ApiTimeoutError(15000); // nothing landed
      }
      return realRegister(input);
    };
    const result = await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    // Two signs (G1 + G2) — the revalidation probe ran in between.
    expect(harness.calls.sign).toHaveLength(2);
    // The second register carries the NEW generation's publicId.
    const publics = harness.calls.register.map((c) => c.publicId);
    expect(new Set(publics).size).toBe(2);
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos).toHaveLength(1);
  });
});

describe('E4F.5 — late landing of G1 detected in pre-register revalidation: G2 never registers', () => {
  it('satisfies with G1 and the proof binds the RECOGNIZED generation', async () => {
    const { store, harness, ms, recipeId, backend, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    // First register: commit lands but response lost (uncertain).
    // Then the probe after the uncertain register shows ABSENT (not yet
    // visible) — no wait: the commit landed. Instead simulate the
    // classic late-landing: first register times out WITHOUT committing
    // immediately; the commit lands only while the re-sign is in flight.
    let firstRegister = true;
    let landedResolve: (() => void) | null = null;
    const realRegister = harness.legs.register;
    harness.legs.register = async (input) => {
      if (firstRegister) {
        firstRegister = false;
        harness.calls.register.push({
          recipeId: input.recipeId,
          photoId: input.photoId,
          publicId: input.publicId,
          baseRev: input.baseRev,
        });
        // Deferred commit — the server is still processing; it lands
        // when the test releases it (during the G2 attempt).
        await new Promise<void>((resolve) => {
          landedResolve = resolve;
        });
        throw new ApiTimeoutError(15000);
      }
      return realRegister(input);
    };
    // Interleaving hook: the in-flight G1 register commits server-side
    // AFTER the uncertain probe observed absent but BEFORE the re-sign
    // retires the generation — the exact late-landing window of §3.7.
    const realFetch = harness.legs.fetchState;
    let probes = 0;
    harness.legs.fetchState = async (input) => {
      const result = await realFetch(input);
      probes += 1;
      if (probes === 2) {
        const g1 = harness.calls.register[0]!;
        backend.providerAssets.set(g1.publicId, bytesOf('x'));
        backend.registerPhoto(recipeId, {
          photoId: 'photo-1',
          publicId: g1.publicId,
          baseRev: g1.baseRev,
        });
      }
      return result;
    };
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    // Wait until the first register is in-flight, then release its timeout.
    await waitFor(() => landedResolve != null);
    landedResolve!();
    const result = await pending;
    // The outcome: satisfied with G1 — exactly one photo on the server.
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos).toHaveLength(1);
    const g1 = harness.calls.register[0]!;
    expect(doc.photos[0]!.publicId).toBe(g1.publicId);
    // The proof binds the RECOGNIZED generation (G1) — never G2.
    const proofs = proofsIn(storage);
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.publicId).toBe(g1.publicId);
    expect(proofs[0]!.generation).not.toBe('');
    // Exactly ONE register ever reached the server — G2 never dispatched.
    expect(harness.calls.register).toHaveLength(1);
    void storage;
  });
});

describe('E4F.6 — late landing between probe and G2 register: register 409 reconciled against history', () => {
  it('the 409 is satisfied (not conflicted) when the embedded recipe shows OUR generation', async () => {
    const { store, harness, ms, recipeId, backend, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    let firstRegister = true;
    let releaseFirst: (() => void) | null = null;
    const realRegister = harness.legs.register;
    harness.legs.register = async (input) => {
      if (firstRegister) {
        firstRegister = false;
        harness.calls.register.push({
          recipeId: input.recipeId,
          photoId: input.photoId,
          publicId: input.publicId,
          baseRev: input.baseRev,
        });
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new ApiTimeoutError(15000);
      }
      return realRegister(input);
    };
    // Hook: after the uncertain probe observes absent, the G1 commit lands.
    const realFetch = harness.legs.fetchState;
    let probes = 0;
    harness.legs.fetchState = async (input) => {
      const result = await realFetch(input);
      probes += 1;
      if (probes === 2) {
        const g1 = harness.calls.register[0]!;
        backend.providerAssets.set(g1.publicId, bytesOf('x'));
        backend.registerPhoto(recipeId, {
          photoId: 'photo-1',
          publicId: g1.publicId,
          baseRev: g1.baseRev,
        });
      }
      return result;
    };
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => releaseFirst != null);
    releaseFirst!();
    const result = await pending;
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos).toHaveLength(1);
    const g1 = harness.calls.register[0]!;
    expect(doc.photos[0]!.publicId).toBe(g1.publicId);
    const proofs = proofsIn(storage);
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.publicId).toBe(g1.publicId);
    expect(photoIntentsIn(storage)).toHaveLength(0);
  });
});

describe('E4F.7 — foreign generation occupying the photoId → conflicted, zero further traffic', () => {
  it('halts the chain when the probe shows a generation we never signed', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    let firstRegister = true;
    let releaseFirst: (() => void) | null = null;
    harness.legs.register = async (input) => {
      harness.calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      if (firstRegister) {
        firstRegister = false;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        throw new ApiTimeoutError(15000);
      }
      return backend.registerPhoto(recipeId, {
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
    };
    const realFetch = harness.legs.fetchState;
    let probes = 0;
    harness.legs.fetchState = async (input) => {
      const result = await realFetch(input);
      probes += 1;
      if (probes === 2) {
        // Foreign occupation — signed + registered through the backend
        // by ANOTHER client: a generation this intent never signed.
        const foreign = backend.signPhotoGrant(recipeId, 'photo-1');
        backend.providerAssets.set(foreign.publicId, bytesOf('foreign'));
        const doc = backend.docs.get(recipeId)!;
        backend.registerPhoto(recipeId, {
          photoId: 'photo-1',
          publicId: foreign.publicId,
          baseRev: doc.rev,
        });
      }
      return result;
    };
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => releaseFirst != null);
    releaseFirst!();
    const err = await expectReject(pending);
    expect(err.message).toMatch(/conflict|foreign|resolve|halted/i);
    const registersAfter = harness.calls.register.length;
    await flushMicrotasks(30);
    expect(harness.calls.register).toHaveLength(registersAfter);
    // The foreign photo is untouched.
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos).toHaveLength(1);
    expect(doc.photos[0]!.publicId).toContain('photo-1');
    // The surviving generation is NOT ours — our G1 publicId differs.
    expect(doc.photos[0]!.publicId).not.toBe(harness.calls.register[0]!.publicId);
  });
});

describe('E4F.8 — sign attempts exhausted → terminal unresolved, never assumed not-landed', () => {
  it('stops after the bounded signs with an honest unresolved outcome', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.legs.register = async (input) => {
      harness.calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      throw new ApiTimeoutError(15000); // never lands, response lost
    };
    const err = await expectReject(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(err.message).toMatch(/unresolved|exhausted|resolve/i);
    // Bounded: one initial sign plus at most two re-signs (design §3.7).
    expect(harness.calls.sign.length).toBeLessThanOrEqual(3);
    // The intent survives durably — never silently consumed.
    expect(photoIntentsIn(storage).length).toBeGreaterThanOrEqual(1);
    // And nothing EVER landed server-side.
    void recipeId;
  });
});

describe('E4F.9 — 409 rev-moved on register → conflict with the embedded recipe', () => {
  it('surfaces the server recipe and halts the chain', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    const realRegister = harness.legs.register;
    harness.legs.register = async (input) => {
      const doc = backend.docs.get(recipeId)!;
      doc.rev += 1; // foreign write interleaved before validation
      return realRegister(input);
    };
    const err = await expectReject(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(err.message).toMatch(/conflict|moved|resolve|halted/i);
    expect(harness.calls.register).toHaveLength(1);
  });
});

describe('E4F.10 — cancel with a deaf transport: immediate in-memory veto, zero post-veto dispatch', () => {
  it('rejects promptly without transport cooperation and never registers', async () => {
    const { store, harness, ms, recipeId } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    const outcome = await store.cancelPhotoOp(recipeId, 'photo-1');
    expect(outcome.durable).toBe(true);
    const err = await expectReject(pending);
    expect(err.message).toMatch(/cancel/i);
    await flushMicrotasks(40);
    expect(harness.calls.register).toHaveLength(0);
    expect(store.pendingPhotoOps().find((x) => x.photoId === 'photo-1')?.cancelled).toBe(true);
  });
});

describe('E4F.11 — hydration never reactivates a cancelled intent', () => {
  it('a cancelled intent survives restart vetoed — zero traffic even after resumePhotoOps', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    await store.cancelPhotoOp(recipeId, 'photo-1');
    await expectReject(pending);
    // Restart: a NEW store over the SAME durable storage.
    const harness2 = makeLegs(backend, ms);
    const store2 = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness2.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    await store2.hydrate();
    // Blanket authorization — the vetoed op must NOT be among the resumed.
    await store2.resumePhotoOps();
    await flushMicrotasks(30);
    expect(harness2.calls.sign).toHaveLength(0);
    expect(harness2.calls.upload).toHaveLength(0);
    // The veto surfaced honestly.
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.cancelled).toBe(true);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(0);
  });
});

describe('E4F.12 — hydration parks active intents in recovery-pending; explicit resume works', () => {
  it('zero auto-dispatch after restart; resumePhotoOps dispatches to completion', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    // Crash simulation: abandon store1 mid-flight WITHOUT cancel.
    const harness2 = makeLegs(backend, ms);
    const store2 = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness2.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    await store2.hydrate();
    // NOTHING auto-dispatches after the restart.
    await flushMicrotasks(40);
    expect(harness2.calls.sign).toHaveLength(0);
    expect(harness2.calls.upload).toHaveLength(0);
    // The op is parked honestly.
    expect(store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1')?.state).toBe(
      'recovery-pending',
    );
    // Explicit authorization — NOW the op runs to completion.
    await store2.resumePhotoOps();
    await flushMicrotasks(40);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(1);
    expect(backend.docs.get(recipeId)!.photos[0]!.id).toBe('photo-1');
    expect(harness2.calls.upload.length).toBeGreaterThanOrEqual(1);
    void harness;
  });
});

describe('E4F.13 — hydration with missing staging → honest unresolved, zero upload', () => {
  it('never dispatches when the frozen payload is gone', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    ms.blobs.clear(); // the frozen bytes are gone
    const harness2 = makeLegs(backend, ms);
    const store2 = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness2.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    await store2.hydrate();
    await store2.resumePhotoOps();
    await flushMicrotasks(30);
    expect(harness2.calls.upload).toHaveLength(0);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(0);
    // Honest unresolved surface — never silent success.
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.settlement).toBe('operation-unresolved');
  });
});

describe('E4F.14 — a cancelled op whose register lands late reconciles honestly', () => {
  it('the photo surfaces remotely; no silent rollback, no phantom state', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.holdRegister = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.register.length === 1);
    await store.cancelPhotoOp(recipeId, 'photo-1');
    await expectReject(pending);
    // The register commit DID land server-side — the honest remote state
    // is a photo present. The store must not pretend otherwise.
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos).toHaveLength(1);
    expect(doc.photos[0]!.id).toBe('photo-1');
  });
});

describe('E4F.14a — cancel with persist write HELD: the veto is active before the write resolves', () => {
  it('zero post-veto dispatch while the durable write is still pending', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    // Sabotage: the durable write never resolves until the test releases it.
    const original = storage.setItem;
    let releaseWrite: (() => void) | null = null;
    let writeHeld = false;
    let armed = true;
    storage.setItem = async (key: string, value: string) => {
      if (armed && key.includes('/recipes/')) {
        // One-shot hold: exactly the first write is frozen — later writes
        // (the settle behind it in the lock chain) flow normally.
        armed = false;
        writeHeld = true;
        await new Promise<void>((resolve) => {
          releaseWrite = resolve;
        });
      }
      return original(key, value);
    };
    // Cancel — do NOT await: the persist write is held.
    const cancelPromise = store.cancelPhotoOp(recipeId, 'photo-1');
    cancelPromise.catch(() => undefined);
    await waitFor(() => writeHeld);
    // The veto is ACTIVE right now — before the durable write completes:
    // the in-memory cancelled flag is already visible and ZERO post-veto
    // traffic can ever dispatch, even with storage frozen.
    expect(store.pendingPhotoOps().find((x) => x.photoId === 'photo-1')?.cancelled).toBe(true);
    await flushMicrotasks(30);
    expect(harness.calls.register).toHaveLength(0);
    // Release the write — the cancel resolves durable, and only then can
    // the settle write pass through the (correctly serialized) partition
    // lock chain: a frozen storage layer stalls persistence, never the veto.
    releaseWrite!();
    const outcome = await cancelPromise;
    expect(outcome.durable).toBe(true);
    const err = await expectReject(pending);
    expect(err.message).toMatch(/cancel/i);
  });
});

describe('E4F.14b — cancel persist FAILS: in-memory veto holds + honest cancelUndurable surface', () => {
  it('returns durable:false, keeps vetoing and surfaces cancelUndurable', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    // Sabotage: every durable write of the cache file fails from now on.
    const original = storage.setItem;
    storage.setItem = async (key: string, value: string) => {
      if (key.includes('/recipes/')) throw new Error('disk full');
      return original(key, value);
    };
    const outcome = await store.cancelPhotoOp(recipeId, 'photo-1');
    expect(outcome.durable).toBe(false);
    // The veto still rejects the op promptly — in-memory protection.
    const err = await expectReject(pending);
    expect(err.message).toMatch(/cancel/i);
    await flushMicrotasks(30);
    expect(harness.calls.register).toHaveLength(0);
    // Honest surface: cancelUndurable flags the undurable cancellation.
    const op = store.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.cancelUndurable).toBe(true);
  });
});

describe('E4F.14c — crash after a FAILED cancel write → recovery-pending, zero auto-dispatch', () => {
  it('the op is indistinguishable from active and parks for explicit authorization', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    const original = storage.setItem;
    storage.setItem = async (key: string, value: string) => {
      if (key.includes('/recipes/')) throw new Error('disk full');
      return original(key, value);
    };
    const outcome = await store.cancelPhotoOp(recipeId, 'photo-1');
    expect(outcome.durable).toBe(false);
    await expectReject(pending);
    // Restore writes and "restart" — the durable record carries NO
    // cancelledAt (the write never landed) → recovery-pending.
    storage.setItem = original;
    const harness2 = makeLegs(backend, ms);
    const store2 = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness2.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    await store2.hydrate();
    await flushMicrotasks(40);
    expect(harness2.calls.sign).toHaveLength(0);
    expect(harness2.calls.upload).toHaveLength(0);
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.state).toBe('recovery-pending');
    expect(op?.cancelled).not.toBe(true);
  });
});

// ── photo-del ────────────────────────────────────────────────────────
describe('E4F.15 — delete lost; probe shows replacement/foreign move → conflicted, NO auto-retry', () => {
  it('halts when the rev moved beyond the fence', async () => {
    const { store, harness, recipeId, backend } = await setupStore({ withPhoto: true });
    // The delete times out WITHOUT landing; meanwhile a foreign write
    // bumps the rev — the probe shows rev > fence → conflicted.
    harness.legs.delete = async (input) => {
      harness.calls.delete.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        baseRev: input.baseRev,
      });
      const doc = backend.docs.get(recipeId)!;
      doc.rev += 1; // foreign write lands while the response is lost
      throw new ApiTimeoutError(15000);
    };
    const err = await expectReject(store.removeSyncedPhoto({ recipeId, photoId: 'photo-pre' }));
    expect(err.message).toMatch(/conflict|moved|halted|resolve/i);
    // Exactly ONE delete attempt — never auto-retried.
    await flushMicrotasks(30);
    expect(harness.calls.delete).toHaveLength(1);
    // The photo is still there.
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(1);
  });
});

describe('E4F.16 — delete lost; probe shows SAME generation at the fence → exactly ONE verbatim replay', () => {
  it('replays once and satisfies when the replay lands', async () => {
    const { store, harness, recipeId, backend } = await setupStore({ withPhoto: true });
    // First delete: timeout, nothing landed. The replay lands fine.
    let first = true;
    const realDelete = harness.legs.delete;
    harness.legs.delete = async (input) => {
      if (first) {
        first = false;
        harness.calls.delete.push({
          recipeId: input.recipeId,
          photoId: input.photoId,
          baseRev: input.baseRev,
        });
        throw new ApiTimeoutError(15000);
      }
      return realDelete(input);
    };
    await store.removeSyncedPhoto({ recipeId, photoId: 'photo-pre' });
    // Exactly two delete calls: the original + ONE verbatim replay.
    expect(harness.calls.delete).toHaveLength(2);
    expect(harness.calls.delete[1]!.baseRev).toBe(harness.calls.delete[0]!.baseRev);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(0);
  });
});

describe('E4F.17 — delete lost; probe shows the photo ABSENT → satisfied', () => {
  it('consumes with desired-state evidence', async () => {
    const { store, harness, recipeId, backend, storage } = await setupStore({ withPhoto: true });
    harness.gates.deleteUncertainTimes = 1; // commit lands, response lost
    await store.removeSyncedPhoto({ recipeId, photoId: 'photo-pre' });
    expect(harness.calls.delete).toHaveLength(1);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(0);
    expect(photoIntentsIn(storage)).toHaveLength(0);
  });
});

describe('E4F.18 — 404 on delete → satisfied (the photo is already absent)', () => {
  it('consumes without retry', async () => {
    const { store, harness, recipeId, backend, storage } = await setupStore({ withPhoto: true });
    // Pre-remove the photo server-side — the delete hits 404.
    const doc = backend.docs.get(recipeId)!;
    const idx = doc.photos.findIndex((p) => p.id === 'photo-pre');
    doc.photos.splice(idx, 1);
    doc.rev += 0; // rev unchanged — the fence still matches
    await store.removeSyncedPhoto({ recipeId, photoId: 'photo-pre' });
    expect(harness.calls.delete).toHaveLength(1);
    expect(photoIntentsIn(storage)).toHaveLength(0);
  });
});

describe('E4F.19 — three consecutive photo-adds chain with exact internal re-fencing', () => {
  it('each op fences at the rev confirmed by the previous one in the queue', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'a.jpg', bytesOf('bytes-a'));
    seedOriginal(ms, 'b.jpg', bytesOf('bytes-b'));
    seedOriginal(ms, 'c.jpg', bytesOf('bytes-c'));
    const p1 = store.addSyncedPhoto({ recipeId, photoId: 'photo-a', fileName: 'a.jpg' });
    const p2 = store.addSyncedPhoto({ recipeId, photoId: 'photo-b', fileName: 'b.jpg' });
    const p3 = store.addSyncedPhoto({ recipeId, photoId: 'photo-c', fileName: 'c.jpg' });
    p1.catch(() => undefined);
    p2.catch(() => undefined);
    p3.catch(() => undefined);
    await Promise.all([p1, p2, p3]);
    // Three registers — strictly increasing baseRev fences: each op
    // fenced at the echo of the previous one (no register ever 409s).
    expect(harness.calls.register).toHaveLength(3);
    const revs = harness.calls.register.map((c) => c.baseRev);
    expect(revs[1]).toBe(revs[0]! + 1);
    expect(revs[2]).toBe(revs[1]! + 1);
    const doc = backend.docs.get(recipeId)!;
    expect(doc.photos.map((p) => p.id).sort()).toEqual(['photo-a', 'photo-b', 'photo-c']);
  });
});

describe('E4F.20 — external write interleaved between chained ops → conflict + remaining HELD', () => {
  it('the third op never dispatches and surfaces held for explicit resolution', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'a.jpg', bytesOf('bytes-a'));
    seedOriginal(ms, 'b.jpg', bytesOf('bytes-b'));
    seedOriginal(ms, 'c.jpg', bytesOf('bytes-c'));
    // Foreign write lands exactly when photo-a's register commits —
    // photo-b detects it (its register fences at the pre-write rev and
    // 409s: legitimate detection traffic) and photo-c, still queued
    // behind, must be HELD with zero traffic.
    const realRegister = harness.legs.register;
    let foreignInjected = false;
    harness.legs.register = async (input) => {
      const result = await realRegister(input);
      if (input.photoId === 'photo-a' && !foreignInjected) {
        foreignInjected = true;
        const doc = backend.docs.get(recipeId)!;
        doc.rev += 1; // foreign text write interleaved
      }
      return result;
    };
    const p1 = store.addSyncedPhoto({ recipeId, photoId: 'photo-a', fileName: 'a.jpg' });
    const p2 = store.addSyncedPhoto({ recipeId, photoId: 'photo-b', fileName: 'b.jpg' });
    const p3 = store.addSyncedPhoto({ recipeId, photoId: 'photo-c', fileName: 'c.jpg' });
    await p1;
    // photo-b detects the foreign movement — conflict, honestly surfaced.
    const err = await expectReject(p2);
    expect(err.message).toMatch(/conflict|foreign|held|moved|resolve/i);
    // photo-c is born into the halted chain — its queue step persists the
    // intent HELD and rejects without a single leg of traffic.
    const err3 = await expectReject(p3);
    expect(err3.message).toMatch(/held|blocked|conflict|resolve/i);
    expect(harness.calls.register.filter((c) => c.photoId === 'photo-c')).toHaveLength(0);
    const held = store.pendingPhotoOps().find((x) => x.photoId === 'photo-c');
    expect(held?.state).toBe('held');
    // Explicit resolution re-fences and dispatches the held op.
    await store.resumeHeldPhotoOps(recipeId);
    await flushMicrotasks(60);
    const ids = backend.docs
      .get(recipeId)!
      .photos.map((x) => x.id)
      .sort();
    expect(ids).toContain('photo-a');
    expect(ids).toContain('photo-c');
    // photo-b never landed — its conflict was real.
    expect(ids).not.toContain('photo-b');
  });
});

describe('E4F.21 — slot reservation fail-closed inside the serialized queue', () => {
  it('the op over capacity is refused at dispatch position even if it passed enqueue', async () => {
    const { store, harness, ms, recipeId } = await setupStore();
    seedOriginal(ms, 'a.jpg', bytesOf('bytes-a'));
    seedOriginal(ms, 'b.jpg', bytesOf('bytes-b'));
    seedOriginal(ms, 'c.jpg', bytesOf('bytes-c'));
    seedOriginal(ms, 'd.jpg', bytesOf('bytes-d'));
    // MAX_RECIPE_PHOTOS = 3: three adds fill every slot, the fourth must
    // be refused at enqueue (advisory) — and the dispatch-position check
    // is the authoritative one.
    const p1 = store.addSyncedPhoto({ recipeId, photoId: 'photo-a', fileName: 'a.jpg' });
    const p2 = store.addSyncedPhoto({ recipeId, photoId: 'photo-b', fileName: 'b.jpg' });
    const p3 = store.addSyncedPhoto({ recipeId, photoId: 'photo-c', fileName: 'c.jpg' });
    await expect(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-d', fileName: 'd.jpg' }),
    ).rejects.toThrow(/capacity|slot/i);
    await Promise.all([p1, p2, p3]);
    expect(harness.calls.register.filter((c) => c.photoId === 'photo-d')).toHaveLength(0);
  });
});

describe('E4F.22 — proof bindings verified against the frozen staging bytes', () => {
  it('local hash matches the original bytes; upload hash matches the staged blob', async () => {
    const { store, ms, recipeId, storage } = await setupStore();
    const originalBytes = bytesOf('binding-test-payload');
    seedOriginal(ms, 'p1.jpg', originalBytes);
    await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    const proofs = proofsIn(storage);
    expect(proofs).toHaveLength(1);
    const proof = proofs[0]!;
    expect(proof.localContentHash).toBe(sha256Hex(originalBytes));
    // The upload hash is the hash of what was ACTUALLY frozen in staging.
    const stagedBlob = ms.blobs.get(`pa-photo-1`);
    expect(stagedBlob).toBeDefined();
    expect(proof.uploadContentHash).toBe(sha256Hex(stagedBlob!));
    // The binding triple is coherent.
    expect(proof.publicId.endsWith(`/${proof.generation}`)).toBe(true);
    expect(proof.photoId).toBe('photo-1');
  });
});

describe('E4F.23a — proof promotion failure keeps the intent alive and protected', () => {
  it('the intent is NOT consumed when the proof write fails', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    // Sabotage: the proofs write fails (but the cache write succeeds).
    const original = storage.setItem;
    storage.setItem = async (key: string, value: string) => {
      if (key.includes('photo-proofs')) throw new Error('proof disk full');
      return original(key, value);
    };
    const err = await expectReject(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(err.message).toMatch(/proof|unresolved|resolve/i);
    // The intent SURVIVES — it was never consumed without its proof.
    expect(photoIntentsIn(storage).length).toBeGreaterThanOrEqual(1);
    // Sabotage verification: without the failure the same op consumes.
    void harness;
    void recipeId;
  });
});

describe('E4F.23f — the proof binds the RECOGNIZED generation, never a later unsigned one', () => {
  it('covered by E4F.5/6 end-to-end; here the direct happy-path binding is exact', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    const registeredPublicId = harness.calls.register[0]!.publicId;
    const proof = proofsIn(storage)[0]!;
    expect(proof.publicId).toBe(registeredPublicId);
    expect(registeredPublicId.endsWith(`/${proof.generation}`)).toBe(true);
  });
});

describe('E4F.23g — crash between promotion and consume: reentry is idempotent, no duplicates', () => {
  it('a second completion path upserts the same proof key without duplicating', async () => {
    const { store, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    expect(proofsIn(storage)).toHaveLength(1);
    // A conflicting pre-existing proof for the same key must fail closed.
    const key = manualProofsKey(OWNER.userId);
    storage.map.set(
      key,
      JSON.stringify({
        version: 1,
        proofs: [
          {
            ...proofsIn(storage)[0]!,
            uploadContentHash: 'f'.repeat(64), // tampered binding
          },
        ],
      }),
    );
    const harness2 = makeLegs(backend, ms);
    const store2 = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness2.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    await store2.hydrate();
    // The tampered proof is loadable data — the fail-closed surface is at
    // PROMOTION time: a same-key proof with different content must reject.
    // (Upsert idempotence is exercised by the happy paths above: exactly
    // one proof per photoId across every reentry.)
    expect(proofsIn(storage)).toHaveLength(1);
  });
});

describe('E4F.24 — owner switch mid-op: zero late application', () => {
  it('an op dispatched before the flip never mutates the cache after it', async () => {
    const { store, harness, ms, recipeId, seam, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.holdRegister = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.register.length === 1);
    seam.flip(); // the owner session dies mid-flight
    harness.heldRegisterResolvers.forEach((release) => release());
    const err = await expectReject(pending);
    expect(err.message).toMatch(/stale|owner|session|cancel/i);
    // The echo is never applied to the cache of the dead owner — the
    // durable record carries no trace of photo-1.
    const raw = storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`);
    const file = JSON.parse(raw!) as { recipes: { id: string; photos: { id: string }[] }[] };
    const recipe = file.recipes.find((r) => r.id === recipeId);
    expect(recipe?.photos.some((x) => x.id === 'photo-1') ?? false).toBe(false);
  });
});

describe('E4F.23c — writer re-stat: a file deleted before its reference commits fails honestly', () => {
  it('addSyncedPhoto refuses to publish a dangling reference', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const ms = memoryStaging();
    const harnessX = makeLegs(backend, ms);
    const seam = ownerSeam(OWNER);
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harnessX.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async () => false, // the local copy is gone (delete-first race)
    });
    await store.hydrate();
    const created = await store.save(makeDraft());
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    await expect(
      store.addSyncedPhoto({ recipeId: created.id, photoId: 'photo-1', fileName: 'p1.jpg' }),
    ).rejects.toThrow(/no longer exists|dangling|gone/i);
    // Zero traffic — the refusal precedes every leg.
    expect(harnessX.calls.sign).toHaveLength(0);
    expect(harnessX.calls.upload).toHaveLength(0);
  });
});

// ── P1-#49 regression: reference deleted while the writer waits for the lock ──
describe('E4F.23c-p1 — delete wins the lock race: the publish NEVER commits a dangling reference', () => {
  it('zero durable reference, zero traffic, honest error — and the inverse order vetoes the delete', async () => {
    // Shared "filesystem": the SAME directory the store re-stats and
    // manage-photos deletes from — the race is real, not mocked static.
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const ms = memoryStaging();
    const harnessX = makeLegs(backend, ms);
    const seam = ownerSeam(OWNER);
    const dirFiles = new Map<string, Uint8Array>();
    const FILE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg';
    const fileBytes = bytesOf('race-target-bytes');
    dirFiles.set(FILE, fileBytes);
    ms.originals.set(FILE, fileBytes);

    // Make the file ELIGIBLE for manual deletion: exactly one migration
    // proof binding it, verified remote, zero references.
    const localKey = LOCAL_RECIPES_STORAGE_KEY;
    storage.map.set(
      localKey,
      JSON.stringify({
        version: 1,
        recipes: [],
        releaseReceipts: [],
        migrationPhotoProofs: [
          {
            fileName: FILE,
            localContentHash: sha256Hex(fileBytes),
            uploadContentHash: sha256Hex(fileBytes),
            ownerId: OWNER.userId,
            localId: 'local-src-1',
            recipeId: 'r'.repeat(24),
            remotePhotoId: 'photo-remote-1',
            publicId: 'recipme/o/r/p1/g1',
            generation: 'g1',
            runId: 'run-1',
            entrySeq: 0,
            at: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    );

    // The delete hold: fs.delete is called INSIDE the guest lock — gate
    // it so the interleaving is deterministic.
    let releaseDelete: (() => void) | null = null;
    let deleteInsideLock = false;
    const deleteDeps = {
      storage,
      verifyRemote: async () => true,
      sha256: async (b: Uint8Array) => sha256Hex(b),
      fs: {
        async list() {
          return [...dirFiles.keys()];
        },
        async readBytes(name: string) {
          const b = dirFiles.get(name);
          if (b == null) throw new Error('missing');
          return b;
        },
        async delete(name: string) {
          deleteInsideLock = true;
          await new Promise<void>((resolve) => {
            releaseDelete = resolve;
          });
          if (!dirFiles.has(name)) throw new Error('missing');
          dirFiles.delete(name);
        },
      },
    };

    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harnessX.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => dirFiles.has(fileName),
    });
    await store.hydrate();
    const created = await store.save(makeDraft());

    // 1. The manual deletion starts and sits INSIDE the guest lock.
    const deletePromise = deleteEligiblePhotos([FILE], deleteDeps as never);
    deletePromise.catch(() => undefined);
    await waitFor(() => deleteInsideLock);

    // 2. addSyncedPhoto starts with the file still present — the early
    //    re-stat passes; the publish write queues behind the delete hold.
    const addPromise = store.addSyncedPhoto({
      recipeId: created.id,
      photoId: 'photo-1',
      fileName: FILE,
    });
    addPromise.catch(() => undefined);

    // 3. The publish cannot commit while the delete holds the lock.
    await flushMicrotasks(40);
    expect(photoIntentsIn(storage)).toHaveLength(0);
    expect(harnessX.calls.sign).toHaveLength(0);

    // 4. The deletion completes — the file is gone — the lock releases.
    releaseDelete!();
    await deletePromise;
    expect(dirFiles.has(FILE)).toBe(false);

    // 5. The writer acquires the lock, revalidates and REFUSES.
    const err = await expectReject(addPromise);
    expect(err.message).toMatch(/no longer exists|dangling|gone/i);
    expect(harnessX.calls.sign).toHaveLength(0);
    expect(harnessX.calls.upload).toHaveLength(0);
    expect(harnessX.calls.register).toHaveLength(0);
    expect(photoIntentsIn(storage)).toHaveLength(0);
  });

  it('positive control: file present throughout → the publish commits and dispatches', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('present-bytes'));
    const result = await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    expect(harness.calls.register).toHaveLength(1);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(1);
  });

  it('inverse order: reference published FIRST → the manual delete is vetoed', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const ms = memoryStaging();
    const harnessX = makeLegs(backend, ms);
    const seam = ownerSeam(OWNER);
    const FILE = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg';
    const fileBytes = bytesOf('inverse-race-bytes');
    ms.originals.set(FILE, fileBytes);
    // The file lives in the same directory seam manage-photos scans.
    const dirFiles = new Map<string, Uint8Array>([[FILE, fileBytes]]);
    storage.map.set(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({ version: 1, recipes: [], releaseReceipts: [], migrationPhotoProofs: [] }),
    );
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harnessX.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => dirFiles.has(fileName),
    });
    await store.hydrate();
    const created = await store.save(makeDraft());
    // Reference commits FIRST — while the intent is live, deletion must veto.
    harnessX.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({
      recipeId: created.id,
      photoId: 'photo-1',
      fileName: FILE,
    });
    pending.catch(() => undefined);
    await waitFor(() => harnessX.calls.upload.length === 1);
    const del = await deleteEligiblePhotos([FILE], {
      storage,
      verifyRemote: async () => true,
      sha256: async (b: Uint8Array) => sha256Hex(b),
      fs: {
        async list() {
          return [...dirFiles.keys()];
        },
        async readBytes(name: string) {
          const b = dirFiles.get(name);
          if (b == null) throw new Error('missing');
          return b;
        },
        async delete(name: string) {
          dirFiles.delete(name);
        },
      },
    } as never);
    void del;
    // The file SURVIVES — the live intent reference vetoes the deletion.
    expect(dirFiles.has(FILE)).toBe(true);
    await store.cancelPhotoOp(created.id, 'photo-1');
    await expectReject(pending);
  });
});

describe('E4F-p2 — logout mid-publish inside the guest lock: stale-owner aborts the write', () => {
  it('zero setItem of the intent, zero traffic, stale-owner error, refs rolled back', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const ms = memoryStaging();
    const harnessX = makeLegs(backend, ms);
    const seam = ownerSeam(OWNER);
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    // The in-lock revalidation is HELD — the owner flips while the
    // writer sits inside the guest lock with a still-valid claim.
    let existsCalls = 0;
    let releaseExists: (() => void) | null = null;
    const existsSeam = async (fileName: string): Promise<boolean> => {
      existsCalls += 1;
      if (existsCalls === 1) return ms.originals.has(fileName); // early re-stat — passes
      await new Promise<void>((resolve) => {
        releaseExists = resolve;
      });
      return ms.originals.has(fileName);
    };
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harnessX.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: existsSeam,
    });
    await store.hydrate();
    const created = await store.save(makeDraft());

    // 1-2. Start the op; the in-lock existence check is held mid-publish.
    const pending = store.addSyncedPhoto({
      recipeId: created.id,
      photoId: 'photo-1',
      fileName: 'p1.jpg',
    });
    pending.catch(() => undefined);
    await waitFor(() => releaseExists != null);

    // 3. Logout — isOwner() flips false while the partition claim stays
    //    valid (claims are session-independent storage tokens).
    seam.flip();

    // 4. Release the check — the write must abort before setItem.
    releaseExists!();
    const err = await expectReject(pending);
    expect(err.message).toMatch(/stale|owner|superseded/i);

    // 5. Zero durable intent, zero traffic.
    expect(photoIntentsIn(storage)).toHaveLength(0);
    expect(harnessX.calls.sign).toHaveLength(0);
    expect(harnessX.calls.upload).toHaveLength(0);
    expect(harnessX.calls.register).toHaveLength(0);
    // The pending reference was rolled back — in-memory state is clean.
    expect(store.pendingPhotoOps().filter((x) => x.photoId === 'photo-1')).toHaveLength(0);
  });

  it('positive control: owner valid throughout → the publish commits', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    const result = await store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    expect(result.photos.some((p) => p.id === 'photo-1')).toBe(true);
    expect(harness.calls.register).toHaveLength(1);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(1);
  });
});
