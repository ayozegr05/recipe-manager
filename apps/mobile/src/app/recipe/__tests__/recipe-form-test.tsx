import { act, fireEvent, screen, waitFor, within } from '@testing-library/react-native';
import { Alert } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import {
  LOCAL_RECIPES_STORAGE_KEY,
  LocalRecipeStoreError,
} from '@/features/recipes/lib/local-recipe-store';
import type { LocalRecipe } from '@/features/recipes/data/local-recipe';
import { useRecipeDraft } from '@/features/recipes/lib/RecipeDraftProvider';
import RecipeFormScreen from '../form';

const noPendingWrites = {
  hasPendingWrite: () => false,
  retryPendingWrite: () => Promise.reject(new Error('no pending write')),
  discardPendingWrite: () => Promise.resolve(),
  migrationRelease: () => Promise.reject(new Error('not a local store')),
  releaseReceipts: () => [],
  appendMigrationPhotoProof: () => Promise.reject(new Error('not a local store')),
  migrationPhotoProofs: () => [],
};

// expo-router — screens exercise real navigation via mocks.
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockBack = jest.fn();
const mockCanGoBack = jest.fn(() => true);
const mockDismissAll = jest.fn();
const mockNavigate = jest.fn();
const mockDispatch = jest.fn();
let mockRouteParams: Record<string, string> = {};
const preventRemoveCalls: { condition: boolean; cb: (e: { data: { action: unknown } }) => void }[] =
  [];
jest.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  router: {
    push: (...a: unknown[]) => mockPush(...a),
    replace: (...a: unknown[]) => mockReplace(...a),
    back: (...a: unknown[]) => mockBack(...a),
    canGoBack: () => mockCanGoBack(),
    dismissAll: (...a: unknown[]) => mockDismissAll(...a),
    navigate: (...a: unknown[]) => mockNavigate(...a),
  },
  useLocalSearchParams: () => mockRouteParams,
  useFocusEffect: (cb: () => void) => {
    const { useEffect } = jest.requireActual('react');
    useEffect(cb, [cb]);
  },
  useNavigation: () => ({ dispatch: mockDispatch }),
  usePreventRemove: (condition: boolean, cb: (e: { data: { action: unknown } }) => void) => {
    preventRemoveCalls.push({ condition, cb });
  },
}));

// Photo pipeline — deterministic, no native calls.
const mockPick = jest.fn();
const mockCapture = jest.fn();
const mockPersist = jest.fn(async (asset: { uri: string }) => `${asset.uri}.jpg`);
const mockDeleteFile = jest.fn();
jest.mock('@/features/recipes/lib/recipe-photos', () => ({
  pickPhotosFromGallery: (limit: number) => mockPick(limit),
  capturePhotoFromCamera: () => mockCapture(),
  persistPickedPhoto: (a: { uri: string }) => mockPersist(a),
  deletePhotoFile: (name: string) => mockDeleteFile(name),
  releaseDraftPhoto: jest.fn(),
  registerDraftPhoto: jest.fn(),
  createId: () => `test-${Math.random().toString(36).slice(2)}`,
}));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-reanimated', () => require('@/test-utils/reanimated-mock'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('react-native-gesture-handler', () => require('@/test-utils/gesture-handler-mock'));

const asset = (uri: string) => ({
  uri,
  width: 100,
  height: 100,
  mimeType: 'image/jpeg',
  type: 'image' as const,
});

// RNTL 14: render and every fireEvent are async — always await them.
async function fillGeneralInfo() {
  await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Mi receta');
  await fireEvent.press(screen.getByTestId('step-general-category-field'));
  await fireEvent.press(screen.getByTestId('step-general-category-option-mains'));
  await fireEvent.changeText(screen.getByTestId('step-general-prep'), '10');
  await fireEvent.press(screen.getByTestId('step-general-difficulty-easy'));
}

// Photos are added through the source dialog: open it from an add
// affordance (empty area or empty slot), then choose gallery or camera.
async function addPhotosVia(opener: string, source: 'gallery' | 'camera' = 'gallery') {
  await fireEvent.press(screen.getByTestId(opener));
  await fireEvent.press(screen.getByTestId(`photo-manager-source-${source}`));
}

async function addOneIngredient() {
  await fireEvent.press(screen.getByTestId('ingredients-editor-add'));
  await fireEvent.changeText(screen.getByTestId('ingredient-sheet-search'), 'egg');
  await fireEvent.press(screen.getByTestId('ingredient-sheet-option-egg'));
  await fireEvent.changeText(screen.getByTestId('ingredient-sheet-quantity'), '2');
  await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-field'));
  await fireEvent.press(screen.getByTestId('ingredient-sheet-unit-option-unit'));
  await fireEvent.press(screen.getByTestId('ingredient-sheet-submit'));
  await waitFor(() => screen.getByTestId('ingredients-editor-row-0'));
}

async function completeDraft() {
  await fillGeneralInfo();
  await fireEvent.press(screen.getByTestId('form-next'));
  await waitFor(() => screen.getByTestId('ingredients-editor'));
  await addOneIngredient();
  await fireEvent.press(screen.getByTestId('form-next'));
  await waitFor(() => screen.getByTestId('steps-editor'));
  await fireEvent.press(screen.getByTestId('steps-editor-add'));
  await fireEvent.changeText(screen.getByTestId('steps-editor-text-0'), 'Hacerlo.');
}

beforeEach(async () => {
  jest.clearAllMocks();
  mockCanGoBack.mockReturnValue(true);
  mockRouteParams = {};
  preventRemoveCalls.length = 0;
  await AsyncStorage.clear();
});

