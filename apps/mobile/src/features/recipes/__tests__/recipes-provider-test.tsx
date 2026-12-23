import { act, render, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { DEMO_RECIPES } from '../data/demo-recipes';
import type { LocalRecipe } from '../data/local-recipe';
import {
  LOCAL_RECIPES_STORAGE_KEY,
  LocalRecipeStoreError,
  type RecipeStore,
} from '../lib/local-recipe-store';
import { RecipesProvider, isLocalRecipe, useRecipes } from '../lib/RecipesProvider';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';

const noPendingWrites = {
  hasPendingWrite: () => false,
  retryPendingWrite: () => Promise.reject(new Error('no pending write')),
  discardPendingWrite: () => Promise.resolve(),
  migrationRelease: () => Promise.reject(new Error('not a local store')),
  releaseReceipts: () => [],
  appendMigrationPhotoProof: () => Promise.reject(new Error('not a local store')),
  migrationPhotoProofs: () => [],
};

// In-memory photo dir — exercises the real cleanupOrphanPhotos flow.
const mockFiles = new Map<string, string>();
jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    name: string;
    constructor(...parts: unknown[]) {
      const last = parts[parts.length - 1];
      this.uri =
        typeof last === 'string' && parts.length > 1 ? `doc/recipe-photos/${last}` : String(last);
      this.name = this.uri.split('/').pop() ?? '';
    }
    get exists() {
      return mockFiles.has(this.uri);
    }
    copy(target: MockFile) {
      mockFiles.set(target.uri, mockFiles.get(this.uri) ?? 'copied');
    }
    delete() {
      mockFiles.delete(this.uri);
    }
  }
  class MockDirectory {
    constructor(_base: unknown, _name: string) {}
    get exists() {
      return true;
    }
    create() {}
    list() {
      return [...mockFiles.keys()].map((uri) => new MockFile(uri));
    }
  }
  return { File: MockFile, Directory: MockDirectory, Paths: { document: 'doc' } };
});

const KEEP_PHOTO = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg';
const ORPHAN_PHOTO = '00000000-1111-4222-8333-444444444444.jpg';

// Context capture via render (no effects — deterministic under RNTL 14).
let ctx: ReturnType<typeof useRecipes>;
function Capture() {
  ctx = useRecipes();
  return null;
}

function makeWrapper(store?: RecipeStore) {
  return function wrapper({ children }: PropsWithChildren) {
    return (
      <ThemeProvider>
        <I18nProvider>
          <RecipesProvider store={store}>{children}</RecipesProvider>
        </I18nProvider>
      </ThemeProvider>
    );
  };
}

