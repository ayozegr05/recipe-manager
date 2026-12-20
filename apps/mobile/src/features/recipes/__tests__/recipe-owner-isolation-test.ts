import type { Recipe } from '@recipe-manager/shared';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import type { LocalRecipe, SyncedRecipe } from '../data/local-recipe';
import {
  createRemoteRecipeStore,
  RemoteRecipeStoreError,
  remoteCacheKey,
  type RemoteOwner,
} from '../lib/remote-recipe-store';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';

/**
 * E4C.3–E4C.5 — owner-binding isolation: queued/late work bound to a
 * dead owner can NEVER dispatch under, mutate, or masquerade as the
 * new owner (3E-P1/P2 patterns generalized to recipes).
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

function gate<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'RESOLVED',
    (e) => (e instanceof RemoteRecipeStoreError ? e.reason : `other:${(e as Error).name}`),
  );

beforeEach(() => {
  n = 0;
});

describe('E4C.3 — a mutation queued under A never dispatches under B', () => {
  it('dispatch-position owner check fences a queued save', async () => {
    const storage = memoryStorage();
    const backendA = new FakeRecipesBackend();
    const backendB = new FakeRecipesBackend();
    const inFlight = gate<{ recipe: Recipe; replayed: boolean }>();
    let dispatched = 0;
    const seamA = ownerSeam(OWNER_A);
    const storeA = createRemoteRecipeStore({
      api: backendA.asApi({
        create: () => {
          dispatched += 1;
          return inFlight.promise;
        },
      }),
      authedRequest: (run) => seamA.authedRequest(run),
      isOwner: seamA.isOwner,
      owner: OWNER_A,
      storage,
    });
    await storeA.hydrate();

    const s1 = storeA.save(makeLocalRecipe('dispatched'));
    const s2 = storeA.save(makeLocalRecipe('queued behind'));
    await new Promise((r) => setImmediate(r)); // let the queue reach dispatch
    expect(dispatched).toBe(1); // only the first op dispatched

    seamA.flip(); // A logs out
    const seamB = ownerSeam(OWNER_B);
    const storeB = createRemoteRecipeStore({
      api: backendB.asApi(),
      authedRequest: (run) => seamB.authedRequest(run),
      isOwner: seamB.isOwner,
      owner: OWNER_B,
      storage,
    });
    await storeB.hydrate();

    // A's in-flight response settles LATE — under B's world.
    const doc = backendA.serverCreate({
      clientId: 'local-x',
      contentHash: 'h',
      title: 'dispatched',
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
    inFlight.resolve({ recipe: doc, replayed: false });

    await expect(reasonOf(s1)).resolves.toBe('stale-owner');
    await expect(reasonOf(s2)).resolves.toBe('stale-owner');
    // The queued op NEVER reached the backend.
    expect(dispatched).toBe(1);
    expect(backendB.calls.create).toBe(0);
  });
});

describe('E4C.4 — A’s late settle mutates nothing after B owns', () => {
  it('post-settle owner check drops the result; B’s state is untouched', async () => {
    const storage = memoryStorage();
    const backendA = new FakeRecipesBackend();
    const backendB = new FakeRecipesBackend();
    const inFlight = gate<{ recipe: Recipe; replayed: boolean }>();
    const seamA = ownerSeam(OWNER_A);
    const storeA = createRemoteRecipeStore({
      api: backendA.asApi({ create: () => inFlight.promise }),
      authedRequest: (run) => seamA.authedRequest(run),
      isOwner: seamA.isOwner,
      owner: OWNER_A,
      storage,
    });
    await storeA.hydrate();
    const fileAfterHydrate = storage.map.get(remoteCacheKey(OWNER_A.userId));

    const s1 = storeA.save(makeLocalRecipe('late'));
    seamA.flip();

    const seamB = ownerSeam(OWNER_B);
    const storeB = createRemoteRecipeStore({
      api: backendB.asApi(),
      authedRequest: (run) => seamB.authedRequest(run),
      isOwner: seamB.isOwner,
      owner: OWNER_B,
      storage,
    });
    const resB = await storeB.hydrate();
    expect(resB.status).toBe('empty');

    const doc = backendA.serverCreate({
      clientId: 'local-late',
      contentHash: 'h',
      title: 'late',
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
    inFlight.resolve({ recipe: doc, replayed: false });

    await expect(reasonOf(s1)).resolves.toBe('stale-owner');
    // Zero mutation: A's cache file is exactly what hydrate left.
    expect(storage.map.get(remoteCacheKey(OWNER_A.userId))).toBe(fileAfterHydrate);
    // B's view contains only B's (empty) collection.
    const resB2 = await storeB.hydrate();
    expect(resB2.recipes).toHaveLength(0);
    expect(backendB.calls.create).toBe(0);
  });
});

describe('E4C.5 — pull fencing', () => {
  it('stale/duplicate feed items never regress a newer confirmed record; echo always applies', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const seam = ownerSeam(OWNER_A);
    const store = createRemoteRecipeStore({
      api: backend.asApi(),
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: seam.isOwner,
      owner: OWNER_A,
      storage,
    });
    await store.hydrate();

    const saved = (await store.save(makeLocalRecipe('rev1'))) as SyncedRecipe;
    const echo = (await store.save({ ...saved, title: 'echoed' })) as SyncedRecipe;
    expect(echo.rev).toBe(saved.rev + 1); // the echo always applies
    expect(echo.title).toBe('echoed');

    // A stale pull delivers an OLD rev (and a duplicate of current):
    // neither may regress the confirmed state.
    const stale: Recipe = {
      ...(backend.docs.get(saved.id) as Recipe),
      rev: saved.rev,
      title: 'STALE',
    };
    const api = backend.asApi({
      changes: async (b, s, o) => {
        const page = await backend.changes(b, s, o);
        page.items.push(stale, backend.docs.get(saved.id) as Recipe);
        return page;
      },
    });
    const seam2 = ownerSeam(OWNER_A);
    const store2 = createRemoteRecipeStore({
      api,
      authedRequest: (run) => seam2.authedRequest(run),
      isOwner: seam2.isOwner,
      owner: OWNER_A,
      storage,
    });
    const res = await store2.hydrate();
    const cur = res.recipes.find((r) => r.id === saved.id)! as SyncedRecipe;
    expect(cur.rev).toBe(echo.rev);
    expect(cur.title).toBe('echoed');
  });
});
