// E4D.100 instrumentation hooks — the partition-lock wrapper below
// delegates transparently unless armed, so every other test in this
// file exercises unchanged behavior.
const mockLockProbe = {
  armed: false,
  acquisitions: 0,
  reentryAttempts: [] as string[],
  executing: new Set<string>(),
};
jest.mock('../../sync/storage-partitions', () => {
  const real = jest.requireActual<typeof import('../../sync/storage-partitions')>(
    '../../sync/storage-partitions',
  );
  return {
    ...real,
    withPartitionLock: jest.fn((key: string, run: () => Promise<unknown>) => {
      if (!mockLockProbe.armed) return real.withPartitionLock(key, run);
      mockLockProbe.acquisitions++;
      // A re-entry attempt: the acquisition is invoked while another
      // operation is still EXECUTING inside this non-reentrant lock —
      // it would deadlock (chained behind the outer's unsettled run),
      // so the attempt itself is the defect.
      if (mockLockProbe.executing.has(key)) mockLockProbe.reentryAttempts.push(key);
      return real.withPartitionLock(key, async () => {
        mockLockProbe.executing.add(key);
        try {
          return await run();
        } finally {
          mockLockProbe.executing.delete(key);
        }
      });
    }),
  };
});

// Retention-first tripwire (4D.4): nothing in the guest store may ever
// delete photo files — if a future change wires physical deletion into
// the store it must surface through this seam.
const mockDeletePhotoFile = jest.fn();
jest.mock('@/features/recipes/lib/recipe-photos', () => ({
  deletePhotoFile: (name: string) => mockDeletePhotoFile(name),
}));

import {
  createLocalRecipeStore,
  GUEST_PARTITION_KEY,
  LOCAL_RECIPES_STORAGE_KEY,
  STORAGE_VERSION,
} from '../lib/local-recipe-store';
import { withPartitionLock } from '../../sync/storage-partitions';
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

