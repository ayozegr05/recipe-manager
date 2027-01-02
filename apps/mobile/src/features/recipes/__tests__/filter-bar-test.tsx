// React act environment before the reconciler initializes.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import { createLocalRecipeStore } from '@/features/recipes/lib/local-recipe-store';
import { useRecipes } from '@/features/recipes/lib/RecipesProvider';
import type { LocalRecipe } from '@/features/recipes/data/local-recipe';
import RecipesScreen from '../../../app/(tabs)/index';

/**
 * Probe exposing the provider's sanctioned write path to the test —
 * mutations must flow exactly as production writes do (never a direct
 * store bypass, which the provider is not subscribed to).
 */
let probeSave: ((recipe: LocalRecipe) => Promise<unknown>) | null = null;
function ProviderProbe() {
  const { saveLocalRecipe } = useRecipes();
  probeSave = (recipe) => saveLocalRecipe(recipe);
  return null;
}

/**
 * E5S UI integration — FilterBar wired into the cookbook screen against
 * the REAL providers (favorites, recipes, i18n). Sort-order correctness
 * itself is pinned exhaustively in sort-test.ts; here the wiring, the
 * combination semantics, the reset affordance, empty-state copies and
 * the mutation-recompute invariant are verified end to end.
 */

const mockPush = jest.fn();
const mockSetParams = jest.fn((params: Record<string, string | undefined>) => {
  for (const key of Object.keys(params)) {
    if (params[key] === undefined) delete mockRouteParams[key];
    else mockRouteParams[key] = params[key]!;
  }
});
let mockRouteParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  router: {
    push: (...args: unknown[]) => mockPush(...args),
    navigate: jest.fn(),
    setParams: (params: Record<string, string | undefined>) => mockSetParams(params),
  },
  useLocalSearchParams: () => mockRouteParams,
}));

const DEMO_COUNT = DEMO_RECIPES.length;
const FAVORITES_KEY = '@recipme/demo-favorites';
const LANGUAGE_KEY = '@recipme/language-preference';

/**
 * Extracts the demo titles in tree order using text queries — robust to
 * card internal structure: every demo title renders exactly once.
 */
function titlesInTreeOrder(titles: readonly string[]): string[] {
  const tree = screen.toJSON();
  const order: string[] = [];
  const walk = (node: unknown): void => {
    if (node == null || typeof node !== 'object') return;
    const n = node as { children?: unknown[] };
    if (Array.isArray(n.children)) {
      for (const child of n.children) {
        if (typeof child === 'string' && titles.includes(child)) order.push(child);
        else walk(child);
      }
    }
  };
  walk(tree);
  return order;
}

beforeEach(async () => {
  mockPush.mockClear();
  mockSetParams.mockClear();
  mockRouteParams = {};
  await AsyncStorage.clear();
});

describe('FilterBar — presence and favorites toggle', () => {
  it('renders the three controls with accessible labels', async () => {
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByTestId('filter-favorites-toggle')).toBeTruthy();
    expect(screen.getByTestId('filter-sort-button')).toBeTruthy();
    expect(screen.getByTestId('filter-advanced-button')).toBeTruthy();
    expect(screen.getByText('Favorites')).toBeTruthy();
    expect(screen.getByText('Most recent')).toBeTruthy();
    expect(screen.getByText('Filters')).toBeTruthy();
  });

  it('favorites-only shows only favorite recipes — state restored on untoggle', async () => {
    await AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(['hummus', 'gazpacho']));
    await renderWithProviders(<RecipesScreen />);
    await waitFor(() => expect(screen.getByText(`${DEMO_COUNT} recipes`)).toBeTruthy());

    await fireEvent.press(screen.getByTestId('filter-favorites-toggle'));
    await waitFor(() => expect(screen.getByText('2 recipes')).toBeTruthy());
    expect(screen.getByText('Hummus')).toBeTruthy();
    expect(screen.getByText('Gazpacho andaluz')).toBeTruthy();
    expect(screen.queryByText('Paella valenciana')).toBeNull();
    // The toggle exposes its selected state accessibly.
    expect(screen.getByTestId('filter-favorites-toggle').props.accessibilityState.selected).toBe(
      true,
    );

    await fireEvent.press(screen.getByTestId('filter-favorites-toggle'));
    await waitFor(() => expect(screen.getByText(`${DEMO_COUNT} recipes`)).toBeTruthy());
  });

  it('favorites-only with zero favorites surfaces the honest no-results state', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-favorites-toggle'));
    await waitFor(() => expect(screen.getByText('No matches')).toBeTruthy());
    expect(screen.getByText('Try a different search or adjust the filters.')).toBeTruthy();
    // Never the empty-collection copy — the collection is NOT empty.
    expect(screen.queryByText('Your recipe collection will appear here.')).toBeNull();
  });
});