describe('RecipeFormScreen — step navigation', () => {
  it('blocks Next while step-1 fields are missing', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('step-general-category-error'));
    // Still on step 1.
    expect(screen.getByTestId('step-general')).toBeTruthy();
    expect(screen.getByTestId('step-general-difficulty-error')).toBeTruthy();
  });

  it('advances through all three steps keeping the draft', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Mi receta'),
    );
  });
});

describe('RecipeFormScreen — reactive validation', () => {
  it('shows no errors before the first attempt to advance', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    expect(screen.queryByText('A name is required')).toBeNull();
    expect(screen.queryByTestId('step-general-category-error')).toBeNull();
    expect(screen.queryByTestId('step-general-difficulty-error')).toBeNull();
    // Entering step 2 with a valid step 1 shows no premature error either.
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    expect(screen.queryByTestId('ingredients-editor-error')).toBeNull();
  });

  it('clears a revealed error as soon as the field is fixed', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next')); // blocked — error revealed
    await waitFor(() => screen.getByTestId('ingredients-editor-error'));
    await addOneIngredient();
    // Clears live — no second attempt needed.
    expect(screen.queryByTestId('ingredients-editor-error')).toBeNull();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
  });

  it('clears the steps error once a valid instruction exists', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await addOneIngredient();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('form-save')); // reveals errors, stays
    await waitFor(() => screen.getByTestId('steps-editor-error'));
    await fireEvent.press(screen.getByTestId('steps-editor-add'));
    await fireEvent.changeText(screen.getByTestId('steps-editor-text-0'), 'Hacerlo.');
    expect(screen.queryByTestId('steps-editor-error')).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled(); // nothing was saved
  });

  it('keeps other revealed errors while one stays invalid', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await addOneIngredient();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('form-save')); // reveals every step's errors
    await waitFor(() => screen.getByTestId('steps-editor-error'));
    // Back on step 1: the title key was revealed too, so breaking it now
    // surfaces the error immediately — no second attempt needed.
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() => screen.getByTestId('step-general'));
    await fireEvent.changeText(screen.getByTestId('step-general-title'), '');
    await waitFor(() => screen.getByText('A name is required'));
    // Fixing it clears only that error; the steps error stays revealed.
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Mi receta');
    expect(screen.queryByText('A name is required')).toBeNull();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    expect(screen.getByTestId('steps-editor-error')).toBeTruthy();
  });
});

describe('RecipeFormScreen — save flow', () => {
  it('refuses to save an invalid draft (empty steps stay on step 3)', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await addOneIngredient();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('steps-editor-error'));
    expect(mockReplace).not.toHaveBeenCalled();
    expect(await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY)).toBeNull();
  });

  it('saves a valid draft once and navigates to the detail', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await fireEvent.press(screen.getByTestId('form-save')); // duplicate tap — guarded
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    const target = String(mockPush.mock.calls[0][0]);
    expect(target).toMatch(/^\/recipe\/local-/);
    const raw = await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY);
    const file = JSON.parse(raw!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].title).toBe('Mi receta');
    expect(mockPush).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft and surfaces an error when persistence fails', async () => {
    const failing = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest.fn(async () => {
        throw new Error('disk full');
      }),
      remove: jest.fn(async () => {}),
    };
    await renderWithProviders(<RecipeFormScreen />, { store: failing });
    await waitFor(() => screen.getByTestId('step-general'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-error'));
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Hacerlo.');
  });

  it('flags the leave-guard once the draft is dirty', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    expect(preventRemoveCalls.some((c) => c.condition)).toBe(false);
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'X');
    await waitFor(() => expect(preventRemoveCalls.some((c) => c.condition)).toBe(true));
  });
});

describe('RecipeFormScreen — required markers', () => {
  it('marks required fields with an asterisk and drops "(optional)" labels', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    expect(screen.getByText('Name *')).toBeTruthy();
    expect(screen.getByText('Category *')).toBeTruthy();
    expect(screen.getByText('Prep *')).toBeTruthy();
    expect(screen.getByText('Difficulty *')).toBeTruthy();
    // Optional fields carry no marker and no "(optional)" suffix.
    expect(screen.getByText('Description')).toBeTruthy();
    expect(screen.getByText('Cook')).toBeTruthy();
    expect(screen.queryByText(/optional/i)).toBeNull();
  });

  it('shows localized placeholders on the editor fields', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    expect(screen.getByTestId('step-general-title')).toHaveProp('placeholder', 'Enter a name');
    expect(screen.getByTestId('step-general-description')).toHaveProp(
      'placeholder',
      'Describe your recipe...',
    );
  });
});

describe('RecipeFormScreen — servings selector', () => {
  it('starts at the draft value and is bounded between 1 and 12', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    expect(screen.getByTestId('serving-count')).toHaveTextContent('4');
    // Decrement to the lower bound — control disables, value clamps.
    for (let i = 0; i < 5; i++) {
      await fireEvent.press(screen.getByTestId('serving-decrement'));
    }
    await waitFor(() => expect(screen.getByTestId('serving-count')).toHaveTextContent('1'));
    expect(screen.getByTestId('serving-decrement')).toBeDisabled();
    // Increment to the upper bound.
    for (let i = 0; i < 15; i++) {
      await fireEvent.press(screen.getByTestId('serving-increment'));
    }
    await waitFor(() => expect(screen.getByTestId('serving-count')).toHaveTextContent('12'));
    expect(screen.getByTestId('serving-increment')).toBeDisabled();
  });
});