/** The receipt binding the migration engine supplies (4D.2, §7.1). */
function receipt(localId: string, expectedLocalRev: number, runId = 'mr-run-t1') {
  return { runId, entryId: `${runId}/0`, localId, expectedLocalRev };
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
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'Edit rota', localRev: 1 }),
    ).rejects.toThrow('io');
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
    // A retry of the same recipe is an edit fenced at the confirmed
    // rev — it upserts, never duplicates.
    await store.save({ ...validRecipe('local-x'), localRev: 1 });
    expect(JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!).recipes).toHaveLength(1);
  });

  it('blocks every later mutation after an uncertain write', async () => {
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
    // The cache may no longer match the persisted file — building
    // another candidate on it could silently resurrect or drop
    // recipes. Mutations are refused until a reliable re-hydration.
    await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
    await expect(store.remove('local-aaa')).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
    expect(storage.setItem).toHaveBeenCalledTimes(1);
  });

  it('an uncertain edit is never silently dropped by the next save', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // Audit scenario: the edit lands its bytes, then setItem rejects
    // and the read-back fails — outcome unknown.
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('bridge error after flush');
    });
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'Editada incierta', localRev: 1 }),
    ).rejects.toMatchObject({ reason: 'write-uncertain' });
    // The next mutation must NOT overwrite the file from the stale
    // cache — it is refused outright.
    await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes[0].title).toBe('Editada incierta');
  });

  it('an uncertain removal is never resurrected by the next save', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await store.save(validRecipe('local-b'));
    // The removal lands, then reports failure; read-back fails too.
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('bridge error after flush');
    });
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(store.remove('local-a')).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    // A following save would rebuild the collection from the stale
    // cache — resurrecting local-a. It is refused instead.
    await expect(store.save(validRecipe('local-c'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-b']);
  });

  it('operations already queued when a write goes uncertain are refused too', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // The first write lands its bytes then rejects; the read-back
    // fails. The second save is enqueued while writes look allowed —
    // the guard inside the queue still refuses it.
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('bridge error after flush');
    });
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    const first = store.save({ ...validRecipe('local-a'), title: 'Incierta', localRev: 1 });
    const second = store.save(validRecipe('local-b'));
    await expect(first).rejects.toMatchObject({ reason: 'write-uncertain' });
    await expect(second).rejects.toMatchObject({ reason: 'writes-blocked' });
  });

  it('a timed-out read-back reports write-uncertain and blocks writes', async () => {
    jest.useFakeTimers();
    try {
      const storage = fakeStorage();
      const store = createLocalRecipeStore(storage);
      await store.hydrate();
      storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
      storage.getItem.mockImplementationOnce(() => new Promise(() => {})); // never settles
      const write = store.save(validRecipe());
      // Attach the rejection handler BEFORE advancing timers.
      const assertion = expect(write).rejects.toMatchObject({ reason: 'write-uncertain' });
      await jest.advanceTimersByTimeAsync(2_100);
      await assertion;
      await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
        reason: 'writes-blocked',
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('an unrecognizable read-back proves nothing — write-uncertain', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // setItem rejects; the read-back returns valid JSON with a
    // foreign version — that does NOT prove the write failed.
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockResolvedValueOnce(JSON.stringify({ version: 99, recipes: [] }));
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'X', localRev: 1 }),
    ).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    // Same for recognizable-but-corrupt record content.
    const storage2 = fakeStorage();
    const store2 = createLocalRecipeStore(storage2);
    await store2.hydrate();
    storage2.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage2.getItem.mockResolvedValueOnce('{not json');
    await expect(store2.save(validRecipe())).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
  });

  it('a different valid snapshot on read-back is write-uncertain, not absent', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // The write fails; the read-back returns a structurally valid file
    // that is NEITHER the candidate NOR the previous confirmed
    // snapshot — a foreign valid state proves nothing.
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockResolvedValueOnce(
      JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe('local-other')] }),
    );
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'X', localRev: 1 }),
    ).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
  });

  it('a vanished file is not proof of failure — write-uncertain', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a')); // a file provably exists now
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockResolvedValueOnce(null); // ...yet it is gone?!
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'X', localRev: 1 }),
    ).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
  });

  it('an absent file IS an ordinary failure when absence was the known state', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate(); // empty — known state: no file
    storage.setItem.mockRejectedValueOnce(new Error('quota'));
    // Read-back: still nothing stored — coherent with the known state,
    // so the write provably did not land and the real error surfaces.
    await expect(store.save(validRecipe())).rejects.toThrow('quota');
    // And because the persisted state is provably intact, writes keep
    // flowing (unlike the 'writes-blocked' outcome).
    await expect(store.save(validRecipe('local-b'))).resolves.toBeTruthy();
  });

  it('a read-back equal to the previous confirmed snapshot is an ordinary failure', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockRejectedValueOnce(new Error('quota'));
    // The read-back returns the previous confirmed file byte-for-byte —
    // the write provably did not land: ordinary error, writes continue.
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'X', localRev: 1 }),
    ).rejects.toThrow('quota');
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'Y', localRev: 1 }),
    ).resolves.toBeTruthy();
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes[0].title).toBe('Y');
  });

  it('keeps writes blocked while a recovery re-hydration is pending', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(store.save(validRecipe())).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    // Recovery hydration in flight — writes stay blocked until it
    // confirms a valid state, not a moment sooner.
    let resolveRead: ((v: string | null) => void) | undefined;
    storage.getItem.mockImplementationOnce(
      () =>
        new Promise<string | null>((resolve) => {
          resolveRead = resolve;
        }),
    );
    const pending = store.hydrate();
    await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
    resolveRead?.(JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe('local-a')] }));
    const result = await pending;
    expect(result.status).toBe('ready');
    await expect(store.save(validRecipe('local-b'))).resolves.toBeTruthy();
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-a', 'local-b']);
  });

  it('a reliable re-hydration lifts the post-uncertain block', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(store.save(validRecipe())).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    await expect(store.save(validRecipe('local-b'))).rejects.toMatchObject({
      reason: 'writes-blocked',
    });
    // Recovery path: a fresh hydrate() re-reads the real state and
    // re-enables writes (app restart does exactly this).
    const result = await store.hydrate();
    expect(result.status).toBe('empty');
    await expect(store.save(validRecipe('local-b'))).resolves.toBeTruthy();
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
    // a2 is an edit queued behind a's create — it fences at the rev a
    // will commit (1).
    const a2 = { ...a, title: 'Primera editada', localRev: 1 };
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
    await store.save({ ...validRecipe(), title: 'Editada', localRev: 1 });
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

describe('Phase 4D.1 — guest-store create/edit split + migration release', () => {
  it('E4D.51a — editor save enqueued BEFORE the release: edit lands, release mismatches', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a')); // committed at localRev 1
    // The editor opened at localRev 1 — its save is enqueued first, so
    // the release only ever sees the BUMPED revision (deterministic
    // queue ordering: save runs, then release compares).
    const save = store.save({ ...validRecipe('local-a'), title: 'Edit', localRev: 1 });
    const release = store.migrationRelease('local-a', {
      expectedLocalRev: 1,
      authorize: () => true,
      receipt: receipt('local-a', 1),
    });
    await expect(save).resolves.toMatchObject({ id: 'local-a', localRev: 2 });
    await expect(release).resolves.toEqual({ released: 'edited' });
    // Nothing newer was destroyed: the record survives at rev 2.
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].localRev).toBe(2);
    expect(file.recipes[0].title).toBe('Edit');
  });

  it('E4D.51b — release lands first: the queued editor save rejects released', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({
      released: 'released',
    });
    // The stale editor's save arrives after the release — the record
    // must NOT resurrect as a zombie duplicate.
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'Edit', localRev: 1 }),
    ).rejects.toMatchObject({ name: 'LocalRecipeStoreError', reason: 'released' });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(0);
  });

  it('E4D.52 — edit requires the ORIGINAL localRev; create stays strict', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a')); // rev 1
    await store.save({ ...validRecipe('local-a'), localRev: 1 }); // → rev 2
    // A draft carrying the STALE base (1 < current 2) — fence fires.
    await expect(
      store.save({ ...validRecipe('local-a'), title: 'stale', localRev: 1 }),
    ).rejects.toMatchObject({ reason: 'stale-revision' });
    // localRev absent on a NEW draft → create OK (seeded at rev 1).
    await expect(store.save(validRecipe('local-new'))).resolves.toMatchObject({
      id: 'local-new',
      localRev: 1,
    });
    // An edit fence on an absent id → 'released' (normalized 0 counts).
    await expect(store.save({ ...validRecipe('local-ghost'), localRev: 0 })).rejects.toMatchObject({
      reason: 'released',
    });
    // A create-path save colliding with a present id fails closed.
    await expect(store.save(validRecipe('local-a'))).rejects.toMatchObject({
      reason: 'stale-revision',
    });
  });

  it('E4D.63a — legacy editor: save before release lands (0==0 → bump 1), release mismatches', async () => {
    // A pre-localRev record — the editor opened it at base 0.
    const storage = fakeStorage(
      JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe('local-legacy')] }),
    );
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    const save = store.save({ ...validRecipe('local-legacy'), title: 'Edit', localRev: 0 });
    const release = store.migrationRelease('local-legacy', {
      expectedLocalRev: 0,
      authorize: () => true,
      receipt: receipt('local-legacy', 0),
    });
    await expect(save).resolves.toMatchObject({ id: 'local-legacy', localRev: 1 });
    await expect(release).resolves.toEqual({ released: 'edited' });
  });

  it('E4D.63b — legacy editor: release first → save rejects released', async () => {
    const storage = fakeStorage(
      JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe('local-legacy')] }),
    );
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await expect(
      store.migrationRelease('local-legacy', {
        expectedLocalRev: 0,
        authorize: () => true,
        receipt: receipt('local-legacy', 0),
      }),
    ).resolves.toEqual({
      released: 'released',
    });
    await expect(
      store.save({ ...validRecipe('local-legacy'), title: 'Edit', localRev: 0 }),
    ).rejects.toMatchObject({ reason: 'released' });
  });

  it('E4D.64 — legacy fence precision: stale base vetoes; "guardar como copia" creates', async () => {
    const storage = fakeStorage(
      JSON.stringify({ version: STORAGE_VERSION, recipes: [validRecipe('local-legacy')] }),
    );
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    // Editor opened at base 0; the record is re-saved meanwhile → rev 1.
    await store.save({ ...validRecipe('local-legacy'), localRev: 0 });
    // The stale editor save carries base 0 vs current 1 → rejected,
    // draft preserved (the record is untouched).
    await expect(
      store.save({ ...validRecipe('local-legacy'), title: 'Stale edit', localRev: 0 }),
    ).rejects.toMatchObject({ reason: 'stale-revision' });
    // "Guardar como copia" mints a NEW local- id — a clean create.
    await expect(
      store.save({ ...validRecipe('local-copy'), title: 'Stale edit' }),
    ).resolves.toMatchObject({ id: 'local-copy', localRev: 1 });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-legacy', 'local-copy']);
  });

  it('E4D-release — authorization veto and absent record both leave data untouched', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // authorize('release') throws → 'held': zero deletion.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => {
          throw new Error('aborted');
        },
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'held' });
    // Absent record → 'absent', never an ownership claim.
    await expect(
      store.migrationRelease('local-ghost', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-ghost', 1),
      }),
    ).resolves.toEqual({
      released: 'absent',
    });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
  });

  it('authorization revoked while a release waits on the partition lock → held, zero writes', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a')); // committed at localRev 1
    storage.setItem.mockClear();

    // Hold the guest-partition lock — the release's persistCandidate
    // must park behind it.
    let unlock!: () => void;
    const blocker = new Promise<void>((resolve) => (unlock = resolve));
    const holding = withPartitionLock(GUEST_PARTITION_KEY, () => blocker);

    // Enqueue the release with authorization VALID at enqueue time.
    let allowed = true;
    const release = store.migrationRelease('local-a', {
      expectedLocalRev: 1,
      authorize: () => allowed,
      receipt: receipt('local-a', 1),
    });
    // Let the queued op run through its compares and park on the lock.
    await new Promise((r) => setImmediate(r));
    // The authorization is revoked BEFORE the lock frees — the veto
    // must fire inside the lock, before any setItem dispatch.
    allowed = false;
    unlock();
    await expect(release).resolves.toEqual({ released: 'held' });
    await holding;

    // Zero deletion writes; the record and its revision are intact.
    expect(storage.setItem).not.toHaveBeenCalled();
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].localRev).toBe(1);
  });

  it('authorization must be explicit === true — absent, false or async all hold', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockClear();

    // No authorize callback at all (a JS caller bypassing the type) —
    // held, zero writes.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        receipt: receipt('local-a', 1),
      } as Parameters<typeof store.migrationRelease>[1]),
    ).resolves.toEqual({ released: 'held' });

    // authorize returning false → held.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => false,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'held' });

    // An incorrect ASYNC callback returns a Promise — truthy but never
    // === true → held, and its settlement must not reject unhandled.
    let settled = false;
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: (async () => {
          await new Promise((r) => setImmediate(r));
          settled = true;
          return true;
        }) as unknown as () => boolean,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'held' });
    // Let the async predicate settle — swallowed, no unhandled rejection.
    await new Promise((r) => setImmediate(r));
    expect(settled).toBe(true);

    // Zero deletion writes; the record and its revision are intact.
    expect(storage.setItem).not.toHaveBeenCalled();
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
    expect(file.recipes[0].localRev).toBe(1);
  });

  it('authorized release deletes and persists — the real dispatch path', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    let checks = 0;
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => {
          checks += 1;
          return true;
        },
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'released' });
    // Authorized at the compare boundary AND re-validated at dispatch.
    expect(checks).toBeGreaterThanOrEqual(2);
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(0);
  });

  it('a superseded generation never writes — partition claim skips its persist', async () => {
    const storage = fakeStorage();
    const genA = createLocalRecipeStore(storage);
    await genA.hydrate();
    // A newer guest generation hydrates and claims the partition.
    const genB = createLocalRecipeStore(storage);
    await genB.hydrate();
    // A's in-flight persist is skipped inside the lock — its caller
    // gets a typed rejection and storage keeps B's claimed state.
    await expect(genA.save(validRecipe('local-stale'))).rejects.toMatchObject({
      reason: 'stale-owner',
    });
    expect(storage.setItem).not.toHaveBeenCalled();
    // B writes normally.
    await expect(genB.save(validRecipe('local-live'))).resolves.toMatchObject({
      id: 'local-live',
    });
  });

  // ── 4D.2: release receipts — atomic deletion attribution ──────────

  it('release writes removal AND receipt in ONE partition write', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await store.save(validRecipe('local-b'));
    storage.setItem.mockClear();

    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1, 'mr-run-42'),
      }),
    ).resolves.toEqual({ released: 'released' });

    // Exactly ONE write committed — removal + receipt atomically.
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes.map((r: LocalRecipe) => r.id)).toEqual(['local-b']);
    expect(file.releaseReceipts).toHaveLength(1);
    const rc = file.releaseReceipts[0];
    expect(rc).toMatchObject({
      runId: 'mr-run-42',
      entryId: 'mr-run-42/0',
      localId: 'local-a',
      expectedLocalRev: 1,
    });
    expect(typeof rc.at).toBe('string');
    // The accessor exposes the same validated evidence.
    expect(store.releaseReceipts()).toHaveLength(1);
  });

  it('absent record + MATCHING receipt → released (idempotent re-entry)', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    const expected = {
      expectedLocalRev: 1,
      authorize: () => true,
      receipt: receipt('local-a', 1, 'mr-run-7'),
    };
    await store.migrationRelease('local-a', expected);
    storage.setItem.mockClear();

    // The release is re-run (journal reconcile after crash): the
    // persisted receipt attributes the deletion — 'released', and
    // NOTHING is rewritten.
    await expect(store.migrationRelease('local-a', expected)).resolves.toEqual({
      released: 'released',
    });
    expect(storage.setItem).not.toHaveBeenCalled();
  });

  it('absent record + NO matching receipt → absent — never a deletion claim', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await store.save(validRecipe('local-b'));
    await store.migrationRelease('local-a', {
      expectedLocalRev: 1,
      authorize: () => true,
      receipt: receipt('local-a', 1, 'mr-run-7'),
    });

    // A different entry claims the SAME deleted record: mismatched
    // entryId → not attributable → 'absent'.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: { ...receipt('local-a', 1, 'mr-run-7'), entryId: 'mr-run-7/9' },
      }),
    ).resolves.toEqual({ released: 'absent' });
    // Mismatched run → 'absent'.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1, 'mr-run-OTHER'),
      }),
    ).resolves.toEqual({ released: 'absent' });
    // Mismatched revision → 'absent'.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 2,
        authorize: () => true,
        receipt: receipt('local-a', 2, 'mr-run-7'),
      }),
    ).resolves.toEqual({ released: 'absent' });
  });

  it('missing or mismatched receipt binding → held, zero writes', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockClear();

    // Receipt naming a DIFFERENT record — never binds this release.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-b', 1),
      }),
    ).resolves.toEqual({ released: 'held' });
    // Receipt rev disagreeing with the fence → held.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 9),
      }),
    ).resolves.toEqual({ released: 'held' });
    // No receipt at all (JS caller bypassing the type) → held.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
      } as unknown as Parameters<typeof store.migrationRelease>[1]),
    ).resolves.toEqual({ released: 'held' });

    expect(storage.setItem).not.toHaveBeenCalled();
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
    expect(file.releaseReceipts ?? []).toHaveLength(0);
  });

  it('receipts survive restart and ride along ordinary saves', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await store.save(validRecipe('local-b'));
    await store.migrationRelease('local-a', {
      expectedLocalRev: 1,
      authorize: () => true,
      receipt: receipt('local-a', 1, 'mr-run-9'),
    });

    // A new generation hydrates — the receipt is durable evidence.
    const gen2 = createLocalRecipeStore(storage);
    const result = await gen2.hydrate();
    expect(result.status).toBe('ready');
    expect(gen2.releaseReceipts()).toMatchObject([
      { runId: 'mr-run-9', localId: 'local-a', expectedLocalRev: 1 },
    ]);

    // An ordinary save must carry receipts through — the file keeps
    // the evidence across every persist.
    await gen2.save(validRecipe('local-c'));
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.releaseReceipts).toHaveLength(1);
    expect(file.recipes).toHaveLength(2);
    expect(gen2.releaseReceipts()).toHaveLength(1);
  });

  it('malformed releaseReceipts → corrupt hydrate — fail closed', async () => {
    const stored = JSON.stringify({
      version: STORAGE_VERSION,
      recipes: [validRecipe('local-a')],
      releaseReceipts: [{ runId: 'mr-run-1', entryId: null }],
    });
    const storage = fakeStorage(stored);
    const store = createLocalRecipeStore(storage);
    expect((await store.hydrate()).status).toBe('corrupt');
    await expect(store.save(validRecipe('local-b'))).rejects.toThrow('hydration failed');
    // The file is never clobbered on a failed hydration.
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe(stored);
  });
});

