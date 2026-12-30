// Phase 4F.3 — deterministic acceptance of recipe creation with photos
// (matrix phase-4f-acceptance-matrix.md E4F.39–E4F.53): the durable
// atomic CREATE → photo-adds transition, direct-evidence-only
// attribution, frozen photo references, provenance-born photo-adds.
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
import type { CreateRecipeRequest } from '@recipe-manager/shared';
import { ApiError, ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
import {
  createRemoteRecipeStore,
  RemoteRecipeStoreError,
  type RemoteRecipeStore,
  type RemoteRecipeStoreDeps,
} from '../lib/remote-recipe-store';
import { manualProofsKey, type ManualPhotoProof } from '../lib/recipe-photo-proofs';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import { memoryStaging, bytesOf, type MemoryStaging } from '@/test-utils/photo-transfer-test-utils';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import type { PhotoLegs } from '../lib/recipe-photo-legs';
import type { RecipesApi } from '../lib/sync-client';
import type { LocalRecipe, SyncedRecipe } from '../data/local-recipe';
import { listEligiblePhotos } from '../../settings/manage-photos';
import { claimPartition, createPartitionClaim } from '../../sync/storage-partitions';

jest.useFakeTimers({ legacyFakeTimers: false });

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

const OWNER = { gen: 1, sid: 's1', userId: 'user-a' };
const CACHE_KEY = `@recipe-manager/recipes/${OWNER.userId}/v1`;

// ── Photo legs seam (same shape as the 4F.1/4F.2 harness) ────────────
interface Gates {
  signUncertainTimes: number;
  uploadFailTimes: number;
  uploadUncertainTimes: number;
  registerUncertainTimes: number;
  deafSign: boolean;
  deafUpload: boolean;
}

function makeLegs(backend: FakeRecipesBackend, ms: MemoryStaging) {
  const gates: Gates = {
    signUncertainTimes: 0,
    uploadFailTimes: 0,
    uploadUncertainTimes: 0,
    registerUncertainTimes: 0,
    deafSign: false,
    deafUpload: false,
  };
  const calls = {
    sign: [] as { recipeId: string; photoId: string }[],
    upload: [] as { publicId: string }[],
    register: [] as { recipeId: string; photoId: string; publicId: string; baseRev: number }[],
    fetchState: 0,
  };
  const legs: PhotoLegs = {
    async sign(input) {
      calls.sign.push({ recipeId: input.recipeId, photoId: input.photoId });
      if (gates.deafSign) return new Promise(() => undefined);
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
      if (gates.deafUpload) return new Promise<void>(() => undefined);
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
        backend.providerAssets.set(publicId, bytes);
        throw new ApiTimeoutError(15000);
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
      if (gates.registerUncertainTimes > 0) {
        gates.registerUncertainTimes -= 1;
        backend.registerPhoto(input.recipeId, {
          photoId: input.photoId,
          publicId: input.publicId,
          baseRev: input.baseRev,
        });
        throw new ApiTimeoutError(15000);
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
    async delete() {
      throw new Error('delete not used in this suite');
    },
  };
  return { gates, calls, legs };
}
type LegsHarness = ReturnType<typeof makeLegs>;

// ── Store setup ──────────────────────────────────────────────────────
async function waitFor(cond: () => boolean, rounds = 500): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    if (cond()) return;
    await Promise.resolve();
  }
  throw new Error('waitFor exhausted');
}

type Storage = ReturnType<typeof memoryStorage>;

interface Harness {
  storage: Storage;
  backend: FakeRecipesBackend;
  ms: MemoryStaging;
  harness: LegsHarness;
  seam: ReturnType<typeof ownerSeam>;
  sent: CreateRecipeRequest[];
  createMode: { mode: 'ok' | 'timeout' | 'land-then-timeout' | 'network' };
  makeStore: () => RemoteRecipeStore;
  hooks: { onCreateDispatched?: () => void };
  createInvalid: { times: number; status: number };
}

function makeHarness(): Harness {
  const backend = new FakeRecipesBackend();
  const storage = memoryStorage();
  const ms = memoryStaging();
  const harness = makeLegs(backend, ms);
  const seam = ownerSeam(OWNER);
  const sent: CreateRecipeRequest[] = [];
  const createMode = { mode: 'ok' as 'ok' | 'timeout' | 'land-then-timeout' | 'network' };
  const hooks: { onCreateDispatched?: () => void } = {};
  // Post-commit invalid-response injection: the server DID commit (the
  // backend processes the write first), then the body fails validation.
  const createInvalid = { times: 0, status: 201 };
  const api: RecipesApi = backend.asApi({
    create: async (b, body) => {
      sent.push(body);
      if (createMode.mode === 'timeout') throw new ApiTimeoutError(5000);
      if (createMode.mode === 'network') throw new ApiNetworkError();
      const res = await backend.create(b, body);
      if (createMode.mode === 'land-then-timeout') throw new ApiTimeoutError(5000);
      hooks.onCreateDispatched?.();
      if (createInvalid.times > 0) {
        createInvalid.times -= 1;
        throw new ApiError(createInvalid.status, 'INVALID_RESPONSE');
      }
      return res;
    },
  });
  const makeStore = () =>
    createRemoteRecipeStore({
      api,
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
      client: {} as never,
      photoLegs: harness.legs,
      photoStaging: ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => ms.originals.has(fileName),
    } satisfies RemoteRecipeStoreDeps);
  return { storage, backend, ms, harness, seam, sent, createMode, makeStore, hooks, createInvalid };
}

let draftSeq = 0;
function makeDraftWithPhotos(
  photos: { photoId: string; fileName: string }[],
  title?: string,
): LocalRecipe {
  draftSeq += 1;
  const draft = {
    ...emptyDraft(),
    title: title ?? `Create photos ${draftSeq}`,
    categoryId: 'mains' as const,
    difficulty: 'easy' as const,
    prepMinutes: '10',
    cookMinutes: '',
    ingredients: [{ id: 'i1', customName: 'sal', quantity: 1, unit: 'unit' as const }],
    steps: [{ id: 's1', text: 'mezclar' }],
    photos: photos.map((p) => ({ id: p.photoId, fileName: p.fileName, isNew: true })),
  };
  const body = draftToRecipe(draft);
  return {
    ...body,
    id: `local-${String(draftSeq).padStart(8, '0')}-0000-4000-8000-000000000000`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeDraftPhotoless(title?: string): LocalRecipe {
  return makeDraftWithPhotos([], title);
}

function seedPhoto(ms: MemoryStaging, fileName: string, tag: string): Uint8Array {
  const bytes = bytesOf(`photo-bytes-${tag}`);
  ms.originals.set(fileName, bytes);
  return bytes;
}

function fileOf(storage: Storage) {
  const raw = storage.map.get(CACHE_KEY);
  if (raw == null) return null;
  return JSON.parse(raw) as {
    recipes: Record<string, unknown>[];
    pendingIntents: Record<string, unknown>[];
  };
}

function createIntentsIn(storage: Storage): Record<string, unknown>[] {
  return (fileOf(storage)?.pendingIntents ?? []).filter((p) => p.kind === 'create');
}

function photoIntentsIn(storage: Storage): Record<string, unknown>[] {
  return (fileOf(storage)?.pendingIntents ?? []).filter(
    (p) => p.kind === 'photo-add' || p.kind === 'photo-del',
  );
}

function proofsIn(storage: Storage): ManualPhotoProof[] {
  const raw = storage.map.get(manualProofsKey(OWNER.userId));
  if (raw == null) return [];
  return (JSON.parse(raw) as { proofs: ManualPhotoProof[] }).proofs;
}

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'RESOLVED',
    (e) => (e instanceof RemoteRecipeStoreError ? e.reason : `other:${(e as Error).message}`),
  );

beforeEach(() => {
  draftSeq = 0;
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.39 — online create with photos: 201 → atomic transaction', () => {
  it('consume-create + persist-N-photo-adds + echo in one durable write; chain completes', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000000a.jpg', 'a');
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000000b.jpg', 'b');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-a', fileName: 'aaaaaaaa-0000-4000-8000-00000000000a.jpg' },
      { photoId: 'photo-b', fileName: 'aaaaaaaa-0000-4000-8000-00000000000b.jpg' },
    ]);

    const saved = (await store.save(draft)) as SyncedRecipe;

    // The echo applies with zero remote photos — the server has none yet.
    expect(createIntentsIn(h.storage)).toHaveLength(0);

    // The chain dispatches inside the queue — wait for completion.
    await waitFor(() => h.backend.docs.get(saved.id)?.photos.length === 2);
    const doc = h.backend.docs.get(saved.id)!;
    expect(doc.photos.map((p) => p.id).sort()).toEqual(['photo-a', 'photo-b']);
    // Exactly one sign and one register per photo — clean chain, no duplicates.
    expect(h.harness.calls.sign).toHaveLength(2);
    expect(h.harness.calls.register).toHaveLength(2);
    // baseRev of the first register is the echo rev (creation rev 1).
    expect(h.harness.calls.register[0]!.baseRev).toBe(1);
    expect(h.harness.calls.register[0]!.recipeId).toBe(saved.id);
    // Proofs persisted for both photos — keyed binding evidence (the
    // proof lands with each echo consume — wait for the second).
    await waitFor(() => proofsIn(h.storage).length === 2);
    const proofs = proofsIn(h.storage);
    expect(proofs).toHaveLength(2);
    expect(proofs.map((p) => p.photoId).sort()).toEqual(['photo-a', 'photo-b']);
    // The original files are NEVER deleted (D3).
    expect(h.ms.originals.has('aaaaaaaa-0000-4000-8000-00000000000a.jpg')).toBe(true);
    expect(h.ms.originals.has('aaaaaaaa-0000-4000-8000-00000000000b.jpg')).toBe(true);
    // Intents consumed terminally — nothing pending after completion.
    await waitFor(() => photoIntentsIn(h.storage).length === 0);
  });

  it('the atomic write carries create-consume + N photo-adds in one durable commit', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000001c.jpg', 'x');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-x', fileName: 'aaaaaaaa-0000-4000-8000-00000000001c.jpg' },
    ]);

    // Freeze the chain BEFORE the first sign so the post-transaction
    // durable state can be inspected exactly as committed.
    h.harness.gates.deafSign = true;
    const saved = (await store.save(draft)) as SyncedRecipe;
    // The transaction committed: create consumed, exactly one photo-add
    // persisted bound to the echo id with baseRev = echo rev.
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(createIntentsIn(h.storage)).toHaveLength(0);
    const intent = photoIntentsIn(h.storage)[0]!;
    expect(intent).toMatchObject({
      kind: 'photo-add',
      recipeId: saved.id,
      photoId: 'photo-x',
      fileName: 'aaaaaaaa-0000-4000-8000-00000000001c.jpg',
      baseRev: 1,
      state: 'active',
    });
    // Staged byte provenance frozen since the draft.
    expect(typeof intent.uploadContentHash).toBe('string');
    expect(h.ms.blobs.get(`pa-photo-x`)).toEqual(seedPhotoBytes('x'));
  });
});

