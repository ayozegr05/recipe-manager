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
 * identity AND same normalized prep note AND same toTaste flag.
 * The measurement unit deliberately does NOT take part: "2 kg of
 * chicken" and "300 g of chicken" are the same ingredient measured
 * differently, and the user still deserves the collision prompt
 * (summed when the units convert, kept separate otherwise). Only a
 * different preparation note or a counted/to-taste change is
 * legitimately distinct and never flagged. The entry itself is
 * excluded by id so edit-mode comparisons work unchanged.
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
      normalizeText(existing.note ?? '') === note,
  );
}

/**
 * Exact metric conversions only — grams↔kilograms and millilitres↔
 * litres. Imperial volumes (tsp/tbsp/cup) are left out on purpose:
 * their equivalence to metric varies by convention, so those pairs
 * are never merged automatically.
 */
const UNIT_CONVERSIONS: Record<string, Record<string, number>> = {
  g: { kg: 0.001 },
  kg: { g: 1000 },
  ml: { l: 0.001 },
  l: { ml: 1000 },
};

/**
 * Merged quantity of `match` + `entry` expressed in `match.unit`, or
 * null when they cannot be summed (missing quantity, or units without
 * an exact conversion — grams vs pieces stay separate).
 */
export function sumQuantities(match: RecipeIngredient, entry: RecipeIngredient): number | null {
  if (match.quantity == null || entry.quantity == null) return null;
  if (match.unit === entry.unit) return match.quantity + entry.quantity;
  if (match.unit == null || entry.unit == null) return null;
  const factor = UNIT_CONVERSIONS[entry.unit]?.[match.unit];
  return factor != null ? match.quantity + entry.quantity * factor : null;
}
