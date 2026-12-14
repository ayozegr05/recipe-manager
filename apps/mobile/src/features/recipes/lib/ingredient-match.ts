import { en } from '@/i18n/locales/en';
import { es } from '@/i18n/locales/es';
import type { RecipeIngredient } from '../data/demo-recipes';
import { getCatalogIngredient } from '../data/ingredients';
import { normalizeText } from './filter';

/**
 * Candidate stems for a normalized word — a lightweight Spanish
 * plural heuristic, not a dictionary: +s and +es plurals plus the
 * -z → -ces swap ('seco' ≡ 'secos', 'limón' ≡ 'limones',
 * 'nuez' ≡ 'nueces', 'guisante' ≡ 'guisantes'). Over-matching only
 * ever raises the collision prompt — nothing merges silently.
 */
function wordStems(word: string): Set<string> {
  const stems = new Set([word]);
  if (word.endsWith('ces')) stems.add(`${word.slice(0, -3)}z`);
  if (word.endsWith('es')) stems.add(word.slice(0, -2));
  if (word.endsWith('s')) stems.add(word.slice(0, -1));
  return stems;
}

/**
 * Normalized text equality tolerant to simple plurals: same word
 * count and every word sharing at least one stem candidate with its
 * counterpart. Applied to prep notes and to custom-name ↔ catalog
 * matching — 'Tomates secos' still reads as 'tomate seco'.
 */
export function textsEquivalent(a: string, b: string): boolean {
  const wa = normalizeText(a).split(/\s+/).filter(Boolean);
  const wb = normalizeText(b).split(/\s+/).filter(Boolean);
  if (wa.length !== wb.length) return false;
  return wa.every((w, i) => [...wordStems(w)].some((s) => wordStems(wb[i]).has(s)));
}

/**
 * Display names an entry can match by: a catalog entry owns its
 * localized labels (EN + ES) and every alias, so a hand-typed
 * "Tomate" still collides with the catalog tomato; a custom entry
 * only owns its own name.
 */
function namesOf(entry: RecipeIngredient): string[] {
  if (entry.ingredientId != null) {
    const catalog = getCatalogIngredient(entry.ingredientId);
    if (catalog == null) return [];
    return [en[catalog.labelKey], es[catalog.labelKey], ...catalog.aliases].filter(
      (n): n is string => typeof n === 'string',
    );
  }
  return entry.customName != null && entry.customName.trim() !== '' ? [entry.customName] : [];
}

/**
 * Finds the first entry equivalent to `entry` — same canonical
 * identity AND same normalized prep note AND same toTaste flag.
 * Identity matches on the catalog id or on any shared name
 * (localized label, alias or custom name, plural-tolerant); the
 * measurement unit deliberately does NOT take part ("2 kg of
 * chicken" vs "300 g of chicken" still deserves the prompt). Only a
 * different preparation note or a counted/to-taste change is
 * legitimately distinct and never flagged. The entry itself is
 * excluded by id so edit-mode comparisons work unchanged.
 */
export function findDuplicateIngredient(
  list: readonly RecipeIngredient[],
  entry: RecipeIngredient,
): RecipeIngredient | undefined {
  const names = namesOf(entry);
  const note = entry.note ?? '';
  const toTaste = entry.toTaste === true;
  return list.find((existing) => {
    if (existing.id === entry.id) return false;
    const sameIdentity =
      (entry.ingredientId != null && existing.ingredientId === entry.ingredientId) ||
      namesOf(existing).some((n) => names.some((m) => textsEquivalent(n, m)));
    return (
      sameIdentity &&
      (existing.toTaste === true) === toTaste &&
      textsEquivalent(existing.note ?? '', note)
    );
  });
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
