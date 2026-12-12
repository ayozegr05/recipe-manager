import {
  autoScrollSpeed,
  clampScrollY,
  clampTranslate,
  computeDropIndex,
} from '../components/editor/SortableList';

/**
 * The vertical drag is bounded: the row is clamped to the list during
 * the pan, and the drop target is the slot whose boundary the dragged
 * center crossed — always a valid index, even for flung gestures.
 */
describe('computeDropIndex', () => {
  // Three equal rows of 64px: tops at 0, 64, 128.
  const tops = [0, 64, 128];
  const heights = [64, 64, 64];

  it('stays put on a short drag', () => {
    expect(computeDropIndex(tops, heights, 0, 20)).toBe(0);
    expect(computeDropIndex(tops, heights, 1, -20)).toBe(1);
    expect(computeDropIndex(tops, heights, 1, 10)).toBe(1);
  });

  it('crosses into the next slot past the boundary', () => {
    // Row 0 dragged down: center crosses tops[1]=64 at translate > 32.
    expect(computeDropIndex(tops, heights, 0, 40)).toBe(1);
    expect(computeDropIndex(tops, heights, 0, 120)).toBe(2);
    // Row 2 dragged up: center crosses tops[1]=64 at translate < -96.
    expect(computeDropIndex(tops, heights, 2, -60)).toBe(1);
    expect(computeDropIndex(tops, heights, 2, -160)).toBe(0);
  });

  it('reaches the edge slots at the clamped extremes', () => {
    // Fully onto the first slot / the last slot must actually land.
    expect(computeDropIndex(tops, heights, 1, -64)).toBe(0);
    expect(computeDropIndex(tops, heights, 0, 128)).toBe(2);
  });

  it('clamps the result for exaggerated gestures', () => {
    expect(computeDropIndex(tops, heights, 1, 2000)).toBe(2);
    expect(computeDropIndex(tops, heights, 1, -2000)).toBe(0);
    expect(computeDropIndex([0], [64], 0, 500)).toBe(0);
  });

  it('works with variable-height rows', () => {
    // Rows of 40, 120, 48: tops at 0, 40, 160; boundaries at 40 and 160.
    const vTops = [0, 40, 160];
    const vHeights = [40, 120, 48];
    // Tall row dragged down past the small last row's boundary.
    expect(computeDropIndex(vTops, vHeights, 1, 120)).toBe(2);
    expect(computeDropIndex(vTops, vHeights, 1, -30)).toBe(1);
    expect(computeDropIndex(vTops, vHeights, 1, -80)).toBe(0);
    expect(computeDropIndex(vTops, vHeights, 2, -140)).toBe(1);
    expect(computeDropIndex(vTops, vHeights, 2, -180)).toBe(0);
  });
});

describe('clampTranslate', () => {
  const tops = [0, 64, 128];
  const heights = [64, 64, 64];

  it('keeps the row inside the list bounds', () => {
    expect(clampTranslate(tops, heights, 0, -50)).toBe(0);
    expect(clampTranslate(tops, heights, 0, 200)).toBe(128);
    expect(clampTranslate(tops, heights, 1, -200)).toBe(-64);
    expect(clampTranslate(tops, heights, 1, 500)).toBe(64);
    expect(clampTranslate(tops, heights, 2, 500)).toBe(0);
    expect(clampTranslate(tops, heights, 2, -500)).toBe(-128);
  });
});

describe('long lists', () => {
  // 12 rows of 50 px — tops 0,50,…,550; every slot must stay reachable.
  const tops = Array.from({ length: 12 }, (_, i) => i * 50);
  const heights = Array.from({ length: 12 }, () => 50);

  it('reaches both ends from the middle', () => {
    expect(computeDropIndex(tops, heights, 5, 2000)).toBe(11);
    expect(computeDropIndex(tops, heights, 5, -2000)).toBe(0);
    expect(clampTranslate(tops, heights, 5, 2000)).toBe(300);
    expect(clampTranslate(tops, heights, 5, -2000)).toBe(-250);
  });

  it('lands on every crossed slot in order', () => {
    // Dragging row 0 down crosses tops[j] one by one.
    expect(computeDropIndex(tops, heights, 0, 26)).toBe(1);
    expect(computeDropIndex(tops, heights, 0, 76)).toBe(2);
    expect(computeDropIndex(tops, heights, 0, 526)).toBe(11);
  });
});

describe('autoScrollSpeed', () => {
  const viewport = 400; // edge zones: relY<72 up, relY>328 down

  it('is zero inside the middle band', () => {
    expect(autoScrollSpeed(100, viewport)).toBe(0);
    expect(autoScrollSpeed(200, viewport)).toBe(0);
    expect(autoScrollSpeed(72, viewport)).toBe(0);
    expect(autoScrollSpeed(328, viewport)).toBe(0);
  });

  it('accelerates towards the edges and clamps at ±AUTO_SCROLL_PX', () => {
    expect(autoScrollSpeed(0, viewport)).toBe(-14);
    expect(autoScrollSpeed(400, viewport)).toBe(14);
    // Mid-edge: partial speed proportional to depth into the zone.
    expect(autoScrollSpeed(36, viewport)).toBeCloseTo(-7);
    expect(autoScrollSpeed(364, viewport)).toBeCloseTo(7);
  });
});

describe('clampScrollY', () => {
  it('bounds the offset to the real content extent', () => {
    expect(clampScrollY(-50, 1000, 400)).toBe(0);
    expect(clampScrollY(200, 1000, 400)).toBe(200);
    expect(clampScrollY(9999, 1000, 400)).toBe(600);
    // Content shorter than the viewport cannot scroll at all.
    expect(clampScrollY(100, 300, 400)).toBe(0);
  });
});
