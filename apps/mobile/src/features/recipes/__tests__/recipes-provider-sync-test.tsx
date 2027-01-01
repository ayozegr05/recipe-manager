// Deterministic uuids + real SHA-256 content hashes — the migration
// journal/runtime ids and the create-intent content validation require
// them (same per-suite convention as migration-engine-test).
let mockUuid = 0;
jest.mock('expo-crypto', () => {
  const actual = jest.requireActual('expo-crypto');
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories cannot use imports
  const { createHash, randomFillSync } = require('crypto');
  const fill = (n: number) => {
    const b = new Uint8Array(n);
    randomFillSync(b);
    return b;
  };
  return {
    ...actual,
    randomUUID: () => `uuid-${++mockUuid}`,
    getRandomBytes: (n: number) => fill(n),
    getRandomBytesAsync: async (n: number) => fill(n),
    digestStringAsync: async (_algorithm: string, data: string) =>
      createHash('sha256').update(data).digest('hex'),
  };
});

// P1.2 instrumentation — transparent claimPartition counting. Delegates
// to the real module unchanged; every other test in this file exercises
// identical behavior. The probe is read/reset per test.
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

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert } from 'react-native';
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
import {
  RemoteRecipeStoreError,
  remoteCacheKey,
  type RemoteOwner,
} from '../lib/remote-recipe-store';
import { RecipesProvider, useRecipes, type RecipesAuthSeam } from '../lib/RecipesProvider';
import { FavoritesProvider, useFavorites } from '../lib/FavoritesProvider';
import type { FavoritesRecipesSeam } from '../lib/FavoritesProvider';
import type { RecipesApi } from '../lib/sync-client';
import { FakeRecipesBackend, memoryStorage } from '@/test-utils/fake-recipes-backend';
import { createMigrationEngine, type MigrationPhotoDeps } from '@/features/sync/migration-engine';
import { MigrationPromptCard } from '@/features/sync/components/MigrationPromptCard';
import { MigrationProgressCard } from '@/features/sync/components/MigrationProgressCard';
import { PendingCreatesBanner } from '@/features/sync/components/PendingCreatesBanner';
import { MigrationSettingsCard } from '@/features/sync/components/MigrationSettingsCard';
import { ApiTimeoutError } from '@/lib/api-client';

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

// ─── Phase 4D.7 — migration UI wiring (E4D.48, E4D.49) ────────────────
//
// The REAL engine drives every scenario through its own seams: the
// provider wires journal + guest store + favorites over the same
// memory storage, the remote store syncs against the fake backend,
// photo transfer is disabled (recipes carry no photos — the transfer
// itself is covered exhaustively by photo-transfer-test). The UI
// components under test are the production ones.

function seedGuestPartition(storage: ReturnType<typeof memoryStorage>, recipes: LocalRecipe[]) {
  storage.map.set(LOCAL_RECIPES_STORAGE_KEY, JSON.stringify({ version: 1, recipes }));
}

function MigrationSurfaces() {
  const { migration } = useRecipes();
  return (
    <>
      <MigrationPromptCard migration={migration} />
      <MigrationProgressCard migration={migration} />
      <MigrationSettingsCard migration={migration} />
      <PendingCreatesBanner migration={migration} />
    </>
  );
}

type MigrationEngineDeps = Parameters<typeof createMigrationEngine>[0];

interface CapturedMigration {
  deps: MigrationEngineDeps | null;
  engine?: ReturnType<typeof createMigrationEngine>;
}

function MigrationTree({
  auth,
  api,
  storage,
  captured,
  photoDeps = null,
}: PropsWithChildren<{
  auth: RecipesAuthSeam | null;
  api: RecipesApi;
  storage: ReturnType<typeof memoryStorage>;
  captured: CapturedMigration;
  photoDeps?: MigrationPhotoDeps | null;
}>) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <RecipesProvider
          auth={auth}
          api={api}
          storage={storage}
          migrationPhotoDeps={photoDeps}
          migrationPollIntervalMs={40}
          migrationEngineFactory={(deps) => {
            captured.deps = deps;
            const engine = createMigrationEngine(deps);
            captured.engine = engine;
            return engine;
          }}
        >
          <CaptureRecipes />
          <MigrationSurfaces />
        </RecipesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

