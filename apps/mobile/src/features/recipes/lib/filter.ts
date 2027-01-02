import { RECIPE_CATEGORIES, type CategoryId } from '../data/demo-recipes';
import type { Recipe } from '../data/local-recipe';
import type { RecipeDifficulty } from '@recipe-manager/shared';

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

/**
 * Resolves the DISPLAY name of a catalog ingredient in the active
 * locale — injected by the caller because this module never depends on
 * i18n. The corpus matches what the user actually sees on screen.
 */
export type CatalogNameResolver = (ingredientId: string) => string | undefined;

export interface RecipeFilter {
  /** Free text; empty/whitespace means no text filter. */
  query: string;
  /** Stable category id; undefined means "all categories". */
  categoryId?: CategoryId;
  /** Only recipes whose id is in `deps.favoriteIds` — never inferred. */
  favoritesOnly?: boolean;
  /**
   * Difficulty multi-select: undefined or empty array means no
   * difficulty filter (an explicit empty selection is impossible from
   * the UI — deselecting the last chip clears the filter entirely).
   */
  difficulty?: readonly RecipeDifficulty[];
  /** Maximum TOTAL minutes (prep+cook) — inclusive upper bound. */
  maxMinutes?: number;
}

export interface FilterDeps {
  /** Favorite membership by recipe id — snapshot semantics, never live. */
  favoriteIds?: ReadonlySet<string>;
  /**
   * Catalog display-name resolver in the active locale. Required for
   * ingredient-name matching; without it only custom names match
   * (catalog names would silently drop out of the corpus, so the
   * caller in production always provides one).
   */
  resolveCatalogName?: CatalogNameResolver;
}

/**
 * Memoized search-corpus cache keyed by recipe OBJECT identity. The
 * store/provider never mutate recipe objects in place (every mutation
 * produces fresh objects), so identity keying is correct; entries
 * invalidate when the resolver identity changes (locale switch).
 * WeakMap: evicted recipes are garbage-collected — no unbounded growth.
 */
const corpusCache = new WeakMap<
  object,
  { resolver: CatalogNameResolver | undefined; corpus: string }
>();

/**
 * Normalized search corpus for one recipe — D6: title + tags +
 * ingredient display names (custom or localized catalog) + description,
 * joined into a single normalized string so tokenized AND matching can
 * hit tokens across DIFFERENT fields (e.g. "pollo limón" matching
 * title+ingredient). Catalog aliases are NOT included (D6 strict:
 * display names only — what the user sees is what matches).
 */
export function buildSearchCorpus(
  recipe: Recipe,
  resolveCatalogName?: CatalogNameResolver,
): string {
  const cached = corpusCache.get(recipe);
  if (cached && cached.resolver === resolveCatalogName) return cached.corpus;
  const parts: string[] = [recipe.title];
  if (recipe.description) parts.push(recipe.description);
  for (const tag of recipe.tags) parts.push(tag);
  for (const ingredient of recipe.ingredients) {
    if (ingredient.customName) {
      parts.push(ingredient.customName);
    } else if (ingredient.ingredientId && resolveCatalogName) {
      const name = resolveCatalogName(ingredient.ingredientId);
      if (name) parts.push(name);
    }
  }
  const corpus = normalizeText(parts.join(' '));
  corpusCache.set(recipe, { resolver: resolveCatalogName, corpus });
  return corpus;
}

/** Test-only escape hatch — production recipes are immutable by contract. */
export function clearSearchCorpusCacheForTests(): void {
  // WeakMap has no clear(); reassigning is impossible for a const binding,
  // so tests rely on object identity freshness instead. This export exists
  // to document that contract explicitly.
}

/**
 * Tokenize a normalized query: whitespace-separated tokens, empty
 * query → zero tokens (no text filter). Unicode whitespace included.
 */
export function tokenizeQuery(query: string): string[] {
  const normalized = normalizeText(query);
  if (!normalized) return [];
  return normalized.split(/\s+/).filter(Boolean);
}

/**
 * Combined search + filter pipeline over the merged recipe collection
 * (demo + local + synced) — fully client-side, zero network dependency
 * (D6). Filters combine by INTERSECTION (D7): text tokens (AND) ×
 * category × favorites-only × difficulty set × max-minutes.
 *
 * Category matching is by stable id equality ONLY — never by catalog
 * membership — so recipes carrying an unknown/Custom category id the
 * catalog cannot resolve yet are never hidden by that fact alone.
 *
 * Data-absence doctrine: `minutes` is schema-required so maxMinutes is
 * total; optional fields absent (description/tags) simply contribute
 * nothing to the corpus — the recipe is never excluded for missing data.
 */
export function filterRecipes(
  recipes: readonly Recipe[],
  filter: RecipeFilter,
  deps: FilterDeps = {},
): Recipe[] {
  const tokens = tokenizeQuery(filter.query);
  const difficulty = filter.difficulty && filter.difficulty.length > 0 ? filter.difficulty : null;
  return recipes.filter((recipe) => {
    if (filter.categoryId && recipe.categoryId !== filter.categoryId) return false;
    if (filter.favoritesOnly && !deps.favoriteIds?.has(recipe.id)) return false;
    if (difficulty && !difficulty.includes(recipe.difficulty)) return false;
    if (filter.maxMinutes != null && recipe.minutes > filter.maxMinutes) return false;
    if (tokens.length === 0) return true;
    const corpus = buildSearchCorpus(recipe, deps.resolveCatalogName);
    return tokens.every((token) => corpus.includes(token));
  });
}

/** Recipes per category id — for counts on the categories screen. */
export function countByCategory(recipes: readonly Recipe[]): Record<CategoryId, number> {
  const counts = {} as Record<CategoryId, number>;
  for (const id of RECIPE_CATEGORIES) counts[id] = 0;
  for (const recipe of recipes) {
    // Widened in 5.1a: custom ids simply accumulate under their own
    // key — the categories screen reads only the seed rows (dynamic
    // rows are 5.1b), so nothing renders them yet.
    counts[recipe.categoryId] = (counts[recipe.categoryId] ?? 0) + 1;
  }
  return counts;
}
