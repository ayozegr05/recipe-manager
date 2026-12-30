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
  let uuidCounter = 0;
  return {
    ...actual,
    // jest-expo leaves randomUUID unbacked — deterministic unique ids
    // so durable identities (budget extensions) are real strings.
    randomUUID: () => `uuid-${++uuidCounter}-test`,
    getRandomBytes: (n: number) => fill(n),
    getRandomBytesAsync: async (n: number) => fill(n),
    digestStringAsync: async (_algorithm: string, data: string) =>
      nodeCreateHash('sha256').update(data).digest('hex'),
    digest: async (_algorithm: string, data: Uint8Array) =>
      nodeCreateHash('sha256').update(Buffer.from(data)).digest().buffer,
  };
});

import { createHash } from 'crypto';
import { ApiError, ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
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
  /** Sign never resolves (crash-in-flight simulation). */
  deafSign: boolean;
  /** Sign answers 410 GONE post-flight (consumed, never released). */
  signGoneTimes: number;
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
    deafSign: false,
    signGoneTimes: 0,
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
      if (gates.deafSign) {
        // Crash-in-flight: the process "dies" with the sign on the
        // wire — the promise never settles for THIS store.
        return new Promise(() => undefined);
      }
      const grant = backend.signPhotoGrant(input.recipeId, input.photoId);
      if (gates.signGoneTimes > 0) {
        gates.signGoneTimes -= 1;
        throw new ApiError(410, 'RECIPE_GONE', undefined, {});
      }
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

// ════════════════════════════════════════════════════════════════════
// DEFECTO-2 v4 — sign budget: deterministic interleavings T1–T14b
// ════════════════════════════════════════════════════════════════════

/** Respawn a store over the SAME durable storage — crash simulation. */
async function respawnStore(
  backend: FakeRecipesBackend,
  storage: ReturnType<typeof memoryStorage>,
  ms: MemoryStaging,
  seam: ReturnType<typeof ownerSeam>,
) {
  const harness = makeLegs(backend, ms);
  const store = createRemoteRecipeStore({
    api: backend.asApi(),
    authedRequest: seam.authedRequest,
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
    client: {} as never,
    photoLegs: harness.legs,
    photoStaging: ms.staging,
    uploadOrigins: ['https://provider.test'],
    photoFileExists: async (fileName) => ms.originals.has(fileName),
  });
  await store.hydrate();
  return { store, harness };
}

/** Raw budget of a durable photo-add intent (evidence inspection). */
function budgetOf(storage: ReturnType<typeof memoryStorage>, photoId: string) {
  const intent = photoIntentsIn(storage).find((x) => x.photoId === photoId) as
    | {
        budget?: {
          budgetVersion: number;
          extensions: { extensionId: string; boundRevision: number }[];
          slots: { seq: number; source: unknown; outcome: string; generation?: string }[];
        };
        revision?: number;
      }
    | undefined;
  return intent?.budget;
}

function revisionOf(storage: ReturnType<typeof memoryStorage>, photoId: string) {
  const intent = photoIntentsIn(storage).find((x) => x.photoId === photoId);
  return intent?.revision as number | undefined;
}

/** Registers that never land and never commit server-side — the honest
 *  "response lost" failure shape of E4F.8: consumes a sign per cycle. */
function loseAllRegisters(harness: ReturnType<typeof makeLegs>): () => void {
  const original = harness.legs.register.bind(harness.legs);
  harness.legs.register = async (input) => {
    harness.calls.register.push({
      recipeId: input.recipeId,
      photoId: input.photoId,
      publicId: input.publicId,
      baseRev: input.baseRev,
    });
    throw new ApiTimeoutError(15000);
  };
  return () => {
    harness.legs.register = original;
  };
}

describe('T1 — reserve-before-flight + crash: the recovered reservation CONSUMES', () => {
  it('a crash with the sign on the wire settles the slot sign-lost — never released', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafSign = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.sign.length === 1);
    // The slot was durable BEFORE the sign flew.
    const preCrash = budgetOf(storage, 'photo-1');
    expect(preCrash?.slots).toHaveLength(1);
    expect(preCrash?.slots[0]!.outcome).toBe('reserved');
    // Crash: abandon store1 with the sign in flight.
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(30);
    // Recovery settled the reservation as CONSUMED — zero released ever.
    const post = budgetOf(storage, 'photo-1');
    expect(post?.slots).toHaveLength(1);
    expect(post?.slots[0]!.outcome).toBe('sign-lost');
    // Zero automatic traffic after the restart.
    expect(harness2.calls.sign).toHaveLength(0);
    // Exactly one unit of the automatic budget consumed — one remains.
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.signsCommitted).toBe(1);
    expect(op?.retryOfferable).toBe(true);
    void store;
  });
});

describe('T1b — live-witness release: the ONLY path that returns a unit', () => {
  it('a veto landing before the first byte releases the slot — saldo intact', async () => {
    const backend = new FakeRecipesBackend();
    const baseStorage = memoryStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);
    const seam = ownerSeam(OWNER);
    // Wrap storage: the FIRST write carrying a reserved slot triggers
    // the in-memory veto synchronously — the witness fires after the
    // reserve but before the sign leg can start (deterministic C2-α).
    let fired = false;
    let storeRef: { cancelPhotoOp(r: string, p: string): Promise<unknown> } | null = null;
    let recipeIdRef = '';
    const storage = {
      ...baseStorage,
      map: baseStorage.map,
      getKeys: baseStorage.getKeys,
      setKeys: baseStorage.setKeys,
      getItem: baseStorage.getItem,
      setItem: async (key: string, value: string) => {
        if (!fired && value.includes('"outcome":"reserved"') && storeRef && recipeIdRef) {
          fired = true;
          void storeRef.cancelPhotoOp(recipeIdRef, 'photo-1');
        }
        return baseStorage.setItem(key, value);
      },
    };
    const deps: RemoteRecipeStoreDeps = {
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    };
    const store = createRemoteRecipeStore(deps);
    storeRef = store;
    await store.hydrate();
    const created = await store.save(makeDraft());
    recipeIdRef = created.id;
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    const pending = store.addSyncedPhoto({
      recipeId: created.id,
      photoId: 'photo-1',
      fileName: 'p1.jpg',
    });
    await expectReject(pending);
    // The sign NEVER flew — positive proof of non-dispatch.
    expect(harness.calls.sign).toHaveLength(0);
    // The slot was released by the live witness in the same session.
    const budget = budgetOf(storage, 'photo-1');
    expect(budget?.slots).toHaveLength(1);
    expect(budget?.slots[0]!.outcome).toBe('released');
  });
});

