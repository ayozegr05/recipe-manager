import AsyncStorage from '@react-native-async-storage/async-storage';
import { act, fireEvent, screen, within } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { lightColors } from '@/design-system/tokens';
import RecipeDetailScreen from '../recipe/[id]';

const LANGUAGE_KEY = '@recipme/language-preference';

/** Android reports one entry per rendered line — simulate that for the strike overlay. */
const layoutLines = (lines: { x: number; y: number; width: number; height: number }[]) => ({
  nativeEvent: {
    lines: lines.map((l) => ({
      ...l,
      ascender: 14,
      descender: 4,
      capHeight: 10,
      xHeight: 7,
      text: '',
    })),
  },
});

let mockParams: Record<string, string> = { id: 'gazpacho' };
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  // Stack.Screen applies header options — render headerRight inline so
  // the favorite action is reachable in tests.
  Stack: {
    Screen: ({ options }: { options?: { headerRight?: () => React.ReactNode } }) =>
      options?.headerRight?.() ?? null,
  },
  router: { push: jest.fn(), navigate: jest.fn(), setParams: jest.fn() },
}));

const gazpacho = DEMO_RECIPES.find((item) => item.id === 'gazpacho')!;

describe('RecipeDetailScreen', () => {
  beforeEach(async () => {
    mockParams = { id: 'gazpacho' };
    await AsyncStorage.setItem(LANGUAGE_KEY, 'en');
  });

  it('renders title, description, category badge and metadata', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    expect(screen.getByTestId('detail-title').props.children).toBe(gazpacho.title);
    expect(screen.getByTestId('detail-description').props.children).toBe(gazpacho.description);
    expect(screen.getByText('Soups & salads')).toBeTruthy();
    expect(screen.getByTestId('meta-prep')).toBeTruthy();
    expect(screen.getByTestId('meta-total')).toBeTruthy();
    expect(screen.getByTestId('meta-difficulty')).toBeTruthy();
    // Gazpacho has no cooking time — the cook row is omitted.
    expect(screen.queryByTestId('meta-cook')).toBeNull();
    // Full title is not truncated on the detail screen.
    expect(screen.getByTestId('detail-title').props.numberOfLines).toBeUndefined();
    // Three items share one row of equal-flex columns (approved layout).
    expect(screen.getAllByTestId(/^meta-row-/)).toHaveLength(1);
  });

  it('renders the cook-time row when the recipe has one', async () => {
    mockParams = { id: 'paella-valenciana' };
    await renderWithProviders(<RecipeDetailScreen />);
    expect(screen.getByTestId('meta-cook')).toBeTruthy();
  });

  it('sizes the hero photo at 16:9 from the measured width', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    await fireEvent(screen.getByTestId('detail-image-wrap'), 'layout', {
      nativeEvent: { layout: { width: 360 } },
    });
    const style = StyleSheet.flatten(screen.getByTestId('detail-image').props.style);
    expect(style.height).toBeCloseTo(202.5); // 360 * 9/16
    expect(style.width).toBe('100%');
  });

  it('keeps the fallback at the same measured 16:9 box', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    await fireEvent(screen.getByTestId('detail-image-wrap'), 'layout', {
      nativeEvent: { layout: { width: 360 } },
    });
    await fireEvent(screen.getByTestId('detail-image'), 'error');
    const fallback = await screen.findByTestId('detail-image-fallback');
    expect(StyleSheet.flatten(fallback.props.style).height).toBeCloseTo(202.5);
  });

  it('shows a localized not-found state for unknown ids', async () => {
    mockParams = { id: 'nope' };
    await renderWithProviders(<RecipeDetailScreen />);
    expect(screen.getByText('Recipe not found')).toBeTruthy();
  });

  it('starts at the recipe base servings and scales quantities', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    // Gazpacho: 4 base servings, 60 ml olive oil.
    expect(screen.getByTestId('serving-count').props.children).toBe(4);
    expect(screen.getByText('60 ml')).toBeTruthy();
    // 8 servings → 120 ml; back to 4 → 60 ml (no cumulative rounding error).
    for (let i = 0; i < 4; i += 1) await fireEvent.press(screen.getByTestId('serving-increment'));
    expect(screen.getByText('120 ml')).toBeTruthy();
    for (let i = 0; i < 4; i += 1) await fireEvent.press(screen.getByTestId('serving-decrement'));
    expect(screen.getByText('60 ml')).toBeTruthy();
  });

  it('clamps servings to the 1–12 bounds', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    const decrement = screen.getByTestId('serving-decrement');
    const increment = screen.getByTestId('serving-increment');
    for (let i = 0; i < 20; i += 1) await fireEvent.press(increment);
    expect(screen.getByTestId('serving-count').props.children).toBe(12);
    expect(increment.props.accessibilityState?.disabled).toBe(true);
    for (let i = 0; i < 20; i += 1) await fireEvent.press(decrement);
    expect(screen.getByTestId('serving-count').props.children).toBe(1);
    expect(decrement.props.accessibilityState?.disabled).toBe(true);
  });

  it('keeps "to taste" entries unchanged at any serving count', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    for (let i = 0; i < 3; i += 1) await fireEvent.press(screen.getByTestId('serving-increment'));
    // Salt is the only gazpacho entry marked toTaste.
    expect(screen.getAllByText('to taste')).toHaveLength(1);
  });

  it('checks and unchecks ingredients with progress and reset', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    const entry = gazpacho.ingredients[0];
    const row = screen.getByTestId(`ingredient-${entry.id}`);
    expect(row.props.accessibilityState?.checked).toBe(false);
    await fireEvent.press(row);
    expect(screen.getByTestId('ingredients-progress').props.children).toBe(
      `1 of ${gazpacho.ingredients.length}`,
    );
    expect(screen.getByTestId('ingredients-progressbar').props.accessibilityValue?.now).toBe(
      Math.round((1 / gazpacho.ingredients.length) * 100),
    );
    await fireEvent.press(screen.getByTestId('ingredients-reset'));
    expect(screen.getByTestId('ingredients-progress').props.children).toBe(
      `0 of ${gazpacho.ingredients.length}`,
    );
    expect(screen.getByTestId('ingredients-progressbar').props.accessibilityValue?.now).toBe(0);
  });

  it('draws the strike on name AND quantity across repeated check/uncheck cycles', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    const entry = gazpacho.ingredients[0];
    const row = () => screen.getByTestId(`ingredient-${entry.id}`);
    const name = () => screen.getByTestId(`ingredient-${entry.id}-name`);
    const qty = () => screen.getByTestId(`ingredient-${entry.id}-qty`);
    // Native layout reports the real glyph geometry; the name wraps to two lines.
    await fireEvent(
      name(),
      'textLayout',
      layoutLines([
        { x: 0, y: 0, width: 120, height: 20 },
        { x: 0, y: 20, width: 60, height: 20 },
      ]),
    );
    await fireEvent(qty(), 'textLayout', layoutLines([{ x: 0, y: 0, width: 48, height: 16 }]));

    for (let cycle = 0; cycle < 3; cycle += 1) {
      expect(screen.queryByTestId(`ingredient-${entry.id}-name-strike-0`)).toBeNull();
      expect(row().props.accessibilityState?.checked).toBe(false);

      await fireEvent.press(row());
      expect(row().props.accessibilityState?.checked).toBe(true);
      // One bar per rendered line, as wide as the glyphs — name (2 lines) and quantity (1).
      const first = StyleSheet.flatten(
        screen.getByTestId(`ingredient-${entry.id}-name-strike-0`).props.style,
      );
      const second = StyleSheet.flatten(
        screen.getByTestId(`ingredient-${entry.id}-name-strike-1`).props.style,
      );
      expect(first.width).toBe(120);
      expect(second.width).toBe(60);
      expect(second.top).toBeGreaterThan(first.top);
      expect(
        StyleSheet.flatten(screen.getByTestId(`ingredient-${entry.id}-qty-strike-0`).props.style)
          .width,
      ).toBe(48);
      // No reliance on the native decoration prop.
      expect(StyleSheet.flatten(name().props.style).textDecorationLine).toBeUndefined();

      await fireEvent.press(row());
      expect(row().props.accessibilityState?.checked).toBe(false);
    }
    expect(screen.queryByTestId(`ingredient-${entry.id}-qty-strike-0`)).toBeNull();
  });

  it('renders exact fractions with natural unit labels', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    // Cucumber 0.5 unit at base servings → "1/2 unit" (singular below one).
    expect(screen.getByTestId('ingredient-gaz-cucumber-qty').props.children).toBe('1/2 unit');
    await fireEvent.press(screen.getByTestId('serving-increment'));
    await fireEvent.press(screen.getByTestId('serving-increment'));
    // 6 servings → 0.5 × 6/4 = 0.75 → "3/4 unit".
    expect(screen.getByTestId('ingredient-gaz-cucumber-qty').props.children).toBe('3/4 unit');
    // Garlic uses its own countable noun: 1 → 1.5 cloves (plural past one).
    expect(screen.getByTestId('ingredient-gaz-garlic-qty').props.children).toBe('1 1/2 cloves');
  });

  it('separates name, quantity and note on their own lines', async () => {
    mockParams = { id: 'hummus' };
    await renderWithProviders(<RecipeDetailScreen />);
    expect(screen.getByTestId('ingredient-hum-lemon-name').props.children).toBe('Lemon');
    expect(screen.getByTestId('ingredient-hum-lemon-qty').props.children).toBe('1 unit');
    expect(screen.getByTestId('ingredient-hum-lemon-note').props.children).toBe('Solo el zumo');
    expect(screen.getByTestId('ingredient-hum-garlic-qty').props.children).toBe('1 clove');
    // No middle-dot concatenation anywhere in the list.
    expect(within(screen.getByTestId('ingredient-list')).queryByText(/·/)).toBeNull();
    // Entries without a note reserve no note line; "to taste" keeps its own line.
    expect(screen.queryByTestId('ingredient-hum-oil-note')).toBeNull();
    expect(screen.getByTestId('ingredient-hum-salt-qty').props.children).toBe('to taste');
  });

  it('localizes units and pluralization without translating recipe notes', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
    mockParams = { id: 'ratatouille' };
    await renderWithProviders(<RecipeDetailScreen />);
    // 3 garlic cloves, base servings.
    expect(screen.getByTestId('ingredient-rat-garlic-qty').props.children).toBe('3 dientes');
    expect(screen.getByTestId('ingredient-rat-garlic-note').props.children).toBe('Picados');
    expect(screen.getByTestId('ingredient-rat-eggplant-qty').props.children).toBe('1 unidad');
    expect(screen.getByTestId('ingredient-rat-zucchini-qty').props.children).toBe('2 unidades');
  });

  it('fills progress bars with the soft progressFill token, not primary', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    for (const id of ['ingredients-progressbar-fill', 'steps-progressbar-fill']) {
      const { backgroundColor } = StyleSheet.flatten(screen.getByTestId(id).props.style);
      expect(backgroundColor).toBe(lightColors.progressFill);
      expect(backgroundColor).not.toBe(lightColors.primary);
    }
  });

  it('lays four metadata items out as 4 columns or 2×2 — never 3+1', async () => {
    mockParams = { id: 'paella-valenciana' };
    await renderWithProviders(<RecipeDetailScreen />);
    // Default jest window (750 wide) fits four columns: one row of four.
    const rows = screen.getAllByTestId(/^meta-row-/);
    expect(rows.map((r) => within(r).queryAllByTestId(/^meta-/).length)).not.toContain(1);
  });

  it('keeps checked ingredients when servings change', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    const entry = gazpacho.ingredients[0];
    await fireEvent.press(screen.getByTestId(`ingredient-${entry.id}`));
    await fireEvent.press(screen.getByTestId('serving-increment'));
    expect(screen.getByTestId(`ingredient-${entry.id}`).props.accessibilityState?.checked).toBe(
      true,
    );
  });

  it('completes steps in any order and shows the all-done message', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    const steps = gazpacho.steps;
    expect(screen.queryByTestId('steps-all-done')).toBeNull();
    // Localized affordance hint + progress bar are present.
    expect(screen.getByText('Tap each step to mark it as completed')).toBeTruthy();
    expect(screen.getByTestId('steps-progressbar').props.accessibilityValue?.now).toBe(0);
    // Non-rigid order: complete the LAST step first.
    const last = steps[steps.length - 1];
    await fireEvent.press(screen.getByTestId(`step-${last.id}`));
    expect(screen.getByTestId('steps-progress').props.children).toBe(`1 of ${steps.length}`);
    // Number stays visible and an explicit checkbox marks completion.
    const lastRow = screen.getByTestId(`step-${last.id}`);
    expect(within(lastRow).getByText(String(steps.length))).toBeTruthy();
    expect(screen.getByTestId(`step-${last.id}-check`)).toBeTruthy();
    for (const step of steps.slice(0, -1)) {
      await fireEvent.press(screen.getByTestId(`step-${step.id}`));
    }
    expect(screen.getByTestId('steps-all-done')).toBeTruthy();
    expect(screen.getByTestId('steps-progressbar').props.accessibilityValue?.now).toBe(100);
    await fireEvent.press(screen.getByTestId('steps-reset'));
    expect(screen.queryByTestId('steps-all-done')).toBeNull();
    expect(screen.getByTestId('steps-progress').props.children).toBe(`0 of ${steps.length}`);
  });

  it('renders localized and custom ingredient names with notes', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    // Curated catalog label (localized in the default 'en' test locale).
    expect(screen.getByText('Tomato')).toBeTruthy();
    // Pad thai exercises the custom-name path.
    mockParams = { id: 'pad-thai' };
    await renderWithProviders(<RecipeDetailScreen />);
    expect(screen.getByText('pasta de tamarindo')).toBeTruthy();
  });

  it('falls back to a generic icon for ingredients without a photo', async () => {
    mockParams = { id: 'pad-thai' };
    await renderWithProviders(<RecipeDetailScreen />);
    // Pad thai's custom-name tamarind paste has no catalog photo — generic
    // fallback box. Catalog ingredients (fish sauce, rice noodles) do.
    expect(screen.getByTestId('ingredient-padthai-tamarind-fallback')).toBeTruthy();
    expect(screen.getByTestId('ingredient-padthai-fishsauce-image')).toBeTruthy();
    expect(screen.getByTestId('ingredient-padthai-noodles-image')).toBeTruthy();
  });

  it('syncs the header favorite with FavoritesProvider', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    const heart = screen.getByTestId('detail-favorite');
    expect(heart.props.accessibilityLabel).toBe('Save to favorites');
    await fireEvent.press(heart);
    expect(screen.getByTestId('detail-favorite').props.accessibilityLabel).toBe(
      'Remove from favorites',
    );
    await fireEvent.press(screen.getByTestId('detail-favorite'));
    expect(screen.getByTestId('detail-favorite').props.accessibilityLabel).toBe(
      'Save to favorites',
    );
  });

  it('resets the cooking session when a different recipe opens', async () => {
    mockParams = { id: 'gazpacho' };
    const rendered = await renderWithProviders(<RecipeDetailScreen />);
    await fireEvent.press(screen.getByTestId(`ingredient-${gazpacho.ingredients[0].id}`));
    expect(screen.getByTestId('ingredients-progress').props.children).toBe(
      `1 of ${gazpacho.ingredients.length}`,
    );
    // Navigate to a different recipe — the session resets.
    mockParams = { id: 'pad-thai' };
    await act(async () => {
      rendered.rerender(<RecipeDetailScreen />);
    });
    const padThai = DEMO_RECIPES.find((item) => item.id === 'pad-thai')!;
    expect(screen.getByTestId('ingredients-progress').props.children).toBe(
      `0 of ${padThai.ingredients.length}`,
    );
    expect(screen.getByTestId('serving-count').props.children).toBe(padThai.servings);
  });
});
