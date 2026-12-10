import { DEMO_RECIPES, RECIPE_CATEGORIES } from '../data/demo-recipes';
import { countByCategory, filterRecipes, normalizeText } from '../lib/filter';

describe('normalizeText', () => {
  it('lowercases and trims', () => {
    expect(normalizeText('  Paella  ')).toBe('paella');
  });

  it('strips Spanish diacritics', () => {
    expect(normalizeText('Tiramisú')).toBe('tiramisu');
    expect(normalizeText('española')).toBe('espanola');
    expect(normalizeText('Jalapeño')).toBe('jalapeno');
  });
});

describe('filterRecipes', () => {
  it('returns the whole collection with no filters', () => {
    expect(filterRecipes(DEMO_RECIPES, { query: '' })).toHaveLength(DEMO_RECIPES.length);
    expect(filterRecipes(DEMO_RECIPES, { query: '   ' })).toHaveLength(DEMO_RECIPES.length);
  });

  it('matches titles case-insensitively', () => {
    const results = filterRecipes(DEMO_RECIPES, { query: 'PAELLA' });
    expect(results.map((r) => r.id)).toEqual(['paella-valenciana']);
  });

  it('matches accent-insensitively in both directions', () => {
    // Query without accent matches accented title/tag.
    expect(filterRecipes(DEMO_RECIPES, { query: 'tiramisu' })[0].id).toBe('tiramisu');
    expect(filterRecipes(DEMO_RECIPES, { query: 'mexico' })[0].id).toBe('guacamole');
    // Query with accent also matches.
    expect(filterRecipes(DEMO_RECIPES, { query: 'méxico' })[0].id).toBe('guacamole');
  });

  it('searches tag metadata, not only titles', () => {
    const results = filterRecipes(DEMO_RECIPES, { query: 'garbanzo' });
    expect(results.map((r) => r.id)).toEqual(['hummus']);
  });

  it('filters by category id', () => {
    const tapas = filterRecipes(DEMO_RECIPES, { query: '', categoryId: 'tapas' });
    expect(tapas.every((r) => r.categoryId === 'tapas')).toBe(true);
    expect(tapas.length).toBeGreaterThan(0);
  });

  it('combines query and category (AND semantics)', () => {
    const results = filterRecipes(DEMO_RECIPES, { query: 'dip', categoryId: 'tapas' });
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.categoryId === 'tapas')).toBe(true);
    // Same query in another category yields different results.
    expect(filterRecipes(DEMO_RECIPES, { query: 'dip', categoryId: 'desserts' })).toEqual([]);
  });

  it('returns an empty array when nothing matches', () => {
    expect(filterRecipes(DEMO_RECIPES, { query: 'sushi' })).toEqual([]);
  });
});

describe('countByCategory', () => {
  it('counts every category id and covers all recipes', () => {
    const counts = countByCategory(DEMO_RECIPES);
    expect(Object.keys(counts).sort()).toEqual([...RECIPE_CATEGORIES].sort());
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(DEMO_RECIPES.length);
  });
});