function seedPhotoBytes(tag: string): Uint8Array {
  return bytesOf(`photo-bytes-${tag}`);
}

// ════════════════════════════════════════════════════════════════════
describe('E4F.49 — photoRefs never ride the wire body', () => {
  it('the create request body is byte-clean of every photo reference', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000000c.jpg', 'c');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-c', fileName: 'aaaaaaaa-0000-4000-8000-00000000000c.jpg' },
    ]);

    await store.save(draft);

    expect(h.sent).toHaveLength(1);
    const body = h.sent[0]!;
    expect(JSON.stringify(body)).not.toContain('photoRef');
    expect(JSON.stringify(body)).not.toContain('aaaaaaaa-0000-4000-8000-00000000000c.jpg');
    expect(JSON.stringify(body)).not.toContain('photo-c');
    expect((body as Record<string, unknown>).photos).toBeUndefined();
    expect((body as Record<string, unknown>).coverPhotoId).toBeUndefined();
  });

  it('the durable intent carries the frozen refs at dispatch time', async () => {
    const h = makeHarness();
    let captured: Record<string, unknown>[] | null = null;
    // Wrap the storage write seam indirectly: the intent persists BEFORE
    // the first dispatch — inspect by intercepting the create call.
    const backend = h.backend;
    const api: RecipesApi = backend.asApi({
      create: async (b, body) => {
        captured = createIntentsIn(h.storage);
        h.sent.push(body);
        return backend.create(b, body);
      },
    });
    const seam = h.seam;
    const store = createRemoteRecipeStore({
      api,
      authedRequest: seam.authedRequest,
      isOwner: seam.isOwner,
      owner: OWNER,
      storage: h.storage,
      client: {} as never,
      photoLegs: h.harness.legs,
      photoStaging: h.ms.staging,
      uploadOrigins: ['https://provider.test'],
      photoFileExists: async (fileName) => h.ms.originals.has(fileName),
    });
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000000d.jpg', 'd');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-d', fileName: 'aaaaaaaa-0000-4000-8000-00000000000d.jpg' },
    ]);
    await store.save(draft);

    expect(captured).toHaveLength(1);
    const refs = captured![0]!.photoRefs as Record<string, unknown>[];
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({
      photoId: 'photo-d',
      fileName: 'aaaaaaaa-0000-4000-8000-00000000000d.jpg',
    });
    expect(refs[0]!.localContentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(refs[0]!.uploadContentHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.40 — crash after echo, before transaction: recovery re-dispatches the frozen create', () => {
  it('create landed but response lost → hydrate replay returns replayed:true → transaction with recovery-pending birth', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000000e.jpg', 'e');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-e', fileName: 'aaaaaaaa-0000-4000-8000-00000000000e.jpg' },
    ]);

    // The create lands server-side but the response is lost — uncertain.
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    // The intent survives frozen with its photoRefs; ZERO photo intents.
    const intents = createIntentsIn(h.storage);
    expect(intents).toHaveLength(1);
    expect((intents[0]!.photoRefs as unknown[]).length).toBe(1);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);

    // Process restart — recovery replays the SAME frozen create verbatim.
    h.createMode.mode = 'ok';
    const store2 = h.makeStore();
    await store2.hydrate();
    // The replay hit the server dedup: exactly one more create call,
    // byte-identical clientId+contentHash — never a duplicate recipe.
    await waitFor(() => h.sent.length >= 2);
    expect(h.sent[1]!.clientId).toBe(h.sent[0]!.clientId);
    expect(h.sent[1]!.contentHash).toBe(h.sent[0]!.contentHash);
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1);

    // Recovery provenance: the photo-add is born recovery-pending —
    // ZERO sign traffic before explicit authorization.
    const intent = photoIntentsIn(h.storage)[0]!;
    expect(intent.state).toBe('recovery-pending');
    expect(h.harness.calls.sign).toHaveLength(0);

    // Explicit authorization — exactly one chain cycle, no duplicates.
    const recipeId = intent.recipeId as string;
    await store2.resumePhotoOps(recipeId);
    await waitFor(() => h.backend.docs.get(recipeId)?.photos.length === 1);
    expect(h.harness.calls.sign).toHaveLength(1);
    expect(h.backend.docs.get(recipeId)!.photos[0]!.id).toBe('photo-e');
  });

  it('create never landed → replay returns fresh 201 → transaction authorized by THIS dispatch evidence', async () => {
    const h = makeHarness();
    h.createMode.mode = 'timeout'; // never reaches the server
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-00000000000f.jpg', 'f');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-f', fileName: 'aaaaaaaa-0000-4000-8000-00000000000f.jpg' },
    ]);

    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    expect(h.backend.docs.size).toBe(0);

    h.createMode.mode = 'ok';
    const store2 = h.makeStore();
    await store2.hydrate();
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    // The replay created the recipe — exactly one doc, recovery-pending birth.
    expect(h.backend.docs.size).toBe(1);
    expect(photoIntentsIn(h.storage)[0]!.state).toBe('recovery-pending');
    expect(h.harness.calls.sign).toHaveLength(0);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.41/E4F.43c — 409 conflict: photos NEVER associate to the foreign record', () => {
  it('conflicted create retains photoRefs, zero photo traffic toward that recipeId', async () => {
    const h = makeHarness();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000a0.jpg', 'g');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-g', fileName: 'aaaaaaaa-0000-4000-8000-0000000000a0.jpg' },
    ]);
    // Pre-seed a foreign record owning THIS draft's clientId with
    // DIFFERENT content — the dedup key collides, the hash does not.
    const foreign = h.backend.serverCreate({
      title: 'foreign',
      clientId: draft.id,
      contentHash: 'a'.repeat(64),
    } as Parameters<FakeRecipesBackend['serverCreate']>[0]);
    void foreign;

    const store = h.makeStore();
    await store.hydrate();

    const err = await store.save(draft).catch((e) => e as RemoteRecipeStoreError);
    expect(err).toBeInstanceOf(RemoteRecipeStoreError);
    expect((err as RemoteRecipeStoreError).reason).toBe('conflict');

    // The intent consumed-as-conflicted — photoRefs retained for the
    // surface, never reassigned; ZERO photo intents, ZERO sign traffic.
    const intents = createIntentsIn(h.storage);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.settlement).toBe('conflicted');
    expect((intents[0]!.photoRefs as unknown[]).length).toBe(1);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);
    // The foreign record carries no photos — nothing was attached.
    const foreignDoc = [...h.backend.docs.values()].find((d) => d.clientId === draft.id);
    expect(foreignDoc!.photos).toHaveLength(0);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.42 — probe-hit NEVER transitions; no manual path exists', () => {
  it('uncertain create whose probe hits stays frozen as unresolved-attribution — zero photo intents minted', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000b0.jpg', 'h');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-h', fileName: 'aaaaaaaa-0000-4000-8000-0000000000b0.jpg' },
    ]);

    // The create lands, the response is lost — the probe observes the
    // record in the feed (hit) but existence is never authorship.
    const err = await store.save(draft).catch((e) => e as RemoteRecipeStoreError);
    expect((err as RemoteRecipeStoreError).reason).toBe('write-uncertain');

    // The intent is NOT consumed — settlement unresolved-attribution,
    // photoRefs retained, ZERO photo-add intents minted, ZERO sign traffic.
    const intents = createIntentsIn(h.storage);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.settlement).toBe('unresolved-attribution');
    expect((intents[0]!.photoRefs as unknown[]).length).toBe(1);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);

    // Surface projection — the banner data carries the state exactly.
    const projected = store.pendingCreates();
    expect(projected).toHaveLength(1);
    expect(projected[0]!.unresolvedAttribution).toBe(true);
    expect(projected[0]!.photoCount).toBe(1);

    // Writes are NOT blocked: the hit proved existence and dedup makes
    // a late duplicate impossible — the blocking doctrine does not apply.
    const probe = makeDraftPhotoless('other recipe');
    await expect(store.save(probe)).resolves.toBeTruthy();
  });

  it('photoless creates still consume on probe-hit — the divergence is scoped to photo-carrying creates', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    const draft = makeDraftPhotoless('photoless uncertain');

    const saved = await store.save(draft);
    // 4C parity preserved: photoless creates consume as desired-state.
    expect((saved as SyncedRecipe).id).toBeTruthy();
    expect(createIntentsIn(h.storage)).toHaveLength(0);
  });

  it('explicit retry of the frozen create resolves attribution — recovery-pending birth, never a manual association', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000c0.jpg', 'i');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-i', fileName: 'aaaaaaaa-0000-4000-8000-0000000000c0.jpg' },
    ]);
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    expect(createIntentsIn(h.storage)[0]!.settlement).toBe('unresolved-attribution');

    // The retry re-dispatches the SAME frozen create — server dedup
    // answers replayed:true, direct evidence authorizes the transaction.
    h.createMode.mode = 'ok';
    const clientId = createIntentsIn(h.storage)[0]!.clientId as string;
    await store.retryPendingCreate(clientId);
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    // Exactly one create re-dispatch, byte-identical — never a duplicate.
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]!.clientId).toBe(h.sent[0]!.clientId);
    expect(h.backend.docs.size).toBe(1);
    // Recovery provenance — born recovery-pending, zero traffic.
    expect(photoIntentsIn(h.storage)[0]!.state).toBe('recovery-pending');
    expect(h.harness.calls.sign).toHaveLength(0);
  });

  it('discard releases the create locally — photoRefs protection lifts, files never uploaded', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000d0.jpg', 'j');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-j', fileName: 'aaaaaaaa-0000-4000-8000-0000000000d0.jpg' },
    ]);
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    const clientId = createIntentsIn(h.storage)[0]!.clientId as string;

    await store.discardPendingCreate(clientId);
    expect(createIntentsIn(h.storage)).toHaveLength(0);
    // Never any photo traffic — and the original file is untouched.
    expect(h.harness.calls.sign).toHaveLength(0);
    expect(h.ms.originals.has('aaaaaaaa-0000-4000-8000-0000000000d0.jpg')).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.44 — offline create: refs frozen, zero traffic; chain on return', () => {
  it('network down at save → intent frozen with refs; recovery completes in total order when network returns', async () => {
    const h = makeHarness();
    h.createMode.mode = 'network';
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000e0.jpg', 'k');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-k', fileName: 'aaaaaaaa-0000-4000-8000-0000000000e0.jpg' },
    ]);

    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    // Frozen with refs — zero server-side effect, zero photo intents.
    const intents = createIntentsIn(h.storage);
    expect(intents).toHaveLength(1);
    expect((intents[0]!.photoRefs as unknown[]).length).toBe(1);
    expect(h.backend.docs.size).toBe(0);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);

    // Network returns — restart replays in total order: create evidence
    // first, transaction, then the chain after explicit authorization.
    h.createMode.mode = 'ok';
    const store2 = h.makeStore();
    await store2.hydrate();
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1);
    const intent = photoIntentsIn(h.storage)[0]!;
    expect(intent.state).toBe('recovery-pending');
    const recipeId = intent.recipeId as string;
    await store2.resumePhotoOps(recipeId);
    await waitFor(() => h.backend.docs.get(recipeId)?.photos.length === 1);
    expect(h.harness.calls.register[0]!.recipeId).toBe(recipeId);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.45 — restart between create confirm and photo dispatch', () => {
  it('live flow: photo-adds born ACTIVE dispatch in-session with zero authorization (E4F.45a live)', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000f0.jpg', 'l');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-l', fileName: 'aaaaaaaa-0000-4000-8000-0000000000f0.jpg' },
    ]);
    const saved = (await store.save(draft)) as SyncedRecipe;
    // No explicit authorization anywhere — the chain dispatches itself.
    await waitFor(() => h.backend.docs.get(saved.id)?.photos.length === 1);
    expect(h.harness.calls.sign.length).toBeGreaterThan(0);
  });

  it('restart mid-chain: durable active intents flip recovery-pending, ZERO traffic until explicit authorization, then exactly-once completion (E4F.45+45b)', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000a1.jpg', 'm');
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000b1.jpg', 'n');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-m', fileName: 'aaaaaaaa-0000-4000-8000-0000000000a1.jpg' },
      { photoId: 'photo-n', fileName: 'aaaaaaaa-0000-4000-8000-0000000000b1.jpg' },
    ]);
    // Freeze the chain after the transaction — intents durable active,
    // process "dies" before any sign.
    h.harness.gates.deafSign = true;
    const saved = (await store.save(draft)) as SyncedRecipe;
    await waitFor(() => photoIntentsIn(h.storage).length === 2);

    // Restart — hydrate flips both recovery-pending; zero automatic traffic.
    h.harness.gates.deafSign = false;
    const store2 = h.makeStore();
    await store2.hydrate();
    await waitFor(() => photoIntentsIn(h.storage).length === 2);
    const states = photoIntentsIn(h.storage).map((x) => x.state);
    expect(states).toEqual(['recovery-pending', 'recovery-pending']);
    // Give the store every chance to misbehave — nothing may dispatch.
    await waitFor(() => h.harness.calls.sign.length > 0, 30).catch(() => undefined);
    expect(h.harness.calls.sign).toHaveLength(0);

    // Explicit authorization — both complete, stable photoIds, no duplicates.
    await store2.resumePhotoOps(saved.id);
    await waitFor(() => h.backend.docs.get(saved.id)?.photos.length === 2);
    const ids = h.backend.docs
      .get(saved.id)!
      .photos.map((p) => p.id)
      .sort();
    expect(ids).toEqual(['photo-m', 'photo-n']);
    // Exactly one register per photo — dedup exactly-once.
    expect(h.harness.calls.register).toHaveLength(2);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.47/E4F.48 — partial failure and stable photoIds', () => {
  it('photos complete under their draft-stable ids — recipe conserved, never deleted', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000c1.jpg', 'o');
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000d1.jpg', 'p');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-o', fileName: 'aaaaaaaa-0000-4000-8000-0000000000c1.jpg' },
      { photoId: 'photo-p', fileName: 'aaaaaaaa-0000-4000-8000-0000000000d1.jpg' },
    ]);
    const saved = (await store.save(draft)) as SyncedRecipe;
    await waitFor(() => h.backend.docs.get(saved.id)?.photos.length === 2);
    // Both registered with the DRAFT-STABLE ids — exactly once each (E4F.48).
    const ids = h.harness.calls.register.map((r) => r.photoId).sort();
    expect(ids).toEqual(['photo-o', 'photo-p']);
    // The recipe was never deleted; the good photos persist.
    expect(h.backend.docs.get(saved.id)!.deletedAt).toBeNull();
  });

  it('photoIds stable across restart and replay — server dedup exactly-once (E4F.48)', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000e1.jpg', 'q');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-q', fileName: 'aaaaaaaa-0000-4000-8000-0000000000e1.jpg' },
    ]);
    // Register lands but the client cannot know — uncertain mid-chain,
    // then the process dies.
    h.harness.gates.registerUncertainTimes = 1;
    const saved = (await store.save(draft)) as SyncedRecipe;
    await waitFor(() => h.harness.calls.register.length === 1, 200).catch(() => undefined);
    // Restart — intent flips recovery-pending; authorization resumes
    // with the SAME photoId, the reconcile absorbs the late landing.
    const store2 = h.makeStore();
    await store2.hydrate();
    const intent = photoIntentsIn(h.storage)[0];
    if (intent != null) {
      expect(intent.photoId).toBe('photo-q');
      await store2.resumePhotoOps(saved.id);
      await waitFor(() => h.backend.docs.get(saved.id)?.photos.length === 1, 300);
    }
    // Exactly one photo under the stable id — never duplicated.
    expect(h.backend.docs.get(saved.id)!.photos.filter((p) => p.id === 'photo-q')).toHaveLength(1);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.52 — capacity fail-closed at the store', () => {
  it('a create carrying four photos is rejected even if the editor failed', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    const photos = [1, 2, 3, 4].map((k) => {
      const fileName = `aaaaaaaa-0000-4000-8000-0000000000f${k}.jpg`;
      seedPhoto(h.ms, fileName, `cap${k}`);
      return { photoId: `photo-cap${k}`, fileName };
    });
    const draft = makeDraftWithPhotos(photos);
    // Even a crafted record past the editor dies at the store boundary.
    const err = await store.save(draft).catch((e) => e as RemoteRecipeStoreError);
    expect(err).toBeInstanceOf(RemoteRecipeStoreError);
    // Zero traffic, zero intents — fail-closed before anything persists.
    expect(h.sent).toHaveLength(0);
    expect(createIntentsIn(h.storage)).toHaveLength(0);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.47 — one photo fails terminally, the other completes', () => {
  it('the recipe keeps the good photo; the failed one classified for explicit resolution; recipe never deleted', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000a2.jpg', 'good');
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000b2.jpg', 'bad');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-bad', fileName: 'aaaaaaaa-0000-4000-8000-0000000000b2.jpg' },
      { photoId: 'photo-good', fileName: 'aaaaaaaa-0000-4000-8000-0000000000a2.jpg' },
    ]);
    // The FIRST photo's upload dies with a network error before any byte
    // lands — the honest probe flow classifies the op terminally (the
    // register-sonda proves the bytes never registered). The second
    // photo is independent and MUST complete.
    h.harness.gates.uploadFailTimes = 1;
    const saved = (await store.save(draft)) as SyncedRecipe;
    await waitFor(() => h.backend.docs.get(saved.id)?.photos.length === 1, 400);
    // The good photo is there under its stable id; the recipe survives.
    expect(h.backend.docs.get(saved.id)!.photos[0]!.id).toBe('photo-good');
    expect(h.backend.docs.get(saved.id)!.deletedAt).toBeNull();
    // The failed photo never materializes server-side — and no intent
    // is left dangling corrupt: either resolved-pending classification
    // or honest terminal consume, never a fake success.
    await waitFor(() => !photoIntentsIn(h.storage).some((x) => x.photoId === 'photo-bad'), 300);
    expect(h.backend.docs.get(saved.id)!.photos.filter((p) => p.id === 'photo-bad')).toHaveLength(
      0,
    );
    // The original files are both conserved (D3).
    expect(h.ms.originals.has('aaaaaaaa-0000-4000-8000-0000000000a2.jpg')).toBe(true);
    expect(h.ms.originals.has('aaaaaaaa-0000-4000-8000-0000000000b2.jpg')).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.50 — fileName protection while the create intent lives', () => {
  it('manage-photos vetoes the file while the create carries it; release on consume', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    const FILE = 'aaaaaaaa-0000-4000-8000-0000000000c2.jpg';
    seedPhoto(h.ms, FILE, 'prot');
    const draft = makeDraftWithPhotos([{ photoId: 'photo-prot', fileName: FILE }]);
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    expect(createIntentsIn(h.storage)).toHaveLength(1);

    // The eligibility scan reads the owner partition — the file is
    // protected by the live create intent's photoRefs.
    const deps = {
      storage: h.storage,
      verifyRemote: async () => true,
      sha256: async (b: Uint8Array) => sha256Hex(b),
      fs: {
        async list() {
          return [...h.ms.originals.keys()];
        },
        async readBytes(name: string) {
          const b = h.ms.originals.get(name);
          if (b == null) throw new Error('missing');
          return b;
        },
        async delete() {
          throw new Error('must never be called');
        },
      },
    };
    const listing = await listEligiblePhotos(deps as never);
    expect(listing.status).toBe('ok');
    expect(listing.eligible.find((f) => f.fileName === FILE)).toBeUndefined();
    const kept = listing.kept.find((f) => f.fileName === FILE);
    expect(kept?.reason).toBe('protected');

    // Discard releases the reference — the file is no longer protected
    // BY THE INTENT (it may still be kept for unproven provenance, but
    // never under the intent-protection reason).
    await store.discardPendingCreate(createIntentsIn(h.storage)[0]!.clientId as string);
    const after = await listEligiblePhotos(deps as never);
    const keptAfter = after.kept.find((f) => f.fileName === FILE);
    expect(
      keptAfter?.reason !== 'protected' || after.eligible.some((f) => f.fileName === FILE),
    ).toBe(true);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.51 — owner switch mid-chain', () => {
  it('nothing applies to the new owner; files intact', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000d2.jpg', 'sw');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-sw', fileName: 'aaaaaaaa-0000-4000-8000-0000000000d2.jpg' },
    ]);
    h.harness.gates.deafSign = true;
    const saved = (await store.save(draft)) as SyncedRecipe;
    await waitFor(() => photoIntentsIn(h.storage).length === 1);

    // The owner session ends mid-chain — the seam flips.
    h.seam.flip();
    h.harness.gates.deafSign = false;
    const signsBefore = h.harness.calls.sign.length;
    // A rehydrate attempt under the dead owner fails honestly; nothing
    // may dispatch and nothing may be written to any owner partition.
    const store2 = h.makeStore();
    await store2.hydrate().catch(() => undefined);
    await waitFor(() => h.harness.calls.sign.length > signsBefore, 30).catch(() => undefined);
    expect(h.harness.calls.sign).toHaveLength(signsBefore);
    // The file bytes survive intact — nothing cleaned, nothing uploaded.
    expect(h.ms.originals.has('aaaaaaaa-0000-4000-8000-0000000000d2.jpg')).toBe(true);
    expect(h.backend.docs.get(saved.id)!.photos).toHaveLength(0);
  });
});