/** Create-gated api wrapper — the same pattern as the engine harness. */
function gatedMigrationApi(backend: FakeRecipesBackend) {
  const gate = {
    holdCreates: false,
    createWaiters: [] as Array<() => void>,
    createCalls: [] as Array<{ clientId?: string; title?: string }>,
    failCreateTimes: 0,
  };
  const base = backend.asApi();
  const api: RecipesApi = {
    ...base,
    create: (bearer, body, o) => {
      return (async () => {
        gate.createCalls.push({
          clientId: (body as { clientId?: string }).clientId,
          title: (body as { title?: string }).title,
        });
        if (gate.holdCreates) {
          await new Promise<void>((resolve) => gate.createWaiters.push(resolve));
        }
        if (gate.failCreateTimes > 0) {
          gate.failCreateTimes -= 1;
          throw new ApiTimeoutError(5000);
        }
        return base.create(bearer, body, o);
      })();
    },
  };
  return { api, gate };
}

describe('E4D.49 — consent prompt gating', () => {
  it('authed + pending consent + guest records → prompt visible', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-1', 'Guest one')]);
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    expect(recipesCtx.migration.promptVisible).toBe(true);
    expect(recipesCtx.migration.migratableCount).toBe(1);
    expect(screen.getByTestId('migration-prompt')).toBeTruthy();
    expect(screen.getByTestId('migration-sync-now')).toBeTruthy();
    expect(screen.getByTestId('migration-decide-later')).toBeTruthy();
    expect(screen.getByTestId('migration-never-ask')).toBeTruthy();
  });

  it('never-ask consent → no prompt even with guest records', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-1', 'Guest one')]);
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    // The user chooses never — durable suppression (journal-level).
    await act(async () => {
      await recipesCtx.migration.neverAskAgain();
    });
    await waitFor(() => expect(recipesCtx.migration.consent).toBe('never'));
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
  });

  it('authed WITHOUT local recipes → no prompt', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    expect(recipesCtx.migration.migratableCount).toBe(0);
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
  });

  it('decide-later suppresses within the same sign-in; a rotated gen re-prompts', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-1', 'Guest one')]);
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    const r = await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));

    await act(async () => {
      await recipesCtx.migration.decideLater();
    });
    await waitFor(() => expect(recipesCtx.migration.consent).toBe('later'));
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();

    // Same sign-in (same gen/sid) re-render — still suppressed.
    await r.rerender(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    expect(recipesCtx.migration.promptVisible).toBe(false);

    // A NEW sign-in rotates gen — the re-prompt boundary of §3.
    const OWNER_A2 = { gen: 2, sid: 'sidA2', userId: OWNER_A.userId };
    await r.rerender(
      <MigrationTree
        auth={authSeam(OWNER_A2)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));
    expect(screen.getByTestId('migration-prompt')).toBeTruthy();
  });
});

describe('P2 — reactive guest-recipe count (no app restart)', () => {
  it('hydrated empty → a local save surfaces prompt+start; migrating it returns the count to zero', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, []); // hydrated with ZERO guest recipes
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    // Zero migratable — no prompt, no start anywhere.
    expect(recipesCtx.migration.migratableCount).toBe(0);
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();

    // A local recipe is saved through the REAL store flow — the exact
    // guest-store instance the migration engine owns (the production
    // writer of the guest partition).
    expect(captured.deps).not.toBeNull();
    await captured.deps!.localStore.save(makeLocalRecipe('local-late-1', 'Late recipe'));

    // Reactively — no app restart, no migration act — the count updates
    // and the prompt surfaces.
    await waitFor(() => expect(recipesCtx.migration.migratableCount).toBe(1));
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));
    expect(screen.getByTestId('migration-prompt')).toBeTruthy();

    // Migrate it — startMigration reads the batch fresh under the lock.
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    await waitFor(() => expect(recipesCtx.migration.progress?.done).toBe(1));

    // The release notifies through the same lane — the count returns to
    // zero reactively and the prompt disappears.
    await waitFor(() => expect(recipesCtx.migration.migratableCount).toBe(0));
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
  });

  it('an unreadable partition never rewrites the count to zero — fail closed', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-g1', 'Guest')]);
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await waitFor(() => expect(recipesCtx.migration.migratableCount).toBe(1));
    // Corrupt the partition mid-session, then fire a REAL re-count
    // trigger: every migration act re-counts in its finally path — the
    // re-count now reads unknown (corrupt) content.
    storage.map.set(LOCAL_RECIPES_STORAGE_KEY, '{corrupt json');
    await act(async () => {
      await recipesCtx.migration.decideLater();
    });
    // The count must NOT collapse to zero — unknown is not empty. (The
    // pre-fix behavior rewrote it to 0 on any non-ready read.)
    expect(recipesCtx.migration.migratableCount).toBe(1);
  });
});