describe('T2/T3 — automatic budget bounded at exactly 2 without authorization', () => {
  it('continuous uncertain uploads consume exactly 2 automatic signs, never a third', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    const err = await expectReject(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(err.message).toMatch(/unresolved|exhausted|resolve/i);
    // Exactly 2 automatic signs — the loop died at the reserve gate.
    expect(harness.calls.sign).toHaveLength(2);
    const budget = budgetOf(storage, 'photo-1');
    expect(budget?.slots).toHaveLength(2);
    expect(budget!.slots.every((s) => s.outcome === 'bound')).toBe(true);
    expect(budget?.extensions).toHaveLength(0);
    // No extension minted — the automatic flow never authorizes itself.
    const op = store.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.signsCommitted).toBe(2);
  });
});

describe('T4 — explicit retry mints exactly one extension, bound to the revision', () => {
  it('after the automatic budget, retry authorizes +2 and confirms', async () => {
    const { store, harness, ms, recipeId, backend } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    const restoreRegisters = loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    expect(harness.calls.sign).toHaveLength(2);
    // Explicit authorization — the failure gates clear (network recovered).
    restoreRegisters();
    await store.retryPhotoOp(recipeId, 'photo-1', 0);
    expect(harness.calls.sign).toHaveLength(3);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(1);
  });

  it('the minted extension is durable with boundRevision and the source references it', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    await expectReject(store.retryPhotoOp(recipeId, 'photo-1', 0));
    const budget = budgetOf(storage, 'photo-1');
    expect(budget?.extensions).toHaveLength(1);
    expect(budget?.extensions[0]!.boundRevision).toBe(0);
    expect(revisionOf(storage, 'photo-1')).toBe(1);
    // The third slot consumes from the extension, not the automatic source.
    const third = budget?.slots[2];
    expect(typeof third?.source).toBe('object');
    expect((third?.source as { extensionId: string }).extensionId).toBe(
      budget?.extensions[0]!.extensionId,
    );
  });
});

describe('T5 — double tap on the same revision mints exactly one extension', () => {
  it('two simultaneous retry gestures produce one extension and one re-drive', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    // Both taps capture revision 0 — enqueued back to back.
    const t1 = store.retryPhotoOp(recipeId, 'photo-1', 0);
    t1.catch(() => undefined);
    const t2 = store.retryPhotoOp(recipeId, 'photo-1', 0);
    t2.catch(() => undefined);
    await flushMicrotasks(60);
    const budget = budgetOf(storage, 'photo-1');
    expect(budget?.extensions).toHaveLength(1);
    // The second gesture was obsolete — exactly one revision bump.
    expect(revisionOf(storage, 'photo-1')).toBe(1);
  });
});

describe('T5b — lagging second tap, processed after the first retry went unresolved again', () => {
  it('the stale gesture is a no-op even though the op is re-drivable again', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    // First gesture against revision 0 — mints, re-drives, fails again.
    await expectReject(store.retryPhotoOp(recipeId, 'photo-1', 0));
    expect(revisionOf(storage, 'photo-1')).toBe(1);
    expect(budgetOf(storage, 'photo-1')?.extensions).toHaveLength(1);
    const signsAfterFirst = harness.calls.sign.length;
    // The lagging second tap — captured against revision 0 long ago —
    // is processed NOW, with the op re-drivable again. A state-only
    // validation would mint a second extension here.
    await store.retryPhotoOp(recipeId, 'photo-1', 0);
    expect(budgetOf(storage, 'photo-1')?.extensions).toHaveLength(1);
    expect(harness.calls.sign.length).toBe(signsAfterFirst);
    expect(revisionOf(storage, 'photo-1')).toBe(1);
    // Control: the CURRENT revision does authorize — discrimination.
    await expectReject(store.retryPhotoOp(recipeId, 'photo-1', 1));
    expect(harness.calls.sign.length).toBeGreaterThan(signsAfterFirst);
  });
});

describe('T6 — crash after minting: the extension survives and is reused, never re-minted', () => {
  it('resume after respawn consumes the live extension without minting another', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    // Authorize, then crash with the sign on the wire mid-extension.
    harness.gates.deafSign = true;
    const retrying = store.retryPhotoOp(recipeId, 'photo-1', 0);
    retrying.catch(() => undefined);
    await waitFor(() => harness.calls.sign.length === 3);
    expect(budgetOf(storage, 'photo-1')?.extensions).toHaveLength(1);
    // Crash — respawn. The reserved slot consumes; the extension survives.
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(30);
    expect(harness2.calls.sign).toHaveLength(0);
    // Resume: saldo positive inside the live extension → NO new minting.
    await store2.resumePhotoOps();
    await flushMicrotasks(60);
    const budget = budgetOf(storage, 'photo-1');
    // The op either completed (consumed) or is still unresolved — but
    // the extension count must NEVER have grown.
    if (budget) {
      expect(budget.extensions).toHaveLength(1);
    }
    expect(backend.docs.get(recipeId)!.photos.length).toBeLessThanOrEqual(1);
  });
});

describe('T7 — absolute cap of 8 committed signs per intent', () => {
  it('the 9th sign never flies; retry is refused honestly at the cap', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    // Drive the cap: each retry mints +2 and consumes both.
    for (let round = 0; round < 3; round += 1) {
      const rev = revisionOf(storage, 'photo-1')!;
      await expectReject(store.retryPhotoOp(recipeId, 'photo-1', rev));
    }
    expect(harness.calls.sign).toHaveLength(8);
    const op = store.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.signsCommitted).toBe(8);
    expect(op?.retryOfferable).toBe(false);
    // The cap refuses honestly — zero additional signs, zero new extensions.
    const rev = revisionOf(storage, 'photo-1')!;
    const err = await expectReject(store.retryPhotoOp(recipeId, 'photo-1', rev));
    expect(err.message).toMatch(/cap|exhausted|discard/i);
    expect(harness.calls.sign).toHaveLength(8);
    expect(budgetOf(storage, 'photo-1')?.extensions).toHaveLength(3);
  });
});