describe('FilterBar — sort control', () => {
  it('applies alphabetical ordering to the grid', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-sort-button'));
    await fireEvent.press(screen.getByTestId('filter-sort-option-title'));

    const ordered = titlesInTreeOrder(DEMO_RECIPES.map((r) => r.title));
    expect(ordered.length).toBe(DEMO_COUNT);
    const sortedCopy = [...ordered].sort((a, b) =>
      new Intl.Collator('en', { sensitivity: 'base' }).compare(a, b),
    );
    expect(ordered).toEqual(sortedCopy);
    // The chip now carries the selected sort label.
    expect(screen.getByText('Alphabetical')).toBeTruthy();
  });

  it('applies shortest-time ordering — fastest recipe first', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-sort-button'));
    await fireEvent.press(screen.getByTestId('filter-sort-option-time'));

    const ordered = titlesInTreeOrder(DEMO_RECIPES.map((r) => r.title));
    // Guacamole (10 min) is the fastest demo recipe — strictly first.
    expect(ordered[0]).toBe('Guacamole');
    // Minutes ascend along the whole ordering.
    const minutesOf = new Map(DEMO_RECIPES.map((r) => [r.title, r.minutes]));
    const minutes = ordered.map((title) => minutesOf.get(title)!);
    for (let i = 1; i < minutes.length; i++) {
      expect(minutes[i]).toBeGreaterThanOrEqual(minutes[i - 1]);
    }
  });

  it('sort sheet dismisses by overlay and exposes radio state', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-sort-button'));
    const recentOption = screen.getByTestId('filter-sort-option-recent');
    expect(recentOption.props.accessibilityState.selected).toBe(true);
    expect(recentOption.props.accessibilityRole).toBe('radio');
    await fireEvent.press(screen.getByLabelText('Close'));
    expect(screen.queryByTestId('filter-sort-option-recent')).toBeNull();
  });
});

describe('FilterBar — advanced filters', () => {
  it('difficulty easy filters to exactly the easy demo recipes', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-advanced-button'));
    await fireEvent.press(screen.getByTestId('filter-difficulty-easy'));
    await fireEvent.press(screen.getByTestId('filter-advanced-done'));

    // Easy demos: Hummus, Guacamole, Gazpacho, Ensalada griega, Tortitas.
    await waitFor(() => expect(screen.getByText('5 recipes')).toBeTruthy());
    expect(screen.getByText('Hummus')).toBeTruthy();
    expect(screen.queryByText('Paella valenciana')).toBeNull();
    // Active count surfaces on the chip.
    expect(screen.getByText('Filters (1)')).toBeTruthy();
  });

  it('max-time 15 minutes is an inclusive upper bound', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-advanced-button'));
    await fireEvent.press(screen.getByTestId('filter-time-15'));
    await fireEvent.press(screen.getByTestId('filter-advanced-done'));

    // ≤15 min: Guacamole (10), Hummus (15), Ensalada griega (15).
    await waitFor(() => expect(screen.getByText('3 recipes')).toBeTruthy());
    expect(screen.getByText('Guacamole')).toBeTruthy();
    expect(screen.queryByText('Gazpacho andaluz')).toBeNull(); // 20 min
  });

  it('difficulty and time combine by intersection', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-advanced-button'));
    await fireEvent.press(screen.getByTestId('filter-difficulty-easy'));
    await fireEvent.press(screen.getByTestId('filter-time-15'));
    await fireEvent.press(screen.getByTestId('filter-advanced-done'));

    // easy ∩ ≤15min: Guacamole, Hummus, Ensalada griega — Tortitas
    // (25 min) drops out despite being easy.
    await waitFor(() => expect(screen.getByText('3 recipes')).toBeTruthy());
    expect(screen.queryByText('Tortitas')).toBeNull();
    expect(screen.getByText('Filters (2)')).toBeTruthy();
  });

  it('deselecting a preset clears just that dimension', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByTestId('filter-advanced-button'));
    await fireEvent.press(screen.getByTestId('filter-time-15'));
    await fireEvent.press(screen.getByTestId('filter-time-15'));
    await fireEvent.press(screen.getByTestId('filter-advanced-done'));
    await waitFor(() => expect(screen.getByText(`${DEMO_COUNT} recipes`)).toBeTruthy());
  });
});