describe('P2 — resume gating: aborted never offers resume (4D.7r2)', () => {
  it('an aborted run with remaining work shows NO resume in collection or settings', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [
      makeLocalRecipe('local-a1', 'One'),
      makeLocalRecipe('local-a2', 'Two'),
    ]);
    const backend = new FakeRecipesBackend();
    const { api, gate } = gatedMigrationApi(backend);
    gate.holdCreates = true;
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured} />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    // Start with the create held in flight — remaining work guaranteed.
    void recipesCtx.migration.startMigration();
    await waitFor(() => expect(gate.createCalls.length).toBe(1));
    await act(async () => {
      await recipesCtx.migration.abortMigration();
    });
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('aborted'));
    // Neither surface offers resume — the journal vetoes it (terminal).
    expect(screen.queryByTestId('migration-resume')).toBeNull();
    expect(screen.queryByTestId('migration-settings-resume')).toBeNull();
  });

  it('an interrupted run with remaining work DOES offer resume in both surfaces', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-i1', 'Interrupted one')]);
    const backend = new FakeRecipesBackend();
    const { api, gate } = gatedMigrationApi(backend);
    gate.holdCreates = true;
    const captured: CapturedMigration = { deps: null };
    const first = await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured} />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    void recipesCtx.migration.startMigration();
    await waitFor(() => expect(gate.createCalls.length).toBe(1));
    // Simulated process death — the create NEVER settles (a real crash
    // kills in-flight promises); the remount is a fresh runtime.
    await act(async () => {
      first.unmount();
    });
    const captured2: CapturedMigration = { deps: null };
    await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured2} />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('interrupted'));
    expect(screen.getByTestId('migration-resume')).toBeTruthy();
    expect(screen.getByTestId('migration-settings-resume')).toBeTruthy();
  });
});

describe('P1 — blocked new batch surface (4D.7r2)', () => {
  it('uncertain create + abort → start blocked with visible reason; discard via banner unblocks', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-u1', 'Uncertain one')]);
    const backend = new FakeRecipesBackend();
    const { api, gate } = gatedMigrationApi(backend);
    gate.failCreateTimes = 1;
    const captured: CapturedMigration = { deps: null };
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured} />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    // The create outcome is uncertain — the entry holds.
    await waitFor(() =>
      expect(recipesCtx.migration.entries.some((e) => e.status === 'uncertain')).toBe(true),
    );
    await act(async () => {
      await recipesCtx.migration.abortMigration();
    });
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('aborted'));
    // The migration-bound intent surfaces held — and the new batch is
    // blocked with a durable, visible reason in settings.
    await waitFor(() => expect(recipesCtx.migration.unresolvedMigrationCreates.length).toBe(1));
    expect(screen.queryByTestId('migration-settings-start')).toBeNull();
    expect(screen.getByTestId('migration-settings-blocked')).toBeTruthy();
    // And the engine vetoes it too — never an unexplained stuck entry.
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    expect(recipesCtx.migration.actError).toBeTruthy();
    expect(recipesCtx.migration.decision).toBe('aborted'); // no new run
    // The safe resolution path: re-hydration unblocks the write lane
    // (4C doctrine), then the explicit discard from the banner.
    await act(async () => {
      await captured.deps!.remoteStore.hydrate();
    });
    const clientId = recipesCtx.migration.unresolvedMigrationCreates[0]!.clientId;
    await act(async () => {
      fireEvent.press(screen.getByTestId(`pending-create-discard-${clientId}`));
    });
    // Confirm the destructive act in the Alert — never default.
    const alertCalls = jest.spyOn(Alert, 'alert').mock.calls;
    const confirm = alertCalls[alertCalls.length - 1]![2]!.find(
      (b: { style?: string }) => b.style === 'destructive',
    )!;
    await act(async () => {
      confirm.onPress!();
    });
    await waitFor(() => expect(recipesCtx.migration.unresolvedMigrationCreates.length).toBe(0));
    // Unblocked: the start act is available again and the blocked
    // explanation is gone.
    await waitFor(() => expect(screen.getByTestId('migration-settings-start')).toBeTruthy());
    expect(screen.queryByTestId('migration-settings-blocked')).toBeNull();
    (Alert.alert as jest.Mock).mockRestore();
  });
});

