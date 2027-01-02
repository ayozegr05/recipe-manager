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

function gate<T>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Full UpdateRecipeRequest body from a synced record (+ overrides). */
function updateBody(
  r: SyncedRecipe,
  over: Partial<{ title: string; baseRev: number }> = {},
): Parameters<FakeRecipesBackend['update']>[2] {
  return {
    title: over.title ?? r.title,
    ...(r.description != null ? { description: r.description } : {}),
    categoryId: r.categoryId,
    prepMinutes: r.prepMinutes,
    ...(r.cookMinutes != null ? { cookMinutes: r.cookMinutes } : {}),
    minutes: r.minutes,
    difficulty: r.difficulty,
    servings: r.servings,
    ingredients: r.ingredients as never,
    steps: r.steps,
    favorite: r.favorite,
    tags: [...r.tags],
    baseRev: over.baseRev ?? r.rev,
  };
}

describe('P1 — synced recipe editing fences on the SNAPSHOT rev', () => {
  it('editing a synced recipe PATCHes the same server id — never a duplicate create', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('rev1'))) as SyncedRecipe;
    const base = { create: backend.calls.create, update: backend.calls.update };

    const edited = (await store.save({ ...saved, title: 'edited' })) as SyncedRecipe;
    expect(backend.calls.create).toBe(base.create); // NO create — a PATCH only
    expect(backend.calls.update).toBe(base.update + 1);
    expect(edited.id).toBe(saved.id); // same server id
    expect(edited.rev).toBe(saved.rev + 1);
    expect(edited.title).toBe('edited');
  });

  it('a queued save keeps the SNAPSHOT rev — a mid-queue refresh conflicts instead of overwriting', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const lane = gate<void>();
    let updateCalls = 0;
    const api = backend.asApi({
      update: async (b, id, body) => {
        updateCalls += 1;
        if (updateCalls === 1) await lane.promise; // first edit holds the lane
        return backend.update(b, id, body);
      },
    });
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe; // rev 1

    // Two edits drafted from the SAME rev-1 snapshot; the second queues.
    const s1 = store.save({ ...saved, title: 'first edit' });
    const s2 = store.save({ ...saved, title: 'stale edit' });
    await new Promise((r) => setImmediate(r)); // s1 reaches the gated update
    lane.resolve();
    await s1; // lands → server + cache at rev 2

    // s2 dispatched AFTER the refresh: the OLD code silently rebased
    // onto the cache rev (2) and overwrote 'first edit'; the snapshot
    // rev (1) must fence → honest conflict, server state preserved.
    const err = await s2.then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(err!.recipe?.title).toBe('first edit');
    expect(err!.recipe?.conflicted).toBe(true);
    expect(backend.docs.get(saved.id)!.title).toBe('first edit');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1);
  });

  it('edits started before a delta refresh fence on the draft rev, not the pulled rev', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe; // rev 1
    // Another device moves the record BEFORE the stale save arrives.
    await backend.update('', saved.id, updateBody(saved, { title: 'server moved' }));

    const err = await store.save({ ...saved, title: 'my stale edit' }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(err!.recipe?.title).toBe('server moved');
    expect(backend.docs.get(saved.id)!.title).toBe('server moved');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1);
  });
});

