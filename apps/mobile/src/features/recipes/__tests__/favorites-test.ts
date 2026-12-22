/**
 * favorites-test.ts — Phase 4D.4 favorites seam (design §7.3).
 *
 * E4D.70 — favorites write serialization: ALL mutations (user toggles
 * AND migration `releaseFavorite`) run inside ONE serialized per-key
 * lock; every writer re-reads fresh persisted state at its lock
 * position, so an older write can never overwrite newer membership
 * and a racing toggle is always visible at the release's persist
 * point (P2-01/P2-02).
 *
 * E4D.59 (seam portion) — `releaseFavorite` is a fenced conditional
 * mutate: membership at the persist point ≠ the snapshot expectation
 * → `'changed'`, nothing removed, the newer preference preserved.
 */
import { createFavoritesStore, type FavoritesStore } from '../lib/favorites-store';
import { memoryStorage } from '@/test-utils/fake-recipes-backend';

const KEY = '@recipme/demo-favorites';

type Storage = ReturnType<typeof memoryStorage>;

function gate(): { promise: Promise<void>; release(): void } {
  let release!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  return { promise, release };
}

/** A storage wrapper whose getItem can be held open deterministically. */
function gatedStorage(base: Storage) {
  const readGate = { current: null as { promise: Promise<void> } | null };
  return {
    readGate,
    storage: {
      ...base,
      getItem: async (key: string) => {
        if (readGate.current) await readGate.current.promise;
        return base.map.has(key) ? base.map.get(key)! : null;
      },
    },
  };
}

function seed(storage: Storage, ids: string[]): void {
  storage.map.set(KEY, JSON.stringify(ids));
}

async function readIds(storage: Storage): Promise<string[]> {
  const raw = await storage.getItem(KEY);
  return raw == null ? [] : (JSON.parse(raw) as string[]);
}

describe('favorites seam — serialized lock discipline (E4D.70)', () => {
  let base: Storage;
  let store: FavoritesStore;

  beforeEach(() => {
    base = memoryStorage();
    store = createFavoritesStore(base);
  });

  it('concurrent toggles of DIFFERENT ids both apply — no lost update', async () => {
    seed(base, []);
    // Invoked back-to-back: the second MUST re-read inside the lock
    // and see the first's addition. A state-capturing writer would
    // persist the empty set plus its own id and silently drop the
    // other membership.
    const [a, b] = await Promise.all([store.toggleFavorite('a'), store.toggleFavorite('b')]);
    // Each result reflects its own lock position; the second writer
    // re-read the first's persisted addition — and the FINAL state
    // carries both memberships (the lost-update regression would
    // persist only one).
    expect([...a].sort()).toEqual(['a']);
    expect([...b].sort()).toEqual(['a', 'b']);
    expect(await readIds(base)).toEqual(['a', 'b']);
  });

  it('a rapid double-toggle of the same id ends consistent — serialized fresh reads', async () => {
    seed(base, []);
    await Promise.all([store.toggleFavorite('a'), store.toggleFavorite('a')]);
    expect(await readIds(base)).toEqual([]);
    // And once more — on, off, on ends ON.
    await Promise.all([
      store.toggleFavorite('a'),
      store.toggleFavorite('a'),
      store.toggleFavorite('a'),
    ]);
    expect(await readIds(base)).toEqual(['a']);
  });

  it('release delayed behind a user toggle re-reads fresh state → changed, set preserved', async () => {
    // Snapshot-time expectation: the localId WAS a favorite.
    seed(base, ['local-1', 'unrelated']);
    const gateControl = gatedStorage(base);
    const gated = createFavoritesStore(gateControl.storage);

    // The user toggle enters the lock FIRST and its read is held —
    // releaseFavorite is invoked while the toggle is still inside.
    const readHold = gate();
    gateControl.readGate.current = { promise: readHold.promise };
    const toggle = gated.toggleFavorite('local-1'); // user unfavorites — newer preference
    // Let the toggle reach its gated read, then enqueue the release.
    await new Promise((r) => setImmediate(r));
    let releaseResult: string | undefined;
    const release = gated.releaseFavorite('local-1', true).then((r) => (releaseResult = r));
    // The release is QUEUED behind the toggle — it cannot have run yet.
    await new Promise((r) => setImmediate(r));
    expect(releaseResult).toBeUndefined();
    // Let the toggle finish: membership flips off, THEN the release
    // takes its lock position and reads the FRESH set.
    gateControl.readGate.current = null;
    readHold.release();
    await toggle;
    await release;
    // Fresh read at the release's persist point: membership (false) ≠
    // snapshot expectation (true) → 'changed' — the release removes
    // NOTHING; the user's newer preference is preserved exactly.
    expect(releaseResult).toBe('changed');
    expect(await readIds(base)).toEqual(['unrelated']);
  });

  it('unchanged membership → removed; unrelated favorite ids untouched', async () => {
    seed(base, ['local-1', 'unrelated-a', 'unrelated-b']);
    const result = await store.releaseFavorite('local-1', true);
    expect(result).toBe('removed');
    expect(await readIds(base)).toEqual(['unrelated-a', 'unrelated-b']);
  });

  it('never-a-favorite expectation with still-absent membership → unchanged, no write', async () => {
    seed(base, ['other']);
    base.setKeys.length = 0;
    const result = await store.releaseFavorite('local-1', false);
    expect(result).toBe('unchanged');
    expect(base.setKeys).toEqual([]); // nothing to drop — zero writes
    expect(await readIds(base)).toEqual(['other']);
  });

  it('membership appeared since the snapshot → changed, the newer preference wins', async () => {
    // Snapshot said NOT a favorite; the user favorited it afterwards.
    seed(base, ['local-1']);
    const result = await store.releaseFavorite('local-1', false);
    expect(result).toBe('changed');
    expect(await readIds(base)).toEqual(['local-1']); // preserved
  });

  it('a toggle landing AFTER a clean removal re-adds only a dead id — never resurrects others', async () => {
    seed(base, ['local-1']);
    expect(await store.releaseFavorite('local-1', true)).toBe('removed');
    expect(await readIds(base)).toEqual([]);
    // The user toggle was already queued/landing late — it re-adds
    // only the dead id (harmless honest residual, §7.3).
    await store.toggleFavorite('local-1');
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('a rejected write never wedges the lane — the next operation reads fresh state', async () => {
    seed(base, []);
    const failing = {
      ...base,
      setItem: jest.fn(async (key: string, value: string) => {
        if (key === KEY && value.includes('boom')) throw new Error('disk full');
        base.map.set(key, value);
      }),
    };
    const flaky = createFavoritesStore(failing);
    // 'boom' write fails — the lane must survive.
    await expect(flaky.toggleFavorite('boom')).rejects.toThrow('disk full');
    // The next operation still serializes on fresh state: 'boom' is
    // NOT in the persisted set (its write never landed).
    await flaky.toggleFavorite('fine');
    expect(await readIds(base)).toEqual(['fine']);
  });
});