describe('E4D.100 — migrationRelease: one lock acquisition, zero file deletion (4D.4)', () => {
  beforeEach(() => {
    mockLockProbe.armed = true;
    mockLockProbe.acquisitions = 0;
    mockLockProbe.reentryAttempts = [];
    mockLockProbe.executing.clear();
    mockDeletePhotoFile.mockClear();
  });

  afterEach(() => {
    mockLockProbe.armed = false;
  });

  it('instrumented: exactly one partition-lock acquisition per release, no re-entry attempt', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a')); // committed at localRev 1

    mockLockProbe.acquisitions = 0; // count only the release operation
    storage.setItem.mockClear();

    const result = await store.migrationRelease('local-a', {
      expectedLocalRev: 1,
      authorize: () => true,
      receipt: receipt('local-a', 1),
    });
    expect(result).toEqual({ released: 'released' });
    // Exactly ONE acquisition for the whole operation — the record
    // removal + receipt write ride the same lock hold (§7.1 atomic);
    // a nested acquisition would deadlock this non-reentrant lock.
    expect(mockLockProbe.acquisitions).toBe(1);
    expect(mockLockProbe.reentryAttempts).toEqual([]);
    // The operation completes — proof against the deadlock a re-entry
    // would cause — and the single write carries removal AND receipt.
    const writes = storage.setItem.mock.calls.filter(([k]) => k === LOCAL_RECIPES_STORAGE_KEY);
    expect(writes).toHaveLength(1);
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(0);
    expect(file.releaseReceipts).toHaveLength(1);
    expect(file.releaseReceipts[0]).toMatchObject({ localId: 'local-a', expectedLocalRev: 1 });
    // ZERO file deletion — the record's photos are never the store's
    // business (retention-first, Rev 4D.5).
    expect(mockDeletePhotoFile).not.toHaveBeenCalled();
  });

  it('a release HELD by revoked authorization performs zero lock acquisitions and zero writes', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    mockLockProbe.acquisitions = 0;
    storage.setItem.mockClear();

    const result = await store.migrationRelease('local-a', {
      expectedLocalRev: 1,
      authorize: () => false,
      receipt: receipt('local-a', 1),
    });
    expect(result).toEqual({ released: 'held' });
    expect(mockLockProbe.acquisitions).toBe(0);
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(mockDeletePhotoFile).not.toHaveBeenCalled();
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1);
  });

  it('a release of a photo-carrying record never touches the photo-file seam', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    const withPhoto = {
      ...validRecipe('local-a'),
      photos: [{ id: 'p1', fileName: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.jpg' }],
      coverPhotoId: 'p1',
    };
    await store.save(withPhoto);
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'released' });
    expect(mockDeletePhotoFile).not.toHaveBeenCalled();
  });
});

