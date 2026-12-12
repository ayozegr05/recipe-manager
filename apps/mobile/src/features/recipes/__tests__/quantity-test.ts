import {
  MIN_SERVINGS,
  MAX_SERVINGS,
  clampServings,
  scaleQuantity,
  displayQuantity,
  formatQuantity,
} from '../lib/quantity';

describe('clampServings', () => {
  it('bounds to the 1–12 demo range', () => {
    expect(clampServings(0)).toBe(MIN_SERVINGS);
    expect(clampServings(-3)).toBe(MIN_SERVINGS);
    expect(clampServings(1)).toBe(1);
    expect(clampServings(12)).toBe(MAX_SERVINGS);
    expect(clampServings(13)).toBe(MAX_SERVINGS);
    expect(clampServings(99)).toBe(MAX_SERVINGS);
  });

  it('rounds fractional input and guards non-finite values', () => {
    expect(clampServings(2.6)).toBe(3);
    expect(clampServings(Number.NaN)).toBe(MIN_SERVINGS);
    expect(clampServings(Number.POSITIVE_INFINITY)).toBe(MIN_SERVINGS);
  });
});

describe('scaleQuantity', () => {
  it('scales linearly from the base quantity', () => {
    expect(scaleQuantity(400, 8, 4)).toBe(800); // paella rice ×2
    expect(scaleQuantity(400, 2, 4)).toBe(200); // paella rice ÷2
    expect(scaleQuantity(60, 4, 4)).toBe(60); // same servings → unchanged
    expect(scaleQuantity(1, 3, 4)).toBeCloseTo(0.75);
  });

  it('computes from base every time — no accumulated rounding', () => {
    // Simulate 4→8→4→12 serving changes: always recomputed from base.
    let qty = scaleQuantity(100, 8, 4);
    expect(qty).toBe(200);
    qty = scaleQuantity(100, 4, 4);
    expect(qty).toBe(100);
    qty = scaleQuantity(100, 12, 4);
    expect(qty).toBe(300);
  });

  it('returns undefined for missing or invalid input', () => {
    expect(scaleQuantity(undefined, 4, 4)).toBeUndefined();
    expect(scaleQuantity(Number.NaN, 4, 4)).toBeUndefined();
    expect(scaleQuantity(100, 4, 0)).toBeUndefined();
    expect(scaleQuantity(100, Number.NaN, 4)).toBeUndefined();
    expect(scaleQuantity(-5, 4, 4)).toBeUndefined();
  });
});

describe('displayQuantity', () => {
  it('keeps integers and quarter fractions exact', () => {
    expect(displayQuantity(400)).toBe(400);
    expect(displayQuantity(0.5)).toBe(0.5);
    expect(displayQuantity(0.25)).toBe(0.25);
    expect(displayQuantity(2.75)).toBe(2.75);
  });

  it('keeps up to three decimals for non-exact fractions', () => {
    expect(displayQuantity(1 / 3)).toBeCloseTo(0.333);
    expect(displayQuantity(0.3)).toBe(0.3); // 60ml * 2 /4... no fp noise
    expect(displayQuantity(0.30000000000000004)).toBe(0.3);
    expect(displayQuantity(1.6666667)).toBeCloseTo(1.667);
    expect(displayQuantity(0.375)).toBe(0.375);
    expect(displayQuantity(1.125)).toBe(1.125);
  });

  it('never produces NaN, Infinity or negative values', () => {
    expect(displayQuantity(Number.NaN)).toBe(0);
    expect(displayQuantity(Number.POSITIVE_INFINITY)).toBe(0);
    expect(displayQuantity(-2)).toBe(0);
    expect(displayQuantity(0)).toBe(0);
  });
});

