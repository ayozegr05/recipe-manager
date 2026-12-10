import { MEASUREMENT_UNITS, RECIPE_DIFFICULTIES } from '@recipe-manager/shared';
import { DEMO_RECIPES, RECIPE_CATEGORIES, CATEGORY_LABEL_KEYS } from '../data/demo-recipes';
import { INGREDIENT_CATALOG, getCatalogIngredient } from '../data/ingredients';
import { INGREDIENT_IMAGES } from '../data/ingredient-assets';
import { MAX_SERVINGS, MIN_SERVINGS } from '../lib/quantity';

/**
 * Fixture integrity — the demo dataset feeds every screen and test, so
 * its invariants are asserted directly: stable ids, coherent times,
 * valid category/difficulty/unit values drawn from the shared contracts,
 * resolvable ingredient refs and unique entry/step ids per recipe.
 */
describe('demo recipe data', () => {
  it('keeps the dataset at 10 recipes with unique ids', () => {
    expect(DEMO_RECIPES).toHaveLength(10);
    expect(new Set(DEMO_RECIPES.map((r) => r.id)).size).toBe(10);
  });

  it('uses only declared categories with a label key each', () => {
    for (const recipe of DEMO_RECIPES) {
      expect(RECIPE_CATEGORIES).toContain(recipe.categoryId);
    }
    for (const id of RECIPE_CATEGORIES) {
      expect(CATEGORY_LABEL_KEYS[id]).toMatch(/^categories\./);
    }
  });

  it('has coherent times and shared-contract difficulty for every recipe', () => {
    for (const recipe of DEMO_RECIPES) {
      expect(recipe.prepMinutes).toBeGreaterThan(0);
      if (recipe.cookMinutes != null) expect(recipe.cookMinutes).toBeGreaterThan(0);
      expect(recipe.minutes).toBe(recipe.prepMinutes + (recipe.cookMinutes ?? 0));
      expect(RECIPE_DIFFICULTIES).toContain(recipe.difficulty);
      expect(recipe.servings).toBeGreaterThanOrEqual(MIN_SERVINGS);
      expect(recipe.servings).toBeLessThanOrEqual(MAX_SERVINGS);
      expect(recipe.image).toBeTruthy();
    }
  });

  it('has valid ingredient entries: catalog refs, units, unique ids', () => {
    const units = new Set<string>(MEASUREMENT_UNITS);
    for (const recipe of DEMO_RECIPES) {
      expect(recipe.ingredients.length).toBeGreaterThan(0);
      const entryIds = new Set(recipe.ingredients.map((entry) => entry.id));
      expect(entryIds.size).toBe(recipe.ingredients.length);
      for (const entry of recipe.ingredients) {
        // Exactly one naming path: catalog ref xor custom name.
        if (entry.ingredientId) {
          expect(getCatalogIngredient(entry.ingredientId)).toBeDefined();
          expect(entry.customName).toBeUndefined();
        } else {
          expect(entry.customName).toBeTruthy();
        }
        // Quantity contract: numeric+unit xor toTaste.
        if (entry.toTaste) {
          expect(entry.quantity).toBeUndefined();
          expect(entry.unit).toBeUndefined();
        } else {
          expect(entry.quantity).toBeGreaterThan(0);
          expect(entry.unit).toBeDefined();
          expect(units.has(entry.unit!)).toBe(true);
        }
      }
    }
  });

  it('has ordered steps with unique ids and non-empty text', () => {
    for (const recipe of DEMO_RECIPES) {
      expect(recipe.steps.length).toBeGreaterThan(0);
      const stepIds = new Set(recipe.steps.map((step) => step.id));
      expect(stepIds.size).toBe(recipe.steps.length);
      for (const step of recipe.steps) {
        expect(step.text.length).toBeGreaterThan(10);
      }
    }
  });

  it('keeps instructions free of fixed quantities (scaling-safe)', () => {
    // Steps must not repeat amounts that would desync when servings change.
    const amountPattern = /\d+\s?(g|kg|ml|l|gramos|litro)/i;
    for (const recipe of DEMO_RECIPES) {
      for (const step of recipe.steps) {
        expect(step.text).not.toMatch(amountPattern);
      }
    }
  });
});

describe('ingredient catalog', () => {
  it('has unique ids and localized label keys for every entry', () => {
    const ids = new Set(INGREDIENT_CATALOG.map((entry) => entry.id));
    expect(ids.size).toBe(INGREDIENT_CATALOG.length);
    for (const entry of INGREDIENT_CATALOG) {
      expect(entry.labelKey).toBe(`ingredients.${entry.id}`);
      expect(entry.aliases.length).toBeGreaterThan(0);
    }
  });

  it('bundles an image exactly for entries flagged with hasImage', () => {
    for (const entry of INGREDIENT_CATALOG) {
      const image = INGREDIENT_IMAGES[entry.id];
      expect(Boolean(image)).toBe(entry.hasImage);
    }
    // Every registry key maps to a real catalog id.
    for (const key of Object.keys(INGREDIENT_IMAGES)) {
      expect(getCatalogIngredient(key as never)).toBeDefined();
    }
  });
});