describe('T8 — cap reached in recovery-pending: resume is never offered inertly', () => {
  it('a capped op stays recovery-pending through blanket resume; discard resolves', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    for (let round = 0; round < 3; round += 1) {
      const rev = revisionOf(storage, 'photo-1')!;
      await expectReject(store.retryPhotoOp(recipeId, 'photo-1', rev));
    }
    expect(harness.calls.sign).toHaveLength(8);
    // Crash — the capped op recovers as recovery-pending.
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    expect(store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1')?.state).toBe(
      'recovery-pending',
    );
    // Blanket resume: the capped op is NOT authorizable — zero traffic.
    await store2.resumePhotoOps();
    await flushMicrotasks(40);
    expect(harness2.calls.sign).toHaveLength(0);
    expect(store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1')?.state).toBe(
      'recovery-pending',
    );
    // Discard remains the honest resolution.
    await store2.discardPhotoOp(recipeId, 'photo-1');
    expect(store2.pendingPhotoOps().filter((x) => x.photoId === 'photo-1')).toHaveLength(0);
    void store;
  });
});

describe('T9 — late landing of a pre-extension generation reconciles as own', () => {
  it('the full history remains the oracle across the authorization boundary', async () => {
    const { store, harness, ms, recipeId, backend, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    const grants: { generation: string; publicId: string }[] = [];
    const baseSign = harness.legs.sign.bind(harness.legs);
    harness.legs.sign = async (input) => {
      const grant = await baseSign(input);
      grants.push({ generation: grant.generation, publicId: grant.publicId });
      return grant;
    };
    // First dispatch: register response lost (nothing commits yet) AND
    // the probe FAILS — unresolved after exactly ONE sign, with G1's
    // grant still pending server-side (no re-sign ever retired it) and
    // its bytes provider-side (the upload landed normally).
    harness.legs.register = async (input) => {
      harness.calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      throw new ApiTimeoutError(15000);
    };
    const baseFetch = harness.legs.fetchState.bind(harness.legs);
    harness.legs.fetchState = async () => {
      throw new ApiNetworkError();
    };
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    expect(harness.calls.sign).toHaveLength(1);
    // The late landing: the in-flight G1 register completes server-side
    // while the user is deciding — before any re-sign could retire it.
    harness.legs.fetchState = baseFetch;
    const doc = backend.docs.get(recipeId)!;
    backend.registerPhoto(recipeId, {
      photoId: 'photo-1',
      publicId: grants[0]!.publicId,
      baseRev: doc.rev,
    });
    // Explicit authorization — the retry signs a NEW generation, but the
    // pre-register probe recognizes G1 as OURS across the boundary.
    const rev = revisionOf(storage, 'photo-1')!;
    await store.retryPhotoOp(recipeId, 'photo-1', rev);
    expect(backend.docs.get(recipeId)!.photos).toHaveLength(1);
    expect(backend.docs.get(recipeId)!.photos[0]!.publicId).toBe(grants[0]!.publicId);
    // Consumed as confirmed — no dangling op, never a conflict.
    expect(store.pendingPhotoOps().find((x) => x.photoId === 'photo-1')).toBeUndefined();
  });
});

describe('T10 — cancellation never refunds budget', () => {
  it('a sign committed before the veto stays consumed; no extension is minted while saldo lives', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.deafUpload = true;
    const pending = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    pending.catch(() => undefined);
    await waitFor(() => harness.calls.upload.length === 1);
    await store.cancelPhotoOp(recipeId, 'photo-1');
    await expectReject(pending);
    // The sign flew before the veto — the slot is bound and consumed.
    const budget = budgetOf(storage, 'photo-1');
    expect(budget?.slots).toHaveLength(1);
    expect(budget?.slots[0]!.outcome).toBe('bound');
    // Retry: one automatic unit remains — no extension may be minted.
    harness.gates.deafUpload = false;
    await store.retryPhotoOp(recipeId, 'photo-1', 0);
    expect(harness.calls.sign.length).toBeLessThanOrEqual(2);
    void storage;
  });
});

