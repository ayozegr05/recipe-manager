import { fireEvent, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { DEMO_RECIPES } from '../data/demo-recipes';
import { RecipeCard } from '../components/RecipeCard';

const recipe = DEMO_RECIPES[0]; // Paella valenciana

describe('RecipeCard', () => {
  it('renders title and preparation time', async () => {
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={jest.fn()} />);
    expect(screen.getByText('Paella valenciana')).toBeTruthy();
    expect(screen.getByText('60 min')).toBeTruthy();
  });

  it('exposes the card as a button labelled by the recipe title', async () => {
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={jest.fn()} />);
    const card = screen.getByRole('button', { name: 'Paella valenciana' });
    await fireEvent.press(card);
    // Card press is the navigation action — tested via onPress spy below.
  });

  it('reserves two lines for the title so meta rows align across cards', async () => {
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={jest.fn()} />);
    const title = screen.getByText('Paella valenciana');
    expect(title.props.numberOfLines).toBe(2);
    // Reserved block, not content height — keeps every card aligned.
    expect(StyleSheet.flatten(title.props.style).minHeight).toBeGreaterThan(0);
    // Full title stays available to assistive tech (a11y label on the card).
    expect(screen.getByRole('button', { name: 'Paella valenciana' })).toBeTruthy();
  });

  it('fires onPress (navigation) when the card is pressed', async () => {
    const onPress = jest.fn();
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={onPress} />);
    await fireEvent.press(screen.getByRole('button', { name: 'Paella valenciana' }));
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('favorite action is a separate button with add/remove labels', async () => {
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={jest.fn()} />);

    const add = await screen.findByRole('button', {
      name: 'Save to favorites: Paella valenciana',
    });
    expect(add.props.accessibilityState.selected).toBe(false);

    await fireEvent.press(add);

    const remove = await screen.findByRole('button', {
      name: 'Remove from favorites: Paella valenciana',
    });
    expect(remove.props.accessibilityState.selected).toBe(true);
  });

  it('clamps long titles to two lines while keeping the full title accessible', async () => {
    const longTitle =
      'Gazpacho andaluz tradicional con tomates maduros, pepino, pimiento verde y aceite de oliva virgen extra';
    await renderWithProviders(
      <RecipeCard recipe={{ ...recipe, title: longTitle }} onPress={jest.fn()} />,
    );
    // Truncation is configured on the title text — native layout decides
    // where the ellipsis lands; this asserts the contract, not the crop.
    const title = screen.getByText(longTitle);
    expect(title.props.numberOfLines).toBe(2);
    // The full title stays available as the card's accessibility label.
    expect(screen.getByRole('button', { name: longTitle })).toBeTruthy();
    // Meta row (time + favorite) still renders below the clamped title.
    expect(screen.getByText('60 min')).toBeTruthy();
    // Favorite label depends on persisted state across this suite's tests;
    // the full title must be part of it either way.
    expect(
      screen.getByRole('button', { name: new RegExp(`favorites: .+${longTitle.slice(-30)}`) }),
    ).toBeTruthy();
  });

  it('sizes the photo at 4:3 from the measured card width', async () => {
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={jest.fn()} />);
    await fireEvent(screen.getByTestId('card-image-wrap'), 'layout', {
      nativeEvent: { layout: { width: 168, height: 0 } },
    });
    const style = StyleSheet.flatten(screen.getByTestId('card-image').props.style);
    expect(style.height).toBeCloseTo(126); // 168 * 3/4
    expect(style.width).toBe('100%');
  });

  it('image fallback keeps the same measured 4:3 box', async () => {
    await renderWithProviders(<RecipeCard recipe={recipe} onPress={jest.fn()} />);
    await fireEvent(screen.getByTestId('card-image-wrap'), 'layout', {
      nativeEvent: { layout: { width: 168, height: 0 } },
    });
    await fireEvent(screen.getByTestId('card-image'), 'error');
    const fallback = await screen.findByTestId('card-image-fallback');
    expect(StyleSheet.flatten(fallback.props.style).height).toBeCloseTo(126);
  });
});