// ════════════════════════════════════════════════════════════════════
describe('E4F.53 — cancellation mid-upload + restart', () => {
  it('cancelled intent never reactivates; reconcile absorbs the late landing', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000e2.jpg', 'cx');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-cx', fileName: 'aaaaaaaa-0000-4000-8000-0000000000e2.jpg' },
    ]);
    // The upload never resolves and ignores the abort — the cancel veto
    // is decisive without transport cooperation (P2.4).
    h.harness.gates.deafUpload = true;
    const saved = (await store.save(draft)) as SyncedRecipe;
    await waitFor(() => h.harness.calls.upload.length === 1, 300);

    const cancel = await store.cancelPhotoOp(saved.id, 'photo-cx');
    expect(cancel.durable).toBe(true);
    const intentAfterCancel = photoIntentsIn(h.storage).find((x) => x.photoId === 'photo-cx');
    expect(intentAfterCancel?.cancelledAt != null || intentAfterCancel == null).toBe(true);

    // Restart — the cancelled intent must NEVER reactivate: zero signs
    // beyond what already flew, zero registers.
    const store2 = h.makeStore();
    await store2.hydrate();
    const registersBefore = h.harness.calls.register.length;
    await store2.resumePhotoOps(saved.id).catch(() => undefined);
    await waitFor(() => h.harness.calls.register.length > registersBefore, 30).catch(
      () => undefined,
    );
    expect(h.harness.calls.register).toHaveLength(registersBefore);
    // No photo under that id ever materializes server-side through us.
    expect(h.backend.docs.get(saved.id)!.photos.filter((p) => p.id === 'photo-cx')).toHaveLength(0);
  });
});

