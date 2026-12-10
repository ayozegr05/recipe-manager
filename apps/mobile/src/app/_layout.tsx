import { useFonts } from 'expo-font';
import {
  DarkTheme,
  DefaultTheme,
  Stack,
  ThemeProvider as NavigationThemeProvider,
  type Theme as NavigationTheme,
} from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import {
  Inter_400Regular,
  Inter_500Medium,
  Inter_600SemiBold,
  Inter_700Bold,
} from '@expo-google-fonts/inter';
import { Lora_500Medium, Lora_600SemiBold } from '@expo-google-fonts/lora';
import { FontsProvider } from '@/design-system/fonts';
import { ThemeProvider, useTheme } from '@/design-system/theme/ThemeProvider';
import { I18nProvider, useI18n } from '@/i18n';
import { FavoritesProvider, useFavorites } from '@/features/recipes/lib/FavoritesProvider';

function RootShell() {
  const { colors, mode, isReady: themeReady } = useTheme();
  const { isReady: i18nReady, t } = useI18n();
  const { isReady: favoritesReady } = useFavorites();
  const [fontsLoaded, fontError] = useFonts({
    Inter_400Regular,
    Inter_500Medium,
    Inter_600SemiBold,
    Inter_700Bold,
    Lora_500Medium,
    Lora_600SemiBold,
  });

  // Resilient startup: a font-loading failure degrades to system fonts
  // (AppText falls back gracefully) instead of blocking the app.
  const ready = themeReady && i18nReady && favoritesReady && (fontsLoaded || fontError != null);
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
    <ThemeProvider>
      <I18nProvider>
        <FavoritesProvider>
          <RootShell />
        </FavoritesProvider>
      </I18nProvider>
    </ThemeProvider>
  );
}
