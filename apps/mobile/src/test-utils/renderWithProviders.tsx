import { render, type RenderOptions } from '@testing-library/react-native';
import type { PropsWithChildren, ReactElement } from 'react';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { I18nProvider } from '@/i18n';
import { FavoritesProvider } from '@/features/recipes/lib/FavoritesProvider';
import { RecipesProvider } from '@/features/recipes/lib/RecipesProvider';
import { RecipeDraftProvider } from '@/features/recipes/lib/RecipeDraftProvider';
import type { RecipeStore } from '@/features/recipes/lib/local-recipe-store';

function Providers({ children, store }: PropsWithChildren<{ store?: RecipeStore }>) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <FavoritesProvider>
          <RecipesProvider store={store}>
            <RecipeDraftProvider>{children}</RecipeDraftProvider>
          </RecipesProvider>
        </FavoritesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

/** Renders a component inside the app's Theme + I18n + Favorites + Recipes providers. */
export function renderWithProviders(
  ui: ReactElement,
  options?: RenderOptions & { store?: RecipeStore },
) {
  const { store, ...rest } = options ?? {};
  return render(ui, {
    wrapper: (props: PropsWithChildren) => <Providers {...props} store={store} />,
    ...rest,
  });
}
