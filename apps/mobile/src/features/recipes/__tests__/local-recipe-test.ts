import { isLocalRecipe, validateStoredRecipe } from '../data/local-recipe';
import type { LocalRecipe } from '../data/local-recipe';

const PHOTO_A = '11111111-2222-4333-8444-555555555555.jpg';
const PHOTO_B = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg';

function recipe(): LocalRecipe {
  return {
    id: 'local-abc',
    title: 'T',
    categoryId: 'mains',
    prepMinutes: 5,
    minutes: 5,
    difficulty: 'easy',
    servings: 1,
    photos: [{ id: 'p1', fileName: PHOTO_A }],
    coverPhotoId: 'p1',
    ingredients: [{ id: 'i', ingredientId: 'egg', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's', text: 'x' }],
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  };
}

describe('validateStoredRecipe', () => {
  it('accepts a well-formed recipe', () => {
    expect(validateStoredRecipe(recipe())).not.toBeNull();
  });

  it('rejects non-local ids — they could collide with demo slugs', () => {
    expect(validateStoredRecipe({ ...recipe(), id: 'demo-paella' })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), id: 'abc' })).toBeNull();
  });

  it('rejects missing steps or empty title', () => {
    expect(validateStoredRecipe({ ...recipe(), steps: [] })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), title: '' })).toBeNull();
  });

  it('rejects empty ingredients — a stored recipe always has at least one', () => {
    expect(validateStoredRecipe({ ...recipe(), ingredients: [] })).toBeNull();
  });

  it('rejects invalid ingredient combos on load (corrupt writes)', () => {
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [
          { id: 'i', ingredientId: 'egg', customName: 'both', quantity: 1, unit: 'unit' },
        ],
      }),
    ).toBeNull();
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', ingredientId: 'egg', quantity: -3, unit: 'unit' }],
      }),
    ).toBeNull();
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'x', toTaste: true, unit: 'g' }],
      }),
    ).toBeNull();
    // toTaste must be absent or a boolean — no truthy stand-ins.
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'x', toTaste: 'yes' } as never],
      }),
    ).toBeNull();
  });

  it('rejects an unknown ingredientId even beside a valid customName', () => {
    // A bogus catalog ref can never tag along — the field is either a
    // real catalog id or absent entirely.
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [
          { id: 'i', ingredientId: 'not-a-catalog-id', customName: 'x', quantity: 1, unit: 'unit' },
        ],
      }),
    ).toBeNull();
    // Non-string refs are equally invalid.
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', ingredientId: 7, quantity: 1, unit: 'unit' } as never],
      }),
    ).toBeNull();
  });

  it('rejects ill-typed quantity/unit fields on a toTaste ingredient', () => {
    // Stray fields with the wrong types are corrupt — even when toTaste
    // means they "should not matter".
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'x', toTaste: true, quantity: '2' } as never],
      }),
    ).toBeNull();
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'x', toTaste: true, unit: 'bogus' } as never],
      }),
    ).toBeNull();
    // Same outside toTaste: a present quantity/unit must be valid.
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'x', quantity: '2', unit: 'unit' } as never],
      }),
    ).toBeNull();
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'x', quantity: 2, unit: 'nope' } as never],
      }),
    ).toBeNull();
    // A clean toTaste ingredient still validates.
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [{ id: 'i', customName: 'Sal', toTaste: true }],
      }),
    ).not.toBeNull();
  });

  it('enforces the form bounds for servings — integer between 1 and 12', () => {
    expect(validateStoredRecipe({ ...recipe(), servings: 0 })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), servings: 13 })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), servings: 2.5 })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), servings: 12 })).not.toBeNull();
  });

  it('enforces the form bounds and consistency for times', () => {
    // prep must be an integer in 1..1440
    expect(validateStoredRecipe({ ...recipe(), prepMinutes: 0, minutes: 0 })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), prepMinutes: 1441, minutes: 1441 })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), prepMinutes: 5.5, minutes: 5.5 })).toBeNull();
    // cook is optional but shares the same bounds
    expect(validateStoredRecipe({ ...recipe(), cookMinutes: 0, minutes: 5 })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), cookMinutes: 2000, minutes: 2005 })).toBeNull();
    // minutes must equal prep + (cook ?? 0) — no drifting totals
    expect(validateStoredRecipe({ ...recipe(), minutes: 99 })).toBeNull();
    expect(
      validateStoredRecipe({ ...recipe(), prepMinutes: 5, cookMinutes: 10, minutes: 10 }),
    ).toBeNull();
    expect(
      validateStoredRecipe({ ...recipe(), prepMinutes: 5, cookMinutes: 10, minutes: 15 }),
    ).not.toBeNull();
  });

  it('requires tags to be an array of strings', () => {
    expect(validateStoredRecipe({ ...recipe(), tags: 'easy' as never })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), tags: [1] as never })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), tags: ['a', 'b'] })).not.toBeNull();
  });

  it('rejects duplicate ids inside photos, ingredients and steps', () => {
    expect(
      validateStoredRecipe({
        ...recipe(),
        photos: [
          { id: 'p', fileName: PHOTO_A },
          { id: 'p', fileName: PHOTO_B },
        ],
      }),
    ).toBeNull();
    expect(
      validateStoredRecipe({
        ...recipe(),
        ingredients: [
          { id: 'i', customName: 'a', quantity: 1, unit: 'unit' },
          { id: 'i', customName: 'b', quantity: 1, unit: 'unit' },
        ],
      }),
    ).toBeNull();
    expect(
      validateStoredRecipe({
        ...recipe(),
        steps: [
          { id: 's', text: 'a' },
          { id: 's', text: 'b' },
        ],
      }),
    ).toBeNull();
  });

  it('rejects more than three photos and foreign file names', () => {
    const photos = [0, 1, 2, 3].map((i) => ({ id: `p${i}`, fileName: PHOTO_A }));
    expect(validateStoredRecipe({ ...recipe(), photos })).toBeNull();
    // Only the app's own "<uuid>.jpg" scheme is accepted on load.
    for (const fileName of ['../escape', 'a.jpg', 'photo.png', 'UPPER.JPG', 'x.jpeg']) {
      expect(validateStoredRecipe({ ...recipe(), photos: [{ id: 'p', fileName }] })).toBeNull();
    }
  });

  it('requires strict ISO dates — not merely Date.parse-able', () => {
    expect(validateStoredRecipe({ ...recipe(), createdAt: 't' })).toBeNull();
    expect(validateStoredRecipe({ ...recipe(), updatedAt: 'not-a-date' })).toBeNull();
    // Date.parse accepts these, but they are not canonical ISO —
    // a stored record must match exactly what toISOString writes.
    for (const loose of ['March 3, 2020', '2020-03-03', '01/01/2020', '2020-01-01 10:00:00']) {
      expect(validateStoredRecipe({ ...recipe(), createdAt: loose })).toBeNull();
    }
    // Off-canonical ISO variants fail the round-trip too.
    expect(validateStoredRecipe({ ...recipe(), updatedAt: '2020-01-02T00:00:00Z' })).toBeNull();
    expect(
      validateStoredRecipe({ ...recipe(), createdAt: new Date().toISOString() }),
    ).not.toBeNull();
  });

  it('rejects a coverPhotoId not present in photos', () => {
    expect(validateStoredRecipe({ ...recipe(), coverPhotoId: 'ghost' })).toBeNull();
  });
});

describe('isLocalRecipe', () => {
  it('namespaces local ids away from demo slugs', () => {
    expect(isLocalRecipe(recipe())).toBe(true);
    expect(isLocalRecipe({ ...recipe(), id: 'paella' } as LocalRecipe)).toBe(false);
  });
});