describe('P1 — create reconcile applies EVERY consumed feed page', () => {
  it('unrelated upserts and tombstones in the probed window are not skipped — restart-safe', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const doomed = (await store.save(makeLocalRecipe('will be tombstoned'))) as SyncedRecipe;
    const moved = (await store.save(makeLocalRecipe('will move'))) as SyncedRecipe;

    // Server-side commits land AFTER our cursor: an unrelated update
    // and an unrelated tombstone sit in the window the probe consumes.
    await backend.update('', moved.id, updateBody(moved, { title: 'moved elsewhere' }));
    await backend.remove('', doomed.id, doomed.rev);

    // Our create LANDS server-side but the ack is lost — the
    // changes-probe must walk the whole window to find our clientId.
    const api = backend.asApi({
      create: async (b, body) => {
        await backend.create(b, body); // commits the feed event
        throw new ApiTimeoutError(5_000); // ...but the response is lost
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api });
    await s2.store.hydrate();
    const settled = (await s2.store.save(makeLocalRecipe('ours'))) as SyncedRecipe;
    expect(settled.title).toBe('ours');

    // RESTART: a fresh store replays from the persisted cursor — the
    // unrelated update and tombstone must have been applied, not
    // skipped past when sinceSeq advanced.
    const s3 = makeStore(backend, storage, OWNER_A);
    const r3 = await s3.store.hydrate();
    const byId = new Map(r3.recipes.map((r) => [r.id, r]));
    expect(byId.has(doomed.id)).toBe(false); // tombstone applied
    const movedAfter = byId.get(moved.id) as SyncedRecipe;
    expect(movedAfter.title).toBe('moved elsewhere'); // unrelated update applied
    expect(movedAfter.rev).toBe(moved.rev + 1);
    expect(byId.get(settled.id)?.title).toBe('ours'); // our create resolved
    const persisted = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(persisted.sinceSeq).toBe(backend.seq); // cursor covered the window
  });

  it('a create probe finding nothing still applies and persists the consumed window', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const doomed = (await store.save(makeLocalRecipe('doomed'))) as SyncedRecipe;
    await backend.remove('', doomed.id, doomed.rev);
    await backend.serverCreate(wireOf(makeLocalRecipe('unrelated')));

    // The create never landed AND its ack was lost — probe walks the
    // window, applies everything, proves nothing → writes blocked.
    const api = backend.asApi({
      create: async () => {
        throw new ApiTimeoutError(5_000);
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api });
    await s2.store.hydrate();
    const err = await s2.store.save(makeLocalRecipe('lost')).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('write-uncertain');

    // Restart — the consumed window (tombstone + unrelated create)
    // persists; the blocked lane still refuses writes.
    const s3 = makeStore(backend, storage, OWNER_A);
    const r3 = await s3.store.hydrate();
    expect(r3.recipes.find((r) => r.id === doomed.id)).toBeUndefined();
    expect(r3.recipes.some((r) => r.title === 'unrelated')).toBe(true);
  });
});

describe('P1 — stale deletion fences on the CONFIRMED rev', () => {
  it('a queued update landing first turns a rev-1 delete into an honest conflict', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const lane = gate<void>();
    let updateCalls = 0;
    const api = backend.asApi({
      update: async (b, id, body) => {
        updateCalls += 1;
        if (updateCalls === 1) await lane.promise;
        return backend.update(b, id, body);
      },
    });
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('target'))) as SyncedRecipe; // rev 1

    // The update holds the lane; the delete — confirmed at rev 1 —
    // queues behind it with the CONFIRMED rev, not the dispatch-time
    // cache rev.
    const u = store.save({ ...saved, title: 'moved' });
    const d = store.remove(saved.id, saved.rev);
    await new Promise((r) => setImmediate(r));
    lane.resolve();
    await u; // lands → server rev 2

    // With the dispatch-time cache rev the delete would have silently
    // rebased onto rev 2 and destroyed the newer state. Fenced at rev 1
    // it conflicts — rev 2 is preserved and marked conflicted.
    const err = await d.then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(backend.docs.get(saved.id)!.title).toBe('moved');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1);
    const carried = err!.collection?.find((r) => r.id === saved.id);
    expect(carried?.title).toBe('moved');
    expect(carried?.conflicted).toBe(true);
  });

  it('a delete with no queued interference still uses the exact confirmed rev', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('gone'))) as SyncedRecipe;
    // Server moved first — the user confirmed deleting rev 1.
    await backend.update('', saved.id, updateBody(saved, { title: 'other device' }));
    const err = await store.remove(saved.id, saved.rev).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(backend.docs.get(saved.id)!.title).toBe('other device');
  });

  it('omitting baseRev falls back to the CALL-TIME cache rev — still not dispatch-time', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const lane = gate<void>();
    let updateCalls = 0;
    const api = backend.asApi({
      update: async (b, id, body) => {
        updateCalls += 1;
        if (updateCalls === 1) await lane.promise;
        return backend.update(b, id, body);
      },
    });
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('target'))) as SyncedRecipe;
    const u = store.save({ ...saved, title: 'moved' });
    const d = store.remove(saved.id); // call-time rev 1
    await new Promise((r) => setImmediate(r));
    lane.resolve();
    await u;
    const err = await d.then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1);
  });
});