describe('E4D.48 — truthful migration progress across pause/resume', () => {
  it('start → drives to completion with truthful done/total; prompt gone afterwards', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [
      makeLocalRecipe('local-1', 'Guest one'),
      makeLocalRecipe('local-2', 'Guest two'),
    ]);
    const backend = new FakeRecipesBackend();
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={backend.asApi()}
        storage={storage}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));

    // The consent act — the ONLY way a run starts.
    await act(async () => {
      fireEvent.press(screen.getByTestId('migration-sync-now'));
    });
    await waitFor(() => expect(recipesCtx.migration.progress?.runId).not.toBeNull());
    expect(recipesCtx.migration.progress?.total).toBe(2);

    // The drive completes both entries — truthful terminal accounting.
    await waitFor(() => expect(recipesCtx.migration.progress?.done).toBe(2), { timeout: 5000 });
    // Factual completion per the REAL journal contracts: every entry
    // reached a terminal state and nothing is in flight. (Documented
    // 4D.7 residual — the engine never writes `run.doneAt`, so the
    // 'done' DECISION is unreachable; completion here is exactly what
    // the entries evidence, never a claim about run closure.)
    await waitFor(() => expect(recipesCtx.migration.progress?.current).toBeNull());
    // Both recipes landed server-side; the local copies were released.
    const docs = [...backend.docs.values()].filter((d) => d.deletedAt == null);
    expect(docs).toHaveLength(2);
    expect(recipesCtx.migration.progress?.held).toEqual([]);
    // A cleanly finished run leaves nothing on screen — no prompt, and
    // the progress surface itself retracts (zero attention entries).
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
    await waitFor(() => expect(screen.queryByTestId('migration-progress')).toBeNull());
  });

  it('restart mid-run → interrupted + explicit resume completes — zero dispatch before the act', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [makeLocalRecipe('local-1', 'Guest one')]);
    const backend = new FakeRecipesBackend();
    const { api, gate } = gatedMigrationApi(backend);
    const captured: CapturedMigration = { deps: null };
    const r = await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured} />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));

    // Hold the create transport — the snapshot persists, nothing lands.
    // IMPORTANT: startMigration awaits the drive pass internally, so it
    // is fired WITHOUT await (the engine-test pattern) — awaiting it
    // while the create is held would deadlock the test.
    gate.holdCreates = true;
    await act(async () => {
      void recipesCtx.migration.startMigration();
    });
    await waitFor(() => expect(gate.createWaiters.length).toBe(1), { timeout: 4000 });

    // Process death: the tree unmounts wholesale — in-memory authz dies.
    // Jest cannot kill the first engine's in-flight promise, so the
    // held create is NEVER released: the suspended continuation is
    // exactly what process death means (zero further writes from the
    // dead runtime). The server never receives the bytes.
    // The unmount is wrapped in act (repo pattern): effects cleanup
    // must settle before the remount or the second tree is corrupted.
    await act(async () => {
      r.unmount();
    });

    // Restart over the SAME storage — the journal durable state carries.
    // Fresh creates are no longer held: the resumed drive replays.
    gate.holdCreates = false;
    const captured2: CapturedMigration = { deps: null };
    await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured2} />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('interrupted'));
    // Resume-required surface — visible, explicit.
    expect(screen.getByTestId('migration-progress')).toBeTruthy();
    expect(screen.getByTestId('migration-resume')).toBeTruthy();
    expect(recipesCtx.migration.progress?.done).toBe(0);

    // The explicit resume act mints fresh authorization — then it lands.
    await act(async () => {
      fireEvent.press(screen.getByTestId('migration-resume'));
    });
    await waitFor(() => expect(recipesCtx.migration.progress?.done).toBe(1), { timeout: 5000 });
    await waitFor(() => expect(recipesCtx.migration.progress?.current).toBeNull());
    expect([...backend.docs.values()].filter((d) => d.deletedAt == null)).toHaveLength(1);
  }, 20000);

  it('conflicted + deferred + review entries surface with honest labels', async () => {
    const storage = memoryStorage();
    seedGuestPartition(storage, [
      makeLocalRecipe('local-1', 'Will conflict'),
      makeLocalRecipe('local-2', 'Will defer'),
      makeLocalRecipe('local-3', 'Will review'),
    ]);
    const backend = new FakeRecipesBackend();
    // conflicted — the server already holds a DIFFERENT recipe under
    // the clientId the migration will use (localId IS the clientId).
    backend.serverCreate({
      clientId: 'local-1',
      contentHash: 'foreign',
      title: 'Foreign version',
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
    // deferred — the clientId is tombstoned server-side (410).
    const tombstoned = backend.serverCreate({
      clientId: 'local-2',
      contentHash: 'gone',
      title: 'Gone',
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
    tombstoned.deletedAt = '2026-01-02T00:00:00.000Z';

    const { api, gate } = gatedMigrationApi(backend);
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={storage} captured={captured} />,
    );
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));

    // The drive is strictly sequential and `startMigration` awaits the
    // drive pass internally — it is fired WITHOUT await (engine-test
    // pattern) and each held create is released one entry at a time:
    // local-1 → 409 conflicted, local-2 → 410 deferred, then local-3's
    // create is held while the edit lands post-freeze (review).
    gate.holdCreates = true;
    await act(async () => {
      void recipesCtx.migration.startMigration();
    });
    const releaseNextCreate = async () => {
      gate.createWaiters.splice(0, 1).forEach((release) => release());
      await act(async () => {
        await new Promise((r) => setTimeout(r, 20));
      });
    };
    // Entry 0 — create held, released → foreign conflict.
    await waitFor(() => expect(gate.createCalls.length).toBe(1), { timeout: 4000 });
    expect(gate.createCalls[0]?.clientId).toBe('local-1');
    await releaseNextCreate();
    // Entry 1 — create held, released → tombstoned, deferred.
    await waitFor(() => expect(gate.createCalls.length).toBe(2), { timeout: 4000 });
    expect(gate.createCalls[1]?.clientId).toBe('local-2');
    await releaseNextCreate();
    // Entry 2 — create held; the edit lands AFTER the freeze, so the
    // bytes already dispatched stay verbatim and compare-and-delete
    // keeps the newer local copy: review + migrationReview.
    await waitFor(() => expect(gate.createCalls.length).toBe(3), { timeout: 4000 });
    expect(gate.createCalls[2]?.clientId).toBe('local-3');
    const localStore = captured.deps!.localStore;
    const hydration = await localStore.hydrate();
    const original = hydration.recipes.find((x) => x.id === 'local-3')! as LocalRecipe;
    await act(async () => {
      await localStore.save({
        ...original,
        title: 'Edited during migration',
        localRev: original.localRev ?? 0,
      });
    });
    gate.holdCreates = false;
    await act(async () => {
      gate.createWaiters.splice(0).forEach((release) => release());
    });

    await waitFor(
      () => {
        const p = recipesCtx.migration.progress;
        expect(p?.conflicted.length).toBe(1);
        expect(p?.deferred.length).toBe(1);
        expect(p?.review.length).toBe(1);
      },
      { timeout: 8000 },
    );

    // Honest labels reach the screen — nothing collapses into
    // "saved/failed": each state is exactly what the journal says.
    await waitFor(() => {
      expect(screen.getByTestId('migration-entry-0')).toBeTruthy();
      expect(screen.getByTestId('migration-entry-1')).toBeTruthy();
      expect(screen.getByTestId('migration-entry-2')).toBeTruthy();
    });
    // The review copy stayed local with the newer edit intact.
    const guestNow = await captured.deps!.localStore.hydrate();
    const kept = guestNow.recipes.find((x) => x.id === 'local-3') as LocalRecipe | undefined;
    expect(kept?.title).toBe('Edited during migration');
    expect(kept?.migrationReview).toBe(true);
  });
});

