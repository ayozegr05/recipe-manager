import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { LOCAL_RECIPES_STORAGE_KEY } from '@/features/recipes/lib/local-recipe-store';
import type { LocalRecipe } from '@/features/recipes/data/local-recipe';
import { draftToRecipe, emptyDraft } from '@/features/recipes/lib/recipe-draft';
import RecipeDetailScreen from '../[id]';

// expo-router — navigation is asserted through mocks.
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
let mockCanGoBack = true;
let mockRouteParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  // Stack.Screen renders its headerRight into the tree so header
  // actions are testable through the usual queries.
  Stack: {
    Screen: (props: { options?: { headerRight?: () => React.ReactNode } }) =>
      props.options?.headerRight?.() ?? null,
  },
  router: {
    push: (...a: unknown[]) => mockPush(...a),
    replace: (...a: unknown[]) => mockReplace(...a),
    back: (...a: unknown[]) => mockBack(...a),
    canGoBack: () => mockCanGoBack,
  },
  useLocalSearchParams: () => mockRouteParams,
}));

// Photo pipeline — file effects are spied, never touch disk.
const mockDeleteFile = jest.fn();
jest.mock('@/features/recipes/lib/recipe-photos', () => ({
  deletePhotoFile: (name: string) => mockDeleteFile(name),
  cleanupOrphanPhotos: jest.fn(),
  createId: () => `test-${Math.random().toString(36).slice(2)}`,
}));

// photoFileUri() builds File objects for stored photos — inert stubs.
jest.mock('expo-file-system', () => ({
  File: class {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = parts.map(String).join('/');
    }
    get exists() {
      return false;
    }
    delete() {}
  },
  Directory: class {
    get exists() {
      return false;
    }
    list() {
      return [];
    }
  },
  Paths: { document: 'doc' },
}));

const PHOTO = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg';

