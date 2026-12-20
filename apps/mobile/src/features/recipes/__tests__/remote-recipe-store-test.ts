import { ApiError, ApiTimeoutError } from '@/lib/api-client';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import type { LocalRecipe, SyncedRecipe } from '../data/local-recipe';
import {
  createRemoteRecipeStore,
  RemoteRecipeStoreError,
  remoteCacheKey,
  type RemoteOwner,
} from '../lib/remote-recipe-store';
import type { RecipesApi } from '../lib/sync-client';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';

/**
 * E4C remote-store cases — controlled FakeRecipesBackend replicas of the
 * 4A service semantics + an owner seam that can be flipped mid-flight.
 */

const OWNER_A: RemoteOwner = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };
const OWNER_B: RemoteOwner = { gen: 2, sid: 'sidB', userId: 'bbbbbbbbbbbbbbbbbbbbbbbb' };

let n = 0;
function makeLocalRecipe(title: string): LocalRecipe {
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
  return {
    ...body,
    id: `local-${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function wireOf(r: LocalRecipe): Parameters<FakeRecipesBackend['serverCreate']>[0] {
  return {
    clientId: r.id,
    contentHash: 'test-hash',
    title: r.title,
    categoryId: r.categoryId,
    prepMinutes: r.prepMinutes,
    minutes: r.minutes,
    difficulty: r.difficulty,
    servings: r.servings,
    ingredients: r.ingredients.map((i) => ({ ...i })) as never,
    steps: r.steps,
    favorite: false,
    tags: [],
  };
}

function makeStore(
  backend: FakeRecipesBackend,
  storage: ReturnType<typeof memoryStorage>,
  owner: RemoteOwner,
  opts?: { api?: RecipesApi; alive?: boolean },
) {
  const seam = ownerSeam(owner);
  const store = createRemoteRecipeStore({
    api: opts?.api ?? backend,
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner,
    storage,
  });
  return { store, seam };
}

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'RESOLVED',
    (e) => (e instanceof RemoteRecipeStoreError ? e.reason : `other:${(e as Error).name}`),
  );

beforeEach(() => {
  n = 0;
});

describe('E4C.2 — cache partitioned by userId', () => {
  it('B never reads A’s partition; foreign-owner file fails closed', async () => {
    const storage = memoryStorage();
    const backendA = new FakeRecipesBackend();
    const backendB = new FakeRecipesBackend();

    const a = makeStore(backendA, storage, OWNER_A);
    await a.store.hydrate();
    const saved = await a.store.save(makeLocalRecipe('A recipe'));
    expect(saved.id).toMatch(/^[0-9a-f]{24}$/);
    expect(storage.map.has(remoteCacheKey(OWNER_A.userId))).toBe(true);

    storage.getKeys.length = 0; // count only B's reads
    const b = makeStore(backendB, storage, OWNER_B);
    const res = await b.store.hydrate();
    expect(res.status).toBe('empty');
    // Every read B issued was under ITS OWN key — never A's partition.
    expect(b === a).toBe(false);
    expect(storage.getKeys.filter((k) => k === remoteCacheKey(OWNER_B.userId)).length).toBe(1);
    expect(storage.getKeys.filter((k) => k === remoteCacheKey(OWNER_A.userId)).length).toBe(0);

    // A foreign-owner payload planted in B's slot → fail closed.
    const storage2 = memoryStorage();
    storage2.map.set(
      remoteCacheKey(OWNER_B.userId),
      JSON.stringify({
        version: 1,
        ownerId: OWNER_A.userId, // foreign owner
        sinceSeq: 3,
        pendingWatermark: null,
        recipes: [],
      }),
    );
    const b2 = makeStore(backendB, storage2, OWNER_B);
    const res2 = await b2.store.hydrate();
    expect(res2.status).toBe('corrupt');
    await expect(reasonOf(b2.store.save(makeLocalRecipe('x')))).resolves.toBe('write-failed');
  });
});

describe('E4C.6 — save → POST/PATCH echo applies', () => {
  it('create posts clientId+contentHash, applies echo; update fences baseRev', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();

    const draft = makeLocalRecipe('Huevos rotos');
    const saved = (await store.save(draft)) as SyncedRecipe;
    expect(backend.calls.create).toBe(1);
    expect(saved.id).toMatch(/^[0-9a-f]{24}$/);
    expect(saved.clientId).toBe(draft.id); // local-<uuid> doubles as the idempotency key
    expect(saved.rev).toBe(1);
    expect(saved.pendingSync).toBeUndefined();

    const patched = (await store.save({ ...saved, title: 'Huevos rotos II' })) as SyncedRecipe;
    expect(backend.calls.update).toBe(1);
    expect(patched.rev).toBe(2);
    expect(patched.title).toBe('Huevos rotos II');

    // Persisted cache holds the synced record under the owner partition.
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].title).toBe('Huevos rotos II');
    // sinceSeq was primed at the watermark (0 for an empty first pull) —
    // the save itself doesn't pull the feed.
    expect(file.sinceSeq).toBe(0);
  });

  it('remove tombstones through the fence; second remove is a no-op', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('To delete'))) as SyncedRecipe;
    await store.remove(saved.id);
    expect(backend.calls.remove).toBe(1);
    await store.remove(saved.id); // confirmed no-op — idempotent
    expect(backend.calls.remove).toBe(1);
    await expect(backend.get('', saved.id)).rejects.toMatchObject({ status: 410 });
  });
});

describe('E4C.7 — hydration failure ≠ empty', () => {
  it('adapter error → error status, writes refused, cache preserved', async () => {
    const storage = memoryStorage();
    storage.map.set(
      remoteCacheKey(OWNER_A.userId),
      JSON.stringify({ version: 1, ownerId: OWNER_A.userId, sinceSeq: 1, recipes: [] }),
    );
    const raw = storage.map.get(remoteCacheKey(OWNER_A.userId))!;
    const backend = new FakeRecipesBackend();
    const seam = ownerSeam(OWNER_A);
    const store = createRemoteRecipeStore({
      api: backend,
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: seam.isOwner,
      owner: OWNER_A,
      storage: {
        getItem: async () => {
          throw new Error('adapter down');
        },
        setItem: storage.setItem,
      },
    });
    const res = await store.hydrate();
    expect(res.status).toBe('error');
    await expect(reasonOf(store.save(makeLocalRecipe('x')))).resolves.toBe('write-failed');
    // The persisted payload was never clobbered.
    expect(storage.map.get(remoteCacheKey(OWNER_A.userId))).toBe(raw);
  });

  it('sync failure serves the preserved cache with error status', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const doc = backend.serverCreate(wireOf(makeLocalRecipe('cached')));
    storage.map.set(
      remoteCacheKey(OWNER_A.userId),
      JSON.stringify({
        version: 1,
        ownerId: OWNER_A.userId,
        sinceSeq: backend.seq,
        pendingWatermark: null,
        recipes: [
          {
            id: doc.id,
            clientId: doc.clientId,
            rev: doc.rev,
            title: doc.title,
            categoryId: doc.categoryId,
            prepMinutes: doc.prepMinutes,
            minutes: doc.minutes,
            difficulty: doc.difficulty,
            servings: doc.servings,
            photos: [],
            favorite: false,
            tags: [],
            ingredients: doc.ingredients,
            steps: doc.steps,
            createdAt: doc.createdAt,
            updatedAt: doc.updatedAt,
          },
        ],
      }),
    );
    const api = backend.asApi({
      changes: async () => {
        throw new ApiError(503, 'UNAVAILABLE', undefined, {});
      },
    });
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    const res = await store.hydrate();
    expect(res.status).toBe('error');
    expect(res.recipes).toHaveLength(1);
    expect(res.recipes[0]!.id).toBe(doc.id);
    await expect(reasonOf(store.save(makeLocalRecipe('x')))).resolves.toBe('write-failed');
  });
});

describe('E4C.12/14 — sinceSeq priming, delta replay, SYNC_WINDOW_EXPIRED restart', () => {
  it('first pull primes sinceSeq; restart hydrates via delta only', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    backend.serverCreate(wireOf(makeLocalRecipe('A')));
    backend.serverCreate(wireOf(makeLocalRecipe('B')));

    const s1 = makeStore(backend, storage, OWNER_A);
    const r1 = await s1.store.hydrate();
    expect(r1.status).toBe('ready');
    expect(r1.recipes).toHaveLength(2);
    expect(backend.calls.syncHead).toBe(1);
    const listCalls = backend.calls.list;

    // Fresh store over the same persisted file → DELTA path.
    const s2 = makeStore(backend, storage, OWNER_A);
    const r2 = await s2.store.hydrate();
    expect(r2.status).toBe('ready');
    expect(r2.recipes).toHaveLength(2);
    expect(backend.calls.syncHead).toBe(1); // unchanged — no full protocol
    expect(backend.calls.list).toBe(listCalls); // unchanged — no scan
  });

  it('SYNC_WINDOW_EXPIRED restarts the FULL protocol — never repairs a partial feed', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const doc = backend.serverCreate(wireOf(makeLocalRecipe('A')));

    const s1 = makeStore(backend, storage, OWNER_A);
    await s1.store.hydrate();

    // Server commits more, then the retained window expires our cursor.
    backend.serverCreate(wireOf(makeLocalRecipe('C')));
    backend.pruneEvents(backend.seq + 1); // every feed event below head expired

    const syncHeadBefore = backend.calls.syncHead;
    const listBefore = backend.calls.list;
    const s2 = makeStore(backend, storage, OWNER_A);
    const r2 = await s2.store.hydrate();
    expect(r2.status).toBe('ready');
    expect(backend.calls.syncHead).toBe(syncHeadBefore + 1); // fresh watermark
    expect(backend.calls.list).toBeGreaterThan(listBefore); // full re-scan
    expect(r2.recipes.map((r) => r.id).sort()).toEqual(
      [doc.id, backend.docs.get([...backend.byClientId.entries()][1]![1])!.id].sort(),
    );
    const after = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(after.sinceSeq).toBe(backend.seq);
    expect(after.pendingWatermark).toBeNull();
  });
});

describe('E4C.13 — watermark-first protocol', () => {
  it('sync-head precedes the scan; mid-scan write AND delete land via the replay', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const a = backend.serverCreate(wireOf(makeLocalRecipe('A — will die mid-scan')));
    const c = backend.serverCreate(wireOf(makeLocalRecipe('C — survives')));
    const localB = makeLocalRecipe('B — born mid-scan');

    // One-record pages + mid-scan commit between page 0 and 1.
    const api = backend.asApi({ list: (b, o) => backend.list(b, { ...o, limit: 1 }) });
    backend.beforeListPage = (page) => {
      if (page === 1) {
        backend.serverCreate(wireOf(localB));
        void backend.remove('', a.id, a.rev);
      }
    };

    const { store } = makeStore(backend, storage, OWNER_A, { api });
    const res = await store.hydrate();
    expect(res.status).toBe('ready');
    const ids = res.recipes.map((r) => r.id);
    expect(ids).toContain(c.id);
    expect(ids).not.toContain(a.id);
    // B sorts ahead of the page boundary → delivered ONLY by the replay,
    // and applied exactly once.
    const bDoc = [...backend.docs.values()].find((d) => d.title === localB.title)!;
    expect(ids.filter((x) => x === bDoc.id)).toHaveLength(1);
  });
});

describe('E4C.15 — mid-scan crash resume', () => {
  it('watermark persisted before the scan; a crashed hydrate resumes to the same state', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    backend.serverCreate(wireOf(makeLocalRecipe('A')));
    backend.serverCreate(wireOf(makeLocalRecipe('B')));

    let calls = 0;
    const crashingApi = backend.asApi({
      list: async (b, o) => {
        calls += 1;
        if (calls === 1) throw new ApiError(503, 'UNAVAILABLE', undefined, {});
        return backend.list(b, o);
      },
    });
    const s1 = makeStore(backend, storage, OWNER_A, { api: crashingApi });
    const r1 = await s1.store.hydrate();
    expect(r1.status).toBe('error');
    // The crash anchor was persisted BEFORE the scan.
    const mid = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(mid.pendingWatermark).toBeGreaterThan(0);
    expect(mid.sinceSeq).toBeNull();

    const s2 = makeStore(backend, storage, OWNER_A);
    const r2 = await s2.store.hydrate();
    expect(r2.status).toBe('ready');
    expect(r2.recipes).toHaveLength(2);
    const done = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(done.pendingWatermark).toBeNull();
    expect(done.sinceSeq).toBe(backend.seq);
  });
});

describe('E4C.16 — photo sign during a paginated scan', () => {
  it('a mid-scan sign never moves rev/updatedAt/changeSeq — the recipe appears exactly once', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const a = backend.serverCreate(wireOf(makeLocalRecipe('A')));
    const b = backend.serverCreate(wireOf(makeLocalRecipe('B')));
    const eventsBefore = backend.events.length;
    const revBefore = a.rev;
    const updatedBefore = a.updatedAt;

    const api = backend.asApi({ list: (bt, o) => backend.list(bt, { ...o, limit: 1 }) });
    backend.beforeListPage = (page) => {
      if (page === 1) backend.signPhoto(a.id);
    };

    const { store } = makeStore(backend, storage, OWNER_A, { api });
    const res = await store.hydrate();
    expect(res.status).toBe('ready');
    expect(backend.signCalls).toEqual([a.id]);
    // Bookkeeping write — nothing moved.
    const after = backend.docs.get(a.id)!;
    expect(after.rev).toBe(revBefore);
    expect(after.updatedAt).toBe(updatedBefore);
    expect(backend.events.length).toBe(eventsBefore);
    // Exactly once in the collection.
    const ids = res.recipes.map((r) => r.id).sort();
    expect(ids).toEqual([a.id, b.id].sort());
  });
});

describe('Uncertain-write reconcile (design §6.1)', () => {
  it('create timeout that LANDED → reconcile probe confirms, save resolves', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    // Commit the write, then report a transport timeout.
    const api = backend.asApi({
      create: async (b, body) => {
        const res = await backend.create(b, body);
        throw Object.assign(new ApiTimeoutError(5_000), { landed: res });
      },
    });
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('landed'))) as SyncedRecipe;
    expect(saved.id).toMatch(/^[0-9a-f]{24}$/);
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.recipes).toHaveLength(1);
  });

  it('create timeout that did NOT land → write-uncertain, draft stays out of the collection', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const api = backend.asApi({
      create: async () => {
        throw new ApiTimeoutError(5_000);
      },
    });
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    await store.hydrate();
    const err = await store.save(makeLocalRecipe('lost')).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err).toBeInstanceOf(RemoteRecipeStoreError);
    expect(err!.reason).toBe('write-uncertain');
    // Global writes-blocked after an unproven create — conservative.
    await expect(reasonOf(store.save(makeLocalRecipe('next')))).resolves.toBe('writes-blocked');
  });

  it('PATCH timeout unproven → record marked pendingSync and blocked per-record', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('first'))) as SyncedRecipe;
    const other = (await store.save(makeLocalRecipe('second'))) as SyncedRecipe;

    const api = backend.asApi({
      update: async (b, id, body) => {
        if (id === saved.id) throw new ApiTimeoutError(5_000);
        return backend.update(b, id, body);
      },
    });
    // Rebind the store to the failing api — same owner seam.
    const seam = ownerSeam(OWNER_A);
    const store2 = createRemoteRecipeStore({
      api,
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: seam.isOwner,
      owner: OWNER_A,
      storage,
    });
    await store2.hydrate();
    const err = await store2.save({ ...saved, title: 'mystery' }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('write-uncertain');
    expect(err!.recipe?.pendingSync).toBe(true);
    // THE RECORD is blocked — others stay writable.
    await expect(reasonOf(store2.save({ ...saved, title: 'again' }))).resolves.toBe(
      'writes-blocked',
    );
    await store2.save({ ...other, title: 'still writable' });
  });

  it('PATCH 409 applies the carried server record + conflicted flag', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;
    // Another device moves the record.
    await backend.update('', saved.id, {
      title: 'server moved',
      categoryId: saved.categoryId,
      prepMinutes: saved.prepMinutes,
      minutes: saved.minutes,
      difficulty: saved.difficulty,
      servings: saved.servings,
      ingredients: saved.ingredients as never,
      steps: saved.steps,
      favorite: saved.favorite,
      tags: [...saved.tags],
      baseRev: saved.rev,
    });

    const err = await store.save({ ...saved, title: 'local intent' }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(err!.recipe?.title).toBe('server moved');
    expect(err!.recipe?.conflicted).toBe(true);
    expect(err!.collection?.find((r) => r.id === saved.id)?.title).toBe('server moved');
  });

  it('DELETE timeout that LANDED → probe 410 resolves; unproven → pendingSync', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const doomed = (await store.save(makeLocalRecipe('gone'))) as SyncedRecipe;
    const keep = (await store.save(makeLocalRecipe('stay'))) as SyncedRecipe;

    // Landed delete + timeout → resolved silently.
    const landedApi = backend.asApi({
      remove: async (b, id, rev) => {
        await backend.remove(b, id, rev);
        throw new ApiTimeoutError(5_000);
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api: landedApi });
    await s2.store.hydrate();
    await s2.store.remove(doomed.id); // resolves — the tombstone is observed
    await expect(backend.get('', doomed.id)).rejects.toMatchObject({ status: 410 });

    // Unproven delete → record stays, marked pendingSync.
    const stuckApi = backend.asApi({
      remove: async () => {
        throw new ApiTimeoutError(5_000);
      },
    });
    const s3 = makeStore(backend, storage, OWNER_A, { api: stuckApi });
    await s3.store.hydrate();
    const err = await s3.store.remove(keep.id).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('write-uncertain');
    expect(err!.recipe?.pendingSync).toBe(true);
  });
});
