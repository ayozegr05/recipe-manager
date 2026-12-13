import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import type { RecipeIngredient } from '../data/demo-recipes';
import { getCatalogIngredient } from '../data/ingredients';
import { normalizeText } from './filter';

/**
 * Canonical identity keys of an ingredient entry. A catalog entry
 * owns its `id:` key plus a `name:` key per localized label and
 * alias, so a custom "Tomate" typed by hand still collides with the
 * catalog tomato — the user sees the same ingredient either way.
 * A custom entry only owns its normalized name.
 */
function identityKeys(entry: RecipeIngredient): Set<string> {
  const keys = new Set<string>();
  if (entry.ingredientId != null) {
    keys.add(`id:${entry.ingredientId}`);
    const catalog = getCatalogIngredient(entry.ingredientId);
    if (catalog != null) {
      for (const name of [en[catalog.labelKey], es[catalog.labelKey], ...catalog.aliases]) {
        if (typeof name === 'string') keys.add(`name:${normalizeText(name)}`);
      }
    }
    return keys;
  }
  if (entry.customName != null && entry.customName.trim() !== '') {
    keys.add(`name:${normalizeText(entry.customName)}`);
  }
  return keys;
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
  const keys = identityKeys(entry);
  if (keys.size === 0) return undefined;
  const note = normalizeText(entry.note ?? '');
  const toTaste = entry.toTaste === true;
  return list.find(
    (existing) =>
      existing.id !== entry.id &&
      [...identityKeys(existing)].some((k) => keys.has(k)) &&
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
