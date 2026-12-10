/**
 * WCAG contrast helpers — used by token tests to assert AA compliance
 * and documented in docs/design/design-system.md.
 */

/** Relative luminance of an #RRGGBB color per WCAG 2.x. */
export function relativeLuminance(hex: string): number {
  const c = hex.replace('#', '');
  const [r, g, b] = [0, 2, 4]
    .map((i) => parseInt(c.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #RRGGBB colors (1–21). */
export function contrastRatio(foreground: string, background: string): number {
  const l1 = Math.max(relativeLuminance(foreground), relativeLuminance(background));
  const l2 = Math.min(relativeLuminance(foreground), relativeLuminance(background));
  return (l1 + 0.05) / (l2 + 0.05);
}

/** AA thresholds: 4.5 normal text, 3.0 large text & non-text UI. */
export const WCAG_AA = { normalText: 4.5, largeText: 3, nonText: 3 } as const;