describe('RecipeFormScreen — photos', () => {
  it('shows the empty add area before any photo, then cover + slots', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a'), asset('b')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-cover'));
    // Two filled slots + one visible empty slot — no scrolling needed.
    expect(screen.getByTestId('photo-manager-item-0')).toBeTruthy();
    expect(screen.getByTestId('photo-manager-item-1')).toBeTruthy();
    expect(screen.getByTestId('photo-manager-slot-2')).toBeTruthy();
    expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('2/3');
  });

  it('caps at three photos even across consecutive picks', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a'), asset('b')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('2/3'));
    // Second pick — only 1 slot left; picker returns 2 but the form clamps.
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('c'), asset('d')] });
    await addPhotosVia('photo-manager-slot-2');
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('3/3'));
    expect(mockPick.mock.calls[1][0]).toBe(1); // only the remaining slot offered
  });

  it('surfaces a notice when gallery permission is denied', async () => {
    mockPick.mockResolvedValue({ kind: 'denied' });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-notice'));
  });

  it('does nothing when the picker is canceled', async () => {
    mockPick.mockResolvedValue({ kind: 'canceled' });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('0/3'));
  });

  it('offers gallery, camera and cancel in the source dialog', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await fireEvent.press(screen.getByTestId('photo-manager-empty'));
    expect(screen.getByTestId('photo-manager-source-gallery')).toBeTruthy();
    expect(screen.getByTestId('photo-manager-source-camera')).toBeTruthy();
    expect(screen.getByTestId('photo-manager-source-cancel')).toBeTruthy();
  });

  it('cancels the dialog without touching existing photos or the pickers', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('1/3'));
    mockPick.mockClear();
    await fireEvent.press(screen.getByTestId('photo-manager-slot-1'));
    await fireEvent.press(screen.getByTestId('photo-manager-source-cancel'));
    expect(mockPick).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
    expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('1/3');
    expect(screen.getByTestId('photo-manager-item-0')).toBeTruthy();
  });

  it('captures from the camera through the same dialog', async () => {
    mockCapture.mockResolvedValue({ kind: 'assets', assets: [asset('cam')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty', 'camera');
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('1/3'));
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it('no longer renders permanent gallery/camera buttons', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    expect(screen.queryByTestId('photo-manager-gallery')).toBeNull();
    expect(screen.queryByTestId('photo-manager-camera')).toBeNull();
  });

  it('reorders thumbnails via the long-press drag, keeping the designated cover', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a'), asset('b')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-item-1'));
    const uri = (id: string) => String(screen.getByTestId(id).props.source?.uri);
    const coverUri = () =>
      String(
        within(screen.getByTestId('photo-manager-cover')).getByLabelText('Cover photo').props.source
          ?.uri,
      );
    expect(uri('photo-manager-image-0')).toMatch(/a\.jpg$/);
    expect(uri('photo-manager-image-1')).toMatch(/b\.jpg$/);
    // Cover hero = first picked photo.
    expect(coverUri()).toMatch(/a\.jpg$/);

    // Long-press arms the drag; the row's responder then tracks the move
    // and the release drops the thumb onto its target slot. PanResponder
    // maintains its own gestureState from touchHistory, so the simulated
    // move needs a realistic bank entry.
    await fireEvent(screen.getByTestId('photo-manager-item-0'), 'longPress');
    const slots = screen.getByTestId('photo-manager-slots');
    const evt = (x: number, prevX: number, ts: number) =>
      ({
        nativeEvent: { touches: [{ pageX: x, pageY: 0 }] },
        touchHistory: {
          mostRecentTimeStamp: ts,
          numberActiveTouches: 1,
          indexOfSingleActiveTouch: 0,
          touchBank: [
            {
              touchActive: true,
              currentPageX: x,
              currentPageY: 0,
              currentTimeStamp: ts,
              previousPageX: prevX,
              previousPageY: 0,
              previousTimeStamp: ts - 10,
            },
          ],
        },
      }) as never;
    await act(async () => {
      slots.props.onMoveShouldSetResponderCapture(evt(10, 0, 10));
      expect(slots.props.onMoveShouldSetResponder(evt(10, 0, 10))).toBe(true);
      slots.props.onResponderGrant(evt(10, 0, 10));
      slots.props.onResponderMove(evt(500, 10, 20));
      slots.props.onResponderRelease(evt(500, 500, 30));
    });
    expect(uri('photo-manager-image-0')).toMatch(/b\.jpg$/);
    expect(uri('photo-manager-image-1')).toMatch(/a\.jpg$/);
    // The designated cover did not move with the order — the id is kept.
    expect(coverUri()).toMatch(/a\.jpg$/);
  });

  it('reorders via accessibility actions as the non-gesture alternative', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a'), asset('b')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-item-1'));
    const uri = (id: string) => String(screen.getByTestId(id).props.source?.uri);
    // Actions exist only where a move is possible.
    const names = (id: string) =>
      screen.getByTestId(id).props.accessibilityActions.map((a: { name: string }) => a.name);
    expect(names('photo-manager-item-0')).toEqual(['moveRight']);
    expect(names('photo-manager-item-1')).toEqual(['moveLeft']);
    const coverUri = () =>
      String(
        within(screen.getByTestId('photo-manager-cover')).getByLabelText('Cover photo').props.source
          ?.uri,
      );
    await fireEvent(screen.getByTestId('photo-manager-item-0'), 'accessibilityAction', {
      nativeEvent: { actionName: 'moveRight' },
    });
    expect(uri('photo-manager-image-0')).toMatch(/b\.jpg$/);
    expect(uri('photo-manager-image-1')).toMatch(/a\.jpg$/);
    // Cover still follows the photo id, not the position.
    expect(coverUri()).toMatch(/a\.jpg$/);
  });

  it('shows the cover star selected — and enabled, not disabled — on the cover', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a'), asset('b')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-cover-set'));
    // Selected thumb defaults to the cover: star reads "selected", and
    // stays enabled (gold fill, not a disabled grey).
    expect(screen.getByTestId('photo-manager-cover-set')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ selected: true }),
    );
    expect(screen.getByTestId('photo-manager-cover-set')).not.toBeDisabled();
    // Selecting a non-cover photo flips the star to its unselected state.
    await fireEvent.press(screen.getByTestId('photo-manager-item-1'));
    expect(screen.getByTestId('photo-manager-cover-set')).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ selected: false }),
    );
  });
});

