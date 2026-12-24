import { act, render, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { DEMO_RECIPES } from '../data/demo-recipes';
import {
  isSyncedRecipe,
  recipeCoverSource,
  recipePhotoSources,
  type LocalRecipe,
  type SyncedRecipe,
} from '../data/local-recipe';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import {
  LOCAL_RECIPES_STORAGE_KEY,
  type RecipeStore,
  type StoredRecipe,
} from '../lib/local-recipe-store';
import { RemoteRecipeStoreError, type RemoteOwner } from '../lib/remote-recipe-store';
import { RecipesProvider, useRecipes, type RecipesAuthSeam } from '../lib/RecipesProvider';
import { FavoritesProvider, useFavorites } from '../lib/FavoritesProvider';
import type { FavoritesRecipesSeam } from '../lib/FavoritesProvider';
import type { RecipesApi } from '../lib/sync-client';
import { FakeRecipesBackend, memoryStorage } from '@/test-utils/fake-recipes-backend';

const noPendingWrites = {
  hasPendingWrite: () => false,
  retryPendingWrite: () => Promise.reject(new Error('no pending write')),
  discardPendingWrite: () => Promise.resolve(),
  migrationRelease: () => Promise.reject(new Error('not a local store')),
  releaseReceipts: () => [],
  appendMigrationPhotoProof: () => Promise.reject(new Error('not a local store')),
  migrationPhotoProofs: () => [],
};

// In-memory photo dir — recipeCoverSource builds real File URIs and
// deletePhotoFile/cleanupOrphanPhotos mutate `mockFiles` observably.
const mockFiles = new Map<string, string>();
jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    constructor(...parts: unknown[]) {
      const last = parts[parts.length - 1];
      this.uri =
        typeof last === 'string' && parts.length > 1 ? `doc/recipe-photos/${last}` : String(last);
    }
    get exists() {
      return mockFiles.has(this.uri);
    }
    delete() {
      mockFiles.delete(this.uri);
    }
    copy(target: MockFile) {
      mockFiles.set(target.uri, mockFiles.get(this.uri) ?? 'x');
    }
  }
  class MockDirectory {
    constructor(_base: unknown, _name: string) {}
    get exists() {
      return true;
    }
    create() {}
    list() {
      return [...mockFiles.keys()]
        .filter((u) => u.startsWith('doc/recipe-photos/'))
        .map((u) => new MockFile(u));
    }
  }
  return { File: MockFile, Directory: MockDirectory, Paths: { document: 'doc' } };
});

/**
 * E4C.1, E4C.8–E4C.11 — provider-level owner resolution: the
 * collection, favorites and photo sources track the CURRENT owner
 * binding; a dead owner's store is rebuilt, never reused.
 */

const OWNER_A = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };

function authSeam(owner: typeof OWNER_A | null): RecipesAuthSeam | null {
  if (!owner) return null;
  return {
    status: 'authenticated',
    user: { id: owner.userId },
    ownerContext: () => ({ gen: owner.gen, sid: owner.sid, userId: owner.userId, opSeq: 1 }),
    authedRequest: (run) => run('test-bearer'),
  };
}