// ══ PR #53 audit round — deterministic regressions ════════════════════
// 1/2. Local transaction failures are NOT transport errors: the frozen
//      create is never consumed, never dropAndThrow, exact prior state.
// 3.  persist() === false (lost claim) means NOT COMMITTED: zero
//      confirmed, zero success, zero photo traffic, create recoverable.
// 4.  Direct-evidence gate: only 201 or 200+replayed:true mint photo-adds.

describe('audit — setItem fails once after CREATE: frozen create survives, replay recovers exactly once', () => {
  it('storage failure inside the transaction never consumes the create; recovery completes the transition', async () => {
    const h = makeHarness();
    // Fail the FIRST write that carries minted photo-add intents — the
    // transaction commit — exactly once. The create-intent write does
    // not match (photoRefs carry no `kind`), nor does any pull write.
    const realSetItem = h.storage.setItem.bind(h.storage);
    let failArmed = true;
    h.storage.setItem = async (k: string, v: string) => {
      if (failArmed && v.includes('"photo-add"')) {
        failArmed = false;
        throw new Error('injected storage failure');
      }
      return realSetItem(k, v);
    };
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000a1.jpg', 'a1');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-a1', fileName: 'aaaaaaaa-0000-4000-8000-0000000000a1.jpg' },
    ]);

    // The CREATE exchange SUCCEEDS (201) — then the local commit fails.
    await expect(store.save(draft)).rejects.toThrow('injected storage failure');
    // The frozen create was NOT consumed: still durable with its refs.
    const creates = createIntentsIn(h.storage);
    expect(creates).toHaveLength(1);
    expect((creates[0]!.photoRefs as unknown[]).length).toBe(1);
    // Zero photo intents durable, zero photo traffic, zero confirmation.
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);
    expect(store.settlementOf(creates[0]!.clientId as string)).not.toBe('operation-confirmed');
    // IN-MEMORY truth after the rollback — the durable file always survives
    // (setItem threw before writing); the rollback is what restores memory.
    // A create consumed in memory here could never be retried in-session.
    expect(store.pendingCreates()).toHaveLength(1);
    expect(store.snapshotRecipes()).toHaveLength(0);

    // Recovery — the verbatim replay hits server dedup (200+replayed),
    // the transaction commits this time, exactly once. In-session first:
    // the SAME store can still drive the frozen intent (memory intact).
    const store2 = h.makeStore();
    await store2.hydrate();
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1); // never a duplicate recipe
    expect(h.sent.length).toBe(2); // exactly one replay, byte-frozen
    expect(h.sent[1]!.clientId).toBe(h.sent[0]!.clientId);
    const intent = photoIntentsIn(h.storage)[0]!;
    expect(intent.state).toBe('recovery-pending');
    expect(h.harness.calls.sign).toHaveLength(0);
    await store2.resumePhotoOps(intent.recipeId as string);
    await waitFor(() => h.backend.docs.get(intent.recipeId as string)?.photos.length === 1);
    expect(h.harness.calls.sign).toHaveLength(1); // exactly once end-to-end
    expect(photoIntentsIn(h.storage)).toHaveLength(0); // consumed after completion
  });
});

