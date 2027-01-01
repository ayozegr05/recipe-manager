import { useFonts } from 'expo-font';
import {
  DarkTheme,
  DefaultTheme,
  Stack,
  ThemeProvider as NavigationThemeProvider,
  type Theme as NavigationTheme,
} from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import {
  Inter_400Regular,
  Inter_500Medium,
  Inter_600SemiBold,
  Inter_700Bold,
} from '@expo-google-fonts/inter';
import { Lora_500Medium, Lora_600SemiBold } from '@expo-google-fonts/lora';
import { FontsProvider, useFontReadiness } from '@/design-system/fonts';
import { ThemeProvider, useTheme } from '@/design-system/theme/ThemeProvider';
import { I18nProvider, useI18n } from '@/i18n';
import { FavoritesProvider, useFavorites } from '@/features/recipes/lib/FavoritesProvider';
import { RecipesProvider, useRecipes } from '@/features/recipes/lib/RecipesProvider';
import { RecipeDraftProvider } from '@/features/recipes/lib/RecipeDraftProvider';
import { AuthProvider } from '@/features/auth/AuthProvider';
import { CategoriesProvider } from '@/features/categories/lib/CategoriesProvider';

/**
 * The root stack is anchored on the guest-first tab navigator: `(tabs)` is
 * always rendered underneath modal/deep-linked flows, so cold starts land on
 * the recipe collection and the auth modal always has somewhere to dismiss to.
 */
export const unstable_settings = { anchor: '(tabs)' };

function RootShell() {
  const { colors, mode, isReady: themeReady } = useTheme();
  const { isReady: i18nReady, t } = useI18n();
  const { isReady: favoritesReady } = useFavorites();
  const { status: recipesStatus } = useRecipes();
  const [fontsLoaded, fontError] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
    Lora_500Medium,
    Lora_600SemiBold,
  });

  // Resilient startup: a font-loading failure (or a load that never
  // settles within the bound) degrades to system fonts — AppText and
  // TextInput fall back gracefully — instead of blocking the app.
  const fontsReady = useFontReadiness(fontsLoaded || fontError != null);
  const ready =
    themeReady && i18nReady && favoritesReady && recipesStatus !== 'loading' && fontsReady;
  if (!ready) return null;

  const navBase = mode === 'dark' ? DarkTheme : DefaultTheme;
  const navigationTheme: NavigationTheme = {
    ...navBase,
    colors: {
      ...navBase.colors,
      primary: colors.primary,
      background: colors.background,
      card: colors.surface,
      text: colors.text,
      border: colors.border,
    },
  };

  return (
    <FontsProvider loaded={fontsLoaded}>
      <NavigationThemeProvider value={navigationTheme}>
        <StatusBar style={mode === 'dark' ? 'light' : 'dark'} />
        <Stack
          screenOptions={{
            headerStyle: { backgroundColor: colors.background },
            headerTintColor: colors.text,
            headerTitleStyle: { fontFamily: fontsLoaded ? 'Lora_600SemiBold' : undefined },
            contentStyle: { backgroundColor: colors.background },
          }}
        >
          <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
          <Stack.Screen name="recipe/[id]" options={{ title: t('recipeDetail.title') }} />
          <Stack.Screen
            name="recipe/form"
            options={{ title: t('recipeEditor.title'), presentation: 'modal' }}
          />
          <Stack.Screen
            name="recipe/preview"
            options={{ title: t('recipeEditor.previewTitle'), presentation: 'modal' }}
          />
          <Stack.Screen name="(auth)" options={{ headerShown: false, presentation: 'modal' }} />
          <Stack.Screen name="credits" options={{ title: t('credits.title') }} />
          <Stack.Screen
            name="settings/account"
            options={{ title: t('settings.accountScreen.title') }}
          />
          <Stack.Screen
            name="settings/manage-photos"
            options={{ title: t('settings.managePhotos.title') }}
          />
          <Stack.Screen
            name="dev/design-system"
            options={{ title: t('dev.showcase.title'), presentation: 'modal' }}
          />
        </Stack>
      </NavigationThemeProvider>
    </FontsProvider>
  );
}

export default function RootLayout() {
  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <ThemeProvider>
        <I18nProvider>
          <AuthProvider>
            <CategoriesProvider>
              <RecipesProvider>
                <FavoritesProvider>
                  <RecipeDraftProvider>
                    <RootShell />
                  </RecipeDraftProvider>
                </FavoritesProvider>
              </RecipesProvider>
            </CategoriesProvider>
          </AuthProvider>
        </I18nProvider>
      </ThemeProvider>
    </GestureHandlerRootView>
  );
}