function makeLocalRecipe(id: string, title: string): LocalRecipe {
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
  return {
    ...body,
    id,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function makeSynced(over: Partial<SyncedRecipe> = {}): SyncedRecipe {
  return {
    id: 'cccccccccccccccccccccccc',
    clientId: 'local-11111111-1111-4111-8111-111111111111',
    rev: 3,
    title: 'Synced',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 4,
    photos: [],
    ingredients: [{ id: 'i', customName: 'X', quantity: 1, unit: 'unit' }] as never,
    steps: [{ id: 's', text: 'Do it.' }],
    favorite: false,
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

let recipesCtx: ReturnType<typeof useRecipes>;
function CaptureRecipes() {
  recipesCtx = useRecipes();
  return null;
}
let favCtx: ReturnType<typeof useFavorites>;
function CaptureFavorites() {
  favCtx = useFavorites();
  return null;
}

function Tree({
  auth,
  api,
  storage,
  storeFactory,
}: PropsWithChildren<{
  auth: RecipesAuthSeam | null;
  api?: RecipesApi;
  storage?: ReturnType<typeof memoryStorage>;
  storeFactory?: (owner: RemoteOwner | null) => RecipeStore;
}>) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <RecipesProvider auth={auth} api={api} storage={storage} storeFactory={storeFactory}>
          <CaptureRecipes />
        </RecipesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

beforeEach(async () => {
  await AsyncStorage.clear();
  mockFiles.clear();
});

describe('E4C.1 — auth transitions swap the owned collection', () => {
  it('guest → authenticated → guest: collections never merge, guest data intact', async () => {
    // Guest has a local recipe; A's backend has one synced doc. The
    // injected `storage` serves BOTH stores (local + remote cache) —
    // keyed apart, so seeding it seeds the guest collection.
    const storage = memoryStorage();
    storage.map.set(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({ version: 1, recipes: [makeLocalRecipe('local-1', 'Guest own')] }),
    );
    const backendA = new FakeRecipesBackend();
    const remoteDoc = backendA.serverCreate({
      clientId: 'local-aaaaaaaa-0000-4000-8000-000000000000',
      contentHash: 'h1',
      title: 'Remote own',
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
    // Phase 1 — guest: local store only.
    const r = await render(<Tree auth={null} api={backendA.asApi()} storage={storage} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));
    expect(recipesCtx.syncState).toBe('guest');
    expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual(['local-1']);
    expect(recipesCtx.recipes).toHaveLength(DEMO_RECIPES.length + 1);

    // Phase 2 — authenticated as A: remote store, local never merged.
    await r.rerender(<Tree auth={authSeam(OWNER_A)} api={backendA.asApi()} storage={storage} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual([remoteDoc.id]));
    expect(recipesCtx.syncState).toBe('synced');
    const synced = recipesCtx.localRecipes[0]!;
    expect(isSyncedRecipe(synced)).toBe(true);
    expect(synced.title).toBe('Remote own');
    // The guest recipe is NOT in the authenticated collection.
    expect(recipesCtx.localRecipes.find((x) => x.id === 'local-1')).toBeUndefined();

    // Phase 3 — back to guest: the local store returns intact.
    await r.rerender(<Tree auth={null} api={backendA.asApi()} storage={storage} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual(['local-1']));
    expect(recipesCtx.syncState).toBe('guest');
    expect(recipesCtx.localRecipes.find((x) => x.id === remoteDoc.id)).toBeUndefined();
  });
});

describe('E4C.8 — favorites split by record kind', () => {
  function mountFavorites(seam: FavoritesRecipesSeam) {
    return render(
      <FavoritesProvider recipes={seam}>
        <CaptureFavorites />
      </FavoritesProvider>,
    );
  }

  it('synced toggle routes through the recipes lane; demo toggle stays a local id', async () => {
    const synced = makeSynced({ favorite: false });
    const save = jest.fn(async (r: SyncedRecipe | LocalRecipe) => r as StoredRecipe);
    const seam: FavoritesRecipesSeam = {
      getRecipe: (id) => (id === synced.id ? synced : DEMO_RECIPES.find((d) => d.id === id)),
      saveLocalRecipe: save,
    };
    await mountFavorites(seam);
    await waitFor(() => expect(favCtx.isReady).toBe(true));

    // Synced — the record carries rev; the lane does a fenced write.
    await act(async () => {
      favCtx.toggleFavorite(synced.id);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect((save.mock.calls[0]![0] as SyncedRecipe).favorite).toBe(true);
    expect((save.mock.calls[0]![0] as SyncedRecipe).id).toBe(synced.id);
    // Never written to the local id set — and with the lock-serialized
    // write-through seam, the key may not exist at all until a demo
    // toggle happens; either way the synced id is absent.
    expect((await AsyncStorage.getItem('@recipme/demo-favorites')) ?? '[]').not.toContain(
      synced.id,
    );

    // Demo — local id set only, no lane write.
    save.mockClear();
    await act(async () => {
      favCtx.toggleFavorite(DEMO_RECIPES[0]!.id);
    });
    expect(save).not.toHaveBeenCalled();
    expect(favCtx.isFavorite(DEMO_RECIPES[0]!.id)).toBe(true);
    expect(await AsyncStorage.getItem('@recipme/demo-favorites')).toContain(DEMO_RECIPES[0]!.id);
  });
});

describe('E4C.9 — photo source resolution by record kind', () => {
  it('synced → remote URL; local → file URI; demo → bundled asset', () => {
    const synced = makeSynced({
      photos: [
        { id: 'p1', url: 'https://cdn.example.com/a.png' },
        { id: 'p2', url: 'https://cdn.example.com/b.png' },
      ],
      coverPhotoId: 'p2',
    });
    expect(recipeCoverSource(synced)).toEqual({ uri: 'https://cdn.example.com/b.png' });
    expect(recipePhotoSources(synced)).toEqual([
      { uri: 'https://cdn.example.com/a.png' },
      { uri: 'https://cdn.example.com/b.png' },
    ]);
    // No photos → undefined cover / empty gallery (no crash).
    expect(recipeCoverSource(makeSynced())).toBeUndefined();
    expect(recipePhotoSources(makeSynced())).toEqual([]);

    const local = {
      ...makeLocalRecipe('local-1', 'L'),
      photos: [{ id: 'lp', fileName: 'f.jpg' }],
      coverPhotoId: 'lp',
    };
    expect(recipeCoverSource(local)).toEqual({ uri: 'doc/recipe-photos/f.jpg' });

    // Demo → bundled asset (whatever the module resolves to).
    expect(recipeCoverSource(DEMO_RECIPES[0]!)).toBe(DEMO_RECIPES[0]!.image);
    expect(recipePhotoSources(DEMO_RECIPES[0]!)).toEqual([DEMO_RECIPES[0]!.image]);
  });
});

describe('E4C.10 — store resolution seam proves per-owner binding', () => {
  it('storeFactory is called once per owner with the exact {gen,sid,userId}', async () => {
    const seen: (RemoteOwner | null)[] = [];
    const factory = (owner: RemoteOwner | null): RecipeStore => {
      seen.push(owner);
      return {
        ...noPendingWrites,
        hydrate: async () => ({ status: 'ready' as const, recipes: [] }),
        save: async (r: StoredRecipe) => r,
        remove: async () => {},
      };
    };
    const r = await render(<Tree auth={null} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));
    expect(seen).toEqual([null]); // guest → null owner binding

    await r.rerender(<Tree auth={authSeam(OWNER_A)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));
    expect(seen).toEqual([null, { gen: 1, sid: 'sidA', userId: OWNER_A.userId }]);
  });
});

describe('E4C.11 — gen rotation rebuilds the store (same user re-login)', () => {
  it('logout → re-login as the same user (gen+1) → a NEW store is built and hydrated', async () => {
    const built: { owner: RemoteOwner | null; hydrations: number }[] = [];
    const factory = (owner: RemoteOwner | null): RecipeStore => {
      const rec = { owner, hydrations: 0 };
      built.push(rec);
      return {
        ...noPendingWrites,
        hydrate: async () => {
          rec.hydrations += 1;
          return { status: 'ready' as const, recipes: [] };
        },
        save: async (r: StoredRecipe) => r,
        remove: async () => {},
      };
    };
    const a1 = authSeam(OWNER_A);
    const r = await render(<Tree auth={a1} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));
    expect(built).toHaveLength(1);
    expect(built[0]!.owner).toEqual(OWNER_A);
    expect(built[0]!.hydrations).toBe(1);

    // Logout — the owner binding collapses to guest.
    await r.rerender(<Tree auth={null} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));
    expect(built).toHaveLength(2);
    expect(built[1]!.owner).toBeNull();

    // Re-login as the SAME user with a rotated generation — a new
    // binding, so a new store instance (the dead one is never reused).
    const a2 = authSeam({ ...OWNER_A, gen: OWNER_A.gen + 1 });
    await r.rerender(<Tree auth={a2} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));
    expect(built).toHaveLength(3);
    expect(built[2]!.owner).toEqual({ ...OWNER_A, gen: OWNER_A.gen + 1 });
    expect(built[2]!.hydrations).toBe(1);
    // The first store was hydrated exactly once — no replay on the dead binding.
    expect(built[0]!.hydrations).toBe(1);
  });
});

describe('P1 — owner switch while a write is in flight', () => {
  const OWNER_B = { gen: 1, sid: 'sidB', userId: 'bbbbbbbbbbbbbbbbbbbbbbbb' };

  function gate<T>() {
    let resolve!: (v: T | PromiseLike<T>) => void;
    let reject!: (e?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function fakeStore(
    recipes: StoredRecipe[],
    ops: Partial<Pick<RecipeStore, 'save' | 'remove'>> = {},
  ): RecipeStore {
    return {
      ...noPendingWrites,
      hydrate: async () => ({
        status: (recipes.length > 0 ? 'ready' : 'empty') as 'ready' | 'empty',
        recipes,
      }),
      save: ops.save ?? (async (r) => r),
      remove: ops.remove ?? (async () => {}),
    };
  }

  it('a save settling after the switch is dropped — B sees no state merge', async () => {
    const recA = makeSynced({ title: 'A record' });
    const saveGate = gate<StoredRecipe>();
    const storeA = fakeStore([recA], { save: () => saveGate.promise });
    const storeB = fakeStore([]);
    const factory = (owner: RemoteOwner | null): RecipeStore =>
      owner?.userId === OWNER_A.userId ? storeA : storeB;

    const r = await render(<Tree auth={authSeam(OWNER_A)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual([recA.id]));

    let settle: Promise<StoredRecipe> | undefined;
    await act(async () => {
      settle = recipesCtx.saveLocalRecipe({ ...recA, title: 'edit under A' });
    });

    // Owner switch mid-flight — B's store hydrates its own collection.
    await r.rerender(<Tree auth={authSeam(OWNER_B)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('empty'));
    expect(recipesCtx.localRecipes).toEqual([]);

    // A's write lands LATE — it must be dropped: no state merge into B.
    saveGate.resolve({ ...recA, title: 'edit under A', rev: 4 });
    await expect(settle!).rejects.toMatchObject({ reason: 'stale-owner' });
    expect(recipesCtx.localRecipes).toEqual([]);
    expect(recipesCtx.recipes).toHaveLength(DEMO_RECIPES.length);
  });

  it('a remove settling after the switch deletes no photo files and touches no state', async () => {
    mockFiles.set('doc/recipe-photos/own.jpg', 'bytes');
    const recA: LocalRecipe = {
      ...makeLocalRecipe('local-a', 'A local'),
      photos: [{ id: 'p', fileName: 'own.jpg' }],
      coverPhotoId: 'p',
    };
    const removeGate = gate<void>();
    const storeA = fakeStore([recA], { remove: () => removeGate.promise });
    const storeB = fakeStore([]);
    const factory = (owner: RemoteOwner | null): RecipeStore =>
      owner?.userId === OWNER_A.userId ? storeA : storeB;

    const r = await render(<Tree auth={authSeam(OWNER_A)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual([recA.id]));

    let settle: Promise<void> | undefined;
    await act(async () => {
      settle = recipesCtx.removeLocalRecipe(recA.id);
    });

    await r.rerender(<Tree auth={authSeam(OWNER_B)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('empty'));

    // The dead owner's remove resolves — the confirmed write lands
    // server-side, but the provider must NOT touch B's state nor reap
    // A's photo file under the new owner.
    removeGate.resolve();
    await expect(settle!).rejects.toMatchObject({ reason: 'stale-owner' });
    expect(recipesCtx.localRecipes).toEqual([]);
    expect(mockFiles.has('doc/recipe-photos/own.jpg')).toBe(true);
  });
});

describe('P1 — render-time owner isolation (before effects run)', () => {
  const OWNER_B = { gen: 1, sid: 'sidB', userId: 'bbbbbbbbbbbbbbbbbbbbbbbb' };

  function fakeStore(recipes: StoredRecipe[]): RecipeStore {
    return {
      ...noPendingWrites,
      hydrate: async () => ({
        status: (recipes.length > 0 ? 'ready' : 'empty') as 'ready' | 'empty',
        recipes,
      }),
      save: async (r) => r,
      remove: async () => {},
    };
  }

  it('no render under another owner ever exposes the previous collection', async () => {
    const recA = makeSynced({ title: 'A record' });
    const recA2 = makeSynced({ id: 'dddddddddddddddddddddddd', title: 'A2 fresh' });
    const history: { tag: string; ids: string[]; status: string }[] = [];
    function Probe({ tag }: { tag: string }) {
      const ctx = useRecipes();
      history.push({ tag, ids: ctx.localRecipes.map((r) => r.id), status: ctx.status });
      return null;
    }
    function ProbeTree({
      auth,
      tag,
      storeFactory,
    }: {
      auth: RecipesAuthSeam | null;
      tag: string;
      storeFactory: (owner: RemoteOwner | null) => RecipeStore;
    }) {
      return (
        <ThemeProvider>
          <I18nProvider>
            <RecipesProvider auth={auth} storeFactory={storeFactory}>
              <Probe tag={tag} />
            </RecipesProvider>
          </I18nProvider>
        </ThemeProvider>
      );
    }
    // A and rotated-A share the userId — the factory proves per-binding
    // rebuilds (gen rotates with UNCHANGED status and userId).
    const storeA = fakeStore([recA]);
    const storeA2 = fakeStore([recA2]);
    const storeB = fakeStore([]);
    const factory = (owner: RemoteOwner | null): RecipeStore => {
      if (owner?.userId === OWNER_A.userId) {
        return owner.gen === OWNER_A.gen ? storeA : storeA2;
      }
      return storeB;
    };

    const r = await render(<ProbeTree auth={authSeam(OWNER_A)} tag="A" storeFactory={factory} />);
    await waitFor(() => expect(history.at(-1)!.status).toBe('ready'));
    expect(history.at(-1)!.ids).toEqual([recA.id]);

    // Switch to B — every B-tagged render must be free of A's data,
    // INCLUDING the render committed before the hydrate effect runs.
    await r.rerender(<ProbeTree auth={authSeam(OWNER_B)} tag="B" storeFactory={factory} />);
    await waitFor(() => expect(history.at(-1)!.status).toBe('empty'));
    const bEntries = history.filter((h) => h.tag === 'B');
    expect(bEntries.length).toBeGreaterThan(0);
    expect(bEntries[0]!.status).toBe('loading');
    expect(bEntries[0]!.ids).toEqual([]);
    expect(bEntries.every((h) => !h.ids.includes(recA.id))).toBe(true);

    // Same-user session rotation (gen+1, same userId, same status) —
    // a NEW binding: the stale in-memory collection is still hidden
    // until the fresh hydrate resolves under the new key.
    await r.rerender(
      <ProbeTree
        auth={authSeam({ ...OWNER_A, gen: OWNER_A.gen + 1 })}
        tag="A2"
        storeFactory={factory}
      />,
    );
    await waitFor(() => expect(history.at(-1)!.status).toBe('ready'));
    const a2Entries = history.filter((h) => h.tag === 'A2');
    expect(a2Entries[0]!.status).toBe('loading');
    expect(a2Entries[0]!.ids).toEqual([]);
    expect(a2Entries.at(-1)!.ids).toEqual([recA2.id]);
    expect(a2Entries.every((h) => !h.ids.includes(recA.id))).toBe(true);
  });
});

describe('P2 — store-applied error state reaches consumers', () => {
  const OWNER_B = { gen: 1, sid: 'sidB', userId: 'bbbbbbbbbbbbbbbbbbbbbbbb' };

  it('a conflicted save publishes the carried collection — rejection preserved for the UI', async () => {
    const recA = makeSynced({ rev: 1 });
    const moved = { ...recA, rev: 2, title: 'server moved', conflicted: true as const };
    const conflict = new RemoteRecipeStoreError(
      'conflict',
      'recipe changed on the server',
      [moved],
      moved,
    );
    const storeA: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready' as const, recipes: [recA] }),
      save: async () => {
        throw conflict;
      },
      remove: async () => {},
    };
    const r = await render(<Tree auth={authSeam(OWNER_A)} storeFactory={() => storeA} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual([recA.id]));

    let rejection: unknown;
    await act(async () => {
      try {
        await recipesCtx.saveLocalRecipe({ ...recA, title: 'my edit' });
      } catch (e) {
        rejection = e;
      }
    });
    // The rejection reaches the UI verbatim…
    expect(rejection).toBe(conflict);
    // …AND the store-applied collection reaches consumers — the
    // conflicted flag is visible, pendingSync counting works.
    expect(recipesCtx.localRecipes).toEqual([moved]);
    expect((recipesCtx.localRecipes[0] as SyncedRecipe).conflicted).toBe(true);
    void r;
  });

  it('an owner switch before error settlement drops the carried collection', async () => {
    const recA = makeSynced({ rev: 1 });
    const moved = { ...recA, rev: 2, title: 'server moved', conflicted: true as const };
    const conflict = new RemoteRecipeStoreError(
      'conflict',
      'recipe changed on the server',
      [moved],
      moved,
    );
    const saveGate = gateFor<StoredRecipe>();
    const storeA: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready' as const, recipes: [recA] }),
      save: () => saveGate.promise,
      remove: async () => {},
    };
    const storeB: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: async (r) => r,
      remove: async () => {},
    };
    const factory = (owner: RemoteOwner | null): RecipeStore =>
      owner?.userId === OWNER_A.userId ? storeA : storeB;
    const r = await render(<Tree auth={authSeam(OWNER_A)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual([recA.id]));

    let settle: Promise<StoredRecipe> | undefined;
    await act(async () => {
      settle = recipesCtx.saveLocalRecipe({ ...recA, title: 'edit' });
    });
    // Owner switches while A's write is still in flight.
    await r.rerender(<Tree auth={authSeam(OWNER_B)} storeFactory={factory} />);
    await waitFor(() => expect(recipesCtx.status).toBe('empty'));

    saveGate.reject(conflict);
    await expect(settle!).rejects.toBe(conflict); // real error for the UI
    // …but the carried collection belongs to the DEAD owner — B's
    // state is untouched.
    expect(recipesCtx.localRecipes).toEqual([]);
  });

  it('pendingSync marks reach consumers through a write-uncertain rejection', async () => {
    const recA = makeSynced({ rev: 1 });
    const pending = { ...recA, pendingSync: true as const };
    const uncertain = new RemoteRecipeStoreError(
      'write-uncertain',
      'outcome unknown',
      [pending],
      pending,
    );
    const storeA: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready' as const, recipes: [recA] }),
      save: async () => {
        throw uncertain;
      },
      remove: async () => {},
    };
    await render(<Tree auth={authSeam(OWNER_A)} storeFactory={() => storeA} />);
    await waitFor(() => expect(recipesCtx.localRecipes.map((x) => x.id)).toEqual([recA.id]));
    expect(recipesCtx.pendingCount).toBe(0);

    await act(async () => {
      await recipesCtx.saveLocalRecipe({ ...recA, title: 'edit' }).catch(() => {});
    });
    expect(recipesCtx.localRecipes).toEqual([pending]);
    expect(recipesCtx.pendingCount).toBe(1);
    expect(recipesCtx.syncState).toBe('offline-pending');
  });
});

function gateFor<T>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
