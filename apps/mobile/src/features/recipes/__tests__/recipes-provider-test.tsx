import { act, render, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { DEMO_RECIPES } from '../data/demo-recipes';
import type { LocalRecipe } from '../data/local-recipe';
import { LOCAL_RECIPES_STORAGE_KEY } from '../lib/local-recipe-store';
import { RecipesProvider, isLocalRecipe, useRecipes } from '../lib/RecipesProvider';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';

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

function wrapper({ children }: PropsWithChildren) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <RecipesProvider>{children}</RecipesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

function mount() {
  return render(<Capture />, { wrapper });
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

  it('reaps orphaned photo files after a clean hydration — keeps stored refs', async () => {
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
    expect(mockFiles.has(`doc/recipe-photos/${KEEP_PHOTO}`)).toBe(true);
    expect(mockFiles.has(`doc/recipe-photos/${ORPHAN_PHOTO}`)).toBe(false);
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
});
