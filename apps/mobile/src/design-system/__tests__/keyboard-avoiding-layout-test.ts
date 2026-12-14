import { computeKeyboardOverlap, computeRevealDelta } from '../components/KeyboardAvoidingLayout';

describe('computeKeyboardOverlap', () => {
  it('is zero when the container ends above the keyboard', () => {
    expect(computeKeyboardOverlap({ y: 0, height: 500 }, 600)).toBe(0);
    expect(computeKeyboardOverlap({ y: 0, height: 600 }, 600)).toBe(0);
  });

  it('is the part of the container covered by the keyboard', () => {
    expect(computeKeyboardOverlap({ y: 0, height: 800 }, 500)).toBe(300);
    expect(computeKeyboardOverlap({ y: 100, height: 700 }, 500)).toBe(300);
  });
});

describe('computeRevealDelta', () => {
  const viewport = { y: 0, height: 600 };
  const margin = 16;

  it('is zero when the input is already fully visible', () => {
    expect(computeRevealDelta(viewport, { y: 100, height: 48 }, margin)).toBe(0);
  });

  it('scrolls down until the input bottom clears the viewport edge plus margin', () => {
    // bottom = 572 + 48 = 620; viewport bottom 600; delta = 620 + 16 - 600.
    expect(computeRevealDelta(viewport, { y: 572, height: 48 }, margin)).toBe(36);
  });

  it('pulls an input hidden above the viewport back down', () => {
    // top must land at viewport.y + margin → delta = -40 - 16.
    expect(computeRevealDelta(viewport, { y: -40, height: 48 }, margin)).toBe(-56);
  });

  it('never pushes a very tall input top out of view', () => {
    // Input taller than the viewport: clamp so its top stays at the margin.
    const delta = computeRevealDelta(viewport, { y: 0, height: 800 }, margin);
    expect(0 - delta).toBe(16);
  });

  it('respects a shifted viewport (e.g. a bottom sheet)', () => {
    const sheetViewport = { y: 200, height: 400 };
    // bottom = 500 + 48 = 548 < 600 → already visible.
    expect(computeRevealDelta(sheetViewport, { y: 500, height: 48 }, margin)).toBe(0);
    // bottom = 580 + 48 = 628 > 600 → delta = 628 + 16 - 600 = 44.
    expect(computeRevealDelta(sheetViewport, { y: 580, height: 48 }, margin)).toBe(44);
  });
});