describe('audit — previously populated cache: rollback preserves the prior record', () => {
  it('a failed transition after the pull populated the cache never drops the pre-existing record', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const realSetItem = h.storage.setItem.bind(h.storage);
    let failArmed = true;
    h.storage.setItem = async (k: string, v: string) => {
      if (failArmed && v.includes('"photo-add"')) {
        failArmed = false;
        throw new Error('injected storage failure');
      }
      return realSetItem(k, v);
    };
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000b2.jpg', 'b2');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-b2', fileName: 'aaaaaaaa-0000-4000-8000-0000000000b2.jpg' },
    ]);
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    expect(createIntentsIn(h.storage)).toHaveLength(1);
    h.createMode.mode = 'ok';

    // The sync pull populates the cache with the landed recipe — THEN
    // the automatic replay's transaction hits the injected failure.
    await store.hydrate();
    // The rollback must preserve the pre-existing cache record (the old
    // positional rollback deleted ANY record with the echo's id — even
    // one the transaction never touched).
    const serverId = [...h.backend.docs.keys()][0]!;
    expect(store.snapshotRecipes().some((r) => r.id === serverId)).toBe(true);
    // In-memory intent survival — the rollback must restore it exactly.
    expect(store.pendingCreates()).toHaveLength(1);
    // Durable truth agrees: recipe in cache, create frozen, zero photos.
    const file = fileOf(h.storage)!;
    expect(file.recipes.some((r) => r.id === serverId)).toBe(true);
    expect(createIntentsIn(h.storage)).toHaveLength(1);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);

    // Next sync: the replay re-attempts — the transition now commits.
    await store.hydrate();
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1);
    const after = fileOf(h.storage)!;
    expect(after.recipes.some((r) => r.id === serverId)).toBe(true);
  });
});