describe('formatQuantity', () => {
  it('formats integers without decimals', () => {
    expect(formatQuantity(120, 'en')).toBe('120');
    expect(formatQuantity(120, 'es')).toBe('120');
  });

  it('respects locale decimal separators', () => {
    expect(formatQuantity(0.5, 'en')).toBe('0.5');
    expect(formatQuantity(0.5, 'es')).toBe('0,5');
    expect(formatQuantity(1.25, 'es')).toBe('1,25');
  });

  it('uses locale grouping for large values', () => {
    const grouped = formatQuantity(1500, 'en');
    expect(grouped).toBe('1,500');
  });

  it('formats a full scaling pipeline end-to-end', () => {
    // 400 g at 4 servings → 3 servings → 300 g.
    expect(formatQuantity(scaleQuantity(400, 3, 4)!, 'en')).toBe('300');
    // 6 eggs at 4 servings → 3 servings → 4.5 eggs.
    expect(formatQuantity(scaleQuantity(6, 3, 4)!, 'en')).toBe('4.5');
  });

  it('renders exact fractions as ASCII for discrete culinary units', () => {
    expect(formatQuantity(0.25, 'en', 'unit')).toBe('1/4');
    expect(formatQuantity(0.5, 'en', 'tbsp')).toBe('1/2');
    expect(formatQuantity(0.75, 'en', 'cup')).toBe('3/4');
    expect(formatQuantity(1.5, 'en', 'unit')).toBe('1 1/2');
    expect(formatQuantity(2.25, 'en', 'tsp')).toBe('2 1/4');
  });

  it('supports common thirds when mathematically exact', () => {
    expect(formatQuantity(1 / 3, 'en', 'unit')).toBe('1/3');
    expect(formatQuantity(2 / 3, 'en', 'unit')).toBe('2/3');
    expect(formatQuantity(4 / 3, 'en', 'unit')).toBe('1 1/3');
  });

  it('falls back to decimals for non-exact discrete quantities', () => {
    // 0.4 is not a common fraction — decimal, not an approximated fraction.
    expect(formatQuantity(0.4, 'en', 'unit')).toBe('0.4');
    expect(formatQuantity(1.6, 'en', 'unit')).toBe('1.6');
  });

  it('renders exact fractions for weights and volumes too', () => {
    // Typing "medio"/"1/2" shows back as a fraction — for any unit.
    expect(formatQuantity(0.5, 'en', 'kg')).toBe('1/2');
    expect(formatQuantity(0.5, 'es', 'kg')).toBe('1/2');
    expect(formatQuantity(0.75, 'en', 'l')).toBe('3/4');
  });

  it('preserves metric precision up to three decimals (paella broth)', () => {
    // 1.5 l at 4 servings → 1 serving: 0.375 l must not round to 0.4.
    expect(formatQuantity(scaleQuantity(1.5, 1, 4)!, 'en', 'l')).toBe('0.375');
    expect(formatQuantity(scaleQuantity(1.5, 1, 4)!, 'es', 'l')).toBe('0,375');
    // 3 servings: 1.125 l must not round to 1.1.
    expect(formatQuantity(scaleQuantity(1.5, 3, 4)!, 'en', 'l')).toBe('1.125');
    expect(formatQuantity(scaleQuantity(1.5, 3, 4)!, 'es', 'l')).toBe('1,125');
    // Exact common fractions render as fractions for every unit.
    expect(formatQuantity(1.5, 'en', 'l')).toBe('1 1/2');
    expect(formatQuantity(1.5, 'es', 'l')).toBe('1 1/2');
  });

  it('never renders a small positive quantity as zero', () => {
    expect(formatQuantity(0.04, 'en')).toBe('0.04');
    expect(formatQuantity(0.04, 'es')).toBe('0,04');
    expect(formatQuantity(0.004, 'en')).toBe('0.004');
    expect(formatQuantity(0.004, 'es')).toBe('0,004');
  });

  it('shows a localized bound for quantities below the display threshold', () => {
    // Tiny positives must stay visible — never '0'.
    expect(formatQuantity(0.0004, 'en')).toBe('<0.001');
    expect(formatQuantity(0.0004, 'es')).toBe('<0,001');
    expect(formatQuantity(0.0001, 'en')).toBe('<0.001');
    // …but the bound is only used below 0.0005.
    expect(formatQuantity(0.0009, 'en')).toBe('0.001');
  });

  it('restores exact base quantities after scaling out and back', () => {
    // 4→12→4 servings on 60 ml: always recomputed from base — no drift.
    scaleQuantity(60, 12, 4);
    scaleQuantity(60, 7, 4);
    expect(scaleQuantity(60, 4, 4)).toBe(60);
    expect(formatQuantity(scaleQuantity(60, 4, 4)!, 'en', 'ml')).toBe('60');
    // 1.5 l broth: out to 1 serving (0.375) and back to base.
    scaleQuantity(1.5, 1, 4);
    scaleQuantity(1.5, 9, 4);
    expect(scaleQuantity(1.5, 4, 4)).toBe(1.5);
    expect(formatQuantity(scaleQuantity(1.5, 4, 4)!, 'es', 'l')).toBe('1 1/2');
  });
});
