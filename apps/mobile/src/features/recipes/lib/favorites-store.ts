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
 */
export type ReleaseFavoriteResult = 'removed' | 'unchanged' | 'changed';

export interface FavoritesStore {
  /** Fresh persisted membership — never a cached copy. */
  readFavorites(): Promise<ReadonlySet<string>>;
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
   */
  releaseFavorite(localId: string, expectedMember: boolean): Promise<ReleaseFavoriteResult>;
}

function parseFavorites(raw: string | null): Set<string> {
  if (raw == null) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === 'string'));
  } catch {
    return new Set();
  }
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

  const readFavorites = async (): Promise<ReadonlySet<string>> =>
    parseFavorites(await storage.getItem(key));

  const persist = async (set: ReadonlySet<string>): Promise<void> => {
    await storage.setItem(key, JSON.stringify([...set].sort()));
  };

  return {
    readFavorites,

    toggleFavorite(id: string): Promise<ReadonlySet<string>> {
      return serialize(async () => {
        // Fresh read INSIDE the lock — never the caller's stale copy.
        const set = parseFavorites(await storage.getItem(key));
        if (set.has(id)) {
          set.delete(id);
        } else {
          set.add(id);
        }
        await storage.setItem(key, JSON.stringify([...set].sort()));
        return set;
      });
    },

    releaseFavorite(localId: string, expectedMember: boolean): Promise<ReleaseFavoriteResult> {
      return serialize(async () => {
        // The fence is evaluated at the persist position — a toggle
        // that landed first is visible here and wins (§7.3 P2-01).
        const set = parseFavorites(await storage.getItem(key));
        if (set.has(localId) !== expectedMember) return 'changed';
        if (!expectedMember) return 'unchanged'; // never was a favorite — nothing to drop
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
