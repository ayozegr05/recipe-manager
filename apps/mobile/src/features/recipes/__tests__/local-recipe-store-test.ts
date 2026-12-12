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
});
