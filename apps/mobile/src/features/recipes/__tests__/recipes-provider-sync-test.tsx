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
import type { RemoteOwner } from '../lib/remote-recipe-store';
import { RecipesProvider, useRecipes, type RecipesAuthSeam } from '../lib/RecipesProvider';
import { FavoritesProvider, useFavorites } from '../lib/FavoritesProvider';
import type { FavoritesRecipesSeam } from '../lib/FavoritesProvider';
import type { RecipesApi } from '../lib/sync-client';
import { FakeRecipesBackend, memoryStorage } from '@/test-utils/fake-recipes-backend';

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
    // Never written to the local id set.
    expect(await AsyncStorage.getItem('@recipme/demo-favorites')).not.toContain(synced.id);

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
