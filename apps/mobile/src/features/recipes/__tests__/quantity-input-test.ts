import { applyQuickFraction, parseQuantityInput, QUICK_FRACTIONS } from '../lib/quantity-input';

describe('parseQuantityInput', () => {
  it('parses integers and decimals with dot and comma', () => {
    expect(parseQuantityInput('200')).toBe(200);
    expect(parseQuantityInput('1.5')).toBe(1.5);
    expect(parseQuantityInput('1,5')).toBe(1.5);
    expect(parseQuantityInput('0.375')).toBe(0.375);
    expect(parseQuantityInput('0,125')).toBe(0.125);
  });

  it('parses ASCII fractions', () => {
    expect(parseQuantityInput('1/2')).toBe(0.5);
    expect(parseQuantityInput('1/4')).toBe(0.25);
    expect(parseQuantityInput('3/4')).toBe(0.75);
    expect(parseQuantityInput('2/3')).toBeCloseTo(2 / 3);
  });

  it('parses unicode glyphs', () => {
    expect(parseQuantityInput('½')).toBe(0.5);
    expect(parseQuantityInput('¼')).toBe(0.25);
    expect(parseQuantityInput('¾')).toBe(0.75);
    expect(parseQuantityInput('⅓')).toBeCloseTo(1 / 3);
  });

  it('parses mixed numbers: glyph and fraction forms', () => {
    expect(parseQuantityInput('1½')).toBe(1.5);
    expect(parseQuantityInput('1 ½')).toBe(1.5);
    expect(parseQuantityInput('1 1/2')).toBe(1.5);
    expect(parseQuantityInput('2 1/4')).toBe(2.25);
    expect(parseQuantityInput('3¾')).toBe(3.75);
  });

  it('keeps raw precision — display rounding lives elsewhere', () => {
    expect(parseQuantityInput('0.333')).toBe(0.333);
    expect(parseQuantityInput('1.125')).toBe(1.125);
  });

  it('rejects zero, negatives and non-finite input', () => {
    expect(parseQuantityInput('0')).toBeUndefined();
    expect(parseQuantityInput('-1')).toBeUndefined();
    expect(parseQuantityInput('0/5')).toBeUndefined();
    expect(parseQuantityInput('1/0')).toBeUndefined();
  });

  it('rejects empty, partial and ambiguous input', () => {
    expect(parseQuantityInput('')).toBeUndefined();
    expect(parseQuantityInput('   ')).toBeUndefined();
    expect(parseQuantityInput('abc')).toBeUndefined();
    expect(parseQuantityInput('1.5.2')).toBeUndefined();
    expect(parseQuantityInput('1,234.5')).toBeUndefined(); // mixed separators = ambiguous
    expect(parseQuantityInput('1,234,5')).toBeUndefined();
    expect(parseQuantityInput('1/2/3')).toBeUndefined();
    expect(parseQuantityInput('1//2')).toBeUndefined();
    expect(parseQuantityInput('½½')).toBeUndefined();
    expect(parseQuantityInput('2x')).toBeUndefined();
  });
});

describe('parseQuantityInput — every supported format normalizes to a number', () => {
  it.each([
    ['0,5', 0.5],
    ['0.5', 0.5],
    ['1/2', 0.5],
    ['½', 0.5],
    ['1½', 1.5],
    ['1 1/2', 1.5],
    ['¼', 0.25],
    ['¾', 0.75],
  ])('%s → %d', (raw, expected) => {
    expect(parseQuantityInput(raw)).toBe(expected);
  });

  it('parses Spanish fraction words, case/accent/spacing-insensitive', () => {
    expect(parseQuantityInput('medio')).toBe(0.5);
    expect(parseQuantityInput('Media')).toBe(0.5);
    expect(parseQuantityInput('un medio')).toBe(0.5);
    expect(parseQuantityInput('  UN   CUARTO ')).toBe(0.25);
    expect(parseQuantityInput('un tercio')).toBeCloseTo(1 / 3);
    expect(parseQuantityInput('dos tercios')).toBeCloseTo(2 / 3);
    expect(parseQuantityInput('tres cuartos')).toBe(0.75);
  });

  it('parses English fraction words', () => {
    expect(parseQuantityInput('half')).toBe(0.5);
    expect(parseQuantityInput('a half')).toBe(0.5);
    expect(parseQuantityInput('a quarter')).toBe(0.25);
    expect(parseQuantityInput('Three Quarters')).toBe(0.75);
    expect(parseQuantityInput('a third')).toBeCloseTo(1 / 3);
  });

  it('parses whole numbers plus a fraction word', () => {
    expect(parseQuantityInput('1 y medio')).toBe(1.5);
    expect(parseQuantityInput('2 and a half')).toBe(2.5);
    expect(parseQuantityInput('3 y un cuarto')).toBe(3.25);
  });

  it('rejects ambiguous, partial or non-positive word expressions', () => {
    for (const raw of [
      'cuarto',
      'quarter',
      'un poco',
      'a pinch',
      'half a',
      'medio kilo',
      '1 medio',
      'half half',
      'un cuarto y medio',
      '0 y medio',
      '1/0',
      '-1/2',
      '1,2.5',
      '',
      '   ',
      'NaN',
      'Infinity',
    ]) {
      expect(parseQuantityInput(raw)).toBeUndefined();
    }
  });
});

describe('applyQuickFraction', () => {
  it('offers the five quick fractions', () => {
    expect([...QUICK_FRACTIONS]).toEqual(['¼', '⅓', '½', '⅔', '¾']);
  });

  it('inserts the glyph on empty text and replaces non-integer text', () => {
    expect(applyQuickFraction('', '½')).toBe('½');
    expect(applyQuickFraction('0,5', '¼')).toBe('¼');
    expect(applyQuickFraction('abc', '¾')).toBe('¾');
  });

  it('keeps a whole number to build mixed quantities, replacing a prior glyph', () => {
    expect(applyQuickFraction('1', '½')).toBe('1½');
    expect(applyQuickFraction('2 ', '¾')).toBe('2¾');
    expect(applyQuickFraction('1½', '¼')).toBe('1¼');
  });

  it('always yields something parseQuantityInput accepts', () => {
    for (const glyph of QUICK_FRACTIONS) {
      for (const base of ['', '1', '3', '2½']) {
        expect(parseQuantityInput(applyQuickFraction(base, glyph))).toBeGreaterThan(0);
      }
    }
  });
});
