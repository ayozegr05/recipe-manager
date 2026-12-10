/**
 * Pure quantity scaling + formatting for the serving adjuster.
 * All math runs against the recipe's BASE quantities — never against an
 * already-rounded display value — so repeated serving changes can't
 * accumulate rounding error.
 */

/** Serving bounds for the demo experience. */
export const MIN_SERVINGS = 1;
export const MAX_SERVINGS = 12;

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
  // Avoid -0 and floating-point noise (e.g. 0.30000000000000004).
  return scaled === 0 ? 0 : scaled;
}

/**
 * Round a scaled quantity for display: integers and simple fractions
 * stay exact (0.5, 0.25, 0.75, thirds…), everything else goes to one
 * decimal. Never returns NaN/Infinity/negative/zero.
 */
export function displayQuantity(scaled: number): number {
  if (!Number.isFinite(scaled) || scaled <= 0) return 0;
  const quarter = Math.round(scaled * 4) / 4;
  // Prefer quarter-unit precision when it matches (0.5, 1.25, 2.75…).
  if (Math.abs(quarter - scaled) < 1e-9) return quarter;
  return Math.round(scaled * 10) / 10;
}

/**
 * Format a quantity for the active locale. Fractions render as decimals
 * under the locale's decimal separator (Intl handles grouping + symbol).
 * Values are already display-rounded via displayQuantity.
 */
export function formatQuantity(scaled: number, locale: string): string {
  const display = displayQuantity(scaled);
  if (!Number.isFinite(display) || display <= 0) return '0';
  return new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(display);
}
