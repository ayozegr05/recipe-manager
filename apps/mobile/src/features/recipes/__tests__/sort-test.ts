import { sortRecipes, compareByTitle, RECIPE_SORT_ORDERS } from '../lib/sort';
import type { LocalRecipe, Recipe } from '../data/local-recipe';
import type { DemoRecipe } from '../data/demo-recipes';

/**
 * E5S.6 / E5S.7 — deterministic total ordering for the three sanctioned
 * sorts, stable tie-breaks, locale-correct collation, input immutability.
 */

let seq = 0;
function mkOwned(overrides: Partial<LocalRecipe> & { id: string }): LocalRecipe {
  seq += 1;
  return {
    title: `Recipe ${seq}`,
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 30,
    difficulty: 'easy',
    servings: 2,
    photos: [],
    ingredients: [{ id: `ing-${seq}`, customName: 'salt' }],
    steps: [{ id: `step-${seq}`, text: 'cook' }],
    tags: [],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function mkDemo(overrides: Partial<DemoRecipe> & { id: string }): DemoRecipe {
  seq += 1;
  return {
    title: `Demo ${seq}`,
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 30,
    difficulty: 'easy',
    servings: 2,
    image: 0 as never,
    ingredients: [],
    steps: [],
    tags: [],
    ...overrides,
  } as DemoRecipe;
}

const ids = (recipes: readonly Recipe[]) => recipes.map((r) => r.id);

/** Every permutation of the input must yield the same output ordering. */
function expectPermutationInvariant(
  recipes: readonly Recipe[],
  order: 'recent' | 'title' | 'time',
  expected: readonly string[],
) {
  // Forward, reversed and a rotated permutation cover the instability
  // surface without a factorial blowup.
  const variants = [[...recipes], [...recipes].reverse(), [...recipes.slice(1), recipes[0]]];
  for (const variant of variants) {
    expect(ids(sortRecipes(variant, order, 'es'))).toEqual([...expected]);
  }
}

describe('sortRecipes — time (E5S.6)', () => {
  it('orders by total minutes ascending with stable id tie-break', () => {
    const a = mkOwned({ id: 'local-a', minutes: 20 });
    const b = mkOwned({ id: 'local-b', minutes: 10 });
    const c = mkOwned({ id: 'local-c', minutes: 20 });
    expectPermutationInvariant([a, b, c], 'time', ['local-b', 'local-a', 'local-c']);
  });

  it('includes demo recipes in the same ordering by minutes', () => {
    const demo = mkDemo({ id: 'demo-x', minutes: 5 });
    const owned = mkOwned({ id: 'local-a', minutes: 30 });
    expect(ids(sortRecipes([owned, demo], 'time', 'es'))).toEqual(['demo-x', 'local-a']);
  });
});

describe('sortRecipes — title (E5S.6/7)', () => {
  it('orders alphabetically with stable id tie-break on identical titles', () => {
    const a = mkOwned({ id: 'local-b', title: 'Same' });
    const b = mkOwned({ id: 'local-a', title: 'Same' });
    const c = mkOwned({ id: 'local-c', title: 'Another' });
    expectPermutationInvariant([a, b, c], 'title', ['local-c', 'local-a', 'local-b']);
  });

  it('uses Spanish collation — ñ sorts after n, not after z (E5S.7)', () => {
    const pena = mkOwned({ id: 'local-pena', title: 'pena' });
    const pena2 = mkOwned({ id: 'local-pena2', title: 'peña' });
    const pera = mkOwned({ id: 'local-pera', title: 'pera' });
    const zz = mkOwned({ id: 'local-zz', title: 'zz' });
    const sorted = ids(sortRecipes([pena2, zz, pera, pena], 'title', 'es'));
    // Spanish collation: pena < peña < pera — and all before zz.
    expect(sorted).toEqual(['local-pena', 'local-pena2', 'local-pera', 'local-zz']);
  });

  it('orders accents case/accent-insensitively at base sensitivity', () => {
    const collator = compareByTitle('es');
    const cafe = mkOwned({ id: 'local-cafe', title: 'café' });
    const cafePlain = mkOwned({ id: 'local-cafeplain', title: 'cafe' });
    // Equal at base sensitivity → id tie-break decides deterministically.
    const pair = [cafePlain, cafe].sort(collator).map((r) => r.id);
    expect(pair).toEqual(['local-cafe', 'local-cafeplain']);
  });
});

describe('sortRecipes — recent (E5S.6)', () => {
  it('keeps demo recipes first in authored order, owned newest-first after', () => {
    const demo1 = mkDemo({ id: 'demo-one' });
    const demo2 = mkDemo({ id: 'demo-two' });
    const older = mkOwned({ id: 'local-old', updatedAt: '2024-01-01T00:00:00.000Z' });
    const newer = mkOwned({ id: 'local-new', updatedAt: '2024-06-01T00:00:00.000Z' });
    // Input interleaves demo/owned — output must regroup deterministically.
    const sorted = ids(sortRecipes([older, demo2, newer, demo1], 'recent', 'es'));
    expect(sorted).toEqual(['demo-two', 'demo-one', 'local-new', 'local-old']);
  });

  it('resolves identical updatedAt by id — permutation invariant', () => {
    const a = mkOwned({ id: 'local-b', updatedAt: '2024-03-01T00:00:00.000Z' });
    const b = mkOwned({ id: 'local-a', updatedAt: '2024-03-01T00:00:00.000Z' });
    const c = mkOwned({ id: 'local-c', updatedAt: '2024-02-01T00:00:00.000Z' });
    expectPermutationInvariant([a, b, c], 'recent', ['local-a', 'local-b', 'local-c']);
  });
});

describe('sortRecipes — contract invariants', () => {
  it('never mutates the input array', () => {
    const a = mkOwned({ id: 'local-a', minutes: 30 });
    const b = mkOwned({ id: 'local-b', minutes: 10 });
    const input = [a, b];
    const snapshot = [...input];
    sortRecipes(input, 'time', 'es');
    expect(input).toEqual(snapshot);
  });

  it('exposes exactly the three sanctioned orders', () => {
    expect(RECIPE_SORT_ORDERS).toEqual(['recent', 'title', 'time']);
  });
});
