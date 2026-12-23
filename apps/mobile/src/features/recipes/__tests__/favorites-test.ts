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
    const release = gated
      .releaseFavorite('local-1', true, { authorize: () => true })
      .then((r) => (releaseResult = r));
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
    const result = await store.releaseFavorite('local-1', true, { authorize: () => true });
    expect(result).toBe('removed');
    expect(await readIds(base)).toEqual(['unrelated-a', 'unrelated-b']);
  });

  it('never-a-favorite expectation with still-absent membership → unchanged, no write', async () => {
    seed(base, ['other']);
    base.setKeys.length = 0;
    const result = await store.releaseFavorite('local-1', false, { authorize: () => true });
    expect(result).toBe('unchanged');
    expect(base.setKeys).toEqual([]); // nothing to drop — zero writes
    expect(await readIds(base)).toEqual(['other']);
  });

  it('membership appeared since the snapshot → changed, the newer preference wins', async () => {
    // Snapshot said NOT a favorite; the user favorited it afterwards.
    seed(base, ['local-1']);
    const result = await store.releaseFavorite('local-1', false, { authorize: () => true });
    expect(result).toBe('changed');
    expect(await readIds(base)).toEqual(['local-1']); // preserved
  });

  it('a toggle landing AFTER a clean removal re-adds only a dead id — never resurrects others', async () => {
    seed(base, ['local-1']);
    expect(await store.releaseFavorite('local-1', true, { authorize: () => true })).toBe('removed');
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

describe('favorites seam — unresolvable persisted state (audit P1: fail-closed parse)', () => {
  let base: Storage;
  let store: FavoritesStore;

  beforeEach(() => {
    base = memoryStorage();
    store = createFavoritesStore(base);
  });

  const CORRUPT_CASES: [string, string][] = [
    ['unparseable JSON', 'not-json{'],
    ['truncated array', '["a", "b"'],
    ['non-array object', '{"a":true}'],
    ['bare scalar', '42'],
    ['array with a numeric element', '["a",42]'],
    ['array with a null element', '["a",null]'],
    ['array with an object element', '[{"id":"a"}]'],
  ];

  it.each(CORRUPT_CASES)(
    '%s → toggle rejects, ZERO writes, stored bytes intact',
    async (_label, bytes) => {
      base.map.set(KEY, bytes);
      base.setKeys.length = 0;

      await expect(store.toggleFavorite('a')).rejects.toMatchObject({
        name: 'FavoritesStoreError',
        reason: 'unresolvable',
      });
      // Zero writes — the unreadable payload is never overwritten by a
      // guessed "empty" set; bytes survive byte-identical.
      expect(base.setKeys).toEqual([]);
      expect(base.map.get(KEY)).toBe(bytes);
      // And the membership is unchanged either way: a second attempt —
      // for the inverse direction — fails identically.
      await expect(store.toggleFavorite('zzz')).rejects.toMatchObject({
        reason: 'unresolvable',
      });
      expect(base.map.get(KEY)).toBe(bytes);
    },
  );

  it.each(CORRUPT_CASES)(
    '%s → releaseFavorite reports unresolvable, NEVER unchanged — zero writes',
    async (_label, bytes) => {
      base.map.set(KEY, bytes);
      base.setKeys.length = 0;

      // Membership unverifiable: the release must claim nothing — not
      // 'removed', not 'unchanged', not 'changed'.
      for (const expected of [true, false]) {
        const result = await store.releaseFavorite('local-1', expected, {
          authorize: () => true,
        });
        expect(result).toBe('unresolvable');
      }
      expect(base.setKeys).toEqual([]);
      expect(base.map.get(KEY)).toBe(bytes);
    },
  );

  it('a storage read failure inside the lock is unresolvable too — zero writes', async () => {
    const failing = {
      ...base,
      getItem: async () => {
        throw new Error('io read failure');
      },
    };
    const flaky = createFavoritesStore(failing);
    await expect(flaky.toggleFavorite('a')).rejects.toMatchObject({ reason: 'unresolvable' });
    await expect(flaky.releaseFavorite('local-1', true, { authorize: () => true })).resolves.toBe(
      'unresolvable',
    );
    expect(base.setKeys).toEqual([]);
  });

  it('readFavorites exposes the distinction — unresolvable vs valid empty', async () => {
    base.map.set(KEY, 'corrupt{');
    expect(await store.readFavorites()).toEqual({ status: 'unresolvable' });

    // Valid empty states — absent key and an empty array — are 'ok'.
    const absent = memoryStorage();
    const absentStore = createFavoritesStore(absent);
    const absentRead = await absentStore.readFavorites();
    expect(absentRead.status).toBe('ok');
    if (absentRead.status === 'ok') expect(absentRead.set.size).toBe(0);

    base.map.set(KEY, '[]');
    const emptyRead = await store.readFavorites();
    expect(emptyRead.status).toBe('ok');
    if (emptyRead.status === 'ok') expect(emptyRead.set.size).toBe(0);
  });

  it('control: valid payloads keep working — toggle and release unaffected', async () => {
    seed(base, ['local-1']);
    // Toggle still serializes and persists on healthy bytes.
    const after = await store.toggleFavorite('a');
    expect([...after].sort()).toEqual(['a', 'local-1']);
    // Release still fences and removes.
    expect(await store.releaseFavorite('local-1', true, { authorize: () => true })).toBe('removed');
    expect(await readIds(base)).toEqual(['a']);
    // And a valid EMPTY payload ('[]') is not confused with corruption.
    base.map.set(KEY, '[]');
    expect(await store.releaseFavorite('ghost', false, { authorize: () => true })).toBe(
      'unchanged',
    );
  });

  it('state heals explicitly: overwriting the corrupt bytes with a valid payload restores operation', async () => {
    base.map.set(KEY, 'corrupt{');
    await expect(store.toggleFavorite('a')).rejects.toMatchObject({ reason: 'unresolvable' });
    // The explicit resolution path — the user (or a recovery flow)
    // rewrites the payload deliberately; the seam then operates on
    // verified state again. The seam itself NEVER performs this write.
    base.map.set(KEY, JSON.stringify(['b']));
    const after = await store.toggleFavorite('a');
    expect([...after].sort()).toEqual(['a', 'b']);
  });
});

describe('release authorization revalidation inside the lock (PR #42 audit P1)', () => {
  let base: Storage;

  beforeEach(() => {
    base = memoryStorage();
  });

  it('abort while the release is QUEUED behind the lock → held, membership intact, zero removal persist', async () => {
    base = memoryStorage();
    seed(base, ['local-1']);
    const gateControl = gatedStorage(base);
    const gated = createFavoritesStore(gateControl.storage);

    // A toggle enters the lock FIRST, its read held open — the lane is busy.
    const readHold = gate();
    gateControl.readGate.current = { promise: readHold.promise };
    const toggle = gated.toggleFavorite('user-other-id');
    await new Promise((r) => setImmediate(r));

    // The migration release enqueues behind — initial authorization valid.
    let authz = true;
    let releaseResult: string | undefined;
    const release = gated
      .releaseFavorite('local-1', true, { authorize: () => authz })
      .then((r) => (releaseResult = r));
    await new Promise((r) => setImmediate(r));
    expect(releaseResult).toBeUndefined(); // still queued — cannot have run

    // The abort lands NOW — while the release waits on the lock. The
    // synchronous revocation makes the predicate false before ungating.
    authz = false;

    // Release the lock: the toggle completes, the release takes its
    // position and RE-EVALUATES inside the lock — vetoed.
    gateControl.readGate.current = null;
    readHold.release();
    await toggle;
    await release;
    expect(releaseResult).toBe('held');
    // Membership intact — the only persist was the toggle's own.
    expect(await readIds(base)).toEqual(['local-1', 'user-other-id']);
    const removalPersisted = base.setKeys.filter(
      (k) => k === KEY && !base.map.get(KEY)!.includes('local-1'),
    );
    expect(removalPersisted).toEqual([]);
  });

  it('positive control: authorization still valid at the lock position → removed, membership dropped', async () => {
    base = memoryStorage();
    seed(base, ['local-1']);
    const gateControl = gatedStorage(base);
    const gated = createFavoritesStore(gateControl.storage);

    const readHold = gate();
    gateControl.readGate.current = { promise: readHold.promise };
    const toggle = gated.toggleFavorite('user-other-id');
    await new Promise((r) => setImmediate(r));

    let releaseResult: string | undefined;
    const release = gated
      .releaseFavorite('local-1', true, { authorize: () => true })
      .then((r) => (releaseResult = r));
    await new Promise((r) => setImmediate(r));

    gateControl.readGate.current = null;
    readHold.release();
    await toggle;
    await release;
    expect(releaseResult).toBe('removed');
    expect(await readIds(base)).toEqual(['user-other-id']);
  });

  it('fail-closed: a throwing or missing predicate vetoes exactly like a false one', async () => {
    base = memoryStorage();
    seed(base, ['local-1']);
    const store2 = createFavoritesStore(base);
    expect(
      await store2.releaseFavorite('local-1', true, {
        authorize: () => {
          throw new Error('predicate blew up');
        },
      }),
    ).toBe('held');
    expect(
      await store2.releaseFavorite('local-1', true, {
        authorize: () => undefined as unknown as boolean,
      }),
    ).toBe('held');
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('the membership fence is preserved: changed still wins over a valid authorization', async () => {
    base = memoryStorage();
    seed(base, ['local-1']);
    const store2 = createFavoritesStore(base);
    // Snapshot expected NOT-a-favorite but the user favorited since —
    // the fence fires BEFORE authorization is even consulted.
    expect(await store2.releaseFavorite('local-1', false, { authorize: () => true })).toBe(
      'changed',
    );
    expect(await readIds(base)).toEqual(['local-1']);
  });
});

describe('invalid authorize verdicts — thenable/absent/false (PR #42 reaudit P2)', () => {
  let base: Storage;

  beforeEach(() => {
    base = memoryStorage();
  });

  async function flushTicks(n = 12): Promise<void> {
    for (let i = 0; i < n; i += 1) {
      await new Promise((r) => setImmediate(r));
    }
  }

  it('a callback returning a REJECTED Promise → held, zero writes, membership intact, no unhandledRejection', async () => {
    seed(base, ['local-1']);
    base.setKeys.length = 0; // zero-write proof: nothing may persist
    const store2 = createFavoritesStore(base);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const result = await store2.releaseFavorite('local-1', true, {
        // Contract-violating caller: async verdict that REJECTS later.
        authorize: (() => Promise.reject(new Error('late revocation'))) as never,
      });
      expect(result).toBe('held');
      // The rejection must be consumed even though the veto stands.
      await flushTicks();
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    // Zero writes of any kind — the removal never persisted.
    expect(base.setKeys).toEqual([]);
    // Membership fully intact.
    expect(await readIds(base)).toEqual(['local-1']);
    expect(JSON.parse(base.map.get(KEY)!) as string[]).toContain('local-1');
  });

  it('stateful getter — first read yields a rejected-promise method, later reads throw: rejection consumed, held, zero writes', async () => {
    seed(base, ['local-1']);
    base.setKeys.length = 0;
    const store2 = createFavoritesStore(base);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      // Codex reproduction: the FIRST `.then` access hands out a real
      // promise's method (whose rejection MUST be consumed); any
      // subsequent access throws — a second read would escape the
      // sweep or double-consume.
      const rejectedPromise = Promise.reject(new Error('stateful rejection'));
      let reads = 0;
      const evil = Object.create(null, {
        then: {
          get() {
            reads += 1;
            // A method BOUND to the rejected promise — callable with
            // any receiver, so the consuming handler attaches for real.
            if (reads === 1) return rejectedPromise.then.bind(rejectedPromise);
            throw new Error('stateful getter — second access');
          },
        },
      });
      const result = await store2.releaseFavorite('local-1', true, {
        authorize: () => evil as never,
      });
      expect(result).toBe('held');
      await flushTicks();
      expect(unhandled).toEqual([]);
      // Exactly ONE getter access — the captured method did the work.
      expect(reads).toBe(1);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
    expect(base.setKeys).toEqual([]);
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('a callback returning a promise that RESOLVES true later — still never authorizes', async () => {
    seed(base, ['local-1']);
    const store2 = createFavoritesStore(base);
    const result = await store2.releaseFavorite('local-1', true, {
      authorize: (() => Promise.resolve(true)) as never,
    });
    expect(result).toBe('held');
    await flushTicks();
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('callback absent entirely → held, zero writes, membership intact', async () => {
    seed(base, ['local-1']);
    base.setKeys.length = 0;
    const store2 = createFavoritesStore(base);
    const result = await store2.releaseFavorite(
      'local-1',
      true,
      undefined as unknown as { authorize: () => boolean },
    );
    expect(result).toBe('held');
    expect(base.setKeys).toEqual([]);
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('callback returning exactly false → held, zero writes, membership intact', async () => {
    seed(base, ['local-1']);
    base.setKeys.length = 0;
    const store2 = createFavoritesStore(base);
    const result = await store2.releaseFavorite('local-1', true, { authorize: () => false });
    expect(result).toBe('held');
    expect(base.setKeys).toEqual([]);
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('a defective thenable whose then getter throws — vetoed without escape', async () => {
    seed(base, ['local-1']);
    const store2 = createFavoritesStore(base);
    const evil = Object.create(null, {
      then: {
        get() {
          throw new Error('defective');
        },
      },
    });
    const result = await store2.releaseFavorite('local-1', true, {
      authorize: () => evil as never,
    });
    expect(result).toBe('held');
    expect(await readIds(base)).toEqual(['local-1']);
  });

  it('positive control: synchronous exact true → removed, membership dropped', async () => {
    seed(base, ['local-1']);
    const store2 = createFavoritesStore(base);
    const result = await store2.releaseFavorite('local-1', true, { authorize: () => true });
    expect(result).toBe('removed');
    expect(await readIds(base)).toEqual([]);
  });
});