describe('audit — claim lost during CREATE: zero confirmed, zero photo traffic', () => {
  it('persist() === false means the transition never committed — nothing is confirmed', async () => {
    const h = makeHarness();
    // Steal the partition claim DURING the create exchange — after the
    // frozen bytes left, before the transaction commit. persist() then
    // returns false: the transition never becomes durable.
    h.hooks.onCreateDispatched = () => {
      claimPartition(CACHE_KEY, createPartitionClaim('audit-thief'));
    };
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000c3.jpg', 'c3');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-c3', fileName: 'aaaaaaaa-0000-4000-8000-0000000000c3.jpg' },
    ]);

    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    // Zero confirmed: no settlement, no durable photo intents, no traffic.
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);
    const clientId = h.sent[0]!.clientId;
    expect(store.settlementOf(clientId)).not.toBe('operation-confirmed');
    // The frozen create survives recoverable in the durable file.
    const creates = createIntentsIn(h.storage);
    expect(creates).toHaveLength(1);
    expect((creates[0]!.photoRefs as unknown[]).length).toBe(1);
  });
});

describe('audit — direct-evidence gate: ambiguous CREATE response mints zero photo-adds', () => {
  it('bare 200 without meta.replayed → zero photos, frozen intent, replay resolves; positive controls 201 and replayed', async () => {
    // ── Ambiguous: a 200 WITHOUT the replay marker is not evidence ──
    const h = makeHarness();
    h.backend.forcedCreateShape = { status: 200, replayed: false };
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000d4.jpg', 'd4');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-d4', fileName: 'aaaaaaaa-0000-4000-8000-0000000000d4.jpg' },
    ]);
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    // Zero photo-adds minted, zero traffic, echo applied nowhere, frozen intent.
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);
    expect(createIntentsIn(h.storage)).toHaveLength(1);
    expect(fileOf(h.storage)!.recipes).toHaveLength(0);
    // Positive control — replayed:true: the verbatim replay IS evidence.
    const store2 = h.makeStore();
    await store2.hydrate();
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1);

    // ── Positive control 201: a fresh execution authorizes inline ──
    const h2 = makeHarness();
    const storeB = h2.makeStore();
    await storeB.hydrate();
    seedPhoto(h2.ms, 'aaaaaaaa-0000-4000-8000-0000000000e5.jpg', 'e5');
    const draftB = makeDraftWithPhotos([
      { photoId: 'photo-e5', fileName: 'aaaaaaaa-0000-4000-8000-0000000000e5.jpg' },
    ]);
    await storeB.save(draftB);
    await waitFor(
      () => photoIntentsIn(h2.storage).length === 0 && h2.harness.calls.sign.length > 0,
    );
    expect(h2.backend.docs.size).toBe(1);
  });
});

