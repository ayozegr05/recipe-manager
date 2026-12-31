import { recipeSchema, type Recipe } from '@recipe-manager/shared';
import { toSyncedRecipe } from '../lib/sync-client';
import {
  isSeedCategoryId,
  seedCategoryLabelKey,
  CATEGORY_LABEL_KEYS,
  RECIPE_CATEGORIES,
} from '../data/demo-recipes';

/**
 * Phase 5.1a type-compat verification: a valid CUSTOM category id
 * traverses the wire→cache contract with no casts and no narrowing
 * loss, seeds keep their label keys, and customs honestly resolve to
 * no label until the 5.1b dynamic catalog lands.
 */

const wireDoc = (categoryId: string): Recipe =>
  // Built by PARSING through the real shared contract — the fixture
  // itself proves a custom id traverses the widened schema with zero
  // casts anywhere in the chain.
  recipeSchema.parse({
    id: '0123456789abcdef01234567',
    clientId: 'mr-test',
    rev: 3,
    title: 'Receta custom',
    categoryId,
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    ingredients: [{ id: 'i1', customName: 'huevos', quantity: 2, unit: 'unit' }],
    steps: [{ id: 's1', text: 'Batir' }],
    photos: [],
    favorite: false,
    tags: [],
    source: { type: 'manual' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });

describe('5.1a categoryId widening — contract traversal without deceptive casts', () => {
  it('a custom id crosses toSyncedRecipe verbatim', () => {
    const custom = 'c-9f8e7d6c-custom-uuid';
    const synced = toSyncedRecipe(wireDoc(custom));
    expect(synced.categoryId).toBe(custom);
  });

  it('seed ids resolve label keys; customs resolve undefined honestly', () => {
    for (const seed of RECIPE_CATEGORIES) {
      expect(isSeedCategoryId(seed)).toBe(true);
      expect(seedCategoryLabelKey(seed)).toBe(CATEGORY_LABEL_KEYS[seed]);
    }
    const custom = 'c-9f8e7d6c-custom-uuid';
    expect(isSeedCategoryId(custom)).toBe(false);
    expect(seedCategoryLabelKey(custom)).toBeUndefined();
  });

  it('the seed label table is not treatable as exhaustive for arbitrary ids', () => {
    // Type-level guarantee verified by compilation; runtime mirror:
    // arbitrary strings are not keys of the seed table.
    expect(Object.keys(CATEGORY_LABEL_KEYS).sort()).toEqual([...RECIPE_CATEGORIES].sort());
    expect('c-custom' in CATEGORY_LABEL_KEYS).toBe(false);
  });
});