function storedRecipe(id = 'local-mine', photos: { id: string; fileName: string }[] = []) {
  const body = draftToRecipe({
    ...emptyDraft(),
    title: 'Mi receta',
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
    photos,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as LocalRecipe;
}

/** Seed storage so the real store/provider serves a local recipe. */
async function seed(recipes: LocalRecipe[]) {
  await AsyncStorage.setItem(LOCAL_RECIPES_STORAGE_KEY, JSON.stringify({ version: 1, recipes }));
}

beforeEach(async () => {
  jest.clearAllMocks();
  mockCanGoBack = true;
  mockRouteParams = { id: 'local-mine' };
  await AsyncStorage.clear();
});

describe('RecipeDetailScreen — overflow menu', () => {
  it('local recipes get the ⋮ menu; demo recipes stay read-only', async () => {
    await seed([storedRecipe()]);
    await renderWithProviders(<RecipeDetailScreen />);
    await waitFor(() => screen.getByTestId('detail-menu-button'));
    expect(screen.getByTestId('detail-favorite')).toBeTruthy(); // heart stays
    expect(screen.queryByTestId('detail-edit')).toBeNull(); // pencil replaced

    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    expect(screen.getByTestId('detail-menu-edit')).toBeTruthy();
    expect(screen.getByTestId('detail-menu-delete')).toBeTruthy();
  });

  it('the menu edit option pushes the editor form', async () => {
    await seed([storedRecipe()]);
    await renderWithProviders(<RecipeDetailScreen />);
    await waitFor(() => screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-edit'));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/recipe/form',
      params: { id: 'local-mine' },
    });
  });

  it('demo detail shows no menu button at all', async () => {
    mockRouteParams = { id: 'paella-valenciana' };
    await renderWithProviders(<RecipeDetailScreen />);
    await waitFor(() => screen.getByTestId('detail-favorite'));
    expect(screen.queryByTestId('detail-menu-button')).toBeNull();
    expect(screen.queryByTestId('detail-menu')).toBeNull();
  });
});

describe('RecipeDetailScreen — delete flow', () => {
  it('confirm persists the removal, drops the favorite and goes back', async () => {
    await seed([storedRecipe('local-mine', [{ id: 'p1', fileName: PHOTO }])]);
    await renderWithProviders(<RecipeDetailScreen />);
    await waitFor(() => screen.getByTestId('detail-menu-button'));

    // Mark favorite — deletion must clear the reference too.
    await fireEvent.press(screen.getByTestId('detail-favorite'));
    await waitFor(async () => {
      const favs = JSON.parse((await AsyncStorage.getItem('@recipme/demo-favorites')) ?? '[]');
      expect(favs).toContain('local-mine');
    });

    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-delete'));
    await waitFor(() => screen.getByTestId('detail-delete-confirm'));
    await fireEvent.press(screen.getByTestId('detail-delete-confirm-delete'));

    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    const file = JSON.parse((await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY))!);
    expect(file.recipes).toHaveLength(0);
    // Unreferenced photo file reaped once the removal was confirmed.
    expect(mockDeleteFile).toHaveBeenCalledWith(PHOTO);
    // Favorite reference dropped.
    const favs = JSON.parse((await AsyncStorage.getItem('@recipme/demo-favorites')) ?? '[]');
    expect(favs).not.toContain('local-mine');
  });

  it('cancel closes the dialog without touching storage', async () => {
    await seed([storedRecipe()]);
    await renderWithProviders(<RecipeDetailScreen />);
    await waitFor(() => screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-delete'));
    await fireEvent.press(screen.getByTestId('detail-delete-confirm-cancel'));
    await waitFor(() => expect(screen.queryByTestId('detail-delete-confirm')).toBeNull());
    expect(mockBack).not.toHaveBeenCalled();
    const file = JSON.parse((await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY))!);
    expect(file.recipes).toHaveLength(1);
  });

  it('a failed removal keeps the dialog open with the store reason', async () => {
    // jest.spyOn + restore on the AsyncStorage mock is broken in Jest 30
    // (leaves setItem without an impl) — inject a fake store instead.
    const flaky = {
      hydrate: async () => ({ status: 'ready' as const, recipes: [storedRecipe()] }),
      save: jest.fn(async (r: LocalRecipe) => r),
      remove: jest.fn().mockRejectedValueOnce(new Error('io')).mockResolvedValue(undefined),
    };
    await renderWithProviders(<RecipeDetailScreen />, { store: flaky });
    await waitFor(() => screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-delete'));
    await fireEvent.press(screen.getByTestId('detail-delete-confirm-delete'));
    await waitFor(() => screen.getByTestId('detail-delete-confirm-error'));
    expect(mockBack).not.toHaveBeenCalled();
    expect(mockDeleteFile).not.toHaveBeenCalled(); // photos untouched
    // Retrying with a healthy store succeeds and navigates back.
    await fireEvent.press(screen.getByTestId('detail-delete-confirm-delete'));
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    expect(flaky.remove).toHaveBeenCalledTimes(2);
  });

  it('repeat confirms never start a second removal', async () => {
    await seed([storedRecipe()]);
    let resolveRemove!: () => void;
    const hanging = {
      hydrate: async () => ({
        status: 'ready' as const,
        recipes: [storedRecipe()],
      }),
      save: jest.fn(async (r: LocalRecipe) => r),
      remove: jest.fn(() => new Promise<void>((resolve) => (resolveRemove = resolve))),
    };
    await renderWithProviders(<RecipeDetailScreen />, { store: hanging });
    await waitFor(() => screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-delete'));
    // The confirm handler awaits the pending write — like the form's
    // in-flight-save test, the press is left unawaited until the write
    // is released, and the repeat tap lands while the guard is armed.
    const first = fireEvent.press(screen.getByTestId('detail-delete-confirm-delete'));
    await waitFor(() => expect(hanging.remove).toHaveBeenCalledTimes(1));
    const second = fireEvent.press(screen.getByTestId('detail-delete-confirm-delete'));
    await act(async () => resolveRemove());
    await Promise.all([first, second]);
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    expect(hanging.remove).toHaveBeenCalledTimes(1);
  });

  it('falls back to the tab root when nothing is below the detail', async () => {
    mockCanGoBack = false;
    await seed([storedRecipe()]);
    await renderWithProviders(<RecipeDetailScreen />);
    await waitFor(() => screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-button'));
    await fireEvent.press(screen.getByTestId('detail-menu-delete'));
    await fireEvent.press(screen.getByTestId('detail-delete-confirm-delete'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/'));
    expect(mockBack).not.toHaveBeenCalled();
  });
});
