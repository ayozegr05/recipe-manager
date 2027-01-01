/**
 * Bundled seed-category metadata (Phase 5.1b, design §3.4) — the four
 * immutable global seeds are statically bundled and localized
 * client-side; custom categories arrive through the per-owner catalog
 * (`CategoriesProvider`). Ids are stable wire values — never index by
 * translated label.
 *
 * Re-homed from `features/recipes/data/demo-recipes.ts` in 5.1b — that
 * module re-exports everything for compatibility, so existing imports
 * keep working verbatim.
 */

export type SeedCategoryId = 'mains' | 'tapas' | 'soups-salads' | 'desserts';

/**
 * Any valid category reference — a seed id or a server-validated custom
 * stableId, mirroring the widened shared contract of 5.1a. The seed
 * tables below must NEVER be treated as exhaustive: use
 * `seedCategoryLabelKey`, which returns undefined for non-seeds.
 */
export type CategoryId = string;

export const RECIPE_CATEGORIES: readonly SeedCategoryId[] = [
  'mains',
  'tapas',
  'soups-salads',
  'desserts',
] as const;

/** i18n key per SEED category id — filters stay id-based, labels localized. */
export const CATEGORY_LABEL_KEYS = {
  mains: 'categories.mains',
  tapas: 'categories.tapas',
  'soups-salads': 'categories.soups-salads',
  desserts: 'categories.desserts',
} as const;

/** Type-honest seed membership check — no casts. */
export function isSeedCategoryId(id: CategoryId): id is SeedCategoryId {
  return Object.prototype.hasOwnProperty.call(CATEGORY_LABEL_KEYS, id);
}

/** The literal union of seed i18n keys — exactly what `t()` accepts. */
export type SeedCategoryLabelKey = (typeof CATEGORY_LABEL_KEYS)[SeedCategoryId];

/**
 * Label-key lookup for ANY category reference — undefined for customs
 * (their labels come from the dynamic catalog). This is the only
 * sanctioned way to resolve seed labels from arbitrary recipe data.
 */
export function seedCategoryLabelKey(id: CategoryId): SeedCategoryLabelKey | undefined {
  return isSeedCategoryId(id) ? CATEGORY_LABEL_KEYS[id] : undefined;
}