describe('FilterBar — clear filters affordance', () => {
  it('appears only with active filters and resets every dimension', async () => {
    await AsyncStorage.setItem(FAVORITES_KEY, JSON.stringify(['hummus']));
    await renderWithProviders(<RecipesScreen />);
    expect(screen.queryByTestId('filter-clear-button')).toBeNull();

    // Activate query + favorites + difficulty.
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'pollo');
    await fireEvent.press(screen.getByTestId('filter-favorites-toggle'));
    await fireEvent.press(screen.getByTestId('filter-advanced-button'));
    await fireEvent.press(screen.getByTestId('filter-difficulty-easy'));
    await fireEvent.press(screen.getByTestId('filter-advanced-done'));
    await waitFor(() => expect(screen.getByTestId('filter-clear-button')).toBeTruthy());

    await fireEvent.press(screen.getByTestId('filter-clear-button'));
    await waitFor(() => expect(screen.getByText(`${DEMO_COUNT} recipes`)).toBeTruthy());
    // Query cleared, favorites untoggled, difficulty reset.
    expect(screen.getByPlaceholderText('Search').props.value).toBe('');
    expect(screen.getByTestId('filter-favorites-toggle').props.accessibilityState.selected).toBe(
      false,
    );
    expect(screen.queryByText('Filters (1)')).toBeNull();
    expect(screen.queryByTestId('filter-clear-button')).toBeNull();
  });
});

describe('E5S.8 — empty-state copies per locale', () => {
  it('no-results copy renders in Spanish under the es locale', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Buscar'), 'sushi');
    await waitFor(() => expect(screen.getByText('Sin resultados')).toBeTruthy());
    expect(screen.getByText('Prueba otra búsqueda o ajusta los filtros.')).toBeTruthy();
    // Zero raw i18n keys anywhere on the empty surface.
    expect(screen.queryByText('recipes.noResults.title')).toBeNull();
  });

  it('filter controls render in Spanish', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('Favoritos')).toBeTruthy();
    expect(screen.getByText('Recientes')).toBeTruthy();
    expect(screen.getByText('Filtros')).toBeTruthy();
  });

  it('ingredient catalog search matches through the localized display name', async () => {
    // English locale: 'chicken' hits Paella valenciana ONLY via its
    // catalog ingredient display name — the title/description carry no
    // English 'chicken' (the description says 'pollo'), so this match
    // proves the resolver corpus end to end.
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'chicken');
    await waitFor(() => expect(screen.getByText('Paella valenciana')).toBeTruthy());
    expect(screen.getByText('1 recipe')).toBeTruthy();
    expect(screen.queryByText('Pad thai')).toBeNull();
  });
});

describe('E5S.11 — collection mutation mid-filter recomputes consistently', () => {
  it('a newly saved matching recipe appears under the active filter without tearing', async () => {
    const store = createLocalRecipeStore();
    probeSave = null;
    await renderWithProviders(
      <>
        <ProviderProbe />
        <RecipesScreen />
      </>,
      { store },
    );

    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'xyzzy-unique');
    await waitFor(() => expect(screen.getByText('No matches')).toBeTruthy());

    // The collection mutates underneath the active filter through the
    // provider's sanctioned write path — the same commit machinery a
    // sync echo lands on. The pipeline must recompute, never tear.
    expect(probeSave).not.toBeNull();
    await act(async () => {
      await probeSave!({
        id: 'local-test-mutation',
        title: 'xyzzy-unique stew',
        categoryId: 'mains',
        prepMinutes: 10,
        cookMinutes: 20,
        minutes: 30,
        difficulty: 'easy',
        servings: 2,
        photos: [],
        ingredients: [{ id: 'i1', customName: 'salt', toTaste: true }],
        steps: [{ id: 's1', text: 'cook' }],
        tags: [],
        createdAt: '2024-01-01T00:00:00.000Z',
        updatedAt: '2024-01-01T00:00:00.000Z',
      });
    });

    await waitFor(() => expect(screen.getByText('xyzzy-unique stew')).toBeTruthy());
    expect(screen.queryByText('No matches')).toBeNull();
    expect(screen.getByText('1 recipe')).toBeTruthy();
  });
});
