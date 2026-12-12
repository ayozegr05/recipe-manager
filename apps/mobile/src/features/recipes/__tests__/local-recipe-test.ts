import { isLocalRecipe, validateStoredRecipe } from '../data/local-recipe';
import type { LocalRecipe } from '../data/local-recipe';

function recipe(): LocalRecipe {
  return {
    id: 'local-abc',
    title: 'T',
    categoryId: 'mains',
    prepMinutes: 5,
    minutes: 5,
    difficulty: 'easy',
    servings: 1,
    photos: [{ id: 'p1', fileName: 'a.jpg' }],
    coverPhotoId: 'p1',
    ingredients: [{ id: 'i', ingredientId: 'egg', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's', text: 'x' }],
    tags: [],
    createdAt: 't',
    updatedAt: 't',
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
  });

  it('rejects more than three photos and malformed photo entries', () => {
    const photos = [0, 1, 2, 3].map((i) => ({ id: `p${i}`, fileName: `f${i}.jpg` }));
    expect(validateStoredRecipe({ ...recipe(), photos })).toBeNull();
    expect(
      validateStoredRecipe({ ...recipe(), photos: [{ id: 'p', fileName: '../escape' }] }),
    ).toBeNull();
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
