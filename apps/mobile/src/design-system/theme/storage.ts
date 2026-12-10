import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AppearancePreference } from '@/design-system/tokens';
import { withTimeout } from '@/lib/withTimeout';

/**
 * Appearance-preference persistence. Stores ONLY the user's theme
 * choice — a non-sensitive preference, never tokens or user data.
 */
const APPEARANCE_KEY = '@recipme/appearance-preference';

const VALID: readonly string[] = ['light', 'dark', 'system'];

/**
 * Bounds the startup wait: a hung storage read falls back to the
 * default rather than blocking the app's first paint forever.
 */
const LOAD_TIMEOUT_MS = 2_000;

/**
 * Resolves to 'system' on storage errors, corrupt values or an
 * over-long pending read — never throws, always settles.
 */
export async function loadAppearancePreference(
  timeoutMs: number = LOAD_TIMEOUT_MS,
): Promise<AppearancePreference> {
  try {
    const raw = await withTimeout(AsyncStorage.getItem(APPEARANCE_KEY), timeoutMs, null);
    return VALID.includes(raw ?? '') ? (raw as AppearancePreference) : 'system';
  } catch {
    return 'system';
  }
}

/** Returns false on storage failure — callers treat it as non-fatal. */
export async function saveAppearancePreference(preference: AppearancePreference): Promise<boolean> {
  try {
    await AsyncStorage.setItem(APPEARANCE_KEY, preference);
    return true;
  } catch {
    return false;
  }
}
