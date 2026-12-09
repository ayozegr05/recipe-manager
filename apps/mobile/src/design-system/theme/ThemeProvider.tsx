import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react';
import { useColorScheme } from 'react-native';
import * as SystemUI from 'expo-system-ui';
import {
  colorSchemes,
  type AppearancePreference,
  type ColorScheme,
  type ThemeMode,
} from '@/design-system/tokens';
import { loadAppearancePreference, saveAppearancePreference } from './storage';

export interface ThemeContextValue {
  /** User-selected preference: 'light' | 'dark' | 'system'. */
  preference: AppearancePreference;
  /** Effective mode after resolving 'system'. */
  mode: ThemeMode;
  /** Semantic colors for the effective mode. */
  colors: ColorScheme;
  /** True once the persisted preference has been loaded. */
  isReady: boolean;
  setPreference: (preference: AppearancePreference) => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

/**
 * Resolves the effective theme from the user preference + OS setting,
 * persists the choice (best-effort), and keeps the native root view
 * background in sync to avoid flashes outside the React tree.
 *
 * Resilient startup: storage failures fall back to 'system' without
 * throwing — the app always reaches `isReady`.
 */
export function ThemeProvider({ children }: PropsWithChildren) {
  const systemScheme = useColorScheme();
  const [preference, setPreferenceState] = useState<AppearancePreference>('system');
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    let mounted = true;
    loadAppearancePreference().then((stored) => {
      if (mounted) {
        setPreferenceState(stored);
        setIsReady(true);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  const mode: ThemeMode = preference === 'system' ? (systemScheme ?? 'light') : preference;
  const colors = colorSchemes[mode];

  useEffect(() => {
    // Sync the native root background with the resolved theme.
    SystemUI.setBackgroundColorAsync(colors.background).catch(() => {
      // Non-fatal: only affects chrome outside the React tree.
    });
  }, [colors.background]);

  const setPreference = useCallback((next: AppearancePreference) => {
    setPreferenceState(next);
    saveAppearancePreference(next).catch(() => {
      // Persistence failure is non-fatal: the session value still applies.
    });
  }, []);

  const value = useMemo(
    () => ({ preference, mode, colors, isReady, setPreference }),
    [preference, mode, colors, isReady, setPreference],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within <ThemeProvider>');
  return ctx;
}
