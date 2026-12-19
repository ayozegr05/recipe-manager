import { render, type RenderOptions } from '@testing-library/react-native';
import type { PropsWithChildren, ReactElement } from 'react';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { I18nProvider } from '@/i18n';
import { FavoritesProvider } from '@/features/recipes/lib/FavoritesProvider';
import { RecipesProvider } from '@/features/recipes/lib/RecipesProvider';
import { RecipeDraftProvider } from '@/features/recipes/lib/RecipeDraftProvider';
import type { RecipeStore } from '@/features/recipes/lib/local-recipe-store';
import { AuthProvider, type AuthProviderProps } from '@/features/auth/AuthProvider';

type AuthSeams = Pick<AuthProviderProps, 'vault' | 'api' | 'controller' | 'hydrate'>;

function Providers({
  children,
  store,
  auth,
}: PropsWithChildren<{ store?: RecipeStore; auth?: AuthSeams }>) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <FavoritesProvider>
          <RecipesProvider store={store}>
            <RecipeDraftProvider>
              <AuthProvider {...auth}>{children}</AuthProvider>
            </RecipeDraftProvider>
          </RecipesProvider>
        </FavoritesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

/**
 * Renders a component inside the app's Theme + I18n + Favorites + Recipes +
 * Auth providers. `auth` injects a vault/api/controller double (default:
 * the real vault over the jest SecureStore/AsyncStorage mocks, no network).
 */
export function renderWithProviders(
  ui: ReactElement,
  options?: RenderOptions & { store?: RecipeStore; auth?: AuthSeams },
) {
  const { store, auth, ...rest } = options ?? {};
  return render(ui, {
    wrapper: (props: PropsWithChildren) => <Providers {...props} store={store} auth={auth} />,
    ...rest,
  });
}
