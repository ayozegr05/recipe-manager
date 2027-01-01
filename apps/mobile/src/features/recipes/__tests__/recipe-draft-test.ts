import {
  draftFromRecipe,
  draftPhotoSource,
  draftToRecipe,
  draftToSyncedRecipe,
  draftsEqual,
  emptyDraft,
  isDraftDirty,
  isDraftValid,
  validateDraft,
  validateIngredientEntry,
  type RecipeDraft,
} from '../lib/recipe-draft';
import type { LocalRecipe, SyncedRecipe } from '../data/local-recipe';
import type { RecipeIngredient } from '../data/demo-recipes';

function validDraft(): RecipeDraft {
  return {
    title: 'Tortilla',
    description: '',
    categoryId: 'mains',
    servings: '4',
    prepMinutes: '15',
    cookMinutes: '20',
    difficulty: 'easy',
    photos: [],
    coverPhotoId: null,
    ingredients: [{ id: 'ing-1', ingredientId: 'egg', quantity: 4, unit: 'unit' }],
    steps: [{ id: 'st-1', text: 'Cuajar.' }],
  };
}

function storedRecipe(): LocalRecipe {
  return {
    id: 'local-1',
    title: 'Original',
    description: 'Desc',
    categoryId: 'mains',
    prepMinutes: 10,
    cookMinutes: 15,
    minutes: 25,
    difficulty: 'medium',
    servings: 3,
    photos: [{ id: 'p1', fileName: 'a.jpg' }],
    coverPhotoId: 'p1',
    ingredients: [
      { id: 'i1', ingredientId: 'egg', quantity: 2, unit: 'unit' },
      { id: 'i2', customName: 'Secreto', toTaste: true },
    ],
    steps: [{ id: 's1', text: 'Paso.' }],
    tags: [],
    createdAt: 't0',
    updatedAt: 't0',
  };
}

describe('emptyDraft / draftFromRecipe', () => {
  it('creates a pristine draft — not dirty', () => {
    const d = emptyDraft();
    expect(d.title).toBe('');
    expect(d.steps).toEqual([]);
    expect(isDraftDirty(d)).toBe(false);
  });

  it('typing anything marks a new draft dirty', () => {
    expect(isDraftDirty({ ...emptyDraft(), title: 'X' })).toBe(true);
    expect(isDraftDirty({ ...emptyDraft(), servings: '2' })).toBe(true);
  });

  it('editing starts as a deep copy — the stored recipe is never mutated', () => {
    const recipe = storedRecipe();
    const d = draftFromRecipe(recipe);
    expect(d.sourceRecipeId).toBe('local-1');
    expect(d.servings).toBe('3');
    expect(d.steps[0].id).toBe('s1'); // stable ids
    expect(d.ingredients.map((i) => i.id)).toEqual(['i1', 'i2']);
    d.title = 'Cambiado';
    d.steps[0].text = 'Otro';
    expect(recipe.title).toBe('Original');
    expect(recipe.steps[0].text).toBe('Paso.');
  });

  it('a fresh edit draft is not dirty; any change is', () => {
    const recipe = storedRecipe();
    const d = draftFromRecipe(recipe);
    expect(isDraftDirty(d, recipe)).toBe(false);
    expect(isDraftDirty({ ...d, title: 'Otra' }, recipe)).toBe(true);
  });
});

describe('draftsEqual', () => {
  it('ignores sourceRecipeId and detects real edits', () => {
    const a = validDraft();
    expect(draftsEqual(a, { ...a, sourceRecipeId: 'local-9' })).toBe(true);
    expect(draftsEqual(a, { ...a, title: 'Otra' })).toBe(false);
  });
});

