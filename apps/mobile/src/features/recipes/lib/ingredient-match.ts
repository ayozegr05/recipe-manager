import type { RecipeIngredient } from '../data/demo-recipes';
import { normalizeText } from './filter';

/**
 * Canonical identity of an ingredient entry: the catalog id when the
 * entry references one, otherwise its normalized custom name. Catalog
 * and custom entries never match each other — a custom name that
 * happens to spell a catalog name is still a user-defined ingredient.
 */
function identityKey(entry: RecipeIngredient): string | null {
  if (entry.ingredientId != null) return `id:${entry.ingredientId}`;
  if (entry.customName != null && entry.customName.trim() !== '') {
    return `name:${normalizeText(entry.customName)}`;
  }
  return null;
}

/**
 * Finds the first entry equivalent to `entry` — same canonical
 * identity AND same measurement unit AND same normalized prep note
 * AND same toTaste flag. Every other combination is legitimately
 * distinct (same ingredient, different preparation; same ingredient
 * measured in a different unit; counted vs to-taste), so it is never
 * flagged. The entry itself is excluded by id so edit-mode
 * comparisons work unchanged.
 */
export function findDuplicateIngredient(
  list: readonly RecipeIngredient[],
  entry: RecipeIngredient,
): RecipeIngredient | undefined {
  const key = identityKey(entry);
  if (key == null) return undefined;
  const note = normalizeText(entry.note ?? '');
  const toTaste = entry.toTaste === true;
  return list.find(
    (existing) =>
      existing.id !== entry.id &&
      identityKey(existing) === key &&
      (existing.toTaste === true) === toTaste &&
      existing.unit === entry.unit &&
      normalizeText(existing.note ?? '') === note,
  );
}