describe('P1 — hydration interleaving: no batch before verifiable intents (4D.7r3)', () => {
  it('delayed remote hydration gates UI+engine; release surfaces the blocker; discard allows a clean new run', async () => {
    // ── Step 1: persist an unresolved migration-bound create intent of
    // an aborted run — a real uncertain create, then the abort act.
    const inner = memoryStorage();
    seedGuestPartition(inner, [makeLocalRecipe('local-h1', 'Held across restart')]);
    const backend = new FakeRecipesBackend();
    const { api, gate } = gatedMigrationApi(backend);
    gate.failCreateTimes = 1;
    const captured: CapturedMigration = { deps: null };
    const first = await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={inner} captured={captured} />,
    );
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    await waitFor(() =>
      expect(recipesCtx.migration.entries.some((e) => e.status === 'uncertain')).toBe(true),
    );
    await act(async () => {
      await recipesCtx.migration.abortMigration();
    });
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('aborted'));
    const abortedRunId = captured.deps!.journal.snapshot().doc!.run!.id;
    await act(async () => {
      first.unmount();
    });

    // ── Step 2: remount with the remote-store cache read DELAYED while
    // journal + guest store hydrate normally (different storage keys).
    let releaseCacheRead!: () => void;
    const cacheGate = new Promise<void>((resolve) => {
      releaseCacheRead = resolve;
    });
    const delayedStorage = {
      ...inner,
      getItem: async (key: string) => {
        if (key === remoteCacheKey(OWNER_A.userId)) await cacheGate;
        return inner.getItem(key);
      },
    };
    const captured2: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={api}
        storage={delayedStorage}
        captured={captured2}
      />,
    );

    // Journal + guest hydrate: the persisted decision surfaces while the
    // create-intent ledger is still unverifiable.
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('aborted'));

    // ── Step 3a: the UI surface stays in honest loading — never a
    // start act, never a blocked/empty verdict based on half state.
    expect(recipesCtx.migration.status).toBe('loading');
    expect(screen.queryByTestId('migration-settings-start')).toBeNull();
    expect(screen.queryByTestId('migration-settings-blocked')).toBeNull();
    expect(screen.getByTestId('migration-settings')).toBeTruthy();

    // ── Step 3b: the ENGINE vetoes a direct start — fail closed, zero
    // startRun, zero journal writes while the ledger is unverifiable.
    const seqBefore = captured2.deps!.journal.snapshot().doc!.writeSeq;
    let engineError: { reason?: string } | null = null;
    await act(async () => {
      await captured2.engine!.startMigration().catch((e: unknown) => {
        engineError = e as { reason?: string };
      });
    });
    expect(engineError).toMatchObject({ reason: 'intents-unverified' });
    // The surface act is equally closed.
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    expect(recipesCtx.migration.actError).toBeTruthy();
    // Zero journal writes, zero new run — the aborted run is untouched.
    const snapVetoed = captured2.deps!.journal.snapshot();
    expect(snapVetoed.doc!.writeSeq).toBe(seqBefore);
    expect(snapVetoed.doc!.run!.id).toBe(abortedRunId);
    expect(snapVetoed.decision).toBe('aborted');
    // And zero create traffic was ever attempted for a new batch.
    expect(gate.createCalls).toHaveLength(1); // only the session-1 create

    // ── Step 4: release hydration — the persisted intent must surface
    // as the blocker and the start stays blocked.
    await act(async () => {
      releaseCacheRead();
    });
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await waitFor(() => expect(recipesCtx.migration.unresolvedMigrationCreates.length).toBe(1));
    expect(screen.queryByTestId('migration-settings-start')).toBeNull();
    expect(screen.getByTestId('migration-settings-blocked')).toBeTruthy();
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    expect(recipesCtx.migration.decision).toBe('aborted'); // still no new run

    // ── Step 5: explicit confirmed discard → a new batch starts with a
    // NEW runId and completes.
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const clientId = recipesCtx.migration.unresolvedMigrationCreates[0]!.clientId;
    await act(async () => {
      fireEvent.press(screen.getByTestId(`pending-create-discard-${clientId}`));
    });
    const alertCalls = jest.spyOn(Alert, 'alert').mock.calls;
    const confirm = alertCalls[alertCalls.length - 1]![2]!.find(
      (b: { style?: string }) => b.style === 'destructive',
    )!;
    await act(async () => {
      confirm.onPress!();
    });
    await waitFor(() => expect(recipesCtx.migration.unresolvedMigrationCreates.length).toBe(0));
    await waitFor(() => expect(screen.getByTestId('migration-settings-start')).toBeTruthy());
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('done'));
    const newRunId = captured2.deps!.journal.snapshot().doc!.run!.id;
    expect(newRunId).not.toBe(abortedRunId);
    // The batch completed truthfully — the recipe is server-side now.
    expect(recipesCtx.migration.progress?.done).toBe(1);
    (Alert.alert as jest.Mock).mockRestore();
  });
});