function mount(store?: RecipeStore) {
  return render(<Capture />, { wrapper: makeWrapper(store) });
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

beforeEach(async () => {
  await AsyncStorage.clear();
  mockFiles.clear();
});

describe('RecipesProvider', () => {
  it('exposes the demo collection alone on a fresh store', async () => {
    await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    expect(ctx.recipes).toHaveLength(DEMO_RECIPES.length);
    expect(ctx.localRecipes).toHaveLength(0);
  });

  it('merges a saved recipe into the collection immediately', async () => {
    await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    await act(async () => {
      await ctx.saveLocalRecipe(makeLocalRecipe('local-1', 'Mía'));
    });
    expect(ctx.recipes).toHaveLength(DEMO_RECIPES.length + 1);
    expect(ctx.recipes.find((r) => r.id === 'local-1')?.title).toBe('Mía');
  });

  it('marks demo recipes read-only and local ones editable', async () => {
    await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    await act(async () => {
      await ctx.saveLocalRecipe(makeLocalRecipe('local-1', 'Mía'));
    });
    expect(isLocalRecipe(DEMO_RECIPES[0])).toBe(false);
    const mine = ctx.recipes.find((r) => r.id === 'local-1')!;
    expect(isLocalRecipe(mine)).toBe(true);
  });

  it('restores saved recipes after a "restart" (fresh provider)', async () => {
    const first = await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    await act(async () => {
      await ctx.saveLocalRecipe(makeLocalRecipe('local-1', 'Persistida'));
    });
    await act(async () => {
      first.unmount();
    });

    await mount();
    await waitFor(() => expect(ctx.status).toBe('ready'));
    expect(ctx.recipes.find((r) => r.id === 'local-1')?.title).toBe('Persistida');
  });

  it('keeps the collection (demo only) when storage is corrupt and refuses writes', async () => {
    await AsyncStorage.setItem(LOCAL_RECIPES_STORAGE_KEY, '{corrupt!!');
    await mount();
    await waitFor(() => expect(ctx.status).toBe('corrupt'));
    expect(ctx.recipes).toHaveLength(DEMO_RECIPES.length);
    await expect(
      act(async () => {
        await ctx.saveLocalRecipe(makeLocalRecipe('local-9', 'X'));
      }),
    ).rejects.toThrow();
    // The corrupt blob was never overwritten.
    expect(await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY)).toBe('{corrupt!!');
  });

  it('retention-first: hydration NEVER reaps orphaned photo files (sweep retired, Rev 4D.5)', async () => {
    const stored = {
      ...makeLocalRecipe('local-1', 'Con foto'),
      photos: [{ id: 'p', fileName: KEEP_PHOTO }],
      coverPhotoId: 'p',
    };
    await AsyncStorage.setItem(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({ version: 1, recipes: [stored] }),
    );
    mockFiles.set(`doc/recipe-photos/${KEEP_PHOTO}`, 'x');
    mockFiles.set(`doc/recipe-photos/${ORPHAN_PHOTO}`, 'x');
    await mount();
    await waitFor(() => expect(ctx.status).toBe('ready'));
    // Referenced AND orphaned alike survive — physical deletion exists
    // only in the user-initiated "Manage local photos" flow (4D.8).
    expect(mockFiles.has(`doc/recipe-photos/${KEEP_PHOTO}`)).toBe(true);
    expect(mockFiles.has(`doc/recipe-photos/${ORPHAN_PHOTO}`)).toBe(true);
  });

  it('never runs destructive cleanup after a failed hydration', async () => {
    await AsyncStorage.setItem(LOCAL_RECIPES_STORAGE_KEY, '{corrupt!!');
    mockFiles.set(`doc/recipe-photos/${ORPHAN_PHOTO}`, 'x');
    await mount();
    await waitFor(() => expect(ctx.status).toBe('corrupt'));
    // Storage state is unknown — files stay put, recovery decides later.
    expect(mockFiles.has(`doc/recipe-photos/${ORPHAN_PHOTO}`)).toBe(true);
  });

  it('keeps local ids namespaced — they can never collide with demo ids', async () => {
    await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    for (const r of ctx.recipes) {
      if (isLocalRecipe(r)) {
        expect(r.id).toMatch(/^local-/);
      } else {
        expect(r.id).not.toMatch(/^local-/);
      }
    }
  });

  it('removes a local recipe — collection and search sources update', async () => {
    await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    await act(async () => {
      await ctx.saveLocalRecipe(makeLocalRecipe('local-1', 'Mía'));
      await ctx.saveLocalRecipe(makeLocalRecipe('local-2', 'Otra'));
    });
    await act(async () => {
      await ctx.removeLocalRecipe('local-1');
    });
    expect(ctx.localRecipes.map((r) => r.id)).toEqual(['local-2']);
    expect(ctx.recipes.find((r) => r.id === 'local-1')).toBeUndefined();
    expect(ctx.getRecipe('local-1')).toBeUndefined();
  });

  it('a failed removal leaves the collection untouched', async () => {
    const one = makeLocalRecipe('local-1', 'Mía');
    // jest.spyOn + restore on the AsyncStorage mock is broken in Jest 30
    // (leaves setItem without an impl) — inject a fake store instead.
    const store: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready', recipes: [one] }),
      save: jest.fn(async (r: LocalRecipe) => r),
      remove: jest.fn(async () => {
        throw new Error('io');
      }),
    };
    await mount(store);
    await waitFor(() => expect(ctx.status).toBe('ready'));
    await expect(
      act(async () => {
        await ctx.removeLocalRecipe('local-1');
      }),
    ).rejects.toThrow('io');
    expect(ctx.localRecipes).toHaveLength(1);
    expect(ctx.getRecipe('local-1')?.title).toBe('Mía');
  });

  it('retention-first: removing a recipe deletes NO photo file — referenced or not', async () => {
    const SHARED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg';
    const OWN = '11111111-2222-4333-8444-555555555555.jpg';
    const a = {
      ...makeLocalRecipe('local-a', 'A'),
      photos: [
        { id: 'p1', fileName: SHARED },
        { id: 'p2', fileName: OWN },
      ],
      coverPhotoId: 'p1',
    };
    const b = {
      ...makeLocalRecipe('local-b', 'B'),
      photos: [{ id: 'p3', fileName: SHARED }],
      coverPhotoId: 'p3',
    };
    // jest.spyOn + mockRestore on the AsyncStorage mock leaks — inject a
    // fake store instead; the provider's photo cleanup runs for real.
    const store: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready', recipes: [a, b] }),
      save: jest.fn(async (r: LocalRecipe) => r),
      remove: jest.fn(async () => {}),
    };
    mockFiles.set(`doc/recipe-photos/${SHARED}`, 'x');
    mockFiles.set(`doc/recipe-photos/${OWN}`, 'x');
    await mount(store);
    await waitFor(() => expect(ctx.status).toBe('ready'));
    await act(async () => {
      await ctx.removeLocalRecipe('local-a');
    });
    // SHARED still referenced by local-b; OWN became an unreferenced
    // orphan — BOTH retained physically (Rev 4D.5: only the 4D.8 user
    // flow may ever delete; reference removal is not deletion).
    expect(mockFiles.has(`doc/recipe-photos/${SHARED}`)).toBe(true);
    expect(mockFiles.has(`doc/recipe-photos/${OWN}`)).toBe(true);
    // The reference itself is gone — the record is removed.
    expect(ctx.localRecipes.map((r) => r.id)).toEqual(['local-b']);
  });

  it('keeps a single coherent collection under concurrent save + remove', async () => {
    await mount();
    await waitFor(() => expect(ctx.status).toBe('empty'));
    await act(async () => {
      await ctx.saveLocalRecipe(makeLocalRecipe('local-a', 'A'));
      await ctx.saveLocalRecipe(makeLocalRecipe('local-b', 'B'));
    });
    // save(c) and remove(a) race — the store serializes them, and the
    // provider mirrors the confirmed collection in the same order: the
    // save must not be dropped by the remove's update (or vice versa).
    await act(async () => {
      await Promise.all([
        ctx.saveLocalRecipe(makeLocalRecipe('local-c', 'C')),
        ctx.removeLocalRecipe('local-a'),
      ]);
    });
    expect(ctx.localRecipes.map((r) => r.id)).toEqual(['local-b', 'local-c']);
    // And the other order: remove(b) + save(d).
    await act(async () => {
      await Promise.all([
        ctx.removeLocalRecipe('local-b'),
        ctx.saveLocalRecipe(makeLocalRecipe('local-d', 'D')),
      ]);
    });
    expect(ctx.localRecipes.map((r) => r.id)).toEqual(['local-c', 'local-d']);
  });

  it('retention-first: a photo dropped on edit is never physically deleted — shared or exclusive', async () => {
    const SHARED = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg';
    const OWN = '11111111-2222-4333-8444-555555555555.jpg';
    const a = {
      ...makeLocalRecipe('local-a', 'A'),
      photos: [
        { id: 'p1', fileName: SHARED },
        { id: 'p2', fileName: OWN },
      ],
      coverPhotoId: 'p1',
    };
    const b = {
      ...makeLocalRecipe('local-b', 'B'),
      photos: [{ id: 'p3', fileName: SHARED }],
      coverPhotoId: 'p3',
    };
    const store: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready', recipes: [a, b] }),
      save: jest.fn(async (r: LocalRecipe) => r),
      remove: jest.fn(async () => {}),
    };
    mockFiles.set(`doc/recipe-photos/${SHARED}`, 'x');
    mockFiles.set(`doc/recipe-photos/${OWN}`, 'x');
    await mount(store);
    await waitFor(() => expect(ctx.status).toBe('ready'));
    // Edit A to keep only the shared photo. The exclusive file's
    // reference is dropped, but retention-first means BOTH bytes stay
    // on disk — the orphan is only ever deleted by the 4D.8 user flow.
    await act(async () => {
      await ctx.saveLocalRecipe({
        ...a,
        photos: [{ id: 'p1', fileName: SHARED }],
        updatedAt: '2026-01-02T00:00:00.000Z',
      });
    });
    expect(mockFiles.has(`doc/recipe-photos/${SHARED}`)).toBe(true);
    expect(mockFiles.has(`doc/recipe-photos/${OWN}`)).toBe(true);
    // The dropped reference itself is gone from the confirmed record.
    expect(
      ctx.localRecipes
        .find((r) => r.id === 'local-a')
        ?.photos?.map((p) => ('fileName' in p ? p.fileName : null)),
    ).toEqual([SHARED]);
  });

  it('keeps photo files when the removal outcome is uncertain', async () => {
    const a = {
      ...makeLocalRecipe('local-a', 'A'),
      photos: [{ id: 'p', fileName: KEEP_PHOTO }],
      coverPhotoId: 'p',
    };
    const store: RecipeStore = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready', recipes: [a] }),
      save: jest.fn(async (r: LocalRecipe) => r),
      remove: jest.fn(async () => {
        throw new LocalRecipeStoreError('write-uncertain', 'outcome unknown');
      }),
    };
    mockFiles.set(`doc/recipe-photos/${KEEP_PHOTO}`, 'x');
    await mount(store);
    await waitFor(() => expect(ctx.status).toBe('ready'));
    await expect(
      act(async () => {
        await ctx.removeLocalRecipe('local-a');
      }),
    ).rejects.toMatchObject({ reason: 'write-uncertain' });
    // State AND files stay exactly as stored — nothing assumed deleted.
    expect(ctx.localRecipes).toHaveLength(1);
    expect(mockFiles.has(`doc/recipe-photos/${KEEP_PHOTO}`)).toBe(true);
  });
});
