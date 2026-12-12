import { parseQuantityInput } from '../lib/quantity-input';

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
