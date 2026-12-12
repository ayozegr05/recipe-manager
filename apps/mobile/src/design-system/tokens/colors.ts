/**
 * Semantic color tokens — approved Mediterranean cookbook palette.
 * Components consume these roles, never raw hex values.
 *
 * Accessibility notes (verified by tokens-test / design-system docs):
 * - light `textSecondary` was darkened from #6B7568 (4.41:1 on
 *   background) to #66705F (4.76:1) to meet WCAG AA for normal text.
 * - light `accent` (#C58B60) is decorative only: 2.66:1 on background,
 *   below the 3:1 non-text threshold. For accent-colored surfaces,
 *   pair `accent` background with `accentText`-role content instead.
 * - `accentOnAccent` text on `accent` backgrounds: 4.74:1 (light) and
 *   8.10:1 (dark) — AA compliant for badges/chips.
 */

export interface ColorScheme {
  /** App background. */
  background: string;
  /** Elevated surface: cards, sheets, inputs. */
  surface: string;
  /** Muted secondary surface: chips, selected rows. */
  surfaceSecondary: string;
  /** Primary brand/action color (buttons, active icons, links). */
  primary: string;
  /** Soft sage fill for progress indicators — ≥3:1 vs the surfaceSecondary track. */
  progressFill: string;
  /** Content rendered on `primary` surfaces. */
  onPrimary: string;
  /** Decorative accent — do not use for text or functional icons. */
  accent: string;
  /** Content rendered on `accent` surfaces (AA pair). */
  onAccent: string;
  /** Warm gold fill of the selected cover-photo star. */
  coverStar: string;
  /** Cover star outline — ≥3:1 vs the surface in both themes. */
  coverStarStroke: string;
  /** Soft gold surface of the cover badge and the thumbnail indicator. */
  coverBadge: string;
  /** Text/symbols on `coverBadge` — AA pair. */
  onCoverBadge: string;
  /** Primary text. */
  text: string;
  /** Secondary/muted text — AA on background and surface. */
  textSecondary: string;
  /** Destructive/error content. */
  error: string;
  /** Content rendered on `error` surfaces. */
  onError: string;
  /** Subtle, decorative borders and dividers. */
  border: string;
  /** Borders that identify interactive areas (inputs): ≥3:1 vs background. */
  borderStrong: string;
  /** Scrim behind modals/overlays. */
  scrim: string;
}

export const lightColors: ColorScheme = {
  background: '#F7F5EF',
  surface: '#FFFFFF',
  surfaceSecondary: '#DDE5D2',
  primary: '#405638',
  progressFill: '#58774E',
  onPrimary: '#FFFFFF',
  accent: '#C58B60',
  onAccent: '#253025',
  coverStar: '#D9A441',
  coverStarStroke: '#70551F', // dark gold — outline reads on light surfaces
  coverBadge: '#F1DEAB',
  onCoverBadge: '#70551F', // ~4.6:1 on coverBadge — AA for badge text/symbols
  text: '#253025',
  textSecondary: '#66705F', // darkened from approved #6B7568 for AA (4.41 → 4.76)
  error: '#9C4A3C',
  onError: '#FFFFFF',
  border: '#E4E0D2',
  borderStrong: '#7E8875',
  scrim: 'rgba(23, 27, 23, 0.4)',
};

export const darkColors: ColorScheme = {
  background: '#171B17',
  surface: '#242A24',
  surfaceSecondary: '#354331',
  primary: '#AFC59A',
  progressFill: '#7FA373',
  onPrimary: '#171B17',
  accent: '#D8A782',
  onAccent: '#171B17',
  coverStar: '#E4B654',
  coverStarStroke: '#F1DEAB', // light gold — outline reads on dark surfaces
  coverBadge: '#4A3A1F', // dark gold keeps the same chromatic identity
  onCoverBadge: '#F1DEAB', // ~7.4:1 on coverBadge — AA for badge text/symbols
  text: '#F1F2EA',
  textSecondary: '#ADB5A9',
  error: '#E09A8B',
  onError: '#171B17',
  border: '#333B33',
  borderStrong: '#6B7A68', // ≥3:1 on background and surface (WCAG non-text)
  scrim: 'rgba(0, 0, 0, 0.55)',
};

export type ThemeMode = 'light' | 'dark';
export type AppearancePreference = ThemeMode | 'system';

export const colorSchemes: Record<ThemeMode, ColorScheme> = {
  light: lightColors,
  dark: darkColors,
};
