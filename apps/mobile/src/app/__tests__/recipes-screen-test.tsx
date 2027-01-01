import { act, fireEvent, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import RecipesScreen from '../(tabs)/index';

// expo-router: the screen reads ?category=, the grid navigates via
// router.push, and chip taps sync the route param via router.setParams.
const mockPush = jest.fn();
const mockNavigate = jest.fn();
const mockSetParams = jest.fn((params: Record<string, string | undefined>) => {
  // Mirror the router: set keys, drop undefined ones.
  for (const key of Object.keys(params)) {
    if (params[key] === undefined) delete mockRouteParams[key];
    else mockRouteParams[key] = params[key]!;
  }
});
let mockRouteParams: Record<string, string> = {};
jest.mock('expo-router', () => ({
  router: {
    push: (...args: unknown[]) => mockPush(...args),
    navigate: (...args: unknown[]) => mockNavigate(...args),
    setParams: (params: Record<string, string | undefined>) => mockSetParams(params),
  },
  useLocalSearchParams: () => mockRouteParams,
}));

describe('RecipesScreen (collection)', () => {
  beforeEach(() => {
    mockPush.mockClear();
    mockNavigate.mockClear();
    mockSetParams.mockClear();
    mockRouteParams = {};
  });

  it('renders branding, search, import CTA, chips and the full count', async () => {
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('RecipMe')).toBeTruthy();
    expect(screen.getByPlaceholderText('Search')).toBeTruthy();
    expect(screen.getByText('Import from social media')).toBeTruthy();
    expect(screen.getByText('All')).toBeTruthy();
    // Section header: localized title + dynamic count.
    expect(screen.getByText('Recipes')).toBeTruthy();
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('search narrows results and the count follows', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'paella');
    expect(screen.getByText('1 recipe')).toBeTruthy();
    expect(screen.getByText('Paella valenciana')).toBeTruthy();
    expect(screen.queryByText('Hummus')).toBeNull();
  });

  it('search matching is accent-insensitive', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'tiramisu');
    expect(screen.getByText('Tiramisú')).toBeTruthy();
  });

  it('clear button restores the full collection', async () => {
    await renderWithProviders(<RecipesScreen />);
    const input = screen.getByPlaceholderText('Search');
    await fireEvent.changeText(input, 'paella');
    await fireEvent.press(screen.getByLabelText('Cancel'));
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('category chip filters and "All" resets', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByText('Desserts'));
    expect(screen.getByText('2 recipes')).toBeTruthy();
    expect(screen.getByText('Tiramisú')).toBeTruthy();
    expect(screen.queryByText('Paella valenciana')).toBeNull();
    await fireEvent.press(screen.getByText('All'));
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('applies the ?category= param from the categories screen', async () => {
    mockRouteParams = { category: 'tapas' };
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('3 recipes')).toBeTruthy();
    expect(screen.getByText('Hummus')).toBeTruthy();
  });

  it('malformed category params are rejected at the navigation boundary', async () => {
    // Overlong garbage (>64 chars) violates the widened wire format —
    // fail-closed means the param never becomes a filter.
    mockRouteParams = { category: `x${'y'.repeat(64)}` };
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
  });

  it('well-formed unknown category params honestly filter (stale-catalog doctrine)', async () => {
    // Phase 5.1b behavior change: a well-formed but unresolvable id IS
    // applied — the catalog may be stale and recipes referencing the id
    // must stay visible; ignoring the param would hide them. Zero
    // matches is the honest outcome when nothing references the id, and
    // the fallback chip keeps the active filter visibly labeled.
    mockRouteParams = { category: 'not-a-category' };
    await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('No matches')).toBeTruthy();
    expect(screen.getByText('Unknown category')).toBeTruthy();
  });

  it('shows the no-results state for unmatched queries', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.changeText(screen.getByPlaceholderText('Search'), 'sushi');
    expect(screen.getByText('No matches')).toBeTruthy();
  });

  it('card press pushes the recipe detail route', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByRole('button', { name: 'Paella valenciana' }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/recipe/[id]',
      params: { id: 'paella-valenciana' },
    });
  });

  it('pins the chips row out of the screen flex distribution', async () => {
    await renderWithProviders(<RecipesScreen />);
    // Regression: the ScrollView must not shrink (clip) or grow (gap)
    // with the result count — its height is its own content.
    const style = StyleSheet.flatten(screen.getByTestId('category-chips').props.style);
    expect(style.flexGrow).toBe(0);
    expect(style.flexShrink).toBe(0);
  });

  it('re-applies the filter when the category param changes again', async () => {
    mockRouteParams = { category: 'tapas' };
    const { rerender } = await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('3 recipes')).toBeTruthy();
    // A second pick from the categories screen replaces the filter.
    mockRouteParams = { category: 'desserts' };
    await act(async () => {
      rerender(<RecipesScreen />);
    });
    expect(screen.getByText('2 recipes')).toBeTruthy();
    expect(screen.getByText('Tiramisú')).toBeTruthy();
    expect(screen.queryByText('Hummus')).toBeNull();
  });

  it('re-applies the SAME category after the user cleared it via All', async () => {
    // Flow: Categories → Desserts → Recipes taps All → Categories →
    // Desserts again. The deep link only re-triggers because the chip
    // handler synced (cleared) the route param via setParams.
    mockRouteParams = { category: 'desserts' };
    const { rerender } = await renderWithProviders(<RecipesScreen />);
    expect(screen.getByText('2 recipes')).toBeTruthy();

    await fireEvent.press(screen.getByText('All'));
    expect(screen.getByText(`${DEMO_RECIPES.length} recipes`)).toBeTruthy();
    expect(mockSetParams).toHaveBeenCalledWith({ category: undefined });
    expect(mockRouteParams.category).toBeUndefined(); // param consumed

    // Second identical deep link: the param changes undefined → desserts,
    // so the effect applies the filter again.
    mockRouteParams = { category: 'desserts' };
    await act(async () => {
      rerender(<RecipesScreen />);
    });
    expect(screen.getByText('2 recipes')).toBeTruthy();
    expect(screen.getByText('Tiramisú')).toBeTruthy();
  });

  it('syncs the route param when a chip is picked manually', async () => {
    await renderWithProviders(<RecipesScreen />);
    await fireEvent.press(screen.getByText('Mains'));
    expect(mockSetParams).toHaveBeenCalledWith({ category: 'mains' });
  });
});