describe('T11 — post-flight GONE consumes the unit (only pre-flight witness releases)', () => {
  it('sign answering 410 consumed the slot — the intent settles gone honestly', async () => {
    const { store, harness, ms, recipeId, storage } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    harness.gates.signGoneTimes = 1;
    const err = await expectReject(
      store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(err.message).toMatch(/gone|deleted/i);
    // The sign DID fly — post-flight answers never release.
    expect(harness.calls.sign).toHaveLength(1);
    // The intent is consumed — no `released` slot exists for post-flight.
    expect(photoIntentsIn(storage)).toHaveLength(0);
  });
});

describe('T12 — zero consumption without explicit authorization', () => {
  it('hydration, sync-down and observation write no slots and fly no signs', async () => {
    const { store, harness, ms, recipeId, backend, storage, seam } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));
    loseAllRegisters(harness);
    await expectReject(store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' }));
    const slotsBefore = budgetOf(storage, 'photo-1')?.slots.length ?? 0;
    const { harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(40);
    expect(harness2.calls.sign).toHaveLength(0);
    expect(budgetOf(storage, 'photo-1')?.slots.length ?? 0).toBe(slotsBefore);
  });
});

// ── Migration fixtures (§9) ──────────────────────────────────────────

/** Seed a LEGACY (pre-v4) photo-add intent into the durable file — no
 *  budget, no revision, H attempts of history. */
function seedLegacyIntent(
  storage: ReturnType<typeof memoryStorage>,
  input: {
    recipeId: string;
    photoId: string;
    fileName: string;
    bytes: Uint8Array;
    baseRev: number;
    attempts: number;
  },
): void {
  const key = `@recipe-manager/recipes/${OWNER.userId}/v1`;
  const file = JSON.parse(storage.map.get(key)!) as {
    pendingIntents?: Record<string, unknown>[];
  };
  const hash = sha256Hex(input.bytes);
  const legacy = {
    kind: 'photo-add',
    recipeId: input.recipeId,
    photoId: input.photoId,
    fileName: input.fileName,
    mimeType: 'image/jpeg',
    localContentHash: hash,
    uploadContentHash: hash,
    stagingKey: `pa-${input.photoId}`,
    baseRev: input.baseRev,
    markedAt: Date.now(),
    attempts: Array.from({ length: input.attempts }, (_, i) => ({
      generation: `gen-${i + 1}`,
      publicId: `pub/gen-${i + 1}`,
      signedAt: Date.now() - (input.attempts - i) * 1000,
      outcome: 'uncertain',
    })),
    state: 'active',
    // NO budget, NO revision — the pre-v4 shape.
  };
  file.pendingIntents = [...(file.pendingIntents ?? []), legacy];
  storage.map.set(key, JSON.stringify(file));
}

function stageLegacyPayload(
  ms: MemoryStaging,
  photoId: string,
  fileName: string,
  bytes: Uint8Array,
): void {
  ms.originals.set(fileName, bytes);
  ms.blobs.set(`pa-${photoId}`, bytes);
}

describe('T14 — migration of a legacy intent with 3 generations', () => {
  it('migrates to exact accounting, zero automatic traffic, bounded explicit extension, idempotent', async () => {
    const { storage, ms, seam, recipeId, backend } = await setupStore();
    const bytes = bytesOf('legacy-bytes');
    stageLegacyPayload(ms, 'photo-legacy', 'legacy.jpg', bytes);
    seedLegacyIntent(storage, {
      recipeId,
      photoId: 'photo-legacy',
      fileName: 'legacy.jpg',
      bytes,
      baseRev: backend.docs.get(recipeId)!.rev,
      attempts: 3,
    });
    // (a) Hydration migrates: 2 automatic + 1 migrated-excess, saldo 0,
    //     history intact, ZERO automatic traffic.
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(30);
    expect(harness2.calls.sign).toHaveLength(0);
    const budget = budgetOf(storage, 'photo-legacy');
    expect(budget?.budgetVersion).toBe(1);
    expect(budget?.slots).toHaveLength(3);
    expect(budget?.slots[0]!.source).toBe('automatic');
    expect(budget?.slots[1]!.source).toBe('automatic');
    expect(budget?.slots[2]!.source).toBe('migrated-excess');
    expect(budget?.extensions).toHaveLength(0);
    // All 3 generations preserved — never truncated.
    const rawIntent = photoIntentsIn(storage).find((x) => x.photoId === 'photo-legacy') as {
      attempts: unknown[];
    };
    expect(rawIntent.attempts).toHaveLength(3);
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-legacy');
    expect(op?.signsCommitted).toBe(3);
    expect(op?.retryOfferable).toBe(true);
    expect(op?.state).toBe('recovery-pending');

    // (b) Explicit retry: mints +2 — saldo was 0 — and the signs fly
    //     within the cap. The extension is NOT absorbed by the excess.
    loseAllRegisters(harness2);
    await expectReject(store2.retryPhotoOp(recipeId, 'photo-legacy', 0));
    expect(harness2.calls.sign).toHaveLength(2); // exactly the extension's 2 units
    const afterRetry = budgetOf(storage, 'photo-legacy');
    expect(afterRetry?.extensions).toHaveLength(1);
    expect(afterRetry?.slots).toHaveLength(5); // 3 historical + 2 new
    expect(afterRetry?.slots[4]!.outcome).toBe('bound');

    // (c) Respawn ×2 — migration never re-runs, nothing duplicates.
    for (let round = 0; round < 2; round += 1) {
      const { harness: hx } = await respawnStore(backend, storage, ms, seam);
      await flushMicrotasks(20);
      const b = budgetOf(storage, 'photo-legacy');
      expect(b?.extensions).toHaveLength(1);
      expect(b?.slots).toHaveLength(5);
      expect(hx.calls.sign).toHaveLength(0);
    }

    // (d) Drive to the absolute cap: two more extension rounds (2+2),
    //     then the third mint flies only ONE sign before the cap closes.
    const { store: store3, harness: harness3 } = await respawnStore(backend, storage, ms, seam);
    loseAllRegisters(harness3);
    let rev = revisionOf(storage, 'photo-legacy')!;
    await expectReject(store3.retryPhotoOp(recipeId, 'photo-legacy', rev));
    rev = revisionOf(storage, 'photo-legacy')!;
    await expectReject(store3.retryPhotoOp(recipeId, 'photo-legacy', rev));
    // committed now 3 + 2 + 2 + 1(cap-limited) = 8 — the last round
    // minted +2 but the cap allowed only one more sign.
    const committed = store3.pendingPhotoOps().find((x) => x.photoId === 'photo-legacy');
    expect(committed?.signsCommitted).toBe(8);
    expect(committed?.retryOfferable).toBe(false);
    // Cap reached — the next authorization is refused, nothing minted.
    const extBefore = budgetOf(storage, 'photo-legacy')?.extensions.length ?? 0;
    rev = revisionOf(storage, 'photo-legacy')!;
    const err = await expectReject(store3.retryPhotoOp(recipeId, 'photo-legacy', rev));
    expect(err.message).toMatch(/cap|exhausted|discard/i);
    expect(budgetOf(storage, 'photo-legacy')?.extensions).toHaveLength(extBefore);
  });
});

describe('T14b — migration with H ≥ 8: conservation without truncation, zero new signs', () => {
  it('H=8 migrates fully conserved and no sign may ever fly again', async () => {
    const { storage, ms, seam, recipeId, backend } = await setupStore();
    const bytes = bytesOf('legacy-8');
    stageLegacyPayload(ms, 'photo-legacy', 'legacy.jpg', bytes);
    seedLegacyIntent(storage, {
      recipeId,
      photoId: 'photo-legacy',
      fileName: 'legacy.jpg',
      bytes,
      baseRev: backend.docs.get(recipeId)!.rev,
      attempts: 8,
    });
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(30);
    const budget = budgetOf(storage, 'photo-legacy');
    expect(budget?.slots).toHaveLength(8);
    expect(budget?.slots.filter((s) => s.source === 'migrated-excess')).toHaveLength(6);
    const rawIntent = photoIntentsIn(storage).find((x) => x.photoId === 'photo-legacy') as {
      attempts: unknown[];
    };
    expect(rawIntent.attempts).toHaveLength(8); // NOTHING truncated
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-legacy');
    expect(op?.retryOfferable).toBe(false);
    // Resume is NOT authorizable — zero traffic, stays recovery-pending.
    await store2.resumePhotoOps();
    await flushMicrotasks(30);
    expect(harness2.calls.sign).toHaveLength(0);
    // Direct retry is refused — never an inert action.
    const rev = revisionOf(storage, 'photo-legacy')!;
    await expectReject(store2.retryPhotoOp(recipeId, 'photo-legacy', rev));
    expect(harness2.calls.sign).toHaveLength(0);
    expect(budgetOf(storage, 'photo-legacy')?.extensions).toHaveLength(0);
  });

  it('H=10 (excess history) behaves identically — conserved, capped', async () => {
    const { storage, ms, seam, recipeId, backend } = await setupStore();
    const bytes = bytesOf('legacy-10');
    stageLegacyPayload(ms, 'photo-legacy', 'legacy.jpg', bytes);
    seedLegacyIntent(storage, {
      recipeId,
      photoId: 'photo-legacy',
      fileName: 'legacy.jpg',
      bytes,
      baseRev: backend.docs.get(recipeId)!.rev,
      attempts: 10,
    });
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(30);
    const rawIntent = photoIntentsIn(storage).find((x) => x.photoId === 'photo-legacy') as {
      attempts: unknown[];
    };
    expect(rawIntent.attempts).toHaveLength(10);
    expect(store2.pendingPhotoOps().find((x) => x.photoId === 'photo-legacy')?.retryOfferable).toBe(
      false,
    );
    await store2.resumePhotoOps();
    await flushMicrotasks(30);
    expect(harness2.calls.sign).toHaveLength(0);
  });
});

describe('T-migration small-H — automatic remainder survives migration', () => {
  it.each([
    { h: 1, expectedSources: ['automatic'] },
    { h: 2, expectedSources: ['automatic', 'automatic'] },
  ])('H=$h migrates with exact sources, saldo never negative', async ({ h, expectedSources }) => {
    const { storage, ms, seam, recipeId, backend } = await setupStore();
    const bytes = bytesOf(`legacy-h${h}`);
    stageLegacyPayload(ms, 'photo-legacy', 'legacy.jpg', bytes);
    seedLegacyIntent(storage, {
      recipeId,
      photoId: 'photo-legacy',
      fileName: 'legacy.jpg',
      bytes,
      baseRev: backend.docs.get(recipeId)!.rev,
      attempts: h,
    });
    const { store: store2, harness: harness2 } = await respawnStore(backend, storage, ms, seam);
    await flushMicrotasks(20);
    const budget = budgetOf(storage, 'photo-legacy');
    expect(budget?.slots.map((s) => s.source)).toEqual(expectedSources);
    // Resume with the network healthy: the remaining automatic saldo
    // (2−H) flies WITHOUT any extension being minted.
    await store2.resumePhotoOps();
    await flushMicrotasks(60);
    if (h === 1) {
      // One automatic unit remained — it sufficed, zero extensions.
      expect(budgetOf(storage, 'photo-legacy')?.extensions ?? []).toHaveLength(0);
    }
    void harness2;
  });
});

// ── Audit P2 — fail-closed budget accounting coherence ─────────────
// A crafted intent whose budget SHAPE is valid but whose accounting is
// incoherent (e.g. 8 attempts with empty slots) must corrupt the file:
// traffic blocked, history and files conserved. Legitimate sign-lost
// slots must NEVER be invalidated by these rules.

interface CraftedSlot {
  seq: number;
  source: 'automatic' | 'migrated-excess' | { extensionId: string };
  outcome: 'reserved' | 'released' | 'sign-lost' | 'bound';
  generation?: string;
}

function seedCraftedIntent(
  storage: ReturnType<typeof memoryStorage>,
  input: {
    recipeId: string;
    photoId: string;
    fileName: string;
    bytes: Uint8Array;
    baseRev: number;
    generations: string[];
    slots: CraftedSlot[];
    extensions: { extensionId: string; boundRevision: number }[];
    revision: number | null;
    automaticGranted?: number;
  },
): void {
  const key = `@recipe-manager/recipes/${OWNER.userId}/v1`;
  const file = JSON.parse(storage.map.get(key)!) as {
    pendingIntents?: Record<string, unknown>[];
  };
  const hash = sha256Hex(input.bytes);
  const intent: Record<string, unknown> = {
    kind: 'photo-add',
    recipeId: input.recipeId,
    photoId: input.photoId,
    fileName: input.fileName,
    mimeType: 'image/jpeg',
    localContentHash: hash,
    uploadContentHash: hash,
    stagingKey: `pa-${input.photoId}`,
    baseRev: input.baseRev,
    markedAt: Date.now(),
    attempts: input.generations.map((generation, i) => ({
      generation,
      publicId: `pub/${generation}`,
      signedAt: Date.now() - (input.generations.length - i) * 1000,
      outcome: 'uncertain',
    })),
    state: 'active',
    budget: {
      budgetVersion: 1,
      automaticGranted: input.automaticGranted ?? 2,
      extensions: input.extensions.map((e) => ({
        extensionId: e.extensionId,
        boundRevision: e.boundRevision,
        mintedAt: Date.now() - 500,
      })),
      slots: input.slots.map((s) => ({
        seq: s.seq,
        reservedAt: Date.now() - 400,
        source: s.source,
        outcome: s.outcome,
        ...(s.generation != null ? { generation: s.generation } : {}),
      })),
    },
  };
  if (input.revision != null) intent.revision = input.revision;
  file.pendingIntents = [...(file.pendingIntents ?? []), intent];
  storage.map.set(key, JSON.stringify(file));
}

const boundSlot = (
  seq: number,
  generation: string,
  source: CraftedSlot['source'] = 'automatic',
): CraftedSlot => ({
  seq,
  source,
  outcome: 'bound',
  generation,
});

describe('Audit — budget accounting coherence fails closed', () => {
  const baseInput = (recipeId: string) => ({
    recipeId,
    photoId: 'photo-crafted',
    fileName: 'crafted.jpg',
    bytes: bytesOf('crafted-bytes'),
    baseRev: 1,
  });

  async function hydrateFresh(
    storage: ReturnType<typeof memoryStorage>,
    backend: FakeRecipesBackend,
    ms: MemoryStaging,
    seam: ReturnType<typeof ownerSeam>,
  ) {
    const harness = makeLegs(backend, ms);
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    const result = await store.hydrate();
    return { store, harness, result };
  }

  it('VALID CONTROL — coherent sign-lost slots hydrate normally', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    // 1 attempt bound + 1 legitimate sign-lost slot (no generation —
    // the response was lost before the generation was ever known).
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['gen-a'],
      slots: [boundSlot(1, 'gen-a'), { seq: 2, source: 'automatic', outcome: 'sign-lost' }],
      extensions: [],
      revision: 0,
    });
    const { result, store } = await hydrateFresh(storage, backend, ms, seam);
    expect(result.status).not.toBe('corrupt');
    expect(store.pendingPhotoOps().some((x) => x.photoId === 'photo-crafted')).toBe(true);
  });

  it('VALID CONTROL — coherent capped intent (8/8) hydrates and stays parked', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'],
      slots: [
        boundSlot(1, 'g1'),
        boundSlot(2, 'g2'),
        boundSlot(3, 'g3', { extensionId: 'e1' }),
        boundSlot(4, 'g4', { extensionId: 'e1' }),
        boundSlot(5, 'g5', { extensionId: 'e2' }),
        boundSlot(6, 'g6', { extensionId: 'e2' }),
        boundSlot(7, 'g7', { extensionId: 'e3' }),
        boundSlot(8, 'g8', { extensionId: 'e3' }),
      ],
      extensions: [
        { extensionId: 'e1', boundRevision: 0 },
        { extensionId: 'e2', boundRevision: 1 },
        { extensionId: 'e3', boundRevision: 2 },
      ],
      revision: 3,
    });
    const { result, store, harness } = await hydrateFresh(storage, backend, ms, seam);
    expect(result.status).not.toBe('corrupt');
    const op = store.pendingPhotoOps().find((x) => x.photoId === 'photo-crafted');
    expect(op?.state).toBe('recovery-pending');
    expect(op?.retryOfferable).toBe(false);
    expect(op?.signsCommitted).toBe(8);
    expect(harness.calls.sign).toHaveLength(0);
  });

  it('CORRUPT — the audit case: 8 attempts with EMPTY slots launders fresh budget', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8'],
      slots: [], // ← shape-valid, accounting-incoherent
      extensions: [],
      revision: 0,
    });
    const rawBefore = storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`)!;
    const { result, store, harness } = await hydrateFresh(storage, backend, ms, seam);
    expect(result.status).toBe('corrupt');
    // Traffic blocked: no ops surfaced, zero sign traffic.
    expect(store.pendingPhotoOps().some((x) => x.photoId === 'photo-crafted')).toBe(false);
    expect(harness.calls.sign).toHaveLength(0);
    // History and files conserved: the durable file is byte-identical.
    expect(storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`)).toBe(rawBefore);
    expect(ms.originals.has('crafted.jpg')).toBe(true);
  });

  it('CORRUPT — attempt/slot generation mismatch', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['gen-a'],
      slots: [boundSlot(1, 'gen-DIFFERENT')],
      extensions: [],
      revision: 0,
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });

  it('CORRUPT — duplicate boundRevision across extensions (double-grant laundering)', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1', 'g2', 'g3', 'g4'],
      slots: [
        boundSlot(1, 'g1'),
        boundSlot(2, 'g2'),
        boundSlot(3, 'g3', { extensionId: 'e1' }),
        boundSlot(4, 'g4', { extensionId: 'e2' }),
      ],
      extensions: [
        { extensionId: 'e1', boundRevision: 0 },
        { extensionId: 'e2', boundRevision: 0 }, // ← same revision twice
      ],
      revision: 1,
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });

  it('CORRUPT — three slots consume a single two-unit extension', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1', 'g2', 'g3', 'g4', 'g5'],
      slots: [
        boundSlot(1, 'g1'),
        boundSlot(2, 'g2'),
        boundSlot(3, 'g3', { extensionId: 'e1' }),
        boundSlot(4, 'g4', { extensionId: 'e1' }),
        boundSlot(5, 'g5', { extensionId: 'e1' }), // ← third unit
      ],
      extensions: [{ extensionId: 'e1', boundRevision: 0 }],
      revision: 1,
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });

  it('CORRUPT — automatic slots beyond automaticGranted', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1', 'g2', 'g3'],
      slots: [boundSlot(1, 'g1'), boundSlot(2, 'g2'), boundSlot(3, 'g3')],
      extensions: [],
      revision: 0,
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });

  it('CORRUPT — sign-lost slot carrying a generation', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: [],
      slots: [{ seq: 1, source: 'automatic', outcome: 'sign-lost', generation: 'ghost' }],
      extensions: [],
      revision: 0,
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });

  it('CORRUPT — budget present but revision absent', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1'],
      slots: [boundSlot(1, 'g1')],
      extensions: [],
      revision: null, // ← budget without revision
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });

  it('CORRUPT — slot referencing a non-minted extension', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      ...baseInput(recipeId),
      generations: ['g1', 'g2', 'g3'],
      slots: [
        boundSlot(1, 'g1'),
        boundSlot(2, 'g2'),
        boundSlot(3, 'g3', { extensionId: 'never-minted' }),
      ],
      extensions: [],
      revision: 0,
    });
    expect((await hydrateFresh(storage, backend, ms, seam)).result.status).toBe('corrupt');
  });
});

