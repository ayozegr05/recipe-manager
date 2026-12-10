import { RECIPE_CATEGORIES, type CategoryId, type DemoRecipe } from '../data/demo-recipes';

/**
 * Case-insensitive AND accent-insensitive search normalization.
 * NFD decomposes accented glyphs (á→a+◌́, ñ→n+◌̃) and the combining-
 * diacritics block is stripped — works for all Spanish diacritics
 * without depending on Unicode property escapes (Hermes-safe).
 */
export function normalizeText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

export interface RecipeFilter {
  /** Free text; empty/whitespace means no text filter. */
  query: string;
  /** Stable category id; undefined means "all categories". */
  categoryId?: CategoryId;
}

/**
 * Combined search + category filtering over the demo collection.
 * Matches query against title and tag metadata — always by normalized
 * text so "tortilla española" matches "espaniola"-style queries too.
 */
export function filterRecipes(
  recipes: readonly DemoRecipe[],
  { query, categoryId }: RecipeFilter,
): DemoRecipe[] {
  const q = normalizeText(query);
  return recipes.filter((recipe) => {
    if (categoryId && recipe.categoryId !== categoryId) return false;
    if (!q) return true;
    if (normalizeText(recipe.title).includes(q)) return true;
    return recipe.tags.some((tag) => normalizeText(tag).includes(q));
  });
}

/** Recipes per category id — for counts on the categories screen. */
export function countByCategory(recipes: readonly DemoRecipe[]): Record<CategoryId, number> {
  const counts = {} as Record<CategoryId, number>;
  for (const id of RECIPE_CATEGORIES) counts[id] = 0;
  for (const recipe of recipes) counts[recipe.categoryId] += 1;
  return counts;
}