// ══ PR #53 audit round 2 — deterministic regressions ══════════════════
// P1. ApiError(2xx, INVALID_RESPONSE) after a remote commit is outcome-
//     uncertain, never definitive: the frozen create is conserved and
//     the verbatim replay resolves it with valid direct evidence.
// P2. Initial publication of a photo-carrying create revalidates the
//     referenced files inside the guest lock: a file gone between the
//     byte freeze and the publish means zero CREATE traffic and zero
//     dangling durable intent.

describe('audit P1 — INVALID_RESPONSE 201 after remote commit: frozen create conserved, replay recovers exactly once', () => {
  it('the committed recipe is never stranded: same clientId, same photoIds, zero reference loss', async () => {
    const h = makeHarness();
    // The server COMMITS the create, then the 201 body fails validation.
    h.createInvalid.times = 1;
    h.createInvalid.status = 201;
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000f1.jpg', 'f1');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-f1', fileName: 'aaaaaaaa-0000-4000-8000-0000000000f1.jpg' },
    ]);

    // Uncertain — never a definitive drop: the frozen create survives
    // WITH its photoRefs, zero photo intents, zero photo traffic.
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    const creates = createIntentsIn(h.storage);
    expect(creates).toHaveLength(1);
    expect((creates[0]!.photoRefs as unknown[]).length).toBe(1);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);
    // The probe found the committed record but authorship is unproven —
    // the intent is frozen in unresolved-attribution, NOT consumed.
    expect(store.pendingCreates()).toHaveLength(1);
    expect(h.backend.docs.size).toBe(1); // the commit DID land server-side

    // Explicit retry — the verbatim replay hits dedup (200+replayed,
    // valid evidence this time) and the transition commits exactly once.
    const clientId = h.sent[0]!.clientId;
    await store.retryPendingCreate(clientId);
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1); // never a duplicate
    expect(h.sent.length).toBe(2);
    expect(h.sent[1]!.clientId).toBe(clientId); // same clientId, byte-frozen
    expect(h.sent[1]!.contentHash).toBe(h.sent[0]!.contentHash);
    const intent = photoIntentsIn(h.storage)[0]!;
    expect(intent.state).toBe('recovery-pending');
    expect(intent.photoId).toBe('photo-f1'); // same frozen photoId
    expect(h.harness.calls.sign).toHaveLength(0);

    // Authorization — exactly one cycle, the photo lands under the
    // frozen identity. Zero reference loss end-to-end.
    await store.resumePhotoOps(intent.recipeId as string);
    await waitFor(() => h.backend.docs.get(intent.recipeId as string)?.photos.length === 1);
    expect(h.harness.calls.sign).toHaveLength(1);
    expect(h.backend.docs.get(intent.recipeId as string)!.photos[0]!.id).toBe('photo-f1');
  });

  it('INVALID_RESPONSE 200 on the replay leg: still conserved, a later valid replay completes exactly once', async () => {
    const h = makeHarness();
    h.createMode.mode = 'land-then-timeout';
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000f2.jpg', 'f2');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-f2', fileName: 'aaaaaaaa-0000-4000-8000-0000000000f2.jpg' },
    ]);
    await expect(reasonOf(store.save(draft))).resolves.toBe('write-uncertain');
    expect(createIntentsIn(h.storage)).toHaveLength(1);

    // First recovery replay: the dedup answer comes back 200 but its
    // body fails validation — STILL not a definitive outcome.
    h.createMode.mode = 'ok';
    h.createInvalid.times = 1;
    h.createInvalid.status = 200;
    const clientId = h.sent[0]!.clientId;
    await expect(reasonOf(store.retryPendingCreate(clientId))).resolves.toBe('write-uncertain');
    // The frozen create survives — zero photos authorized by a body
    // that never validated.
    expect(store.pendingCreates()).toHaveLength(1);
    expect(createIntentsIn(h.storage)).toHaveLength(1);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);

    // Second replay — valid 200+replayed evidence: exactly once.
    await store.retryPendingCreate(clientId);
    await waitFor(() => photoIntentsIn(h.storage).length === 1);
    expect(h.backend.docs.size).toBe(1);
    const intent = photoIntentsIn(h.storage)[0]!;
    expect(intent.photoId).toBe('photo-f2');
    expect(intent.state).toBe('recovery-pending');
    // Every replay carried the same frozen identity.
    expect(new Set(h.sent.map((c) => c.clientId)).size).toBe(1);
  });
});