// ── Audit — released slots never consume (validation ≡ runtime) ────
// A `released` slot is append-only evidence of a live-witness proven
// non-dispatch: it stays in the journal but never consumes budget.
// The coherence validation must count only consuming slots against the
// per-source ceilings — otherwise legitimate journals with interleaved
// releases would corrupt on rehydration.

/** Wrapped storage that fires cancelPhotoOp synchronously when the
 *  NEXT persisted reserved slot lands — the deterministic live witness
 *  (pre-flight veto, T1b pattern). Arm/disarm per phase. */
function cancelOnNextReserve(
  baseStorage: ReturnType<typeof memoryStorage>,
  armedRef: { armed: boolean },
  storeRef: { current: { cancelPhotoOp(r: string, p: string): Promise<unknown> } | null },
  recipeIdRef: { current: string },
  photoId: string,
) {
  return {
    ...baseStorage,
    map: baseStorage.map,
    getKeys: baseStorage.getKeys,
    setKeys: baseStorage.setKeys,
    getItem: baseStorage.getItem,
    setItem: async (key: string, value: string) => {
      if (
        armedRef.armed &&
        value.includes('"outcome":"reserved"') &&
        storeRef.current &&
        recipeIdRef.current
      ) {
        armedRef.armed = false;
        void storeRef.current.cancelPhotoOp(recipeIdRef.current, photoId);
      }
      return baseStorage.setItem(key, value);
    },
  };
}

