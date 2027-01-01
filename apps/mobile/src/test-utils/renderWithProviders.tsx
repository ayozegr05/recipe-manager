import { render, type RenderOptions } from '@testing-library/react-native';
import type { PropsWithChildren, ReactElement } from 'react';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { I18nProvider } from '@/i18n';
import { FavoritesProvider } from '@/features/recipes/lib/FavoritesProvider';
import { RecipesProvider } from '@/features/recipes/lib/RecipesProvider';
import { RecipeDraftProvider } from '@/features/recipes/lib/RecipeDraftProvider';
import type { RecipeStore } from '@/features/recipes/lib/local-recipe-store';
import { AuthProvider, type AuthProviderProps } from '@/features/auth/AuthProvider';
import {
  CategoriesProvider,
  type CategoriesProviderProps,
} from '@/features/categories/lib/CategoriesProvider';

type AuthSeams = Pick<AuthProviderProps, 'vault' | 'api' | 'controller' | 'hydrate'>;
type CategoriesSeams = Pick<CategoriesProviderProps, 'auth' | 'api' | 'cacheStoreFactory'>;

function Providers({
  children,
  store,
  auth,
  categories,
}: PropsWithChildren<{ store?: RecipeStore; auth?: AuthSeams; categories?: CategoriesSeams }>) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <FavoritesProvider>
          <RecipesProvider store={store}>
            <RecipeDraftProvider>
              <AuthProvider {...auth}>
                <CategoriesProvider {...categories}>{children}</CategoriesProvider>
              </AuthProvider>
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
  options?: RenderOptions & { store?: RecipeStore; auth?: AuthSeams; categories?: CategoriesSeams },
) {
  const { store, auth, categories, ...rest } = options ?? {};
  return render(ui, {
    wrapper: (props: PropsWithChildren) => (
      <Providers {...props} store={store} auth={auth} categories={categories} />
    ),
    ...rest,
  });
}
