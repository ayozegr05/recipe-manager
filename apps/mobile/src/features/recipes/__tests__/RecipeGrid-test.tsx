import { act, fireEvent, screen } from '@testing-library/react-native';
import { FlatList, StyleSheet } from 'react-native';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { spacing } from '@/design-system/tokens';
import { DEMO_RECIPES } from '../data/demo-recipes';
import { RecipeGrid } from '../components/RecipeGrid';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockPush(...args) },
}));

function renderGrid(recipes = DEMO_RECIPES, listResetKey?: string) {
  return renderWithProviders(
    <RecipeGrid
      recipes={recipes}
      emptyTitle="Empty"
      emptyMessage="Nothing"
      listResetKey={listResetKey}
    />,
  );
}

/** Cards are Pressables — style is a function; resolve it to inspect. */
function cardStyle(title: string) {
  const style = screen.getByRole('button', { name: title }).props.style;
  return StyleSheet.flatten(typeof style === 'function' ? style({ pressed: false }) : style);
}

describe('RecipeGrid', () => {
  beforeEach(() => mockPush.mockClear());

  it('gives every card an equal measured column width', async () => {
    await renderGrid(DEMO_RECIPES.slice(0, 4));
    await fireEvent(screen.getByTestId('recipe-grid'), 'layout', {
      nativeEvent: { layout: { width: 348 } },
    });
    const expected = (348 - spacing.md) / 2; // 168
    for (const recipe of DEMO_RECIPES.slice(0, 4)) {
      expect(cardStyle(recipe.title).width).toBeCloseTo(expected);
    }
  });

  it('keeps a lone last-row card at one column instead of stretching', async () => {
    await renderGrid(DEMO_RECIPES.slice(0, 3));
    await fireEvent(screen.getByTestId('recipe-grid'), 'layout', {
      nativeEvent: { layout: { width: 348 } },
    });
    // The odd card out must render at the same width as the paired ones.
    expect(cardStyle(DEMO_RECIPES[2].title).width).toBeCloseTo(168);
  });

  it('keeps a single result at one column width', async () => {
    await renderGrid(DEMO_RECIPES.slice(0, 1));
    await fireEvent(screen.getByTestId('recipe-grid'), 'layout', {
      nativeEvent: { layout: { width: 348 } },
    });
    expect(cardStyle(DEMO_RECIPES[0].title).width).toBeCloseTo(168);
  });

  it('scrolls back to the top when the reset key changes', async () => {
    const spy = jest.spyOn(FlatList.prototype, 'scrollToOffset');
    const { rerender } = await renderGrid(DEMO_RECIPES, 'all|');
    expect(spy).toHaveBeenCalledTimes(1); // mount
    await act(async () => {
      rerender(
        <RecipeGrid
          recipes={DEMO_RECIPES}
          emptyTitle="Empty"
          emptyMessage="Nothing"
          listResetKey="all|paella"
        />,
      );
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith({ offset: 0, animated: false });
    spy.mockRestore();
  });

  it('navigates to the recipe detail on card press', async () => {
    await renderGrid(DEMO_RECIPES.slice(0, 1));
    await fireEvent.press(screen.getByRole('button', { name: DEMO_RECIPES[0].title }));
    expect(mockPush).toHaveBeenCalledWith({
      pathname: '/recipe/[id]',
      params: { id: DEMO_RECIPES[0].id },
    });
  });

  it('shows the empty state with no results', async () => {
    await renderGrid([]);
    expect(screen.getByText('Empty')).toBeTruthy();
  });
});