describe('P1 — prompt gating on verifiable intent ledger (4D.7r4)', () => {
  const delayedCacheStorage = (
    inner: ReturnType<typeof memoryStorage>,
    gate: Promise<void>,
  ): ReturnType<typeof memoryStorage> => ({
    ...inner,
    getItem: async (key: string) => {
      if (key === remoteCacheKey(OWNER_A.userId)) await gate;
      return inner.getItem(key);
    },
  });

  it('pending consent + guest recipes + cache read HELD → loading, no prompt, zero journal writes', async () => {
    const inner = memoryStorage();
    seedGuestPartition(inner, [makeLocalRecipe('local-g1', 'Guest held')]);
    const backend = new FakeRecipesBackend();
    const { api } = gatedMigrationApi(backend);
    let releaseCacheRead!: () => void;
    const cacheGate = new Promise<void>((resolve) => {
      releaseCacheRead = resolve;
    });
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={api}
        storage={delayedCacheStorage(inner, cacheGate)}
        captured={captured}
      />,
    );
    // Journal + guest hydrate: the count surfaces — but the ledger is
    // not verifiable yet, so the surface stays loading and the prompt
    // (a start surface itself) never appears.
    await waitFor(() => expect(recipesCtx.migration.migratableCount).toBe(1));
    expect(recipesCtx.migration.status).toBe('loading');
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
    expect(screen.queryByTestId('migration-sync-now')).toBeNull();
    // Even the programmatic surface act vetoes — zero startRun, zero
    // journal writes caused by the act (the initial consent-pending
    // doc is hydration state; its writeSeq must not move at all).
    const beforeAct1 = JSON.stringify(captured.deps!.journal.snapshot().doc);
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    expect(recipesCtx.migration.actError).toBeTruthy();
    expect(JSON.stringify(captured.deps!.journal.snapshot().doc)).toBe(beforeAct1);
    expect(captured.deps!.journal.snapshot().doc!.run).toBeNull();
    releaseCacheRead(); // release so unmount leaves nothing hanging
  });

  it('pending consent + guest recipes + CORRUPT cache → error, prompt/start hidden, zero writes', async () => {
    const inner = memoryStorage();
    seedGuestPartition(inner, [makeLocalRecipe('local-g2', 'Guest corrupt')]);
    inner.map.set(remoteCacheKey(OWNER_A.userId), '{not json');
    const backend = new FakeRecipesBackend();
    const { api } = gatedMigrationApi(backend);
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree auth={authSeam(OWNER_A)} api={api} storage={inner} captured={captured} />,
    );
    // The first cache read is corrupt — the ledger state is unknown,
    // never a guessed empty: the surface fails closed to error.
    await waitFor(() => expect(recipesCtx.migration.status).toBe('error'));
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
    expect(screen.queryByTestId('migration-sync-now')).toBeNull();
    expect(screen.queryByTestId('migration-settings-start')).toBeNull();
    const beforeAct2 = JSON.stringify(captured.deps!.journal.snapshot().doc);
    await act(async () => {
      await recipesCtx.migration.startMigration();
    });
    expect(recipesCtx.migration.actError).toBeTruthy();
    expect(JSON.stringify(captured.deps!.journal.snapshot().doc)).toBe(beforeAct2);
    expect(captured.deps!.journal.snapshot().doc!.run).toBeNull();
  });

  it('after a valid empty-ledger read releases, the prompt appears and the explicit act works', async () => {
    const inner = memoryStorage();
    seedGuestPartition(inner, [makeLocalRecipe('local-g3', 'Guest released')]);
    const backend = new FakeRecipesBackend();
    const { api } = gatedMigrationApi(backend);
    let releaseCacheRead!: () => void;
    const cacheGate = new Promise<void>((resolve) => {
      releaseCacheRead = resolve;
    });
    const captured: CapturedMigration = { deps: null };
    await render(
      <MigrationTree
        auth={authSeam(OWNER_A)}
        api={api}
        storage={delayedCacheStorage(inner, cacheGate)}
        captured={captured}
      />,
    );
    await waitFor(() => expect(recipesCtx.migration.migratableCount).toBe(1));
    expect(recipesCtx.migration.promptVisible).toBe(false);
    expect(screen.queryByTestId('migration-prompt')).toBeNull();
    // Release — the cache simply does not exist yet (valid empty
    // ledger): the gating recomputes and the prompt appears.
    await act(async () => {
      releaseCacheRead();
    });
    await waitFor(() => expect(recipesCtx.migration.status).toBe('ready'));
    await waitFor(() => expect(recipesCtx.migration.promptVisible).toBe(true));
    expect(screen.getByTestId('migration-prompt')).toBeTruthy();
    // The explicit act works: sync-now drives the batch to completion.
    await act(async () => {
      fireEvent.press(screen.getByTestId('migration-sync-now'));
    });
    await waitFor(() => expect(recipesCtx.migration.decision).toBe('done'));
    expect(captured.deps!.journal.snapshot().doc!.run).toBeTruthy();
    expect(recipesCtx.migration.progress?.done).toBe(1);
    expect(recipesCtx.migration.promptVisible).toBe(false);
  });
});

