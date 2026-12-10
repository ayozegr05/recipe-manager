import { render, type RenderOptions } from '@testing-library/react-native';
import type { PropsWithChildren, ReactElement } from 'react';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { I18nProvider } from '@/i18n';
import { FavoritesProvider } from '@/features/recipes/lib/FavoritesProvider';

function Providers({ children }: PropsWithChildren) {
  return (
    <ThemeProvider>
      <I18nProvider>
        <FavoritesProvider>{children}</FavoritesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}

/** Renders a component inside the app's Theme + I18n + Favorites providers. */
export function renderWithProviders(ui: ReactElement, options?: RenderOptions) {
  return render(ui, { wrapper: Providers, ...options });
}
