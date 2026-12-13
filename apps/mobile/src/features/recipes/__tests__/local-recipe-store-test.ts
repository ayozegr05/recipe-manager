import {
  createLocalRecipeStore,
  LOCAL_RECIPES_STORAGE_KEY,
  STORAGE_VERSION,
} from '../lib/local-recipe-store';
import type { LocalRecipe } from '../data/local-recipe';

/** In-memory storage adapter — exercises real store semantics. */
function fakeStorage(initial?: string) {
  const map = new Map<string, string>();
  if (initial != null) map.set(LOCAL_RECIPES_STORAGE_KEY, initial);
  return {
    map,
    getItem: jest.fn(async (key: string) => map.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      map.set(key, value);
    }),
    failGet: false,
    failSet: false,
  };
}

function validRecipe(id = 'local-aaa'): LocalRecipe {
  return {
    id,
    title: 'Mi receta',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    photos: [],
    ingredients: [{ id: 'i1', customName: 'Tamarindo', quantity: 2, unit: 'unit' }],
    steps: [{ id: 's1', text: 'Mezclar todo.' }],
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('local-recipe-store', () => {
  it('hydrates as empty when nothing is stored — writes allowed', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    const result = await store.hydrate();
    expect(result.status).toBe('empty');
    await expect(store.save(validRecipe())).resolves.toMatchObject({ id: 'local-aaa' });
  });

  it('hydrates stored recipes and versions the payload', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe());
    const raw = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(raw.version).toBe(STORAGE_VERSION);

    const store2 = createLocalRecipeStore(storage);
    const result = await store2.hydrate();
    expect(result.status).toBe('ready');
    expect(result.recipes).toHaveLength(1);
    expect(result.recipes[0].title).toBe('Mi receta');
  });

  it('reports corrupt payloads and refuses writes — never clobbers', async () => {
    const storage = fakeStorage('{broken json');
    const store = createLocalRecipeStore(storage);
    const result = await store.hydrate();
    expect(result.status).toBe('corrupt');
    await expect(store.save(validRecipe())).rejects.toThrow('hydration failed');
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe('{broken json');
  });

  it('reports corrupt content (valid JSON, invalid shape)', async () => {
    const storage = fakeStorage(JSON.stringify({ version: 99, recipes: [{ bad: true }] }));
    const store = createLocalRecipeStore(storage);
    expect((await store.hydrate()).status).toBe('corrupt');
    await expect(store.save(validRecipe())).rejects.toThrow();
  });

  it('reports a read failure distinctly from corruption', async () => {
    const storage = fakeStorage();
    storage.getItem.mockRejectedValue(new Error('io error'));
    const store = createLocalRecipeStore(storage);
    const result = await store.hydrate();
    expect(result.status).toBe('error');
    await expect(store.save(validRecipe())).rejects.toThrow();
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('treats a read timeout as a failure — writes refused, data intact', async () => {
    jest.useFakeTimers();
    try {
      const stored = JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe()] });
      const storage = fakeStorage(stored);
      storage.getItem.mockImplementation(() => new Promise(() => {})); // never settles
      const store = createLocalRecipeStore(storage);
      const hydration = store.hydrate();
      await jest.advanceTimersByTimeAsync(2_100);
      const result = await hydration;
      expect(result.status).toBe('timeout');
      // A timeout must NEVER enable writes or touch persisted data.
      await expect(store.save(validRecipe('local-b'))).rejects.toThrow('hydration failed');
      expect(storage.setItem).not.toHaveBeenCalled();
      expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe(stored);
    } finally {
      jest.useRealTimers();
    }
  });

  it('a late read resolution cannot flip the post-timeout state', async () => {
    jest.useFakeTimers();
    try {
      const stored = JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe()] });
      let resolveRead: ((value: string | null) => void) | undefined;
      const storage = fakeStorage(stored);
      storage.getItem.mockImplementation(
        () =>
          new Promise<string | null>((resolve) => {
            resolveRead = resolve;
          }),
      );
      const store = createLocalRecipeStore(storage);
      const hydration = store.hydrate();
      await jest.advanceTimersByTimeAsync(2_100);
      expect((await hydration).status).toBe('timeout');
      // The abandoned read settles late — nothing subscribes to it, so
      // the store stays in its timeout state and writes stay refused.
      resolveRead?.(stored);
      await jest.advanceTimersByTimeAsync(0);
      await expect(store.save(validRecipe('local-b'))).rejects.toThrow();
      expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe(stored);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects a file with duplicate recipe ids as corrupt', async () => {
    const a = validRecipe('local-dup');
    const payload = JSON.stringify({ version: STORAGE_VERSION, recipes: [a, { ...a }] });
    const storage = fakeStorage(payload);
    const store = createLocalRecipeStore(storage);
    expect((await store.hydrate()).status).toBe('corrupt');
    await expect(store.save(validRecipe('local-b'))).rejects.toThrow();
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe(payload);
  });

  it('a failed save does not leak into the committed cache or later writes', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    storage.setItem.mockRejectedValueOnce(new Error('disk full'));
    await expect(store.save(validRecipe('local-bad'))).rejects.toThrow('disk full');
    // The failed recipe was never committed — a later successful write
    // persists a snapshot that does not contain it.
    await store.save(validRecipe('local-good'));
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-good']);
  });

  it('keeps the queue alive across a failed write — retry then succeed', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    storage.setItem.mockRejectedValueOnce(new Error('transient'));
    await expect(store.save(validRecipe('local-a'))).rejects.toThrow('transient');
    // Same recipe retried — the queue recovered and commits cleanly.
    await expect(store.save(validRecipe('local-a'))).resolves.toMatchObject({ id: 'local-a' });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
  });

  it('a failed edit leaves the previously committed record untouched', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockRejectedValueOnce(new Error('io'));
    await expect(store.save({ ...validRecipe('local-a'), title: 'Edit rota' })).rejects.toThrow(
      'io',
    );
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes[0].title).toBe('Mi receta'); // committed version
  });

  it('reconciles a write that landed but reported failure — save resolves', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    // setItem persists the bytes, then rejects — an ambiguous failure.
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('bridge error after flush');
    });
    // Read-back confirms the snapshot → save resolves with the recipe.
    await expect(store.save(validRecipe('local-x'))).resolves.toMatchObject({ id: 'local-x' });
    const raw = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(raw.recipes).toHaveLength(1);
    // A retry of the same recipe upserts — never duplicates.
    await store.save(validRecipe('local-x'));
    expect(JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!).recipes).toHaveLength(1);
  });

  it('keeps failed-photo references when the write outcome is uncertain', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    // setItem rejects AND the read-back fails too — outcome unknown.
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(store.save(validRecipe())).rejects.toMatchObject({
      name: 'LocalRecipeStoreError',
      reason: 'write-uncertain',
    });
    // Queue still alive: a subsequent write proceeds — and since the
    // cache kept the old committed state, the next candidate never
    // loses the recipes that may secretly have landed.
    storage.setItem.mockImplementation(async (key: string, value: string) => {
      storage.map.set(key, value);
    });
    await expect(store.save(validRecipe('local-b'))).resolves.toBeTruthy();
    const raw = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(raw.recipes).toHaveLength(1);
    expect(raw.recipes[0].id).toBe('local-b');
  });

  it('reports a provably-absent write as an ordinary failure', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    // setItem rejects BEFORE writing — read-back proves nothing
    // landed, so the original adapter error surfaces unchanged.
    storage.setItem.mockRejectedValueOnce(new Error('quota'));
    await expect(store.save(validRecipe())).rejects.toThrow('quota');
    // Storage still empty — the failed recipe never reached the cache.
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBeUndefined();
  });

  it('rejects saves before hydration', async () => {
    const store = createLocalRecipeStore(fakeStorage());
    await expect(store.save(validRecipe())).rejects.toThrow('before hydrate');
  });

  it('rejects structurally invalid recipes', async () => {
    const store = createLocalRecipeStore(fakeStorage());
    await store.hydrate();
    const bad = { ...validRecipe(), steps: [] };
    await expect(store.save(bad)).rejects.toThrow('storage validation');
  });

  it('serializes concurrent writes — final state matches last save', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    const a = validRecipe('local-a');
    const b = { ...validRecipe('local-b'), title: 'Segunda' };
    const a2 = { ...a, title: 'Primera editada' };
    await Promise.all([store.save(a), store.save(b), store.save(a2)]);
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(2);
    expect(file.recipes.find((r: LocalRecipe) => r.id === 'local-a').title).toBe('Primera editada');
  });

  it('updates an existing recipe in place (same id)', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe());
    await store.save({ ...validRecipe(), title: 'Editada' });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].title).toBe('Editada');
  });

  it('removes a recipe and persists the smaller collection', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await store.save(validRecipe('local-b'));
    await store.remove('local-a');
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-b']);
  });

  it('removing an absent id is a confirmed no-op — no write', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockClear();
    await store.remove('local-ghost');
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('refuses removal before hydration or after a failed one', async () => {
    const unhydrated = createLocalRecipeStore(fakeStorage());
    await expect(unhydrated.remove('local-a')).rejects.toThrow('before hydrate');
    const storage = fakeStorage('{broken json');
    const corrupt = createLocalRecipeStore(storage);
    await corrupt.hydrate();
    await expect(corrupt.remove('local-a')).rejects.toThrow('hydration failed');
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe('{broken json');
  });

  it('a provably-absent removal keeps the persisted collection untouched', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    const persisted = storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!;
    storage.setItem.mockRejectedValueOnce(new Error('quota'));
    await expect(store.remove('local-a')).rejects.toThrow('quota');
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe(persisted);
    // The failed removal never reached the cache — a later save still
    // builds on the collection containing local-a.
    await store.save(validRecipe('local-b'));
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(2);
  });

  it('reconciles a removal that landed but reported failure', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('bridge error after flush');
    });
    await expect(store.remove('local-a')).resolves.toBeUndefined();
    expect(JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!).recipes).toHaveLength(0);
  });

  it('reports an unverifiable removal as write-uncertain — files must be kept', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(store.remove('local-a')).rejects.toMatchObject({
      name: 'LocalRecipeStoreError',
      reason: 'write-uncertain',
    });
  });

  it('serializes removes with saves — ordering guaranteed', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // save(b) then remove(b) racing: the queue applies them in order.
    await Promise.all([store.save(validRecipe('local-b')), store.remove('local-b')]);
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-a']);
  });
});