describe('P1.2 — stale refresh after same-user rotation is fully inert', () => {
  it('captured refresh of A + rotation + hydrated B: zero claims, zero storage traffic, B saves', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    backend.serverCreate({
      clientId: 'local-cccccccc-0000-4000-8000-000000000000',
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

    // Session A — real remote store, real partition machinery.
    const a1 = authSeam(OWNER_A);
    const r = await render(<Tree auth={a1} api={backend.asApi()} storage={storage} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));

    // Capture the LIVE session-A refresh callback — it stays referenced
    // past the rotation, exactly like a consumer gesture in flight.
    const staleRefresh = recipesCtx.refresh;
    expect(typeof staleRefresh).toBe('function');

    // Same-user rotation (gen+1): a new binding, a new store instance,
    // a new hydrate — B becomes the live generation.
    const a2 = authSeam({ ...OWNER_A, gen: OWNER_A.gen + 1 });
    await r.rerender(<Tree auth={a2} api={backend.asApi()} storage={storage} />);
    await waitFor(() => expect(recipesCtx.status).toBe('ready'));

    // Boundary: from here the stale gesture must produce NOTHING.
    mockClaimProbe.count = 0;
    storage.setKeys.length = 0;
    storage.getKeys.length = 0;

    await act(async () => {
      await staleRefresh();
    });

    // Zero new partition claims — hydrate's loadCache claims
    // unconditionally on entry, so any store invocation would surface
    // here and steal the partition from B's generation.
    expect(mockClaimProbe.count).toBe(0);
    // Zero storage reads AND zero writes — the callback never entered
    // the dead store at all.
    expect(storage.setKeys).toEqual([]);
    expect(storage.getKeys).toEqual([]);

    // B keeps its save capability end-to-end — proof the partition
    // ownership survived the stale gesture intact. The write updates
    // the synced record B hydrated (the known-valid update path).
    const synced = recipesCtx.localRecipes[0] as SyncedRecipe;
    expect(synced).toBeTruthy();
    const updatesBefore = backend.calls.update;
    let saved: unknown;
    await act(async () => {
      saved = await recipesCtx.saveLocalRecipe({ ...synced, title: 'Post-rotation write' });
    });
    expect(saved).toBeTruthy();
    expect(backend.calls.update).toBe(updatesBefore + 1);
  });
});