describe('RecipeFormScreen — edit mode', () => {
  it('prefills from an existing local recipe without touching it', async () => {
    const existing: LocalRecipe = {
      id: 'local-edit',
      title: 'Editable',
      categoryId: 'mains',
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      photos: [],
      ingredients: [{ id: 'i', customName: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's', text: 'Do.' }],
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await AsyncStorage.setItem(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({ version: 1, recipes: [existing] }),
    );
    mockRouteParams = { id: 'local-edit' };
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Editable'),
    );
    expect(screen.getByTestId('step-general-prep')).toHaveProp('value', '5');
    // Pristine edit — no unsaved changes yet.
    expect(preventRemoveCalls.every((c) => !c.condition)).toBe(true);
  });
});

describe('RecipeFormScreen — audit concurrency & photo failure', () => {
  it('shows the localized error notice when the picker itself fails', async () => {
    mockPick.mockResolvedValue({ kind: 'error' });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-notice'));
    expect(screen.getByTestId('photo-manager-notice')).toHaveTextContent(/could not be added/);
    expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('0/3');
  });

  it('rolls back every file when a multi-pick fails partway', async () => {
    mockPick.mockResolvedValue({
      kind: 'assets',
      assets: [asset('a'), asset('b'), asset('c')],
    });
    mockPersist.mockResolvedValueOnce('a.jpg').mockRejectedValueOnce(new Error('decode'));
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-notice'));
    // 'a.jpg' was written before the failure — rolled back; nothing added.
    expect(mockDeleteFile).toHaveBeenCalledWith('a.jpg');
    expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('0/3');
  });

  it('keeps the existing photo when a replace fails mid-pipeline', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('1/3'));
    const before = String(screen.getByTestId('photo-manager-image-0').props.source?.uri);
    mockPersist.mockRejectedValueOnce(new Error('fs gone'));
    await fireEvent.press(screen.getByTestId('photo-manager-item-0'));
    await fireEvent.press(screen.getByTestId('photo-manager-replace'));
    await waitFor(() => screen.getByTestId('photo-manager-notice'));
    // Same image, same count — the failed replace changed nothing.
    expect(String(screen.getByTestId('photo-manager-image-0').props.source?.uri)).toBe(before);
    expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('1/3');
  });

  it('ignores a second pick while one pipeline is already running', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    let resolvePersist!: (v: string) => void;
    mockPersist.mockImplementationOnce(() => new Promise<string>((r) => (resolvePersist = r)));
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    // Second tap while the first persist is pending — no second pick.
    await fireEvent.press(screen.getByTestId('photo-manager-empty'));
    expect(mockPick).toHaveBeenCalledTimes(1);
    await act(async () => resolvePersist('a.jpg'));
    await waitFor(() => expect(screen.getByTestId('photo-manager-count')).toHaveTextContent('1/3'));
  });

  it('drops a late photo resolution after the draft session ended', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    let resolvePersist!: (v: string) => void;
    mockPersist.mockImplementationOnce(() => new Promise<string>((r) => (resolvePersist = r)));
    let draftCtx: ReturnType<typeof useRecipeDraft>;
    function Capture() {
      draftCtx = useRecipeDraft();
      return null;
    }
    await renderWithProviders(
      <>
        <RecipeFormScreen />
        <Capture />
      </>,
    );
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    // Draft cleared behind the pipeline's back (external discard); the
    // form auto-starts a FRESH session on focus.
    await act(async () => draftCtx!.clearDraft());
    await act(async () => resolvePersist('stale.jpg'));
    // The late file is deleted, not folded into the new session.
    expect(mockDeleteFile).toHaveBeenCalledWith('stale.jpg');
    expect(draftCtx!.draft?.photos).toHaveLength(0);
    expect(draftCtx!.draft?.title).toBe('');
  });

  it('disables and refuses save while a photo pipeline is pending', async () => {
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    let resolvePersist!: (v: string) => void;
    mockPersist.mockImplementationOnce(() => new Promise<string>((r) => (resolvePersist = r)));
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('photo-manager-empty'));
    await addPhotosVia('photo-manager-empty');
    await fillGeneralInfo();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await addOneIngredient();
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('steps-editor-add'));
    await fireEvent.changeText(screen.getByTestId('steps-editor-text-0'), 'Hacerlo.');
    // Save control is disabled AND the guard refuses the write anyway.
    expect(screen.getByTestId('form-save')).toBeDisabled();
    await fireEvent.press(screen.getByTestId('form-save'));
    expect(await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY)).toBeNull();
    await act(async () => resolvePersist('a.jpg'));
    await waitFor(() => expect(screen.getByTestId('form-save')).toBeEnabled());
  });

  it('refuses the discard while a save write is in flight (Android back)', async () => {
    let finishSave!: () => void;
    const hanging = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest.fn(
        (r: LocalRecipe) => new Promise<LocalRecipe>((resolve) => (finishSave = () => resolve(r))),
      ),
      remove: jest.fn(async () => {}),
    };
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    try {
      await renderWithProviders(<RecipeFormScreen />, { store: hanging });
      await waitFor(() => screen.getByTestId('step-general'));
      await completeDraft();
      // The press handler awaits the pending write — it only resolves
      // once finishSave() runs, so it must not be awaited here.
      const savePress = fireEvent.press(screen.getByTestId('form-save'));
      await waitFor(() => expect(hanging.save).toHaveBeenCalled());
      // Android back mid-write: the alert's destructive button must not
      // drop the draft nor dispatch the back action.
      const guard = [...preventRemoveCalls].reverse().find((c) => c.condition);
      await act(async () => guard!.cb({ data: { action: { type: 'GO_BACK' } } }));
      const buttons = alertSpy.mock.calls[0]?.[2] ?? [];
      const destructive = buttons.find((b) => b.style === 'destructive');
      await act(async () => destructive!.onPress!());
      expect(mockDispatch).not.toHaveBeenCalled();
      // The write settles → navigation to the detail, draft committed.
      await act(async () => finishSave());
      await savePress;
      await waitFor(() => expect(mockPush).toHaveBeenCalled());
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('freezes mutations, navigation and photo ops while a save is pending', async () => {
    let finishSave!: () => void;
    const hanging = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest.fn(
        (r: LocalRecipe) => new Promise<LocalRecipe>((resolve) => (finishSave = () => resolve(r))),
      ),
      remove: jest.fn(async () => {}),
    };
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    await renderWithProviders(<RecipeFormScreen />, { store: hanging });
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-item-0'));
    await completeDraft();
    // The press handler awaits the write — resolve it at the end.
    const savePress = fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(hanging.save).toHaveBeenCalledTimes(1));
    // Every mutation is refused synchronously while the write is live:
    // no step back, no preview push, no field edit, no second save.
    await fireEvent.press(screen.getByTestId('form-back'));
    await fireEvent.press(screen.getByTestId('form-preview'));
    expect(screen.getByTestId('steps-editor')).toBeTruthy();
    expect(mockPush).not.toHaveBeenCalled();
    await fireEvent.changeText(screen.getByTestId('steps-editor-text-0'), 'OTRO');
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Hacerlo.');
    await fireEvent.press(screen.getByTestId('form-save'));
    expect(hanging.save).toHaveBeenCalledTimes(1);
    // Settle the write — the referenced photo file must be kept.
    await act(async () => finishSave());
    await savePress;
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(mockDeleteFile).not.toHaveBeenCalledWith('a.jpg');
  });

  it('restores interaction after a failed save — retry succeeds', async () => {
    const flaky = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest
        .fn()
        .mockRejectedValueOnce(new LocalRecipeStoreError('write-failed', 'quota'))
        .mockImplementation(async (r: LocalRecipe) => r),
      remove: jest.fn(async () => {}),
    };
    await renderWithProviders(<RecipeFormScreen />, { store: flaky });
    await waitFor(() => screen.getByTestId('step-general'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-error'));
    // Interaction restored: edits apply again and a retry writes.
    await fireEvent.changeText(screen.getByTestId('steps-editor-text-0'), 'Cambiado.');
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Cambiado.');
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    expect(flaky.save).toHaveBeenCalledTimes(2);
  });

  it('a stale discard alert can never clear a different session', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    let draftCtx: ReturnType<typeof useRecipeDraft>;
    function Capture() {
      draftCtx = useRecipeDraft();
      return null;
    }
    try {
      await renderWithProviders(
        <>
          <RecipeFormScreen />
          <Capture />
        </>,
      );
      await waitFor(() => screen.getByTestId('step-general'));
      await fillGeneralInfo(); // make it dirty → guard arms
      const guard = [...preventRemoveCalls].reverse().find((c) => c.condition);
      await act(async () => guard!.cb({ data: { action: { type: 'GO_BACK' } } }));
      const buttons = alertSpy.mock.calls[0]?.[2] ?? [];
      const destructive = buttons.find((b) => b.style === 'destructive');
      // Between the alert and the press, the session moved on.
      await act(async () => {
        draftCtx!.clearDraft();
        draftCtx!.startNewDraft();
      });
      await act(async () => destructive!.onPress!());
      // The stale press is refused: new session untouched, no dispatch.
      expect(mockDispatch).not.toHaveBeenCalled();
      expect(draftCtx!.draft).not.toBeNull();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('keeps new photo files on discard after an uncertain write', async () => {
    const uncertain = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest.fn(() =>
        Promise.reject(new LocalRecipeStoreError('write-uncertain', 'outcome unknown')),
      ),
      remove: jest.fn(async () => {}),
    };
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    try {
      mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
      await renderWithProviders(<RecipeFormScreen />, { store: uncertain });
      await waitFor(() => screen.getByTestId('step-general'));
      await addPhotosVia('photo-manager-empty');
      await waitFor(() => screen.getByTestId('photo-manager-item-0'));
      await completeDraft();
      await fireEvent.press(screen.getByTestId('form-save'));
      await waitFor(() => screen.getByTestId('form-save-error'));
      // Discard after an uncertain save: the snapshot may already
      // reference 'a.jpg' — the file must NOT be deleted.
      const guard = [...preventRemoveCalls].reverse().find((c) => c.condition);
      await act(async () => guard!.cb({ data: { action: { type: 'GO_BACK' } } }));
      const buttons = alertSpy.mock.calls[0]?.[2] ?? [];
      const destructive = buttons.find((b) => b.style === 'destructive');
      await act(async () => destructive!.onPress!());
      expect(mockDeleteFile).not.toHaveBeenCalledWith('a.jpg');
      expect(mockDispatch).toHaveBeenCalled();
    } finally {
      alertSpy.mockRestore();
    }
  });

  it('keeps staged photo files on remove/replace after an uncertain write', async () => {
    const uncertain = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest.fn(() =>
        Promise.reject(new LocalRecipeStoreError('write-uncertain', 'outcome unknown')),
      ),
      remove: jest.fn(async () => {}),
    };
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a'), asset('b')] });
    await renderWithProviders(<RecipeFormScreen />, { store: uncertain });
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-item-1'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-error'));
    // Back to the photo step: the rows may leave the draft, but their
    // files stay — the persisted snapshot may already reference them.
    await fireEvent.press(screen.getByTestId('form-back'));
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() => screen.getByTestId('photo-manager-item-0'));
    await fireEvent.press(screen.getByTestId('photo-manager-item-0'));
    await fireEvent.press(screen.getByTestId('photo-manager-remove'));
    expect(mockDeleteFile).not.toHaveBeenCalledWith('a.jpg');
    // Replacing the remaining photo must keep the outgoing file too.
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('c')] });
    await fireEvent.press(screen.getByTestId('photo-manager-item-0'));
    await fireEvent.press(screen.getByTestId('photo-manager-replace'));
    await waitFor(() => screen.getByTestId('photo-manager-item-0'));
    expect(mockDeleteFile).not.toHaveBeenCalledWith('b.jpg');
  });

  it('shows a restart hint when writes stay blocked after an uncertain save', async () => {
    const blocked = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest
        .fn()
        .mockRejectedValueOnce(new LocalRecipeStoreError('write-uncertain', 'outcome unknown'))
        .mockRejectedValue(new LocalRecipeStoreError('writes-blocked', 'blocked')),
      remove: jest.fn(async () => {}),
    };
    mockPick.mockResolvedValue({ kind: 'assets', assets: [asset('a')] });
    await renderWithProviders(<RecipeFormScreen />, { store: blocked });
    await waitFor(() => screen.getByTestId('step-general'));
    await addPhotosVia('photo-manager-empty');
    await waitFor(() => screen.getByTestId('photo-manager-item-0'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-error'));
    // Retry — the store refuses writes until a reliable re-hydration.
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-blocked'));
    expect(screen.getByTestId('form-save-blocked')).toHaveTextContent(/restart/i);
    // The later failure must NOT lift the photo protection armed by
    // the uncertain write — the staged file still cannot be deleted.
    await fireEvent.press(screen.getByTestId('form-back'));
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() => screen.getByTestId('photo-manager-item-0'));
    await fireEvent.press(screen.getByTestId('photo-manager-item-0'));
    await fireEvent.press(screen.getByTestId('photo-manager-remove'));
    expect(mockDeleteFile).not.toHaveBeenCalledWith('a.jpg');
  });

  it('reuses the recipe id across save retries of a failed creation', async () => {
    const flaky = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest
        .fn()
        .mockRejectedValueOnce(new LocalRecipeStoreError('write-failed', 'quota'))
        .mockImplementation(async (r: LocalRecipe) => r),
      remove: jest.fn(async () => {}),
    };
    await renderWithProviders(<RecipeFormScreen />, { store: flaky });
    await waitFor(() => screen.getByTestId('step-general'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-error'));
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    const ids = flaky.save.mock.calls.map((call) => call[0].id);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe(ids[1]);
  });
});