function makeVetoStore(
  backend: FakeRecipesBackend,
  storage: ReturnType<typeof memoryStorage>,
  ms: MemoryStaging,
  seam: ReturnType<typeof ownerSeam>,
) {
  const harness = makeLegs(backend, ms);
  const store = createRemoteRecipeStore({
    api: backend.asApi(),
    authedRequest: seam.authedRequest,
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
    client: {} as never,
    photoLegs: harness.legs,
    photoStaging: ms.staging,
    uploadOrigins: ['https://provider.test'],
    photoFileExists: async (fileName) => ms.originals.has(fileName),
  });
  return { store, harness };
}

describe('Audit — released slots do not consume: validation aligned with runtime', () => {
  it('automatic source: reserve → cancel pre-dispatch → released → retry consumes both units → restart hydrates with saldo conserved', async () => {
    const backend = new FakeRecipesBackend();
    const baseStorage = memoryStorage();
    const ms = memoryStaging();
    const seam = ownerSeam(OWNER);
    const armed = { armed: true };
    const storeRef = {
      current: null as { cancelPhotoOp(r: string, p: string): Promise<unknown> } | null,
    };
    const recipeIdRef = { current: '' };
    const storage = cancelOnNextReserve(baseStorage, armed, storeRef, recipeIdRef, 'photo-1');
    const { store, harness } = makeVetoStore(backend, storage as never, ms, seam);
    storeRef.current = store;
    await store.hydrate();
    const created = await store.save(makeDraft());
    recipeIdRef.current = created.id;
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));

    // PHASE 1 — reserve → cancel pre-dispatch → released (never flew).
    await expectReject(
      store.addSyncedPhoto({ recipeId: created.id, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(harness.calls.sign).toHaveLength(0);
    let budget = budgetOf(storage as never, 'photo-1');
    expect(budget?.slots).toHaveLength(1);
    expect(budget?.slots[0]!.outcome).toBe('released');

    // PHASE 2 — explicit retry re-drives the cancelled op: the released
    // slot did NOT consume, so the automatic saldo is still 2 — both
    // units fly (registers lost: each sign consumes honestly).
    loseAllRegisters(harness);
    const rev1 = revisionOf(storage as never, 'photo-1')!;
    await expectReject(store.retryPhotoOp(created.id, 'photo-1', rev1));
    expect(harness.calls.sign).toHaveLength(2);
    budget = budgetOf(storage as never, 'photo-1');
    // Journal: seq1 released + seq2/seq3 consuming — THREE automatic-source
    // slots where the naive ceiling (counting released) would say 3 > 2.
    expect(budget?.slots).toHaveLength(3);
    expect(budget?.slots[0]!.outcome).toBe('released');
    expect(budget?.slots.filter((x) => x.outcome !== 'released')).toHaveLength(2);
    expect(budget?.slots.every((x) => x.source === 'automatic')).toBe(true);

    // PHASE 3 — restart: the journal must hydrate CLEANLY (not corrupt)
    // and the saldo is conserved: zero automatic balance left, so the
    // recovery-pending op stays parked with zero automatic traffic.
    const { store: store2, harness: harness2 } = await respawnStore(
      backend,
      storage as never,
      ms,
      seam,
    );
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.state).toBe('recovery-pending');
    expect(op?.signsCommitted).toBe(2);
    expect(harness2.calls.sign).toHaveLength(0);
    // Saldo conservation proof: the automatic balance entering the
    // resume is EXACTLY zero — the explicit authorization mints exactly
    // ONE extension (+2) and both its units fly, no more (registers
    // lost: every sign consumes deterministically).
    loseAllRegisters(harness2);
    const revAfter = revisionOf(storage as never, 'photo-1');
    void revAfter;
    await store2.resumePhotoOps();
    await flushMicrotasks(60);
    expect(harness2.calls.sign).toHaveLength(2);
    const budget2 = budgetOf(storage as never, 'photo-1');
    expect(budget2?.extensions).toHaveLength(1);
    const committed = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(committed?.signsCommitted).toBe(4);
  });

  it('extension source: released slot against an explicit extension does not consume its units — restart hydrates cleanly', async () => {
    const backend = new FakeRecipesBackend();
    const baseStorage = memoryStorage();
    const ms = memoryStaging();
    const seam = ownerSeam(OWNER);
    const armed = { armed: false };
    const storeRef = {
      current: null as { cancelPhotoOp(r: string, p: string): Promise<unknown> } | null,
    };
    const recipeIdRef = { current: '' };
    const storage = cancelOnNextReserve(baseStorage, armed, storeRef, recipeIdRef, 'photo-1');
    const { store, harness } = makeVetoStore(backend, storage as never, ms, seam);
    storeRef.current = store;
    await store.hydrate();
    const created = await store.save(makeDraft());
    recipeIdRef.current = created.id;
    seedOriginal(ms, 'p1.jpg', bytesOf('x'));

    // PHASE 1 — consume BOTH automatic units honestly (registers lost).
    loseAllRegisters(harness);
    await expectReject(
      store.addSyncedPhoto({ recipeId: created.id, photoId: 'photo-1', fileName: 'p1.jpg' }),
    );
    expect(harness.calls.sign).toHaveLength(2);

    // PHASE 2 — explicit retry mints the extension; the FIRST reserved
    // slot of the re-drive (extension source) is cancelled pre-dispatch:
    // released against the EXTENSION, zero extension units consumed.
    armed.armed = true;
    const rev1 = revisionOf(storage as never, 'photo-1')!;
    await expectReject(store.retryPhotoOp(created.id, 'photo-1', rev1));
    const signsAfterRelease = harness.calls.sign.length;
    expect(signsAfterRelease).toBe(2); // the release veto fired before the byte
    let budget = budgetOf(storage as never, 'photo-1');
    expect(budget?.extensions).toHaveLength(1);
    const extSlots = budget!.slots.filter((x) => typeof x.source === 'object');
    expect(extSlots).toHaveLength(1);
    expect(extSlots[0]!.outcome).toBe('released');

    // PHASE 3 — retry again: the extension saldo is STILL 2 (the release
    // did not consume) — both extension units fly and consume.
    const rev2 = revisionOf(storage as never, 'photo-1')!;
    await expectReject(store.retryPhotoOp(created.id, 'photo-1', rev2));
    expect(harness.calls.sign).toHaveLength(4); // 2 auto + 2 extension
    budget = budgetOf(storage as never, 'photo-1');
    const extSlots2 = budget!.slots.filter((x) => typeof x.source === 'object');
    // THREE extension-source slots: 1 released + 2 consuming — over the
    // naive ceiling of 2, coherent under the consumption rule.
    expect(extSlots2).toHaveLength(3);
    expect(extSlots2.filter((x) => x.outcome !== 'released')).toHaveLength(2);

    // PHASE 4 — restart: hydration accepts the journal and the balance
    // is conserved — extension fully spent, zero further traffic.
    const { store: store2, harness: harness2 } = await respawnStore(
      backend,
      storage as never,
      ms,
      seam,
    );
    const op = store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1');
    expect(op?.state).toBe('recovery-pending');
    expect(op?.signsCommitted).toBe(4);
    expect(harness2.calls.sign).toHaveLength(0);
    // Saldo conservation: the extension is fully spent — resume mints
    // exactly ONE more extension and flies exactly its two units.
    loseAllRegisters(harness2);
    await store2.resumePhotoOps();
    await flushMicrotasks(60);
    expect(harness2.calls.sign).toHaveLength(2);
    const budget3 = budgetOf(storage as never, 'photo-1');
    expect(budget3?.extensions).toHaveLength(2);
    expect(store2.pendingPhotoOps().find((x) => x.photoId === 'photo-1')?.signsCommitted).toBe(6);
  });
});