describe('F1 — persisted pending-write intents + explicit recovery', () => {
  /** A store whose updates fail with an unproven timeout. */
  async function markUncertainPatch(
    backend: FakeRecipesBackend,
    storage: ReturnType<typeof memoryStorage>,
    saved: SyncedRecipe,
    failRef: { fail: boolean },
    title = 'uncertain edit',
  ) {
    const api = backend.asApi({
      update: async (b, id, body) => {
        if (failRef.fail) throw new ApiTimeoutError(5_000);
        return backend.update(b, id, body);
      },
    });
    const s = makeStore(backend, storage, OWNER_A, { api });
    await s.store.hydrate();
    const err = await s.store.save({ ...saved, title }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('write-uncertain');
    return s;
  }

  it('PATCH that never landed — intent persisted; retry replays the ORIGINAL baseRev', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe; // rev 1

    const failRef = { fail: true };
    const s2 = await markUncertainPatch(backend, storage, saved, failRef);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);

    // The intent (kind/id/baseRev/payload) and the flag hit the disk.
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.pendingIntents).toHaveLength(1);
    expect(file.pendingIntents[0]).toMatchObject({
      kind: 'update',
      serverId: saved.id,
      baseRev: saved.rev,
    });
    expect(file.pendingIntents[0].fields.title).toBe('uncertain edit');
    expect(file.recipes[0].pendingSync).toBe(true);

    // The server never saw it — and the record stays write-blocked.
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev);
    await expect(reasonOf(s2.store.save({ ...saved, title: 'x' }))).resolves.toBe('writes-blocked');

    // Retry — the persisted payload lands at exactly baseRev+1.
    failRef.fail = false;
    const retried = (await s2.store.retryPendingWrite(saved.id)) as SyncedRecipe;
    expect(retried.id).toBe(saved.id);
    expect(retried.rev).toBe(saved.rev + 1);
    expect(retried.title).toBe('uncertain edit');
    expect(retried.pendingSync).toBeUndefined();
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);

    const after = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(after.recipes[0].pendingSync).toBeUndefined();
    expect(after.pendingIntents ?? []).toHaveLength(0);
    // And the record accepts writes again.
    await s2.store.save({ ...retried, title: 'after recovery' });
  });

  it('PATCH landing late before the retry — conflict applies the observed desired state', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    const s2 = await markUncertainPatch(backend, storage, saved, failRef);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);

    // The write commits AFTER the probe marked it unconfirmed —
    // "not landed yet" was true, "never landed" was not.
    await backend.update('', saved.id, updateBody(saved, { title: 'uncertain edit' }));

    // Retrying with the ORIGINAL baseRev now fences against the landed
    // rev → honest conflict carrying the observed server record. The
    // transport is reachable again — the retry must hit the fence.
    failRef.fail = false;
    const err = await s2.store.retryPendingWrite(saved.id).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(err!.recipe?.title).toBe('uncertain edit');
    expect(err!.recipe?.rev).toBe(saved.rev + 1);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
  });

  it('a remote change before the retry — retry fences the original baseRev, never rebases', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    const s2 = await markUncertainPatch(backend, storage, saved, failRef);

    // Another device moves the record before the user retries.
    await backend.update('', saved.id, updateBody(saved, { title: 'moved elsewhere' }));

    const err = await s2.store.retryPendingWrite(saved.id).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('conflict');
    expect(err!.recipe?.title).toBe('moved elsewhere');
    // The newer server rev was NOT overwritten by the replayed write.
    expect(backend.docs.get(saved.id)!.title).toBe('moved elsewhere');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
  });

  it('app restart with a persisted intent — the intent survives hydrate; retry still works', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    await markUncertainPatch(backend, storage, saved, failRef);

    // Fresh store over the same partition — a delta pull at equal rev
    // keeps the flag, and the persisted intent loads with it.
    const s3 = makeStore(backend, storage, OWNER_A);
    const r = await s3.store.hydrate();
    expect((r.recipes[0]! as SyncedRecipe).pendingSync).toBe(true);
    expect(s3.store.hasPendingWrite(saved.id)).toBe(true);
    await expect(reasonOf(s3.store.save({ ...saved, title: 'x' }))).resolves.toBe('writes-blocked');

    const retried = (await s3.store.retryPendingWrite(saved.id)) as SyncedRecipe;
    expect(retried.title).toBe('uncertain edit');
    expect(retried.rev).toBe(saved.rev + 1);
    expect(s3.store.hasPendingWrite(saved.id)).toBe(false);
  });

  it('owner switch mid-retry — stale-owner; the intent survives for the rightful owner', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    await markUncertainPatch(backend, storage, saved, failRef);

    // Gate the replayed PATCH; flip the owner while it is in flight.
    const lane = gate<void>();
    const gated = backend.asApi({
      update: async (b, id, body) => {
        await lane.promise;
        return backend.update(b, id, body);
      },
    });
    const seam = ownerSeam(OWNER_A);
    const s3 = createRemoteRecipeStore({
      api: gated,
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: seam.isOwner,
      owner: OWNER_A,
      storage,
    });
    await s3.hydrate();
    expect(s3.hasPendingWrite(saved.id)).toBe(true);

    const retry = s3.retryPendingWrite(saved.id);
    await new Promise((r) => setImmediate(r)); // retry reached the gated PATCH
    seam.flip(); // logout / account switch while it is in flight
    lane.resolve(); // the PATCH DOES land server-side (late commit)

    await expect(reasonOf(retry)).resolves.toBe('stale-owner');
    // The intent was NOT cleared for a dead owner.
    expect(
      JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!).pendingIntents,
    ).toHaveLength(1);

    // Re-login as the SAME owner: the pull observes the landed rev,
    // clears flag + intent — the write resolved itself.
    const s4 = makeStore(backend, storage, OWNER_A);

    const r4 = await s4.store.hydrate();
    const rec = r4.recipes.find((x) => x.id === saved.id)! as SyncedRecipe;
    expect(rec.rev).toBe(saved.rev + 1);
    expect(rec.title).toBe('uncertain edit');
    expect(rec.pendingSync).toBeUndefined();
    expect(s4.store.hasPendingWrite(saved.id)).toBe(false);
  });

  it('uncertain DELETE retried after a later rev — conflict; the newer rev is NOT deleted', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('doomed'))) as SyncedRecipe;

    const api = backend.asApi({
      remove: async () => {
        throw new ApiTimeoutError(5_000);
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api });
    await s2.store.hydrate();
    const err = await s2.store.remove(saved.id, saved.rev).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(err!.reason).toBe('write-uncertain');
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.pendingIntents[0]).toMatchObject({ kind: 'delete', baseRev: saved.rev });

    // Another device edits the record BEFORE the user retries the delete.
    await backend.update('', saved.id, updateBody(saved, { title: 'keep me' }));

    // The retried delete fences on the ORIGINAL confirmed rev — a rev-1
    // delete must never destroy rev-2 state.
    const derr = await s2.store.retryPendingWrite(saved.id).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(derr!.reason).toBe('conflict');
    expect(backend.docs.get(saved.id)!.title).toBe('keep me');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
  });

  it('uncertain DELETE retried on an unchanged record — the tombstone lands', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('doomed'))) as SyncedRecipe;
    const keep = (await store.save(makeLocalRecipe('keep'))) as SyncedRecipe;

    let fail = true;
    const api = backend.asApi({
      remove: async (b, id, rev) => {
        if (fail) throw new ApiTimeoutError(5_000);
        return backend.remove(b, id, rev);
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api });
    await s2.store.hydrate();
    await s2.store.remove(saved.id, saved.rev).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);

    fail = false;
    await s2.store.retryPendingWrite(saved.id); // resolves void — delete intent
    await expect(backend.get('', saved.id)).rejects.toMatchObject({ status: 410 });
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
    // The tombstone did NOT take unrelated records with it.
    expect(backend.docs.get(keep.id)).toBeDefined();
  });

  it('legacy flag-only record — no intent: retry reports no-pending; discard unblocks locally', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const doc = backend.serverCreate(wireOf(makeLocalRecipe('legacy')));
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
            pendingSync: true, // pre-fix flag — no persisted intent
          },
        ],
      }),
    );

    const { store } = makeStore(backend, storage, OWNER_A);
    const r = await store.hydrate();
    const rec = r.recipes[0]! as SyncedRecipe;
    expect(rec.pendingSync).toBe(true); // flag survives at equal rev
    expect(store.hasPendingWrite(rec.id)).toBe(false); // nothing persisted to replay

    // Retry is impossible — there is no payload; the store says so.
    await expect(reasonOf(store.retryPendingWrite(rec.id))).resolves.toBe('no-pending');
    // The record stays write-blocked until discarded (or a pull moves it).
    await expect(reasonOf(store.save({ ...rec, title: 'x' }))).resolves.toBe('writes-blocked');

    const callsBefore = { ...backend.calls };
    await store.discardPendingWrite(rec.id);
    // LOCAL unblock only — zero remote requests were issued.
    expect(backend.calls.update).toBe(callsBefore.update);
    expect(backend.calls.remove).toBe(callsBefore.remove);

    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.recipes[0].pendingSync).toBeUndefined();
    await store.save({ ...rec, title: 'unblocked' }); // writable again
  });

  it('discard drops the intent without cancelling anything server-side', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    const s2 = await markUncertainPatch(backend, storage, saved, failRef);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);

    failRef.fail = false;
    await s2.store.discardPendingWrite(saved.id);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
    // Nothing was sent — discard never touches the server.
    expect(backend.docs.get(saved.id)!.title).toBe('orig');
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.pendingIntents ?? []).toHaveLength(0);
    expect(file.recipes[0].pendingSync).toBeUndefined();
    // The record is writable again — and if the dropped write DID land
    // late, the next pull would surface it (documented risk).
    await s2.store.save({ ...saved, title: 'fresh edit' });
  });
});