describe('E4D.95 — ordinary remove vs held migration obligation (4D.4 seam integration)', () => {
  it('a user-removed recipe photo under a HELD obligation stays covered — reference removal only', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    const withPhoto = {
      ...validRecipe('local-a'),
      photos: [{ id: 'p1', fileName: '11111111-2222-4333-8444-555555555555.jpg' }],
      coverPhotoId: 'p1',
    };
    await store.save(withPhoto);

    // The user removes the record — the store drops the record only,
    // zero file effects (retention-first).
    mockDeletePhotoFile.mockClear();
    await store.remove('local-a');
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(0);
    expect(mockDeletePhotoFile).not.toHaveBeenCalled();

    // The keep-set predicate with the HELD obligation journaled: the
    // now-unreferenced file is orphan-but-protected — covered, never
    // eligible for deletion until the obligation resolves (the
    // journal-side proof lives in migration-journal-test).
    const { computePhotoKeepSet } = jest.requireActual<{
      computePhotoKeepSet(input: {
        references: Iterable<string>;
        protectedNames: ReadonlySet<string> | 'unresolvable';
      }): { status: 'ok'; keep: ReadonlySet<string> } | { status: 'unresolvable' };
    }>('@/features/recipes/lib/recipe-photos');
    const keepSet = computePhotoKeepSet({
      references: [], // the record is gone — zero live references
      protectedNames: new Set(['11111111-2222-4333-8444-555555555555.jpg']), // the HELD obligation
    });
    expect(keepSet.status).toBe('ok');
    if (keepSet.status !== 'ok') throw new Error('unreachable');
    expect(keepSet.keep.has('11111111-2222-4333-8444-555555555555.jpg')).toBe(true);
  });
});

