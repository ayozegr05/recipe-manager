/**
 * Parse a user-typed quantity into a number — the inverse of
 * `formatQuantity`. Accepts locale decimals ("1,5" / "1.5"), unicode
 * glyphs ("½", "1¾"), ASCII fractions ("1/2") and mixed numbers
 * ("1 1/2", "1½"). Returns undefined for anything ambiguous, empty,
 * non-finite or <= 0 — the whole string must parse, no partial matches.
 */

const GLYPHS: Readonly<Record<string, number>> = {
  '¼': 0.25,
  '½': 0.5,
  '¾': 0.75,
  '⅓': 1 / 3,
  '⅔': 2 / 3,
  '⅛': 0.125,
  '⅜': 0.375,
  '⅝': 0.625,
  '⅞': 0.875,
};

const GLYPH_PATTERN = new RegExp(`^[${Object.keys(GLYPHS).join('')}]$`);
const FRACTION_PATTERN = /^(\d+)\s*\/\s*(\d+)$/;
const MIXED_FRACTION_PATTERN = /^(\d+)\s+(\d+)\s*\/\s*(\d+)$/;
const MIXED_GLYPH_PATTERN = /^(\d+)\s*([¼½¾⅓⅔⅛⅜⅝⅞])$/;

function positiveFinite(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

function parseDecimal(raw: string): number | undefined {
  // Both separators accepted, but never mixed: "1,234.5" is ambiguous.
  if (raw.includes(',') && raw.includes('.')) return undefined;
  const normalized = raw.replace(',', '.');
  if (!/^\d+(\.\d+)?$/.test(normalized)) return undefined;
  return positiveFinite(Number.parseFloat(normalized));
}

function parseFraction(raw: string): number | undefined {
  const match = FRACTION_PATTERN.exec(raw);
  if (!match) return undefined;
  const denominator = Number.parseInt(match[2], 10);
  if (denominator === 0) return undefined;
  return positiveFinite(Number.parseInt(match[1], 10) / denominator);
}

/**
 * @param raw User input, e.g. "0,5", "1/2", "1½", "2 1/4".
 * @returns The positive finite quantity, or undefined when invalid.
 */
export function parseQuantityInput(raw: string): number | undefined {
  const input = raw.trim();
  if (input === '') return undefined;

  // Bare glyph ("½").
  if (GLYPH_PATTERN.test(input)) return GLYPHS[input];

  // Mixed number + fraction: "1 1/2".
  const mixedFraction = MIXED_FRACTION_PATTERN.exec(input);
  if (mixedFraction) {
    const denominator = Number.parseInt(mixedFraction[3], 10);
    if (denominator === 0) return undefined;
    const frac = Number.parseInt(mixedFraction[2], 10) / denominator;
    return positiveFinite(Number.parseInt(mixedFraction[1], 10) + frac);
  }

  // Mixed number + glyph: "1½" / "1 ½".
  const mixedGlyph = MIXED_GLYPH_PATTERN.exec(input);
  if (mixedGlyph) {
    return positiveFinite(Number.parseInt(mixedGlyph[1], 10) + GLYPHS[mixedGlyph[2]]);
  }

  // ASCII fraction ("1/2") or plain decimal/integer.
  return parseFraction(input) ?? parseDecimal(input);
}