describe('R5 — durable intents, stale generations, retry revalidation', () => {
  it('process death after dispatch, before response — intent already durable; pull resolves', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe; // rev 1

    // Dispatch commits server-side; the RESPONSE is then held —
    // simulating the process dying between dispatch and settle.
    const lane = gate<void>();
    const api = backend.asApi({
      update: async (b, id, body) => {
        const res = await backend.update(b, id, body);
        await lane.promise; // response never consumed by the "dead" process
        return res;
      },
    });
    const s1 = makeStore(backend, storage, OWNER_A, { api });
    await s1.store.hydrate();
    const inFlight = s1.store.save({ ...saved, title: 'edited mid-flight' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));

    // BEFORE the response settles, the intent is already durable —
    // persisted ahead of dispatch with the original baseRev + payload.
    const midFile = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(midFile.pendingIntents).toHaveLength(1);
    expect(midFile.pendingIntents[0]).toMatchObject({
      kind: 'update',
      serverId: saved.id,
      baseRev: saved.rev,
    });
    expect(midFile.pendingIntents[0].fields.title).toBe('edited mid-flight');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev + 1); // landed

    // Process death: a fresh store hydrates over the same partition.
    const s2 = makeStore(backend, storage, OWNER_A);
    const r2 = await s2.store.hydrate();
    const rec = r2.recipes[0]! as SyncedRecipe;
    // The pull observed the landed rev — flag + intent resolved.
    expect(rec.rev).toBe(saved.rev + 1);
    expect(rec.pendingSync).toBeUndefined();
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.pendingIntents ?? []).toHaveLength(0);

    lane.resolve();
    await inFlight.catch(() => {}); // zombie generation settles harmlessly
  });

  it('process death mid-flight, write never landed — intent durable; retry replays it', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    // The dispatch hangs BEFORE reaching the server — the process dies
    // waiting. The intent is already on disk.
    const lane = gate<void>();
    const api = backend.asApi({
      update: async (b, id, body) => {
        await lane.promise;
        return backend.update(b, id, body);
      },
    });
    const s1 = makeStore(backend, storage, OWNER_A, { api });
    await s1.store.hydrate();
    const inFlight = s1.store.save({ ...saved, title: 'never landed' });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const midFile = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(midFile.pendingIntents[0].fields.title).toBe('never landed');
    expect(backend.docs.get(saved.id)!.rev).toBe(saved.rev); // not landed

    // Fresh store: the persisted intent re-flags the record — the block
    // survives even though pendingSync itself was never persisted.
    const s2 = makeStore(backend, storage, OWNER_A);
    const r2 = await s2.store.hydrate();
    expect((r2.recipes[0]! as SyncedRecipe).pendingSync).toBe(true);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);

    // Retry replays the durable intent — landing the original write.
    const retried = (await s2.store.retryPendingWrite(saved.id)) as SyncedRecipe;
    expect(retried.title).toBe('never landed');
    expect(retried.rev).toBe(saved.rev + 1);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);

    lane.resolve();
    await inFlight.then(
      () => null,
      () => null,
    );
  });

  it('persist failure before dispatch — the write never reaches the network', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;
    const updatesBefore = backend.calls.update;

    let failWrites = false;
    const seam = ownerSeam(OWNER_A);
    const s2 = {
      store: createRemoteRecipeStore({
        api: backend,
        authedRequest: (run) => seam.authedRequest(run),
        isOwner: seam.isOwner,
        owner: OWNER_A,
        storage: {
          getItem: storage.getItem,
          setItem: async (k: string, v: string) => {
            if (failWrites) throw new Error('disk full');
            return storage.setItem(k, v);
          },
        },
      }),
    };
    await s2.store.hydrate(); // succeeds — storage healthy so far
    failWrites = true; // now durability breaks BEFORE the next dispatch
    // Typed at the store boundary (PR#58 audit P2): the raw adapter
    // failure never escapes untyped — callers can surface the honest
    // local-persistence cause instead of losing the gesture silently.
    await expect(s2.store.save({ ...saved, title: 'x' })).rejects.toMatchObject({
      name: 'RemoteRecipeStoreError',
      reason: 'persist-failed',
    });
    // ZERO traffic — durable persistence precedes dispatch (F1 §1).
    expect(backend.calls.update).toBe(updatesBefore);
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
  });

  it('a skipped intent-persist is NOT durable — stale generation aborts before dispatch', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const s1 = makeStore(backend, storage, OWNER_A);
    await s1.store.hydrate();
    const saved = (await s1.store.save(makeLocalRecipe('orig'))) as SyncedRecipe; // rev 1

    // Same user re-login → a NEW generation claims the partition.
    const s2 = makeStore(backend, storage, OWNER_A);
    await s2.store.hydrate();

    // The OLD generation still has a live seam — but its intent cannot
    // be made durable, so the write aborts BEFORE any network traffic.
    const updatesBefore = backend.calls.update;
    await expect(reasonOf(s1.store.save({ ...saved, title: 'stale gen write' }))).resolves.toBe(
      'stale-owner',
    );
    expect(backend.calls.update).toBe(updatesBefore); // ZERO dispatch
    // Rolled back in memory AND never written — the claimant's file
    // carries no trace of the stale generation.
    expect(s1.store.hasPendingWrite(saved.id)).toBe(false);
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.recipes[0].title).toBe('orig');
    expect(file.recipes[0].rev).toBe(saved.rev);
    expect(file.pendingIntents ?? []).toHaveLength(0);
  });

  it('a stale in-flight persist queued behind the claim is skipped, not written', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const getLane = gate<void>();
    let gateNextGet = false;
    const gated = {
      map: storage.map,
      getKeys: storage.getKeys,
      setKeys: storage.setKeys,
      getItem: async (k: string) => {
        if (gateNextGet) {
          gateNextGet = false;
          await getLane.promise;
        }
        return storage.getItem(k);
      },
      setItem: storage.setItem,
      getAllKeys: storage.getAllKeys,
    };
    const s1 = makeStore(backend, gated, OWNER_A);
    await s1.store.hydrate();
    const saved = (await s1.store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    // s2's hydrate claims the partition INSIDE the lock, then blocks on
    // the read — s1's in-flight save queues its persists BEHIND it.
    gateNextGet = true;
    const s2 = makeStore(backend, gated, OWNER_A);
    const s2h = s2.store.hydrate();
    await new Promise((r) => setImmediate(r));
    const s1save = s1.store.save({ ...saved, title: 'in-flight stale' });
    await new Promise((r) => setImmediate(r));
    getLane.resolve();
    await s2h;
    // s1's intent-persist ran AFTER the claim → skipped → the write
    // aborted as stale-owner instead of dispatching unrecoverably.
    await expect(reasonOf(s1save)).resolves.toBe('stale-owner');

    // Whatever order the writes executed, the file carries NO trace of
    // the stale generation's in-flight intent.
    const file = JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!);
    expect(file.pendingIntents ?? []).toHaveLength(0);
    expect(file.recipes[0].pendingSync).toBeUndefined();
    expect(file.recipes[0].title).toBe('orig');
  });

  it('discard queued before the retry — zero PATCH/DELETE traffic, no-pending', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    const api = backend.asApi({
      update: async (b, id, body) => {
        if (failRef.fail) throw new ApiTimeoutError(5_000);
        return backend.update(b, id, body);
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api });
    await s2.store.hydrate();
    await s2.store.save({ ...saved, title: 'uncertain' }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(s2.store.hasPendingWrite(saved.id)).toBe(true);

    const trafficBefore = { update: backend.calls.update, remove: backend.calls.remove };
    // Discard is enqueued FIRST — the retry behind it must find the
    // intent gone at dispatch time and abort with no network traffic.
    const d = s2.store.discardPendingWrite(saved.id);
    const r = s2.store.retryPendingWrite(saved.id);
    await d;
    await expect(reasonOf(r)).resolves.toBe('no-pending');
    expect(backend.calls.update).toBe(trafficBefore.update);
    expect(backend.calls.remove).toBe(trafficBefore.remove);
  });

  it('a second retry queued behind the first — no-pending once the intent resolved', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage, OWNER_A);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const failRef = { fail: true };
    const api = backend.asApi({
      update: async (b, id, body) => {
        if (failRef.fail) throw new ApiTimeoutError(5_000);
        return backend.update(b, id, body);
      },
    });
    const s2 = makeStore(backend, storage, OWNER_A, { api });
    await s2.store.hydrate();
    await s2.store.save({ ...saved, title: 'uncertain' }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    failRef.fail = false;

    const first = s2.store.retryPendingWrite(saved.id);
    const second = s2.store.retryPendingWrite(saved.id); // queued behind
    const saved2 = await first;
    expect((saved2 as SyncedRecipe).title).toBe('uncertain');
    // The first retry consumed the intent — the second re-validates at
    // dispatch and reports no-pending without touching the server.
    const trafficBefore = backend.calls.update;
    await expect(reasonOf(second)).resolves.toBe('no-pending');
    expect(backend.calls.update).toBe(trafficBefore);
  });

  it('malformed pendingIntents fail closed — {}, [null], fields:[], unassociated', async () => {
    const backend = new FakeRecipesBackend();
    const doc = backend.serverCreate(wireOf(makeLocalRecipe('target')));
    const baseFile = {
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
    };
    const malformed: unknown[] = [
      {}, // not an array
      [null], // non-object entry
      [{ kind: 'update', serverId: doc.id, baseRev: 1, fields: [] }], // fields not a record
      [{ kind: 'update', serverId: 'nonexistent-id', baseRev: 0, fields: { title: 'x' } }], // unassociated
      [{ kind: 'delete', serverId: doc.id, baseRev: 'one' }], // non-integer baseRev
    ];
    for (const pendingIntents of malformed) {
      const storage = memoryStorage();
      storage.map.set(
        remoteCacheKey(OWNER_A.userId),
        JSON.stringify({ ...baseFile, pendingIntents }),
      );
      const { store } = makeStore(backend, storage, OWNER_A);
      const res = await store.hydrate();
      expect(res.status).toBe('corrupt');
      await expect(reasonOf(store.save(makeLocalRecipe('x')))).resolves.toBe('write-failed');
      // No unhandled rejection, no partial write, file untouched.
      expect(JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!).recipes).toHaveLength(1);
    }
  });

  it('intents stay inside the owner partition — B hydrate sees none of A’s pending writes', async () => {
    const storage = memoryStorage();
    const backendA = new FakeRecipesBackend();
    const backendB = new FakeRecipesBackend();
    const a = makeStore(backendA, storage, OWNER_A);
    await a.store.hydrate();
    const saved = (await a.store.save(makeLocalRecipe('orig'))) as SyncedRecipe;

    const api = backendA.asApi({
      update: async () => {
        throw new ApiTimeoutError(5_000);
      },
    });
    const a2 = makeStore(backendA, storage, OWNER_A, { api });
    await a2.store.hydrate();
    await a2.store.save({ ...saved, title: 'uncertain' }).then(
      () => null,
      (e) => e as RemoteRecipeStoreError,
    );
    expect(a2.store.hasPendingWrite(saved.id)).toBe(true);

    const b = makeStore(backendB, storage, OWNER_B);
    const rb = await b.store.hydrate();
    expect(rb.status).toBe('empty');
    expect(b.store.hasPendingWrite(saved.id)).toBe(false);
    // B's partition file — fresh, no bleed of A's intents.
    const bFile = JSON.parse(storage.map.get(remoteCacheKey(OWNER_B.userId))!);
    expect(bFile.pendingIntents ?? []).toHaveLength(0);
  });
  it('stale synced draft after the id left the cache — rejected before an orphan intent persists', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const s1 = makeStore(backend, storage, OWNER_A);
    await s1.store.hydrate();
    const saved = (await s1.store.save(makeLocalRecipe('victim'))) as SyncedRecipe;

    // The record is tombstoned server-side and a fresh hydrate applies
    // it — the id is now GONE from the confirmed cache and the file.
    await backend.remove('', saved.id, saved.rev);
    const s2 = makeStore(backend, storage, OWNER_A);
    const r2 = await s2.store.hydrate();
    expect(r2.recipes.find((r) => r.id === saved.id)).toBeUndefined();

    // A stale draft built from the old synced snapshot must be refused
    // BEFORE persistIntent: an intent for a record absent from the file
    // would fail the association check on the next hydrate and corrupt
    // the entire cache.
    const updatesBefore = backend.calls.update;
    await expect(reasonOf(s2.store.save({ ...saved, title: 'stale draft' }))).resolves.toBe('gone');
    expect(backend.calls.update).toBe(updatesBefore); // no dispatch either
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
    expect(
      JSON.parse(storage.map.get(remoteCacheKey(OWNER_A.userId))!).pendingIntents ?? [],
    ).toHaveLength(0);

    // The file stays valid — a fresh store hydrates cleanly.
    const s3 = makeStore(backend, storage, OWNER_A);
    const r3 = await s3.store.hydrate();
    expect(r3.status).toBe('empty');
    await s3.store.save(makeLocalRecipe('fresh')); // writes work
  });
});
