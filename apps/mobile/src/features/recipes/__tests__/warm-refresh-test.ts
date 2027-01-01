// Phase 5.1b — audit P1.1: deterministic regression of the WARM refresh
// path on the remote store. A pull-to-refresh on a live store must
// preserve in-flight operations (object identity, active state, single
// confirmation) instead of applying boot recovery semantics.
// Real SHA-256 through Crypto.digest — same doctrine as photo-ops-store-test.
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

// Round-4 instrumentation — transparent claimPartition counting.
// Delegates unchanged; read/reset per test.
const mockClaimProbe = { count: 0 };
jest.mock('../../sync/storage-partitions', () => {
  const real = jest.requireActual<typeof import('../../sync/storage-partitions')>(
    '../../sync/storage-partitions',
  );
  return {
    ...real,
    claimPartition: (key: string, claim: symbol) => {
      mockClaimProbe.count += 1;
      return real.claimPartition(key, claim);
    },
  };
});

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
import type { RecipesApi } from '../lib/sync-client';
import { ApiNetworkError } from '@/lib/api-client';
import { withPartitionLock } from '../../sync/storage-partitions';

jest.useFakeTimers({ legacyFakeTimers: false });

const OWNER = { gen: 1, sid: 's1', userId: 'user-a' };

// ── Photo legs seam (same doctrine as photo-ops-store-test) ─────────
function makeLegs(backend: FakeRecipesBackend, ms: MemoryStaging) {
  const gates = { holdRegister: false };
  const calls = {
    sign: [] as { recipeId: string; photoId: string }[],
    upload: [] as { publicId: string }[],
    register: [] as { recipeId: string; photoId: string; publicId: string; baseRev: number }[],
  };
  const heldRegisterResolvers: (() => void)[] = [];
  const legs: PhotoLegs = {
    async sign(input) {
      calls.sign.push({ recipeId: input.recipeId, photoId: input.photoId });
      return backend.signPhotoGrant(input.recipeId, input.photoId);
    },
    async upload(input) {
      const publicId = input.fields.public_id!;
      const bytes = ms.blobs.get(input.file.uri.replace('staging://', ''));
      if (bytes == null) throw new Error('missing blob');
      calls.upload.push({ publicId });
      backend.providerAssets.set(publicId, bytes);
    },
    async register(input) {
      calls.register.push({
        recipeId: input.recipeId,
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      const result = backend.registerPhoto(input.recipeId, {
        photoId: input.photoId,
        publicId: input.publicId,
        baseRev: input.baseRev,
      });
      if (gates.holdRegister) {
        // The commit LANDED — the response is simply not delivered
        // until the test releases it (late-landing window).
        await new Promise<void>((resolve) => heldRegisterResolvers.push(resolve));
      }
      return result;
    },
    async fetchState(input) {
      return (await backend.get('bearer', input.recipeId)).recipe;
    },
    async delete(input) {
      backend.deletePhoto(input.recipeId, input.photoId, input.baseRev);
    },
  };
  return { gates, calls, legs, heldRegisterResolvers };
}
type LegsHarness = ReturnType<typeof makeLegs>;

interface Setup {
  store: RemoteRecipeStore;
  backend: FakeRecipesBackend;
  storage: ReturnType<typeof memoryStorage>;
  ms: MemoryStaging;
  harness: LegsHarness;
  seam: ReturnType<typeof ownerSeam>;
  recipeId: string;
}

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

async function setupStore(opts: { apiOverrides?: Partial<RecipesApi> } = {}): Promise<Setup> {
  const backend = new FakeRecipesBackend();
  const storage = memoryStorage();
  const ms = memoryStaging();
  const harness = makeLegs(backend, ms);
  const seam = ownerSeam(OWNER);
  const deps: RemoteRecipeStoreDeps = {
    api: backend.asApi(opts.apiOverrides),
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
  await store.hydrate();
  const created = await store.save(makeDraft());
  return { store, backend, storage, ms, harness, seam, recipeId: created.id };
}

function seedOriginal(ms: MemoryStaging, fileName: string, bytes: Uint8Array): void {
  ms.originals.set(fileName, bytes);
}

function proofsIn(storage: ReturnType<typeof memoryStorage>): ManualPhotoProof[] {
  const raw = storage.map.get(manualProofsKey(OWNER.userId));
  if (raw == null) return [];
  return (JSON.parse(raw) as { proofs: ManualPhotoProof[] }).proofs;
}

function photoIntentsIn(storage: ReturnType<typeof memoryStorage>): Record<string, unknown>[] {
  const raw = storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`);
  if (raw == null) return [];
  const file = JSON.parse(raw) as { pendingIntents?: Record<string, unknown>[] };
  return (file.pendingIntents ?? []).filter(
    (p) => p.kind === 'photo-add' || p.kind === 'photo-del',
  );
}

// ════════════════════════════════════════════════════════════════════
describe('P1.1 — warm refresh preserves live photo operations', () => {
  it('held upload → refresh → release → exactly-once confirmation, zero phantom intents', async () => {
    const { store, backend, storage, ms, harness, recipeId } = await setupStore();
    seedOriginal(ms, 'p1.jpg', bytesOf('photo-bytes-1'));
    harness.gates.holdRegister = true;

    // 1. Upload in flight — sign/upload/register commit server-side,
    //    the register RESPONSE is held: the op is live inside the queue.
    const opPromise = store.addSyncedPhoto({ recipeId, photoId: 'photo-1', fileName: 'p1.jpg' });
    await waitFor(() => harness.calls.register.length === 1);

    // A remote change the refresh pull must surface — proof the pull is real.
    backend.serverCreate({
      clientId: 'local-eeeeeeee-0000-4000-8000-000000000000',
      contentHash: 'hx',
      title: 'Remote addition',
      categoryId: 'mains',
      prepMinutes: 10,
      minutes: 10,
      difficulty: 'easy',
      servings: 4,
      ingredients: [{ id: 'i', customName: 'X', quantity: 1, unit: 'unit' }] as never,
      steps: [{ id: 's', text: 'Do it.' }],
      favorite: false,
      tags: [],
    });

    // 2. Warm refresh interleaves — coordinated BEHIND the live op.
    const changesBeforeRefresh = backend.calls.changes;
    const refreshPromise = store.refresh();
    // Give the queue microtask room — neither may complete while held.
    await waitFor(() => false, 5).catch(() => undefined);

    // Queue coordination proof: the pull has NOT started while the op
    // occupies the queue — zero sync traffic belongs to the refresh yet.
    expect(backend.calls.changes).toBe(changesBeforeRefresh);

    // Mid-hold durable evidence: the intent stays ACTIVE — the refresh
    // never applied the restart transform (active → recovery-pending).
    const midIntents = photoIntentsIn(storage);
    expect(midIntents).toHaveLength(1);
    expect(midIntents[0]!.state).toBe('active');

    // 3. Release the held register — the op completes and consumes
    //    EXACTLY its own live intent object.
    harness.gates.holdRegister = false;
    harness.heldRegisterResolvers.forEach((release) => release());
    const opResult = await opPromise;
    const refreshResult = await refreshPromise;

    // Exactly-once across every leg — zero duplicate traffic.
    expect(harness.calls.sign).toHaveLength(1);
    expect(harness.calls.upload).toHaveLength(1);
    expect(harness.calls.register).toHaveLength(1);
    // The echo carries the photo — direct confirmation.
    expect(opResult.photos.some((p) => p.id === 'photo-1')).toBe(true);
    // Zero phantom intents — consumption removed the ONLY durable copy.
    expect(photoIntentsIn(storage)).toHaveLength(0);
    // Exactly one durable proof.
    expect(proofsIn(storage)).toHaveLength(1);
    expect(proofsIn(storage)[0]!.photoId).toBe('photo-1');
    // The pull really ran — sync traffic exists exactly after the op
    // released the queue, and the remote addition is visible.
    expect(backend.calls.changes).toBeGreaterThan(changesBeforeRefresh);
    expect(refreshResult.status).toBe('ready');
    expect(refreshResult.recipes.some((r) => r.title === 'Remote addition')).toBe(true);
    // …and the confirmed photo is part of the refreshed truth.
    const refreshed = refreshResult.recipes.find((r) => r.id === recipeId);
    expect(refreshed?.photos.some((p) => p.id === 'photo-1')).toBe(true);
  });
});

describe('P1.1 — warm refresh concurrent with an in-flight recipe write', () => {
  it('held update → refresh → release → single confirmation, rev-consistent durable state', async () => {
    // Holdable update: the commit lands server-side, the response waits.
    const heldUpdateResolvers: (() => void)[] = [];
    let holdUpdate = true;
    let backendRef: FakeRecipesBackend | null = null;
    const apiOverrides: Partial<RecipesApi> = {
      update: async (b, id, body, o) => {
        const result = await backendRef!.update(b, id, body, o);
        if (holdUpdate) {
          await new Promise<void>((resolve) => heldUpdateResolvers.push(resolve));
        }
        return result;
      },
    };
    const setup = await setupStore({ apiOverrides });
    backendRef = setup.backend;
    const { store, backend, storage, recipeId } = setup;

    // The synced record in cache — the editing snapshot.
    const hydrated = await store.refresh();
    const current = hydrated.recipes.find((r) => r.id === recipeId)!;
    expect(current).toBeTruthy();

    // 1. Write in flight — commit lands, response held.
    let saveResult: unknown;
    let saveError: unknown;
    const savePromise = store
      .save({ ...current, title: 'Edit in flight' } as never)
      .then((r) => {
        saveResult = r;
      })
      .catch((e) => {
        saveError = e;
      });
    await waitFor(() => backend.calls.update === 1);

    // 2. Warm refresh interleaves — queued behind the write. Give the
    //    queue microtask room: neither may complete while held.
    const changesBeforeRefresh = backend.calls.changes;
    const refreshPromise = store.refresh();
    await waitFor(() => false, 5).catch(() => undefined);
    expect(saveResult).toBeUndefined();
    // The pull stays parked behind the in-flight write — zero sync
    // traffic belongs to the refresh yet.
    expect(backend.calls.changes).toBe(changesBeforeRefresh);

    // 3. Release — write confirms first, refresh revalidates after.
    holdUpdate = false;
    heldUpdateResolvers.forEach((release) => release());
    await savePromise;
    const refreshResult = await refreshPromise;

    expect(saveError).toBeUndefined();
    // Exactly one update call — zero duplicate writes.
    expect(backend.calls.update).toBe(1);
    const confirmed = saveResult as { rev: number; title: string };
    expect(confirmed.title).toBe('Edit in flight');
    // The refresh observes the confirmed write at its moved rev — the
    // rev-gate never clobbered it backwards.
    const after = refreshResult.recipes.find((r) => r.id === recipeId)! as {
      title: string;
      rev: number;
    };
    expect(after.title).toBe('Edit in flight');
    expect(after.rev).toBe(confirmed.rev);
    // Durable state consistent — no pending write intents survive.
    const raw = storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`)!;
    const file = JSON.parse(raw) as {
      pendingIntents?: unknown[];
      recipes: { id: string; title: string; rev: number }[];
    };
    expect(file.pendingIntents ?? []).toHaveLength(0);
    const durable = file.recipes.find((r) => r.id === recipeId)!;
    expect(durable.title).toBe('Edit in flight');
    expect(durable.rev).toBe(confirmed.rev);
  });
});