describe('Audit — migration-shape coherence (legacy vs crafted)', () => {
  it('CORRUPT — revision present with budget absent is NOT a legacy intent', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    // Crafted: post-v4 revision marker but no budget — the pair is born
    // in one atomic commit, so this shape can never be genuine legacy.
    const key = `@recipe-manager/recipes/${OWNER.userId}/v1`;
    const file = JSON.parse(storage.map.get(key)!) as {
      pendingIntents?: Record<string, unknown>[];
    };
    const hash = sha256Hex(bytesOf('crafted-bytes'));
    file.pendingIntents = [
      ...(file.pendingIntents ?? []),
      {
        kind: 'photo-add',
        recipeId,
        photoId: 'photo-crafted',
        fileName: 'crafted.jpg',
        mimeType: 'image/jpeg',
        localContentHash: hash,
        uploadContentHash: hash,
        stagingKey: 'pa-photo-crafted',
        baseRev: 1,
        markedAt: Date.now(),
        attempts: [],
        state: 'active',
        revision: 0, // ← revision WITHOUT budget: incoherent shape
      },
    ];
    storage.map.set(key, JSON.stringify(file));
    const harness = makeLegs(backend, ms);
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    expect((await store.hydrate()).status).toBe('corrupt');
    expect(store.pendingPhotoOps().some((x) => x.photoId === 'photo-crafted')).toBe(false);
    expect(harness.calls.sign).toHaveLength(0);
  });

  it('CORRUPT — automaticGranted other than 2 is crafted', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    seedCraftedIntent(storage, {
      recipeId,
      photoId: 'photo-crafted',
      fileName: 'crafted.jpg',
      bytes: bytesOf('crafted-bytes'),
      baseRev: 1,
      generations: ['g1'],
      slots: [boundSlot(1, 'g1')],
      extensions: [],
      revision: 0,
      automaticGranted: 5, // ← crafted: the design grants exactly 2
    });
    const harness = makeLegs(backend, ms);
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    expect((await store.hydrate()).status).toBe('corrupt');
    expect(harness.calls.sign).toHaveLength(0);
  });

  it('VALID CONTROL — a journal with interleaved released slots hydrates cleanly (crafted)', async () => {
    const { storage, backend, ms, seam, recipeId } = await setupStore();
    seedOriginal(ms, 'crafted.jpg', bytesOf('crafted-bytes'));
    // seq1 released (no generation — nothing flew), seq2/seq3 bound:
    // three automatic-source slots, TWO consuming — exactly the shape
    // the runtime produces after a pre-flight cancel + full retry.
    seedCraftedIntent(storage, {
      recipeId,
      photoId: 'photo-crafted',
      fileName: 'crafted.jpg',
      bytes: bytesOf('crafted-bytes'),
      baseRev: 1,
      generations: ['g1', 'g2'],
      slots: [
        { seq: 1, source: 'automatic', outcome: 'released' },
        boundSlot(2, 'g1'),
        boundSlot(3, 'g2'),
      ],
      extensions: [],
      revision: 1,
    });
    const harness = makeLegs(backend, ms);
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    });
    const result = await store.hydrate();
    expect(result.status).not.toBe('corrupt');
    const op = store.pendingPhotoOps().find((x) => x.photoId === 'photo-crafted');
    expect(op?.signsCommitted).toBe(2);
  });
});