describe('Phase 4D.5 — release abort/uncertain interleavings (E4D.25, E4D.81, E4D.83)', () => {
  it('E4D.25 — same-timestamp edit with bumped localRev still mismatches the fence', async () => {
    // The compare is purely revision-based — never timestamp-based: an
    // edit carrying the SAME updatedAt but a bumped localRev is still a
    // newer revision the release must never destroy.
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    const base = validRecipe('local-a');
    await store.save(base); // rev 1
    const edited = await store.save({ ...validRecipe('local-a'), title: 'Edit', localRev: 1 });
    // The fence never consults timestamps — only the revision matters.
    expect('localRev' in edited && edited.localRev).toBe(2);
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'edited' });
    expect(JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!).recipes).toHaveLength(1);
  });

  it('E4D.81 — authorization is RE-INVOKED inside the partition lock: a revocation before setItem vetoes, zero write', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // First invocation (compare boundary) passes; any RE-INVOCATION
    // vetoes — if the implementation skipped the in-lock re-check the
    // release would commit and this test would fail.
    let calls = 0;
    const authorize = () => {
      calls += 1;
      return calls === 1;
    };
    const before = storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!;
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'held' });
    // Zero deletion: the persisted bytes are byte-identical, no receipt.
    expect(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)).toBe(before);
    expect(calls).toBeGreaterThan(1);
  });

  it('E4D.83 — ambiguous release write: rejection never produces a deletion claim; re-entry reconciles by receipt', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    // The write REJECTS outright — nothing committed, no receipt. The
    // release rejects honestly (never a false 'released').
    storage.setItem.mockRejectedValueOnce(new Error('fs gone'));
    storage.getItem.mockRejectedValueOnce(new Error('read gone too'));
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).rejects.toMatchObject({ name: 'LocalRecipeStoreError' });
    // The record either survives or the state is unknown — but the
    // store never reported a deletion it could not prove.
    // Recovery: writes stay blocked honestly (fail-closed), zero silent
    // state transitions.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).rejects.toMatchObject({ name: 'LocalRecipeStoreError' });
  });

  it('E4D.83/87 — a release write that LANDED but reported failure reconciles to released with its receipt durable', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('bridge error after flush');
    });
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'released' });
    const file = JSON.parse(storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(0);
    expect(file.releaseReceipts).toHaveLength(1);
    expect(file.releaseReceipts[0].localId).toBe('local-a');
    // Idempotent re-entry: absent + matching receipt → released.
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'released' });
  });

  it('E4D.88 — absent WITHOUT a matching receipt is never claimed: released=absent', async () => {
    const storage = fakeStorage();
    const store = createLocalRecipeStore(storage);
    await store.hydrate();
    await store.save(validRecipe('local-a'));
    await store.save(validRecipe('local-b'));
    // Remove through the ORDINARY path — no migration receipt exists.
    await store.remove('local-a');
    await expect(
      store.migrationRelease('local-a', {
        expectedLocalRev: 1,
        authorize: () => true,
        receipt: receipt('local-a', 1),
      }),
    ).resolves.toEqual({ released: 'absent' });
  });
});