describe('P1.1 — a failed warm refresh degrades nothing', () => {
  it('pull failure leaves the warm store fully writable — no restart semantics', async () => {
    const { store, backend, recipeId } = await setupStore();

    // Sabotage the sync feed once — the refresh pull fails.
    const realChanges = backend.changes.bind(backend);
    let sabotaged = true;
    (backend as { changes: typeof realChanges }).changes = async (...args) => {
      if (sabotaged) throw new ApiNetworkError();
      return realChanges(...args);
    };

    const result = await store.refresh();
    expect(result.status).toBe('error');

    // The warm store is untouched: writes flow immediately — no
    // writeAllowed degradation, no writes-blocked, no re-hydrate needed.
    sabotaged = false;
    const hydrated = await store.refresh();
    expect(hydrated.status).toBe('ready');
    const current = hydrated.recipes.find((r) => r.id === recipeId)!;
    const saved = await store.save({ ...current, title: 'Post-failure write' } as never);
    expect((saved as { title: string }).title).toBe('Post-failure write');
  });
});

// ── Storage seam with armable read outages (P1) ─────────────────────
function gatedStorage() {
  const base = memoryStorage();
  const fail = { armed: false };
  return {
    fail,
    map: base.map,
    getKeys: base.getKeys,
    setKeys: base.setKeys,
    getItem: async (key: string) => {
      if (fail.armed) throw new Error('storage-read-outage');
      return base.getItem(key);
    },
    setItem: base.setItem,
    getAllKeys: base.getAllKeys,
  };
}

