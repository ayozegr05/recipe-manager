import { DEMO_RECIPES, RECIPE_CATEGORIES } from '../data/demo-recipes';
import { readFileSync } from 'fs';
import { join } from 'path';
import { countByCategory, filterRecipes, normalizeText } from '../lib/filter';
import type { LocalRecipe } from '../data/local-recipe';

let fixtureSeq = 0;
function mkRecipe(overrides: Partial<LocalRecipe> & { id: string }): LocalRecipe {
  fixtureSeq += 1;
  return {
    title: `Fixture ${fixtureSeq}`,
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 30,
    difficulty: 'easy',
    servings: 2,
    photos: [],
    ingredients: [],
    steps: [],
    tags: [],
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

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

/**
 * E5S — Phase 5.3 search/filter pipeline matrix. Corpus recipes are
 * synthetic owned shapes; the pipeline never touches the network by
 * construction (pure synchronous module — E5S.10).
 */
describe('E5S.1 — tokenized AND search', () => {
  const chickenLemon = mkRecipe({ id: 'local-cl', title: 'Pollo al limón asado' });
  const lemonOnly = mkRecipe({ id: 'local-lo', title: 'Sorbete de limón' });
  const chickenOnly = mkRecipe({ id: 'local-co', title: 'Pollo al ajillo' });

  it('matches tokens in any order within the title', () => {
    const results = filterRecipes([chickenLemon, lemonOnly, chickenOnly], {
      query: 'limón pollo',
    });
    expect(results.map((r) => r.id)).toEqual(['local-cl']);
  });

  it('requires ALL tokens — partial matches drop out', () => {
    expect(filterRecipes([lemonOnly, chickenOnly], { query: 'pollo limón' })).toEqual([]);
  });

  it('tokens can hit across DIFFERENT fields (title + ingredient)', () => {
    const cross = mkRecipe({
      id: 'local-cross',
      title: 'Pollo asado',
      ingredients: [{ id: 'i1', customName: 'zumo de limón' }],
    });
    const results = filterRecipes([cross, lemonOnly], { query: 'pollo limón' });
    expect(results.map((r) => r.id)).toEqual(['local-cross']);
  });
});

describe('E5S.2 — accent/case insensitivity', () => {
  // Matrix note: E5S.2 as written uses the query `espaniola` — that is
  // NOT the accent-free form of `española` (which is `espanola`; the
  // matrix reading is a typo). Diacritic-insensitivity is pinned here
  // with the correct forms in BOTH directions; no phonetic/fuzzy
  // matching is introduced (out of D6 scope).
  it('espanola matches Española; CAFÉ matches café', () => {
    const tortilla = mkRecipe({ id: 'local-t', title: 'Tortilla Española' });
    const coffee = mkRecipe({ id: 'local-c', title: 'café helado' });
    expect(filterRecipes([tortilla], { query: 'espanola' }).map((r) => r.id)).toEqual(['local-t']);
    expect(filterRecipes([coffee], { query: 'CAFÉ' }).map((r) => r.id)).toEqual(['local-c']);
    // Reverse direction: accented query matches unaccented content too.
    expect(filterRecipes([tortilla], { query: 'ESPAÑOLA' }).map((r) => r.id)).toEqual(['local-t']);
  });
});

describe('E5S.3 — ingredient-name matching', () => {
  it('matches customName ingredients with no title hit', () => {
    const recipe = mkRecipe({
      id: 'local-ing',
      title: 'Arroz cremoso',
      ingredients: [{ id: 'i1', customName: 'parmesano curado' }],
    });
    expect(filterRecipes([recipe], { query: 'parmesano' }).map((r) => r.id)).toEqual(['local-ing']);
  });

  it('matches catalog display names through the injected resolver', () => {
    const recipe = mkRecipe({
      id: 'local-cat',
      title: 'Ensalada tibia',
      ingredients: [{ id: 'i1', ingredientId: 'chicken' }],
    });
    const resolver = (id: string) => (id === 'chicken' ? 'Pollo' : undefined);
    const hit = filterRecipes([recipe], { query: 'pollo' }, { resolveCatalogName: resolver });
    expect(hit.map((r) => r.id)).toEqual(['local-cat']);
    // Without a resolver the catalog name contributes nothing — never invented.
    expect(filterRecipes([recipe], { query: 'pollo' })).toEqual([]);
  });

  it('does NOT match catalog aliases (D6 strict: display names only)', () => {
    const recipe = mkRecipe({
      id: 'local-alias',
      title: 'Ensalada tibia',
      ingredients: [{ id: 'i1', ingredientId: 'chicken' }],
    });
    const resolver = (id: string) => (id === 'chicken' ? 'Chicken' : undefined);
    // 'pollo' is only an alias here (the resolved display name is English).
    expect(filterRecipes([recipe], { query: 'pollo' }, { resolveCatalogName: resolver })).toEqual(
      [],
    );
  });
});

describe('E5S.4 — description matching', () => {
  it('hits the description corpus', () => {
    const recipe = mkRecipe({
      id: 'local-desc',
      title: 'Gazpacho',
      description: 'Sopa fría de tomate tradicional andaluza',
    });
    expect(filterRecipes([recipe], { query: 'andaluza' }).map((r) => r.id)).toEqual(['local-desc']);
  });
});

describe('E5S.5 — combined intersection exact result sets', () => {
  const corpus = [
    mkRecipe({
      id: 'local-a',
      title: 'pollo limón',
      categoryId: 'mains',
      difficulty: 'easy',
      minutes: 25,
    }),
    mkRecipe({
      id: 'local-b',
      title: 'pollo limón',
      categoryId: 'mains',
      difficulty: 'hard',
      minutes: 90,
    }),
    mkRecipe({
      id: 'local-c',
      title: 'pollo limón',
      categoryId: 'tapas',
      difficulty: 'easy',
      minutes: 20,
    }),
    mkRecipe({
      id: 'local-d',
      title: 'pollo limón',
      categoryId: 'mains',
      difficulty: 'medium',
      minutes: 40,
    }),
    mkRecipe({
      id: 'local-e',
      title: 'ensalada',
      categoryId: 'mains',
      difficulty: 'easy',
      minutes: 15,
    }),
  ];
  const favorites = new Set(['local-a', 'local-c']);

  it('text × category', () => {
    const r = filterRecipes(corpus, { query: 'pollo', categoryId: 'mains' });
    expect(r.map((x) => x.id).sort()).toEqual(['local-a', 'local-b', 'local-d']);
  });

  it('text × favorites-only', () => {
    const r = filterRecipes(
      corpus,
      { query: 'pollo', favoritesOnly: true },
      { favoriteIds: favorites },
    );
    expect(r.map((x) => x.id).sort()).toEqual(['local-a', 'local-c']);
  });

  it('text × difficulty multi-select', () => {
    const r = filterRecipes(corpus, { query: 'pollo', difficulty: ['easy', 'hard'] });
    expect(r.map((x) => x.id).sort()).toEqual(['local-a', 'local-b', 'local-c']);
  });

  it('text × maxMinutes inclusive bound', () => {
    const r = filterRecipes(corpus, { query: 'pollo', maxMinutes: 25 });
    expect(r.map((x) => x.id).sort()).toEqual(['local-a', 'local-c']);
  });

  it('full intersection: text × category × favorites × difficulty × time', () => {
    const r = filterRecipes(
      corpus,
      {
        query: 'pollo',
        categoryId: 'mains',
        favoritesOnly: true,
        difficulty: ['easy'],
        maxMinutes: 30,
      },
      { favoriteIds: favorites },
    );
    expect(r.map((x) => x.id)).toEqual(['local-a']);
  });

  it('empty difficulty array means NO difficulty filter', () => {
    expect(filterRecipes(corpus, { query: 'pollo', difficulty: [] })).toHaveLength(4);
  });
});

describe('E5S — category edge cases', () => {
  it('custom category ids filter by exact stable-id equality', () => {
    const custom = mkRecipe({ id: 'local-cu', categoryId: 'ucat-custom1' as never });
    const other = mkRecipe({ id: 'local-ot', categoryId: 'mains' });
    const r = filterRecipes([custom, other], { query: '', categoryId: 'ucat-custom1' as never });
    expect(r.map((x) => x.id)).toEqual(['local-cu']);
  });

  it('unknown-category recipes are never hidden by catalog non-membership', () => {
    const orphan = mkRecipe({ id: 'local-orphan', categoryId: 'ucat-gone' as never });
    // No filter → the unknown-category recipe stays visible.
    expect(filterRecipes([orphan], { query: '' }).map((x) => x.id)).toEqual(['local-orphan']);
    // Filtering by that exact id still finds it — catalog membership never consulted.
    expect(filterRecipes([orphan], { query: '', categoryId: 'ucat-gone' as never })).toHaveLength(
      1,
    );
  });
});

describe('E5S — query edge cases (whitespace/empty)', () => {
  const one = mkRecipe({ id: 'local-one', title: 'uno' });

  it('empty and whitespace-only queries disable the text filter', () => {
    expect(filterRecipes([one], { query: '' })).toHaveLength(1);
    expect(filterRecipes([one], { query: '   ' })).toHaveLength(1);
    expect(filterRecipes([one], { query: '\t \n ' })).toHaveLength(1);
  });

  it('leading/trailing/multiple inner spaces tokenize cleanly', () => {
    const r = mkRecipe({ id: 'local-sp', title: 'pollo con limón' });
    expect(filterRecipes([r], { query: '  pollo    limón  ' }).map((x) => x.id)).toEqual([
      'local-sp',
    ]);
  });
});

describe('E5S — absent optional data', () => {
  it('recipes without description/tags still match on the remaining corpus', () => {
    const bare = mkRecipe({
      id: 'local-bare',
      title: 'lentejas',
      description: undefined,
      tags: [],
    });
    expect(filterRecipes([bare], { query: 'lentejas' })).toHaveLength(1);
    // A query hitting only the absent description never crashes.
    expect(filterRecipes([bare], { query: 'descripcion-inexistente' })).toEqual([]);
  });

  it('maxMinutes compares schema-required total minutes', () => {
    const quick = mkRecipe({ id: 'local-q', minutes: 10, cookMinutes: undefined });
    expect(filterRecipes([quick], { query: '', maxMinutes: 10 })).toHaveLength(1);
    expect(filterRecipes([quick], { query: '', maxMinutes: 9 })).toEqual([]);
  });
});

describe('E5S.12 — malformed input fuzz', () => {
  const one = mkRecipe({ id: 'local-fz', title: 'pollo' });

  it('unicode edge cases never crash and have defined behavior', () => {
    const cases = [
      '🍕🍕🍕',
      'pollo null',
      '́combining-only',
      'ＦＵＬＬＷＩＤＴＨ',
      'a'.repeat(200),
      '\\d+ regex-ish (chars)',
      '؟؟ arabic punctuation',
    ];
    for (const query of cases) {
      expect(() => filterRecipes([one], { query })).not.toThrow();
    }
    // Emoji query matches nothing — defined behavior, zero crash.
    expect(filterRecipes([one], { query: '🍕' })).toEqual([]);
    // A 200-char non-matching query is just a miss.
    expect(filterRecipes([one], { query: 'a'.repeat(200) })).toEqual([]);
  });
});

describe('E5S.9 — performance guard', () => {
  it('2 000 synthetic recipes filter within budget across repeated keystrokes', () => {
    const big = Array.from({ length: 2000 }, (_, i) =>
      mkRecipe({
        id: `local-perf-${i}`,
        title: `Receta número ${i} con pollo`,
        description: 'Una descripción razonablemente larga para simular contenido real '.repeat(3),
        ingredients: [
          { id: `i${i}a`, customName: 'ingrediente uno' },
          { id: `i${i}b`, customName: 'ingrediente dos' },
        ],
      }),
    );
    const start = Date.now();
    // Ten simulated keystrokes — the memoized corpus keeps this linear-light.
    for (let k = 0; k < 10; k++) {
      const r = filterRecipes(big, {
        query: 'pollo ingrediente',
        difficulty: ['easy'],
        maxMinutes: 60,
      });
      expect(r.length).toBeGreaterThan(0);
    }
    const elapsed = Date.now() - start;
    // Generous CI budget: far above observed cost, far below accidental O(n²).
    expect(elapsed).toBeLessThan(3000);
  });
});

describe('E5S.10 — offline by construction', () => {
  it('the pipeline module imports no network/client modules', () => {
    const source = readFileSync(join(__dirname, '..', 'lib', 'filter.ts'), 'utf8');
    expect(source).not.toMatch(/sync-client|fetch\(|axios|api-client/);
  });

  it('the full filter pipeline runs with zero mocks — pure local computation', () => {
    const r = mkRecipe({ id: 'local-off', title: 'pollo' });
    expect(
      filterRecipes(
        [r],
        { query: 'pollo', favoritesOnly: true },
        { favoriteIds: new Set(['local-off']) },
      ),
    ).toHaveLength(1);
  });
});