describe('validateDraft — general info', () => {
  it('passes on a complete draft', () => {
    expect(isDraftValid(validateDraft(validDraft()))).toBe(true);
  });

  it('requires title, category and difficulty', () => {
    const errors = validateDraft({
      ...validDraft(),
      title: '  ',
      categoryId: null,
      difficulty: null,
    });
    expect(errors.title).toBe('titleRequired');
    expect(errors.category).toBe('categoryRequired');
    expect(errors.difficulty).toBe('difficultyRequired');
  });

  it('unknown catalog ids are invalid-on-edit when the oracle is supplied (Phase 5.1b)', () => {
    const draft = { ...validDraft(), categoryId: 'custom-not-in-catalog' };
    // Without the oracle: format is the only gate — backwards compatible.
    expect(validateDraft(draft).category).toBeUndefined();
    // Oracle resolves → valid; oracle cannot resolve → invalid-on-edit.
    expect(validateDraft(draft, { isCategoryResolvable: () => true }).category).toBeUndefined();
    expect(validateDraft(draft, { isCategoryResolvable: () => false }).category).toBe(
      'categoryUnresolved',
    );
    // A null category stays categoryRequired — never mislabeled.
    expect(
      validateDraft({ ...validDraft(), categoryId: null }, { isCategoryResolvable: () => false })
        .category,
    ).toBe('categoryRequired');
    // The draft itself is NEVER mutated by validation.
    expect(draft.categoryId).toBe('custom-not-in-catalog');
  });

  it('bounds servings to integers within the scaler contract', () => {
    for (const servings of ['0', '-2', '1.5', 'abc', '']) {
      expect(validateDraft({ ...validDraft(), servings }).servings).toBe('servingsInvalid');
    }
  });

  it('accepts empty cook minutes (no-cook recipes) but rejects bad values', () => {
    expect(validateDraft({ ...validDraft(), cookMinutes: '' }).cookMinutes).toBeUndefined();
    for (const cook of ['abc', '-5', 'x']) {
      expect(validateDraft({ ...validDraft(), cookMinutes: cook }).cookMinutes).toBe('cookInvalid');
    }
  });

  it('requires positive prep minutes', () => {
    for (const prep of ['', '0', '-3', 'abc']) {
      expect(validateDraft({ ...validDraft(), prepMinutes: prep }).prepMinutes).toBe('prepInvalid');
    }
  });
});

describe('validateIngredientEntry — field combos', () => {
  function entry(patch: Partial<RecipeIngredient>): RecipeIngredient {
    return { id: 'x', ...patch };
  }

  it('accepts catalog ref + quantity/unit, custom + toTaste', () => {
    expect(
      validateIngredientEntry(entry({ ingredientId: 'egg', quantity: 2, unit: 'unit' })),
    ).toBeUndefined();
    expect(validateIngredientEntry(entry({ customName: 'Sal', toTaste: true }))).toBeUndefined();
  });

  it('rejects catalog ref XOR violations (both / neither)', () => {
    expect(
      validateIngredientEntry(
        entry({ ingredientId: 'egg', customName: 'X', quantity: 1, unit: 'unit' }),
      ),
    ).toBe('ingredientNameInvalid');
    expect(validateIngredientEntry(entry({ quantity: 1, unit: 'unit' }))).toBe(
      'ingredientNameInvalid',
    );
  });

  it('rejects quantity XOR unit and toTaste combined with either', () => {
    expect(validateIngredientEntry(entry({ ingredientId: 'egg', quantity: 2 }))).toBe(
      'ingredientQuantityInvalid',
    );
    expect(validateIngredientEntry(entry({ ingredientId: 'egg', unit: 'unit' }))).toBe(
      'ingredientQuantityInvalid',
    );
    expect(
      validateIngredientEntry(entry({ ingredientId: 'egg', toTaste: true, unit: 'unit' })),
    ).toBe('ingredientQuantityInvalid');
  });

  it('rejects non-positive and non-finite quantities', () => {
    for (const q of [0, -1, NaN, Infinity]) {
      expect(
        validateIngredientEntry(entry({ ingredientId: 'egg', quantity: q, unit: 'unit' })),
      ).toBe('ingredientQuantityInvalid');
    }
  });

  it('flags a draft containing any invalid entry', () => {
    const draft = {
      ...validDraft(),
      ingredients: [{ id: 'bad', ingredientId: 'egg' as const, quantity: -1, unit: 'g' as const }],
    };
    expect(validateDraft(draft).ingredients).toBe('ingredientEntryInvalid');
  });
});

describe('validateDraft — steps and photos', () => {
  it('requires at least one non-empty step', () => {
    expect(validateDraft({ ...validDraft(), steps: [] }).steps).toBe('stepsRequired');
    expect(validateDraft({ ...validDraft(), steps: [{ id: 'a', text: ' ' }] }).steps).toBe(
      'stepEmpty',
    );
  });

  it('rejects more than three photos', () => {
    const photos = [0, 1, 2, 3].map((i) => ({
      id: `p${i}`,
      fileName: `f${i}.jpg`,
      isNew: true,
    }));
    expect(validateDraft({ ...validDraft(), photos }).photos).toBe('photosLimit');
  });
});