function makeStoreOver(
  backend: FakeRecipesBackend,
  storage: ReturnType<typeof gatedStorage>,
  ms: MemoryStaging,
  harness: LegsHarness,
): { store: RemoteRecipeStore; seam: ReturnType<typeof ownerSeam> } {
  const seam = ownerSeam(OWNER);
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
  return { store: createRemoteRecipeStore(deps), seam };
}

describe('P1 — failed initial read: refresh never persists before verifying the ledger', () => {
  it('storage read outage at boot → refresh → zero overwrites, intents preserved verbatim', async () => {
    const backend = new FakeRecipesBackend();
    const storage = gatedStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);

    // Phase 1 — healthy generation: durable cache + a durable photo
    // intent (recovery-pending birth: zero traffic, intent persisted).
    const gen1 = makeStoreOver(backend, storage, ms, harness);
    await gen1.store.hydrate();
    const created = await gen1.store.save(makeDraft());
    seedOriginal(ms, 'p1.jpg', bytesOf('photo-bytes-1'));
    await gen1.store
      .addSyncedPhoto({
        recipeId: created.id,
        photoId: 'photo-1',
        fileName: 'p1.jpg',
        birthState: 'recovery-pending',
      })
      .catch(() => undefined); // writes-blocked by contract — the intent IS durable
    expect(photoIntentsIn(storage)).toHaveLength(1);
    const durableBefore = storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`)!;

    // Phase 2 — a NEW generation (process restart) boots into a storage
    // read outage: the ledger cannot be verified.
    storage.fail.armed = true;
    const gen2 = makeStoreOver(backend, storage, ms, harness);
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('error');

    // The refresh gesture with a HEALTHY network must still refuse to
    // persist anything — the durable file is unread, so in-memory
    // emptiness is absence-of-knowledge, never truth.
    storage.setKeys.length = 0;
    const refreshResult = await gen2.store.refresh();
    expect(refreshResult.status).toBe('error');
    // Zero overwrites before verification — the file is byte-identical.
    expect(storage.setKeys).toEqual([]);
    expect(storage.map.get(`@recipe-manager/recipes/${OWNER.userId}/v1`)).toBe(durableBefore);

    // Reads recover — the next refresh goes through the safe boot read,
    // verifies the ledger and only then syncs/persists.
    storage.fail.armed = false;
    const recovered = await gen2.store.refresh();
    expect(recovered.status).toBe('ready');
    // The intent SURVIVED — never destroyed by the unverified window.
    const intents = photoIntentsIn(storage);
    expect(intents).toHaveLength(1);
    expect(intents[0]!.photoId).toBe('photo-1');
  });
});

describe('P2 — offline boot recovery: a successful refresh rehabilitates write capability', () => {
  it('offline boot → reconnect → refresh → save succeeds end-to-end', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);

    // Phase 1 — healthy generation: valid cache + sync cursor durable.
    const gen1deps = makeStoreOver(backend, storage as never, ms, harness);
    await gen1deps.store.hydrate();
    await gen1deps.store.save(makeDraft());

    // Phase 2 — offline boot: the cache reads fine but the pull fails.
    const realChanges = backend.changes.bind(backend);
    let offline = true;
    (backend as { changes: typeof realChanges }).changes = async (...args) => {
      if (offline) throw new ApiNetworkError();
      return realChanges(...args);
    };
    const gen2 = makeStoreOver(backend, storage as never, ms, harness);
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.recipes.length).toBeGreaterThan(0); // valid cache WAS served

    // Writes are refused while writeAllowed=false.
    const cached = boot.recipes[0]!;
    await expect(gen2.store.save({ ...cached, title: 'blocked' } as never)).rejects.toMatchObject({
      reason: 'write-failed',
    });

    // A refresh while STILL offline fails and rehabilitates nothing.
    const stillOffline = await gen2.store.refresh();
    expect(stillOffline.status).toBe('error');
    await expect(gen2.store.save({ ...cached, title: 'blocked' } as never)).rejects.toMatchObject({
      reason: 'write-failed',
    });

    // Reconnect — the successful refresh rehabilitates write capability:
    // both guarantees now hold (storage verified + sync completed).
    offline = false;
    const reconnected = await gen2.store.refresh();
    expect(reconnected.status).toBe('ready');
    const target = reconnected.recipes.find((r) => r.id === cached.id)!;
    const updatesBefore = backend.calls.update;
    const saved = await gen2.store.save({ ...target, title: 'post-reconnect' } as never);
    expect((saved as { title: string }).title).toBe('post-reconnect');
    expect(backend.calls.update).toBe(updatesBefore + 1);
  });

  it('negative control: corrupt storage never rehabilitates writes and is never overwritten', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);

    // Seed the partition with garbage — unparseable, never verifiable.
    const key = `@recipe-manager/recipes/${OWNER.userId}/v1`;
    storage.map.set(key, '{{{not-json');
    const gen = makeStoreOver(backend, storage as never, ms, harness);
    const boot = await gen.store.hydrate();
    expect(boot.status).toBe('corrupt');

    // Healthy network — the refresh must NOT rehabilitate anything: it
    // recovers through the safe read path, which keeps failing honestly.
    storage.setKeys.length = 0;
    const result = await gen.store.refresh();
    expect(result.status).toBe('corrupt');
    await expect(gen.store.save(makeDraft() as never)).rejects.toMatchObject({
      reason: 'write-failed',
    });
    // Zero overwrites — the corrupt evidence is never clobbered.
    expect(storage.setKeys).toEqual([]);
    expect(storage.map.get(key)).toBe('{{{not-json');
  });
});

describe('P-round4 — ownership: stale sessions never claim, read, write or fetch', () => {
  const PART_KEY = `@recipe-manager/recipes/${OWNER.userId}/v1`;

  it('A with failed initial read → rotation → B hydrated → stale A refresh: fully inert, B saves', async () => {
    const backend = new FakeRecipesBackend();
    const storage = gatedStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);

    // Generation A boots into a storage read outage — its ledger stays
    // UNVERIFIED, so its refresh would fall back to the hydrate path
    // (the exact hole: the fallback enters the claiming read path).
    storage.fail.armed = true;
    const genA = makeStoreOver(backend, storage, ms, harness);
    const bootA = await genA.store.hydrate();
    expect(bootA.status).toBe('error');

    // Rotation: A's session dies (same user, new generation elsewhere).
    genA.seam.flip();
    // Storage recovers and generation B hydrates cleanly — the live owner.
    storage.fail.armed = false;
    const genB = makeStoreOver(backend, storage, ms, harness);
    const bootB = await genB.store.hydrate();
    expect(bootB.status).not.toBe('error');

    // Boundary — the stale gesture must produce NOTHING from here.
    mockClaimProbe.count = 0;
    storage.getKeys.length = 0;
    storage.setKeys.length = 0;
    const trafficBefore = { ...backend.calls };

    await genA.store.refresh();

    // Zero claims, zero reads, zero writes, zero network traffic.
    expect(mockClaimProbe.count).toBe(0);
    expect(storage.getKeys).toEqual([]);
    expect(storage.setKeys).toEqual([]);
    expect({ ...backend.calls }).toEqual(trafficBefore);

    // B retains its claim and saves end-to-end — proof the partition
    // ownership was never stolen by the dead generation.
    const createsBefore = backend.calls.create;
    const saved = await genB.store.save(makeDraft());
    expect(saved).toBeTruthy();
    expect(backend.calls.create).toBe(createsBefore + 1);
  });

  it('rotation while A waits for the partition lock — zero claims at acquisition', async () => {
    const backend = new FakeRecipesBackend();
    const storage = gatedStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);
    const genA = makeStoreOver(backend, storage, ms, harness);

    // The test holds the partition lock — A's hydrate queues behind it.
    let releaseLock!: () => void;
    const lockBody = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const held = withPartitionLock(PART_KEY, () => lockBody);

    // A starts hydrating while the owner is STILL alive — it passes the
    // entry check and parks inside the lock queue.
    const hydratePromise = genA.store.hydrate();
    await waitFor(() => false, 5).catch(() => undefined);

    // Rotation lands while A waits — the window only the in-lock
    // revalidation covers.
    genA.seam.flip();
    mockClaimProbe.count = 0;
    storage.getKeys.length = 0;

    releaseLock();
    await held;
    const result = await hydratePromise;
    expect(result.status).toBe('error');

    // At acquisition the dead generation claimed nothing and read nothing.
    expect(mockClaimProbe.count).toBe(0);
    expect(storage.getKeys).toEqual([]);
  });

  it('valid owner recovery through the refresh fallback still works (control)', async () => {
    const backend = new FakeRecipesBackend();
    const storage = gatedStorage();
    const ms = memoryStaging();
    const harness = makeLegs(backend, ms);

    // Live owner, failed initial read — then recovery through refresh.
    storage.fail.armed = true;
    const gen = makeStoreOver(backend, storage, ms, harness);
    const boot = await gen.store.hydrate();
    expect(boot.status).toBe('error');
    storage.fail.armed = false;

    const result = await gen.store.refresh();
    expect(result.status).not.toBe('error');
    // The live generation DID claim and read — the guards never block
    // the legitimate owner.
    expect(mockClaimProbe.count).toBeGreaterThan(0);
    // And write capability is operational end-to-end.
    const saved = await gen.store.save(makeDraft());
    expect(saved).toBeTruthy();
  });
});
