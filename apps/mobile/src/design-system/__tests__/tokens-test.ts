import { contrastRatio, WCAG_AA } from '@/design-system/a11y/contrast';
import { darkColors, lightColors, type ColorScheme } from '@/design-system/tokens';

/**
 * WCAG AA compliance checks on every semantic pair the components use.
 * Text pairs must reach 4.5:1; borders/icons that identify interactive
 * areas must reach 3:1. `accent` is asserted to be decorative-only in
 * light mode (< 3:1) so it can never silently become functional.
 */

const THEMES: Record<'light' | 'dark', ColorScheme> = {
  light: lightColors,
  dark: darkColors,
};

const TEXT_PAIRS: [keyof ColorScheme, keyof ColorScheme][] = [
  ['text', 'background'],
  ['text', 'surface'],
  ['textSecondary', 'background'],
  ['textSecondary', 'surface'],
  ['onPrimary', 'primary'],
  ['onError', 'error'],
  ['onAccent', 'accent'],
  ['onCoverBadge', 'coverBadge'], // cover badge text/symbols on soft gold
  ['text', 'surfaceSecondary'],
  ['primary', 'background'], // links, functional icons, selected chips
  ['primary', 'surface'],
  ['error', 'background'],
  ['error', 'surface'],
];

const NON_TEXT_PAIRS: [keyof ColorScheme, keyof ColorScheme][] = [
  ['borderStrong', 'background'],
  ['borderStrong', 'surface'],
  ['progressFill', 'surfaceSecondary'], // progress fill vs its track
  ['coverStarStroke', 'surface'], // cover star outline on plain surfaces
  ['coverStarStroke', 'coverBadge'], // cover star outline on the gold badge
];

describe.each(Object.keys(THEMES) as ('light' | 'dark')[])('%s theme color tokens', (theme) => {
  const colors = THEMES[theme];
  it.each(TEXT_PAIRS)('%s on %s meets AA normal-text (4.5:1)', (fg, bg) => {
    expect(contrastRatio(colors[fg], colors[bg])).toBeGreaterThanOrEqual(WCAG_AA.normalText);
  });
  it.each(NON_TEXT_PAIRS)('%s on %s meets AA non-text (3:1)', (fg, bg) => {
    expect(contrastRatio(colors[fg], colors[bg])).toBeGreaterThanOrEqual(WCAG_AA.nonText);
  });
});

it('light accent stays decorative-only (below 3:1 on background)', () => {
  // If a future palette change lifts accent above 3:1 this test should
  // be revisited — the rule exists to prevent accent-colored text/icons.
  expect(contrastRatio(lightColors.accent, lightColors.background)).toBeLessThan(WCAG_AA.nonText);
  // The approved way to use accent: as a surface with onAccent content.
  expect(contrastRatio(lightColors.onAccent, lightColors.accent)).toBeGreaterThanOrEqual(
    WCAG_AA.normalText,
  );
});
