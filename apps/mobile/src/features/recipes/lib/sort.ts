import type { OwnedRecipe, Recipe } from '../data/local-recipe';
import { isLocalRecipe, isSyncedRecipe } from '../data/local-recipe';

/**
 * The three sanctioned collection orderings (Phase 5.3, design §3.5):
 *  - `recent` — the default; preserves the CURRENT implicit order
 *    contract: bundled demo recipes first in their stable authored
 *    order, then owned records newest-activity first.
 *  - `title` — alphabetical with locale-aware collation (ñ/accents
 *    order correctly per ES/EN collation rules).
 *  - `time`  — shortest total time (prep+cook minutes) first.
 */
export type RecipeSortOrder = 'recent' | 'title' | 'time';

export const RECIPE_SORT_ORDERS: readonly RecipeSortOrder[] = ['recent', 'title', 'time'];

function isOwned(recipe: Recipe): recipe is OwnedRecipe {
  return isLocalRecipe(recipe) || isSyncedRecipe(recipe);
}

/** Stable final tie-break — total ordering, zero flicker (E5S.6). */
function byId(a: Recipe, b: Recipe): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * `recent`: demo recipes have no timestamps — they keep their authored
 * relative order and stay ahead as a group (the current implicit
 * contract). Owned records sort by `updatedAt` descending; identical
 * timestamps fall to the id tie-break, so the ordering is TOTAL and
 * deterministic regardless of input permutation.
 */
function compareRecent(a: Recipe, b: Recipe): number {
  const aOwned = isOwned(a);
  const bOwned = isOwned(b);
  if (aOwned && !bOwned) return 1;
  if (!aOwned && bOwned) return -1;
  // Demo-vs-demo: return 0 and let Array.prototype.sort's guaranteed
  // stability preserve the authored collection order verbatim — the
  // input order is fixed by the provider, so this is fully deterministic.
  if (!aOwned && !bOwned) return 0;
  const aTime = Date.parse((a as OwnedRecipe).updatedAt);
  const bTime = Date.parse((b as OwnedRecipe).updatedAt);
  if (aTime !== bTime) return bTime - aTime;
  return byId(a, b);
}

/**
 * Locale-aware title comparison. `Intl.Collator` with the UI locale
 * orders ñ/accents per real collation rules (Spanish: ñ after n);
 * `sensitivity: 'base'` treats case/accents as tie-level differences so
 * visually identical titles never jump — the id tie-break decides.
 * Hermes ships ICU in current Expo SDKs (the app already relies on
 * Intl.NumberFormat for quantity formatting).
 */
export function compareByTitle(locale: string): (a: Recipe, b: Recipe) => number {
  const collator = new Intl.Collator(locale, { sensitivity: 'base' });
  return (a, b) => {
    const cmp = collator.compare(a.title, b.title);
    return cmp !== 0 ? cmp : byId(a, b);
  };
}

/** `time`: total minutes ascending — schema-required, never absent. */
function compareTime(a: Recipe, b: Recipe): number {
  if (a.minutes !== b.minutes) return a.minutes - b.minutes;
  return byId(a, b);
}

/**
 * Returns a NEW sorted array — the input is never mutated (the
 * provider's collection is shared state). Every ordering is total via
 * the id tie-break: identical keys can never produce unstable output
 * across re-renders or input permutations.
 */
export function sortRecipes(
  recipes: readonly Recipe[],
  order: RecipeSortOrder,
  locale: string,
): Recipe[] {
  const compare =
    order === 'title' ? compareByTitle(locale) : order === 'time' ? compareTime : compareRecent;
  return [...recipes].sort(compare);
}
