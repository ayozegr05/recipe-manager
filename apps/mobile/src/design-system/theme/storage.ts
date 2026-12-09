import AsyncStorage from '@react-native-async-storage/async-storage';
import type { AppearancePreference } from '@/design-system/tokens';

/**
 * Appearance-preference persistence. Stores ONLY the user's theme
 * choice — a non-sensitive preference, never tokens or user data.
 */
const APPEARANCE_KEY = '@recipme/appearance-preference';

const VALID: readonly string[] = ['light', 'dark', 'system'];

/** Resolves to 'system' on storage errors or corrupt values — never throws. */
export async function loadAppearancePreference(): Promise<AppearancePreference> {
  try {
    const raw = await AsyncStorage.getItem(APPEARANCE_KEY);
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