describe('RecipeFormScreen — post-save navigation', () => {
  /** Stored recipe the edit session will load via mockRouteParams. */
  async function seedLocal(id = 'local-edit') {
    const body = {
      id,
      title: 'Existente',
      categoryId: 'mains',
      prepMinutes: 10,
      minutes: 10,
      difficulty: 'easy',
      servings: 2,
      photos: [],
      ingredients: [{ id: 'i1', customName: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's1', text: 'Hacer.' }],
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await AsyncStorage.setItem(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({ version: 1, recipes: [body] }),
    );
  }

  it('creation: save lands on the new detail stacked over the collection tab', async () => {
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await completeDraft();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(mockPush).toHaveBeenCalled());
    // The form entered from the Add tab — popping every pushed route and
    // focusing the collection first leaves one back press → recipe book.
    expect(mockDismissAll).toHaveBeenCalled();
    expect(mockNavigate).toHaveBeenCalledWith('/');
    expect(String(mockPush.mock.calls[0][0])).toMatch(/^\/recipe\/local-/);
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockBack).not.toHaveBeenCalled();
  });

  it('edit: save pops back to the existing detail — no duplicate screen', async () => {
    await seedLocal();
    mockRouteParams = { id: 'local-edit' };
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    // The loaded edit draft is already valid — reach the save button.
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Editada');
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(mockBack).toHaveBeenCalled());
    // The original detail below re-reads the updated record — no
    // second /recipe/local-edit pushed or replaced on top.
    expect(mockReplace).not.toHaveBeenCalled();
    expect(mockPush).not.toHaveBeenCalledWith(
      expect.objectContaining({ pathname: '/recipe/[id]' }),
    );
  });

  it('edit without a previous detail replaces to the detail route', async () => {
    await seedLocal();
    mockRouteParams = { id: 'local-edit' };
    mockCanGoBack.mockReturnValue(false); // deep link — nothing below
    await renderWithProviders(<RecipeFormScreen />);
    await waitFor(() => screen.getByTestId('step-general'));
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Editada');
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/recipe/local-edit'));
    expect(mockBack).not.toHaveBeenCalled();
  });
});

