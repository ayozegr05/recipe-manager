import AsyncStorage from '@react-native-async-storage/async-storage';
import { getLocales } from 'expo-localization';
import { I18n } from 'i18n-js';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type PropsWithChildren,
} from 'react';
import { AppState } from 'react-native';
import { withTimeout } from '@/lib/withTimeout';
import { en, type MessageKey } from './locales/en';
import { es } from './locales/es';

/** i18n-js scopes by dotted paths — expand flat 'a.b' keys into nested objects. */
export type CatalogLeaf = string | { one: string; other: string };
export function nest(flat: Record<string, CatalogLeaf>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    const parts = key.split('.');
    let node = root;
    for (const part of parts.slice(0, -1)) {
      const next = (node[part] ??= {});
      if (typeof next !== 'object') {
        // Leaf key reused as a scope prefix — a catalog authoring error
        // that must fail loudly (Hermes runs strict and throws anyway).
        throw new Error(`i18n key collision: "${key}" descends into leaf "${part}"`);
      }
      node = next as Record<string, unknown>;
    }
    node[parts[parts.length - 1]] = value;
  }
  return root;
}

export const i18n = new I18n({ en: nest(en), es: nest(es) });
i18n.defaultLocale = 'en';
i18n.enableFallback = true;

/** 'auto' follows the device language; 'en'/'es' are explicit choices. */
export type LanguagePreference = 'auto' | 'en' | 'es';
export type Locale = 'en' | 'es';

const LANGUAGE_KEY = '@recipme/language-preference';
const SUPPORTED: readonly Locale[] = ['en', 'es'];

/** Maps a device language code (e.g. 'es-MX', 'en-GB') to a supported locale. */
export function resolveLocale(languageCode: string | null | undefined): Locale {
  const base = languageCode?.split('-')[0]?.toLowerCase();
  return SUPPORTED.includes(base as Locale) ? (base as Locale) : 'en';
}

function deviceLocale(): Locale {
  return resolveLocale(getLocales()[0]?.languageCode);
}

/**
 * Bounds the startup wait: a hung storage read falls back to 'auto'
 * rather than blocking the app's first paint forever.
 */
const LOAD_TIMEOUT_MS = 2_000;

/**
 * Non-sensitive preference only. Never throws, always settles:
 * resolves to 'auto' on errors, corrupt values or a hung read.
 */
export async function loadLanguagePreference(
  timeoutMs: number = LOAD_TIMEOUT_MS,
): Promise<LanguagePreference> {
  try {
    const raw = await withTimeout(AsyncStorage.getItem(LANGUAGE_KEY), timeoutMs, null);
    return ['auto', 'en', 'es'].includes(raw ?? '') ? (raw as LanguagePreference) : 'auto';
  } catch {
    return 'auto';
  }
}

async function saveLanguagePreference(pref: LanguagePreference): Promise<void> {
  try {
    await AsyncStorage.setItem(LANGUAGE_KEY, pref);
  } catch {
    // Non-fatal: session value still applies.
  }
}

export interface I18nContextValue {
  locale: Locale;
  preference: LanguagePreference;
  isReady: boolean;
  setPreference: (pref: LanguagePreference) => void;
  /** Translate a message key. `params` feeds %{placeholders} and `count` for plurals. */
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function I18nProvider({ children }: PropsWithChildren) {
  const [preference, setPreferenceState] = useState<LanguagePreference>('auto');
  const [device, setDevice] = useState<Locale>(deviceLocale);
  const [isReady, setIsReady] = useState(false);

  useEffect(() => {
    let mounted = true;
    loadLanguagePreference().then((stored) => {
      if (mounted) {
        setPreferenceState(stored);
        setIsReady(true);
      }
    });
    return () => {
      mounted = false;
    };
  }, []);

  // Android does not restart the app on device-language changes:
  // re-resolve when returning to foreground while preference is 'auto'.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && preference === 'auto') {
        setDevice(deviceLocale());
      }
    });
    return () => sub.remove();
  }, [preference]);

  const locale: Locale = preference === 'auto' ? device : preference;
  i18n.locale = locale;

  const setPreference = useCallback((pref: LanguagePreference) => {
    setPreferenceState(pref);
    saveLanguagePreference(pref).catch(() => {});
  }, []);

  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) => i18n.t(key, params),
    [locale],
  );

  const value = useMemo(
    () => ({ locale, preference, isReady, setPreference, t }),
    [locale, preference, isReady, setPreference, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  const ctx = useContext(I18nContext);
  if (!ctx) throw new Error('useI18n must be used within <I18nProvider>');
  return ctx;
}
