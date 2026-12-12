/**
 * Parse a user-typed quantity into a number — the inverse of
 * `formatQuantity`. Accepts locale decimals ("1,5" / "1.5"), unicode
 * glyphs ("½", "1¾"), ASCII fractions ("1/2") and mixed numbers
 * ("1 1/2", "1½") and a closed list of unambiguous words in Spanish and
 * English ("medio", "un cuarto", "half", "a quarter", "1 y medio").
 * Returns undefined for anything ambiguous, empty, non-finite or <= 0 —
 * the whole string must parse, no partial matches. No inference, no AI.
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

/** Quick-entry fractions offered as buttons in the ingredient sheet. */
export const QUICK_FRACTIONS = ['¼', '⅓', '½', '⅔', '¾'] as const;

/**
 * Closed vocabulary of fraction words (accent-stripped, lowercase). Bare
 * "cuarto"/"quarter" are intentionally absent: they need the article.
 */
const WORD_FRACTIONS: Readonly<Record<string, number>> = {
  medio: 0.5,
  media: 0.5,
  'un medio': 0.5,
  'una media': 0.5,
  half: 0.5,
  'a half': 0.5,
  'one half': 0.5,
  'un cuarto': 0.25,
  'a quarter': 0.25,
  'one quarter': 0.25,
  'un tercio': 1 / 3,
  'a third': 1 / 3,
  'one third': 1 / 3,
  'dos tercios': 2 / 3,
  'two thirds': 2 / 3,
  'tres cuartos': 0.75,
  'three quarters': 0.75,
};

const WORD_FRACTION_ALTERNATION = Object.keys(WORD_FRACTIONS)
  .sort((a, b) => b.length - a.length)
  .join('|');
const MIXED_WORD_PATTERN = new RegExp(`^(\\d+)\\s+(?:y|and)\\s+(${WORD_FRACTION_ALTERNATION})$`);

function normalizeWords(raw: string): string {
  return raw.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();
}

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

  // Fraction words ("medio", "a quarter") and "1 y medio" / "2 and a half".
  const words = normalizeWords(input);
  const word = WORD_FRACTIONS[words];
  if (word !== undefined) return word;
  const mixedWord = MIXED_WORD_PATTERN.exec(words);
  if (mixedWord) {
    const whole = Number.parseInt(mixedWord[1], 10);
    // "0 y medio" is a roundabout way to say "medio" — keep the form strict.
    if (whole < 1) return undefined;
    return positiveFinite(whole + (WORD_FRACTIONS[mixedWord[2]] ?? 0));
  }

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

const INTEGER_WITH_OPTIONAL_GLYPH = new RegExp(`^(\\d+)\\s*[${Object.keys(GLYPHS).join('')}]?$`);

/**
 * Apply a quick-fraction button to the current text: keeps a leading whole
 * number ("1" + ½ → "1½", "1½" + ¾ → "1¾") and otherwise replaces the
 * text with the bare glyph. The result always round-trips through
 * `parseQuantityInput`.
 */
export function applyQuickFraction(current: string, glyph: string): string {
  const match = INTEGER_WITH_OPTIONAL_GLYPH.exec(current.trim());
  return match ? `${match[1]}${glyph}` : glyph;
}
