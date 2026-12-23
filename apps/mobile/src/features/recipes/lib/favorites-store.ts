import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * Favorites storage seam — Phase 4D.4 (design §7.3, P2-01/P2-02).
 *
 * The local favorite-id set (`@recipme/demo-favorites`) has no rev of
 * its own. Every mutation — user toggles AND the migration's
 * `releaseFavorite` — runs inside ONE serialized per-key lock:
 *
 * ```
 * withFavoritesLock(async () => {
 *   const set = await readFavorites();   // fresh read INSIDE the lock
 *   mutate(set);
 *   await persistFavorites(set);         // persist INSIDE the lock
 * });
 * ```
 *
 * Because every writer re-reads fresh state at its serialized position
 * and persists before releasing the lock, a delayed or queued write
 * can never overwrite newer membership — there is exactly one writer
 * position at a time and it always operates on current bytes.
 */

export const FAVORITES_KEY = '@recipme/demo-favorites';

/** Minimal storage surface — injectable for deterministic tests. */
export interface FavoritesStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/**
 * Outcome of a fenced release (§7.3):
 * - `'removed'` — membership matched the snapshot expectation and the
 *   id was present: dropped from the set.
 * - `'unchanged'` — membership matched and the id was already absent
 *   (the snapshot said not-a-favorite and it still is not): nothing to
 *   drop, success without mutation.
 * - `'changed'` — membership at the persist point differs from the
 *   snapshot expectation: a toggle raced the release — NOTHING is
 *   removed, the newer preference is preserved (entry → `review` +
 *   `favoriteChanged`).
 * - `'unresolvable'` — the persisted payload could not be read or is
 *   malformed: NOTHING is written and no verdict is claimed. The
 *   migration engine must route the entry to `review` — the stored
 *   bytes stay intact until the user resolves the situation
 *   explicitly; `'unchanged'` is NEVER reported for unverifiable
 *   state.
 * - `'held'` — the authorization predicate vetoed the removal at the
 *   persist position (e.g. an abort landing while this release waited
 *   on the lock): NOTHING is written, the membership stays intact and
 *   the entry must hold in `cleanup` for explicit recovery — NEVER
 *   reported as `done`/`unchanged`.
 */
export type ReleaseFavoriteResult = 'removed' | 'unchanged' | 'changed' | 'unresolvable' | 'held';

/**
 * Fresh read of the persisted membership — distinguishes a valid
 * empty list from unreadable/malformed bytes. `'unresolvable'` covers
 * a storage read failure, unparseable JSON, a non-array payload or
 * any non-string element: the set is unknown, NEVER treated as empty.
 */
export type FavoritesRead = { status: 'ok'; set: ReadonlySet<string> } | { status: 'unresolvable' };

/** Typed failure for mutations attempted against unresolvable state. */
export class FavoritesStoreError extends Error {
  constructor(
    public readonly reason: 'unresolvable',
    message: string,
  ) {
    super(message);
    this.name = 'FavoritesStoreError';
  }
}

export interface FavoritesStore {
  /** Fresh persisted membership — never a cached copy. */
  readFavorites(): Promise<FavoritesRead>;
  /**
   * Toggle one id — serialized: fresh read inside the lock, mutate,
   * persist inside the lock. Resolves to the persisted set.
   */
  toggleFavorite(id: string): Promise<ReadonlySet<string>>;
  /**
   * Fenced conditional removal for the migration release step —
   * `expectedMember` is the membership captured at snapshot time
   * (`favoriteAtSnapshot`). Evaluated against the FRESH set inside
   * the same serialized lock every toggle uses: a mismatch means a
   * user toggle raced the release and wins — nothing is removed.
   *
   * `authorize` is REQUIRED, synchronous and fail-closed: it is
   * (re)evaluated INSIDE the lock immediately before the removal
   * persists. Only the exact boolean `true` allows the write — a
   * missing/non-function predicate, `false`, a throw or any other
   * result vetoes to `'held'`: an abort landing while this release
   * waited on the lock can never ride the stale pre-check.
   */
  releaseFavorite(
    localId: string,
    expectedMember: boolean,
    opts: { authorize: (op: 'release-favorite') => boolean },
  ): Promise<ReleaseFavoriteResult>;
}

/**
 * Fail-closed parse (§7.3): a valid payload is `null` (nothing stored
 * yet — legitimately empty) or a JSON array of ALL-string elements.
 * Anything else — unparseable JSON, a non-array shape, ANY element of
 * a wrong type — is `'unresolvable'`: the membership is unknown and
 * must never be treated as an empty set, because persisting that
 * "empty" read would silently destroy the user's stored preferences.
 */
function parseFavorites(
  raw: string | null,
): { status: 'ok'; set: Set<string> } | { status: 'unresolvable' } {
  if (raw == null) return { status: 'ok', set: new Set() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unresolvable' };
  }
  if (!Array.isArray(parsed)) return { status: 'unresolvable' };
  if (!parsed.every((v) => typeof v === 'string')) return { status: 'unresolvable' };
  return { status: 'ok', set: new Set(parsed) };
}

