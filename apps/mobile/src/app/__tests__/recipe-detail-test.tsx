import { fireEvent, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '@/features/recipes/data/demo-recipes';
import RecipeDetailScreen from '../recipe/[id]';

let mockParams: Record<string, string> = { id: 'gazpacho' };
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  router: { push: jest.fn(), navigate: jest.fn() },
}));

describe('RecipeDetailScreen (placeholder)', () => {
  beforeEach(() => {
    mockParams = { id: 'gazpacho' };
  });

  it('renders the recipe title, time and coming-soon badge', async () => {
    await renderWithProviders(<RecipeDetailScreen />);
    // The detail shows the recipe's full, untruncated title.
    const recipe = DEMO_RECIPES.find((item) => item.id === 'gazpacho')!;
    expect(screen.getByText(recipe.title)).toBeTruthy();
    expect(screen.getByText('Coming soon')).toBeTruthy();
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

  it('shows a not-found state for unknown ids', async () => {
    mockParams = { id: 'nope' };
    await renderWithProviders(<RecipeDetailScreen />);
    expect(screen.getByText('Recipe not found')).toBeTruthy();
  });
});