describe('draftToRecipe', () => {
  it('computes total minutes, defaults cover to first photo, keeps numeric quantities', () => {
    const d = {
      ...validDraft(),
      photos: [
        { id: 'p1', fileName: 'a.jpg', isNew: true },
        { id: 'p2', fileName: 'b.jpg', isNew: true },
      ],
    };
    const r = draftToRecipe(d);
    expect(r.minutes).toBe(35);
    expect(r.prepMinutes).toBe(15);
    expect(r.cookMinutes).toBe(20);
    expect(r.coverPhotoId).toBe('p1');
    expect(typeof r.ingredients[0].quantity).toBe('number');
  });

  it('omits cookMinutes entirely for no-cook recipes', () => {
    const r = draftToRecipe({ ...validDraft(), cookMinutes: '' });
    expect(r.cookMinutes).toBeUndefined();
    expect(r.minutes).toBe(15);
  });

  it('preserves the original id when editing', () => {
    const r = draftToRecipe(validDraft(), storedRecipe());
    expect(r.id).toBe('local-1');
  });

  it('preserves user text verbatim — no localization of content', () => {
    const d = validDraft();
    d.steps[0].text = 'Añadir el sofrito.';
    expect(draftToRecipe(d).steps[0].text).toBe('Añadir el sofrito.');
  });
});

function syncedRecipe(over: Partial<SyncedRecipe> = {}): SyncedRecipe {
  return {
    id: 'cccccccccccccccccccccccc',
    clientId: 'local-11111111-1111-4111-8111-111111111111',
    rev: 2,
    title: 'Synced original',
    description: 'Server desc',
    categoryId: 'mains',
    prepMinutes: 10,
    cookMinutes: 15,
    minutes: 25,
    difficulty: 'medium',
    servings: 3,
    photos: [
      { id: 'rp1', url: 'https://cdn.example.com/a.png', provider: 'cloudinary' },
      { id: 'rp2', url: 'https://cdn.example.com/b.png' },
    ],
    coverPhotoId: 'rp1',
    ingredients: [
      { id: 'i1', ingredientId: 'egg', quantity: 2, unit: 'unit' },
      { id: 'i2', customName: 'Secreto', toTaste: true },
    ],
    steps: [{ id: 's1', text: 'Paso.' }],
    favorite: true,
    tags: ['server-tag'],
    createdAt: 't0',
    updatedAt: 't1',
    ...over,
  };
}

describe('synced records — Phase 4C editing', () => {
  it('draftFromRecipe maps remote photos into DraftPhoto.remote — no fileName', () => {
    const d = draftFromRecipe(syncedRecipe());
    expect(d.sourceRecipeId).toBe('cccccccccccccccccccccccc');
    expect(d.photos).toEqual([
      {
        id: 'rp1',
        remote: { id: 'rp1', url: 'https://cdn.example.com/a.png', provider: 'cloudinary' },
        isNew: false,
      },
      { id: 'rp2', remote: { id: 'rp2', url: 'https://cdn.example.com/b.png' }, isNew: false },
    ]);
    expect(d.photos.every((p) => p.fileName == null)).toBe(true);
    expect(d.coverPhotoId).toBe('rp1');
    expect(isDraftDirty(d, syncedRecipe())).toBe(false);
  });

  it('draftPhotoSource resolves remote URLs, never file URIs', () => {
    const d = draftFromRecipe(syncedRecipe());
    expect(draftPhotoSource(d.photos[0]!)).toEqual({ uri: 'https://cdn.example.com/a.png' });
    expect(draftPhotoSource({ id: 'x', fileName: 'f.jpg', isNew: true })).toEqual({
      uri: expect.stringContaining('f.jpg'),
    });
    expect(draftPhotoSource({ id: 'x', isNew: true })).toBeUndefined();
  });

  it('draftToSyncedRecipe preserves server id, snapshot rev, clientId and remote photos', () => {
    const src = syncedRecipe();
    const d = draftFromRecipe(src);
    d.title = 'Edited title';
    const out = draftToSyncedRecipe(d, src);
    expect(out.id).toBe(src.id); // same server id — a PATCH, never a create
    expect(out.rev).toBe(src.rev); // the SNAPSHOT rev fences the write
    expect(out.clientId).toBe(src.clientId);
    expect(out.title).toBe('Edited title');
    expect(out.photos).toEqual(src.photos); // remote refs preserved verbatim
    expect(out.coverPhotoId).toBe('rp1');
    expect(out.favorite).toBe(true);
    expect(out.tags).toEqual(['server-tag']);
  });

  it('draftToSyncedRecipe recomputes mutable fields and keeps cover among remote photos', () => {
    const src = syncedRecipe();
    const d = draftFromRecipe(src);
    d.coverPhotoId = 'rp2';
    d.prepMinutes = '30';
    d.cookMinutes = '';
    const out = draftToSyncedRecipe(d, src);
    expect(out.coverPhotoId).toBe('rp2');
    expect(out.prepMinutes).toBe(30);
    expect(out.cookMinutes).toBeUndefined();
    expect(out.minutes).toBe(30);
  });
});