/**
 * A thenable verdict violates the synchronous authorize contract — it
 * can never authorize anything (the veto is already decided). But a
 * later rejection must not surface as an unhandledRejection: attach a
 * consuming handler WITHOUT awaiting or trusting any settlement.
 * Every step is guarded — a defective thenable (throwing `then`
 * getter, throwing call) can never escape this sweep, and no
 * resolution path here ever feeds back into the authorization
 * decision.
 */
function consumeInvalidThenable(value: unknown): void {
  try {
    if ((typeof value === 'object' && value !== null) || typeof value === 'function') {
      // Read `.then` exactly ONCE — a stateful getter could hand out a
      // real method first and throw (or return something else) on a
      // second access. The captured method is invoked with the correct
      // receiver inside the same protection: a throwing getter or a
      // throwing call never escapes, and a later resolution never
      // feeds back into any authorization decision.
      const then = (value as { then?: unknown }).then;
      if (typeof then === 'function') {
        then.call(value, undefined, () => {
          // Rejection consumed — the veto already stands regardless.
        });
      }
    }
  } catch {
    // A thenable so defective that even inspection throws — nothing
    // further can be consumed; the veto already stands.
  }
}

/** Read inside the lock — a storage failure is unresolvable too. */
async function readFresh(
  storage: FavoritesStorage,
  key: string,
): Promise<{ status: 'ok'; set: Set<string> } | { status: 'unresolvable' }> {
  let raw: string | null;
  try {
    raw = await storage.getItem(key);
  } catch {
    return { status: 'unresolvable' };
  }
  return parseFavorites(raw);
}

export function createFavoritesStore(
  storage: FavoritesStorage,
  key = FAVORITES_KEY,
): FavoritesStore {
  // The serialization point — one promise chain per key. Operations
  // chain regardless of individual failure so a rejected write never
  // wedges the lane (each op still re-reads fresh state at its turn).
  let lane: Promise<unknown> = Promise.resolve();
  const serialize = <T>(op: () => Promise<T>): Promise<T> => {
    const run = lane.then(op);
    lane = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  const readFavorites = async (): Promise<FavoritesRead> => readFresh(storage, key);

  const persist = async (set: ReadonlySet<string>): Promise<void> => {
    await storage.setItem(key, JSON.stringify([...set].sort()));
  };

  return {
    readFavorites,

    toggleFavorite(id: string): Promise<ReadonlySet<string>> {
      return serialize(async () => {
        // Fresh read INSIDE the lock — never the caller's stale copy.
        const read = await readFresh(storage, key);
        if (read.status !== 'ok') {
          // The stored bytes stay INTACT — never overwrite
          // unverifiable state with a guess, never change membership.
          throw new FavoritesStoreError(
            'unresolvable',
            'persisted favorites are unreadable — mutation refused, stored bytes intact',
          );
        }
        const set = read.set;
        if (set.has(id)) {
          set.delete(id);
        } else {
          set.add(id);
        }
        await storage.setItem(key, JSON.stringify([...set].sort()));
        return set;
      });
    },

    releaseFavorite(
      localId: string,
      expectedMember: boolean,
      opts: { authorize: (op: 'release-favorite') => boolean },
    ): Promise<ReleaseFavoriteResult> {
      return serialize(async () => {
        // The fence is evaluated at the persist position — a toggle
        // that landed first is visible here and wins (§7.3 P2-01).
        const read = await readFresh(storage, key);
        if (read.status !== 'ok') {
          // Membership cannot be verified — claim NOTHING. The engine
          // routes the entry to review; the stored bytes stay intact
          // until the user resolves the situation explicitly.
          return 'unresolvable' as const;
        }
        const set = read.set;
        if (set.has(localId) !== expectedMember) return 'changed';
        if (!expectedMember) return 'unchanged'; // never was a favorite — nothing to drop
        // Authorization is RE-EVALUATED here — inside the lock,
        // synchronously, immediately before the removal persists and
        // with no await in between: an abort landing while this
        // release queued behind another operation revokes the in-memory
        // handle synchronously, so the verdict read here can never be
        // the stale pre-queue one. Only exact `true` may proceed —
        // missing, false, a throw or any other result vetoes. A
        // thenable violates the synchronous contract: it NEVER
        // authorizes (a later resolution is meaningless), but its
        // rejection is consumed so a buggy caller cannot crash the
        // process with an unhandledRejection.
        let authorized: boolean;
        try {
          const verdict =
            typeof opts?.authorize === 'function' ? opts.authorize('release-favorite') : undefined;
          if (verdict === true) {
            authorized = true;
          } else {
            authorized = false;
            consumeInvalidThenable(verdict);
          }
        } catch {
          authorized = false;
        }
        if (!authorized) return 'held';
        set.delete(localId);
        await persist(set);
        return 'removed';
      });
    },
  };
}

/** The production seam — bound to AsyncStorage, shared app-wide. */
let shared: FavoritesStore | null = null;
export function favoritesStore(): FavoritesStore {
  shared ??= createFavoritesStore(AsyncStorage);
  return shared;
}
