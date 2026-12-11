import type { MeasurementUnit } from '@recipe-manager/shared';

/**
 * Pure quantity scaling + formatting for the serving adjuster.
 * All math runs against the recipe's BASE quantities — never against an
 * already-rounded display value — so repeated serving changes can't
 * accumulate rounding error.
 */

/** Serving bounds for the demo experience. */
export const MIN_SERVINGS = 1;
export const MAX_SERVINGS = 12;

/** Serving bounds for the demo experience. */
export function clampServings(value: number): number {
  if (!Number.isFinite(value)) return MIN_SERVINGS;
  return Math.min(MAX_SERVINGS, Math.max(MIN_SERVINGS, Math.round(value)));
}

/**
 * Scale a base quantity to the selected servings.
 * `adjusted = base × selected / baseServings`. Returns undefined for
 * missing/non-numeric inputs — callers keep non-numeric entries
 * (e.g. "to taste") unchanged.
 */
export function scaleQuantity(
  baseQuantity: number | undefined,
  selectedServings: number,
  baseServings: number,
): number | undefined {
  if (baseQuantity == null || !Number.isFinite(baseQuantity)) return undefined;
  if (!Number.isFinite(selectedServings) || !Number.isFinite(baseServings) || baseServings <= 0) {
    return undefined;
  }
  const scaled = (baseQuantity * selectedServings) / baseServings;
  if (!Number.isFinite(scaled) || scaled <= 0) return undefined;
  return scaled;
}

/**
 * Round a scaled quantity for display: integers and simple fractions
 * stay exact (0.5, 0.25, 0.75, thirds…), everything else goes to one
 * decimal. Never returns NaN/Infinity/negative.
 */
export function displayQuantity(scaled: number): number {
  if (!Number.isFinite(scaled) || scaled <= 0) return 0;
  const quarter = Math.round(scaled * 4) / 4;
  // Prefer quarter-unit precision when it matches (0.5, 1.25, 2.75…).
  if (Math.abs(quarter - scaled) < 1e-9) return quarter;
  return Math.round(scaled * 10) / 10;
}

/** Discrete culinary units that read naturally as fractions (eggs, spoons, cups). */
const FRACTIONABLE_UNITS: ReadonlySet<string> = new Set(['unit', 'tsp', 'tbsp', 'cup', 'pinch']);

/** Exact fraction glyphs — matched with a tight epsilon, never approximated. */
const FRACTION_GLYPHS: ReadonlyArray<readonly [number, string]> = [
  [0.25, '¼'],
  [1 / 3, '⅓'],
  [0.5, '½'],
  [2 / 3, '⅔'],
  [0.75, '¾'],
];

const FRACTION_EPSILON = 1e-6;

/**
 * Cook-style fraction rendering — only when the scaled value lands
 * exactly on a common fraction (quarters, thirds). Anything else falls
 * back to decimals; we never show an approximation as an exact glyph.
 */
function formatFraction(scaled: number): string | undefined {
  const integer = Math.floor(scaled);
  const fraction = scaled - integer;
  for (const [value, glyph] of FRACTION_GLYPHS) {
    if (Math.abs(fraction - value) < FRACTION_EPSILON) {
      return integer > 0 ? `${integer}${glyph}` : glyph;
    }
  }
  return undefined;
}

/**
 * Format a quantity for the active locale. Discrete culinary units
 * (unit/tsp/tbsp/cup/pinch) prefer exact fraction glyphs (¼, ½, ⅓…);
 * weights and volumes (g/ml…) keep locale-aware decimals via Intl.
 * A positive quantity never renders as zero — tiny values fall back to
 * two decimals.
 */
export function formatQuantity(scaled: number, locale: string, unit?: MeasurementUnit): string {
  if (!Number.isFinite(scaled) || scaled <= 0) return '0';
  if (unit && FRACTIONABLE_UNITS.has(unit)) {
    const fraction = formatFraction(scaled);
    if (fraction) return fraction;
  }
  const display = displayQuantity(scaled);
  if (display > 0) {
    return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(display);
  }
  // Positive but below one-decimal rounding — keep it visible.
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(scaled);
}
