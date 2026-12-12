import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { LOCAL_RECIPES_STORAGE_KEY } from '@/features/recipes/lib/local-recipe-store';
import type { LocalRecipe } from '@/features/recipes/data/local-recipe';
import RecipeFormScreen from '../form';

// expo-router — screens exercise real navigation via mocks.
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockDispatch = jest.fn();
let mockRouteParams: Record<string, string> = {};
const preventRemoveCalls: { condition: boolean; cb: (e: { data: { action: unknown } }) => void }[] =
  [];
jest.mock('expo-router', () => ({
  Stack: { Screen: () => null },
  router: {
    push: (...a: unknown[]) => mockPush(...a),
    replace: (...a: unknown[]) => mockReplace(...a),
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
  createId: () => `test-${Math.random().toString(36).slice(2)}`,
}));

// DragList — static rows; drag gesture covered on device.
jest.mock('react-native-draglist', () => {
  const { View } = jest.requireActual('react-native');
  return function MockDragList(props: {
    data: { id: string }[];
    renderItem: (info: {
      item: { id: string };
      index: number;
      isActive: boolean;
      onDragStart: () => void;
      onDragEnd: () => void;
    }) => React.ReactNode;
  }) {
    return (
      <View>
        {props.data.map((item, index) =>
          props.renderItem({
            item,
            index,
            isActive: false,
            onDragStart: jest.fn(),
            onDragEnd: jest.fn(),
          }),
        )}
      </View>
    );
  };
});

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
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    const target = String(mockReplace.mock.calls[0][0]);
    expect(target).toMatch(/^\/recipe\/local-/);
    const raw = await AsyncStorage.getItem(LOCAL_RECIPES_STORAGE_KEY);
    const file = JSON.parse(raw!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].title).toBe('Mi receta');
    expect(mockReplace).toHaveBeenCalledTimes(1);
  });

  it('keeps the draft and surfaces an error when persistence fails', async () => {
    const failing = {
      hydrate: async () => ({ status: 'empty' as const, recipes: [] }),
      save: jest.fn(async () => {
        throw new Error('disk full');
      }),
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
      createdAt: 't',
      updatedAt: 't',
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
