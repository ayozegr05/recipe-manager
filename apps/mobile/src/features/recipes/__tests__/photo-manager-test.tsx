import { computePhotoDropIndex } from '../components/editor/PhotoManager';

/**
 * The photo row's drag is a bounded gesture: the thumb is clamped to the
 * row during the pan, so on release the drop target is just the rounded
 * displacement — always a valid index, never out of bounds.
 */
describe('computePhotoDropIndex', () => {
  const stride = 120; // slotWidth + gap
  const total = 3;

  it('stays put on a short drag', () => {
    expect(computePhotoDropIndex(0, 20, stride, total)).toBe(0);
    expect(computePhotoDropIndex(1, -30, stride, total)).toBe(1);
  });

  it('moves one position per stride of displacement', () => {
    expect(computePhotoDropIndex(0, 70, stride, total)).toBe(1);
    expect(computePhotoDropIndex(0, 190, stride, total)).toBe(2);
    expect(computePhotoDropIndex(2, -130, stride, total)).toBe(1);
    expect(computePhotoDropIndex(2, -250, stride, total)).toBe(0);
  });

  it('clamps to the row ends on exaggerated gestures', () => {
    // Center photo flung far past the corners — cannot leave the row.
    expect(computePhotoDropIndex(1, 2000, stride, total)).toBe(2);
    expect(computePhotoDropIndex(1, -2000, stride, total)).toBe(0);
    expect(computePhotoDropIndex(0, -500, stride, total)).toBe(0);
    expect(computePhotoDropIndex(2, 500, stride, total)).toBe(2);
  });

  it('works with a single photo (no movement possible)', () => {
    expect(computePhotoDropIndex(0, 300, stride, 1)).toBe(0);
    expect(computePhotoDropIndex(0, -300, stride, 1)).toBe(0);
  });
});