describe('E4D.53 — stale-save rejection and the explicit copy recovery', () => {
  const SOURCE_ID = 'local-stale-source';

  function seedSource() {
    const body = {
      id: SOURCE_ID,
      title: 'Existente',
      categoryId: 'mains',
      prepMinutes: 10,
      minutes: 10,
      difficulty: 'easy',
      servings: 2,
      photos: [],
      ingredients: [{ id: 'i1', customName: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's1', text: 'Hacer.' }],
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    return body;
  }

  /**
   * A store holding the source record whose save rejects ONCE as stale
   * (the record moved under the draft) and then accepts — capturing
   * every payload it receives.
   */
  function staleThenAcceptingStore() {
    const source = seedSource();
    const saves: Array<Record<string, unknown>> = [];
    let staleThrown = false;
    const store = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready' as const, recipes: [source as never] }),
      save: jest.fn(async (recipe: Record<string, unknown>) => {
        saves.push(recipe);
        if (!staleThrown) {
          staleThrown = true;
          throw new LocalRecipeStoreError('stale-revision', 'the record moved under the edit');
        }
        return recipe as never;
      }),
      remove: jest.fn(async () => {}),
    };
    return { store, saves };
  }

  it('stale rejection — draft intact, copy offered; copy mints a NEW local- id', async () => {
    const { store, saves } = staleThenAcceptingStore();
    mockRouteParams = { id: SOURCE_ID };
    await renderWithProviders(<RecipeFormScreen />, { store: store as never });
    await waitFor(() => screen.getByTestId('step-general'));
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Existente'),
    );
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Editada');
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));

    // The save is rejected as stale — the draft is exactly as-is.
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-error'));
    // The copy act is offered, explicitly.
    expect(screen.getByTestId('form-save-as-copy')).toBeTruthy();
    // The draft itself is untouched — every field survives the rejection.
    expect(screen.getByTestId('steps-editor-text-0')).toHaveProp('value', 'Hacer.');
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-back'));
    await waitFor(() => screen.getByTestId('step-general'));
    expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Editada');

    // Back to the last step — the explicit copy act.
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
    await fireEvent.press(screen.getByTestId('form-save-as-copy'));
    await waitFor(() => expect(saves.length).toBe(2));

    const copy = saves[1]!;
    // A NEW `local-` id — never the stale record's id, never a
    // re-attached migrated clientId (the source id IS its clientId).
    expect(copy.id).not.toBe(SOURCE_ID);
    expect(String(copy.id)).toMatch(/^local-/);
    // The edited content carries verbatim.
    expect(copy.title).toBe('Editada');
    // The first (rejected) attempt carried the stale id — the copy act
    // is what mints the fresh identity.
    expect(saves[0]!.id).toBe(SOURCE_ID);
  });

  it('an uncertain copy retried through the same act reuses the minted id — never a duplicate', async () => {
    const source = seedSource();
    const saves: Array<Record<string, unknown>> = [];
    let failures = 0;
    const store = {
      ...noPendingWrites,
      hydrate: async () => ({ status: 'ready' as const, recipes: [source as never] }),
      save: jest.fn(async (recipe: Record<string, unknown>) => {
        saves.push(recipe);
        failures += 1;
        if (failures === 1) {
          throw new LocalRecipeStoreError('stale-revision', 'stale');
        }
        if (failures === 2) {
          throw new LocalRecipeStoreError('write-uncertain', 'uncertain');
        }
        return recipe as never;
      }),
      remove: jest.fn(async () => {}),
    };
    mockRouteParams = { id: SOURCE_ID };
    await renderWithProviders(<RecipeFormScreen />, { store: store as never });
    await waitFor(() => screen.getByTestId('step-general'));
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Existente'),
    );
    await fireEvent.changeText(screen.getByTestId('step-general-title'), 'Editada');
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));

    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(() => screen.getByTestId('form-save-as-copy'));
    // First copy attempt — uncertain outcome: the copy may already exist.
    await fireEvent.press(screen.getByTestId('form-save-as-copy'));
    await waitFor(() => expect(saves.length).toBe(2));
    const mintedId = saves[1]!.id;
    expect(String(mintedId)).toMatch(/^local-/);
    // Retrying the SAME copy act reuses the minted id — a duplicate
    // copy is never created by retry.
    await fireEvent.press(screen.getByTestId('form-save-as-copy'));
    await waitFor(() => expect(saves.length).toBe(3));
    expect(saves[2]!.id).toBe(mintedId);
    expect(new Set([saves[1]!.id, saves[2]!.id]).size).toBe(1);
  });
});