describe('audit P2 — file vanishes between byte freeze and publication: zero CREATE, zero dangling intent', () => {
  it('the in-lock revalidation refuses the publish atomically', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000a7.jpg', 'a7');
    const fileName = 'aaaaaaaa-0000-4000-8000-0000000000a7.jpg';
    // The original vanishes AFTER the freeze reads/stages its bytes but
    // BEFORE the publish commit — the exact window the guest-lock
    // revalidation exists for.
    const realStage = h.ms.staging.stage.bind(h.ms.staging);
    h.ms.staging.stage = async (key: string, bytes: Uint8Array) => {
      await realStage(key, bytes);
      h.ms.originals.delete(fileName);
    };
    const draft = makeDraftWithPhotos([{ photoId: 'photo-a7', fileName }]);

    await expect(reasonOf(store.save(draft))).resolves.toBe('gone');
    // Zero CREATE traffic — the intent never became durable, so nothing
    // was ever dispatched.
    expect(h.sent).toHaveLength(0);
    // Zero dangling durable intent, zero photo intents, zero traffic.
    expect(createIntentsIn(h.storage)).toHaveLength(0);
    expect(photoIntentsIn(h.storage)).toHaveLength(0);
    expect(h.harness.calls.sign).toHaveLength(0);
    // In-memory truth agrees — nothing pending, nothing published.
    expect(store.pendingCreates()).toHaveLength(0);
    // The reference registration was rolled back: a subsequent clean
    // publish is NOT poisoned by the aborted attempt.
    expect(fileOf(h.storage)?.pendingIntents ?? []).toHaveLength(0);
  });

  it('positive control: file present through publication — create publishes, dispatches and completes', async () => {
    const h = makeHarness();
    const store = h.makeStore();
    await store.hydrate();
    seedPhoto(h.ms, 'aaaaaaaa-0000-4000-8000-0000000000a8.jpg', 'a8');
    const draft = makeDraftWithPhotos([
      { photoId: 'photo-a8', fileName: 'aaaaaaaa-0000-4000-8000-0000000000a8.jpg' },
    ]);
    await store.save(draft);
    await waitFor(() => h.harness.calls.sign.length > 0);
    expect(h.sent).toHaveLength(1);
    expect(h.backend.docs.size).toBe(1);
    // Chain completes exactly once under the frozen identity.
    const recipeId = [...h.backend.docs.keys()][0]!;
    await waitFor(() => h.backend.docs.get(recipeId)?.photos.length === 1);
    expect(h.backend.docs.get(recipeId)!.photos[0]!.id).toBe('photo-a8');
  });
});
