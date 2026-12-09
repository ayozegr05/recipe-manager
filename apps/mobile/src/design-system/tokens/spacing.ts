/**
 * Spacing scale — multiples of 4. Consume `spacing.*` instead of
 * arbitrary numeric padding/margin values.
 */
export const spacing = {
  xxs: 2,
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  xxl: 24,
  xxxl: 32,
  huge: 40,
  massive: 48,
} as const;

/** Standard horizontal page gutter. */
export const pageGutter = spacing.lg;