describe('RecipeFormScreen — unknown category invalid-on-edit (Phase 5.1b audit correction)', () => {
  const CUSTOM_ID = 'f47ac10b-58cc-4372-a567-0e02b2c3d479';
  const OWNER = 'a'.repeat(24);

  const seedRecipeWithCategory = async (categoryId: string) => {
    const existing: LocalRecipe = {
      id: 'local-cat-edit',
      title: 'Categorizada',
      categoryId,
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      photos: [],
      ingredients: [{ id: 'i', customName: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's', text: 'Do.' }],
      tags: [],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await AsyncStorage.setItem(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({ version: 1, recipes: [existing] }),
    );
    mockRouteParams = { id: 'local-cat-edit' };
  };

  /**
   * Categories seams: authenticated owner over a controllable read
   * double; the durable cache is a throwaway memory partition. The
   * `respond` hook lets each test decide what the refresh returns.
   */
  const categoriesSeams = (respond: () => Promise<{ items: unknown[] }>) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { MemStore } =
      require('@/test-utils/mem-store') as typeof import('@/test-utils/mem-store');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { createCategoriesCacheStore } =
      require('@/features/categories/lib/categories-store') as typeof import('@/features/categories/lib/categories-store');
    const mem = new MemStore(new Map());
    return {
      auth: {
        status: 'authenticated',
        user: { id: OWNER },
        ownerContext: () => ({ gen: 1, sid: `sid-${OWNER}`, userId: OWNER, opSeq: 0 }),
        authedRequest: async (run: (bearer: string) => Promise<unknown>) => run('bearer-test'),
      } as never,
      api: { list: () => respond() } as never,
      cacheStoreFactory: () => createCategoriesCacheStore({ storage: mem }) as never,
    };
  };

  const storedCategoryOf = async (id: string) => {
    const raw = await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY);
    const recipes = JSON.parse(raw!).recipes as LocalRecipe[];
    return recipes.find((r) => r.id === id)?.categoryId;
  };

  beforeEach(async () => {
    await AsyncStorage.clear();
  });

  // The seeded records are complete and valid — the wizard walks
  // straight to the last step, where the save button lives.
  const walkToSaveStep = async () => {
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('ingredients-editor'));
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('steps-editor'));
  };

  it('blocks the save while the id is unresolvable — the draft and the stored record stay intact', async () => {
    await seedRecipeWithCategory(CUSTOM_ID);
    // Offline catalog: the custom id never resolves.
    await renderWithProviders(<RecipeFormScreen />, {
      categories: categoriesSeams(async () => {
        throw new Error('offline');
      }),
    });
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Categorizada'),
    );
    // The picker shows NO selection for the unknown id — the user is
    // already looking at an explicit-choice state. The wizard gates
    // step advancement on live step validity, so the invalid category
    // blocks the path to the save button itself: pressing next reveals
    // the unresolved-category copy and refuses to advance...
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('step-general-category-error'));
    expect(screen.queryByTestId('ingredients-editor')).toBeNull();
    // ...and since save can never be reached, the record on disk stays
    // byte-identical — never silently substituted, never dropped.
    expect(await storedCategoryOf('local-cat-edit')).toBe(CUSTOM_ID);
  });

  it('a valid explicit selection unblocks the save — the user choice is what persists', async () => {
    await seedRecipeWithCategory(CUSTOM_ID);
    await renderWithProviders(<RecipeFormScreen />, {
      categories: categoriesSeams(async () => {
        throw new Error('offline');
      }),
    });
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Categorizada'),
    );
    // Explicit choice: pick a seed — the error clears and the save
    // persists THE USER'S CHOICE, not a substitution.
    await fireEvent.press(screen.getByTestId('step-general-category-field'));
    await fireEvent.press(screen.getByTestId('step-general-category-option-mains'));
    await walkToSaveStep();
    await fireEvent.press(screen.getByTestId('form-save'));
    await waitFor(async () => expect(await storedCategoryOf('local-cat-edit')).toBe('mains'));
    expect(screen.queryByTestId('step-general-category-error')).toBeNull();
  });

  it('catalog resolution after refresh unblocks the save with the ORIGINAL id preserved', async () => {
    await seedRecipeWithCategory(CUSTOM_ID);
    // Stale catalog at open: the hydration refresh returns EMPTY — the
    // id is genuinely unresolvable and the editor is blocked. The lazy
    // observation the editor reports then drives a SECOND refresh —
    // GATED by the test, so the blocked state is measured deterministically
    // before the recovery lands, never in a race against it.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { deferred } =
      require('@/test-utils/mem-store') as typeof import('@/test-utils/mem-store');
    const recovery = deferred();
    let calls = 0;
    await renderWithProviders(<RecipeFormScreen />, {
      categories: categoriesSeams(async () => {
        calls += 1;
        if (calls === 1) return { items: [] };
        await recovery.promise;
        return {
          items: [
            {
              stableId: CUSTOM_ID,
              ownerId: OWNER,
              name: 'Recuperada',
              createdAt: '2027-01-15T08:00:00.000Z',
              updatedAt: '2027-01-15T08:00:00.000Z',
            },
          ],
        };
      }),
    });
    await waitFor(() =>
      expect(screen.getByTestId('step-general-title')).toHaveProp('value', 'Categorizada'),
    );
    // Initially blocked — same invalid-on-edit state as the first test;
    // the lazy refresh is already in flight but cannot land yet.
    await fireEvent.press(screen.getByTestId('form-next'));
    await waitFor(() => screen.getByTestId('step-general-category-error'));
    await waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    // Reconnect: the gated refresh commits the custom — the error
    // clears without ANY user re-selection.
    await act(async () => {
      recovery.resolve();
    });
    await waitFor(() => expect(screen.queryByTestId('step-general-category-error')).toBeNull());
    await walkToSaveStep();
    await fireEvent.press(screen.getByTestId('form-save'));
    // Save proceeds — and the persisted category is the ORIGINAL custom
    // id, proving resolution unblocked it rather than any substitution.
    await waitFor(async () => expect(await storedCategoryOf('local-cat-edit')).toBe(CUSTOM_ID));
  });
});
