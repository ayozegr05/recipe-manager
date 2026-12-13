import AsyncStorage from '@react-native-async-storage/async-storage';
import { withTimeout } from '@/lib/withTimeout';
import { explainStoredRecipe, validateStoredRecipe, type LocalRecipe } from '../data/local-recipe';

/**
 * PROVISIONAL local recipe storage — Phase 2D's offline stand-in for the
 * authenticated API planned in Phase 4.
 *
 * Guarantees:
 *  - Versioned payload (`{version, recipes}`) so future migrations can
 *    transform or reject older formats.
 *  - Hydration distinguishes 'empty' (nothing stored — writes allowed),
 *    'ready', 'corrupt' (a payload exists but fails validation),
 *    'timeout' (the read never settled) and 'error' (the read threw).
 *    Only 'empty'/'ready' permit writes: a failed hydration must never
 *    clobber persisted data.
 *  - Writes are serialized through a promise queue — rapid consecutive
 *    saves settle in order and the persisted file always matches the
 *    final in-memory state.
 *  - `save` persists a candidate snapshot and only commits it to the
 *    in-memory cache AFTER the write succeeds — a failed save never
 *    contaminates the data handed to later writes. The queue itself
 *    stays alive across errors.
 *  - A rejected write is reconciled before reporting: when the adapter
 *    raised AFTER the bytes landed, a read-back confirms the snapshot
 *    and the save resolves. When the outcome cannot be proven either
 *    way the error surfaces as 'write-uncertain', so callers keep any
 *    photo files the persisted snapshot may already reference.
 *
 * Migration path (Phase 4): swap this AsyncStorage implementation for an
 * API-backed `RecipeStore`; the provider contract and storage semantics
 * (hydration status, write ordering) stay unchanged.
 */

export const LOCAL_RECIPES_STORAGE_KEY = '@recipe-manager/local-recipes/v1';
export const STORAGE_VERSION = 1;
const LOAD_TIMEOUT_MS = 2_000;

/** What hydrate() found — callers decide whether writes are allowed. */
export type HydrationResult =
  | { status: 'empty'; recipes: LocalRecipe[] }
  | { status: 'ready'; recipes: LocalRecipe[] }
  | { status: 'timeout' | 'corrupt' | 'error'; recipes: [] };

export interface RecipeStore {
  hydrate(): Promise<HydrationResult>;
  /** Create or update one recipe. Returns the persisted record. */
  save(recipe: LocalRecipe): Promise<LocalRecipe>;
  /**
   * Delete one recipe. Resolves once the write is confirmed (a missing
   * id is a no-op); rejects with the same guarantees as `save`,
   * including 'write-uncertain' when the outcome cannot be proven —
   * callers must then keep the recipe's photo files.
   */
  remove(id: string): Promise<void>;
}

export class LocalRecipeStoreError extends Error {
  constructor(
    public readonly reason: 'not-hydrated' | 'write-failed' | 'write-uncertain' | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'LocalRecipeStoreError';
  }
}

interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

interface StoredFile {
  version: number;
  recipes: unknown[];
}

/**
 * Sentinel for a timed-out read — deliberately NOT null, so a hung
 * AsyncStorage call can never masquerade as "nothing stored".
 */
const LOAD_TIMEOUT = Symbol('load-timeout');

export function createLocalRecipeStore(storage: StorageAdapter = AsyncStorage): RecipeStore {
  let hydrated = false;
  let writeAllowed = false;
  let cache: LocalRecipe[] = [];
  // Serializes every mutation — ordering guaranteed under concurrency.
  let queue: Promise<void> = Promise.resolve();

  async function persist(recipes: LocalRecipe[]): Promise<void> {
    const payload: StoredFile = { version: STORAGE_VERSION, recipes };
    await storage.setItem(LOCAL_RECIPES_STORAGE_KEY, JSON.stringify(payload));
  }

  /**
   * Persists a candidate snapshot, reconciling ambiguous failures: when
   * the adapter raised AFTER the bytes landed, a read-back confirms the
   * snapshot and the call resolves. When the outcome cannot be proven
   * either way the error surfaces as 'write-uncertain', so callers keep
   * any photo files the persisted snapshot may already reference.
   */
  async function persistCandidate(candidate: LocalRecipe[]): Promise<void> {
    try {
      await persist(candidate);
    } catch (writeError) {
      // Ambiguous failure: the adapter may have raised AFTER the
      // bytes were already flushed. Read the storage back before
      // reporting — a confirmed snapshot reconciles to success.
      let settled: 'confirmed' | 'absent' | 'unknown';
      try {
        const raw = await storage.getItem(LOCAL_RECIPES_STORAGE_KEY);
        const parsed = raw == null ? null : (JSON.parse(raw) as StoredFile);
        settled =
          parsed != null &&
          parsed.version === STORAGE_VERSION &&
          JSON.stringify(parsed.recipes) === JSON.stringify(candidate)
            ? 'confirmed'
            : 'absent';
      } catch {
        settled = 'unknown';
      }
      if (settled === 'confirmed') return;
      // 'absent' — the write provably did not land: ordinary
      // failure, previous content intact, the real error surfaces.
      // 'unknown' — the read-back itself failed or came back
      // corrupt: the stored snapshot may already reference this
      // recipe's photo files, so callers must keep them (the orphan
      // sweeper reaps unreferenced files later).
      if (settled === 'absent') throw writeError;
      throw new LocalRecipeStoreError(
        'write-uncertain',
        'write outcome unknown — stored state may already contain it',
      );
    }
  }

  const guardWrites = () => {
    if (!hydrated) {
      return new LocalRecipeStoreError('not-hydrated', 'store used before hydrate()');
    }
    if (!writeAllowed) {
      return new LocalRecipeStoreError('write-failed', 'hydration failed — refusing to overwrite');
    }
    return null;
  };

  return {
    async hydrate() {
      let raw: string | null | typeof LOAD_TIMEOUT;
      try {
        raw = await withTimeout<string | null | typeof LOAD_TIMEOUT>(
          storage.getItem(LOCAL_RECIPES_STORAGE_KEY),
          LOAD_TIMEOUT_MS,
          LOAD_TIMEOUT,
        );
      } catch {
        hydrated = true;
        writeAllowed = false;
        return { status: 'error', recipes: [] };
      }
      hydrated = true;
      if (raw === LOAD_TIMEOUT) {
        // The abandoned read may still settle — nothing subscribes to
        // it, so a late resolution can neither touch the cache nor flip
        // write access. Writes stay refused: storage state is unknown.
        writeAllowed = false;
        return { status: 'timeout', recipes: [] };
      }
      if (raw == null) {
        writeAllowed = true;
        cache = [];
        return { status: 'empty', recipes: [] };
      }
      try {
        const parsed = JSON.parse(raw) as StoredFile;
        if (
          typeof parsed !== 'object' ||
          parsed === null ||
          parsed.version !== STORAGE_VERSION ||
          !Array.isArray(parsed.recipes) ||
          !parsed.recipes.every((r) => validateStoredRecipe(r) !== null) ||
          // Duplicate recipe ids would silently overwrite each other.
          new Set(parsed.recipes.map((r) => (r as LocalRecipe).id)).size !== parsed.recipes.length
        ) {
          // Surface WHY the payload failed — without this a rejected
          // record is indistinguishable from a missing one on-device.
          const bad = Array.isArray(parsed?.recipes)
            ? parsed.recipes.findIndex((r) => validateStoredRecipe(r) === null)
            : -1;
          console.warn(
            `[recipes] stored file rejected: ${
              bad >= 0 ? `recipes[${bad}] → ${explainStoredRecipe(parsed.recipes[bad])}` : 'shape'
            }`,
          );
          writeAllowed = false;
          return { status: 'corrupt', recipes: [] };
        }
        cache = parsed.recipes as LocalRecipe[];
        writeAllowed = true;
        return { status: 'ready', recipes: [...cache] };
      } catch {
        writeAllowed = false;
        return { status: 'corrupt', recipes: [] };
      }
    },

    save(recipe) {
      const guardError = guardWrites();
      if (guardError) return Promise.reject(guardError);
      if (validateStoredRecipe(recipe) === null) {
        return Promise.reject(
          new LocalRecipeStoreError(
            'invalid',
            `recipe fails storage validation: ${explainStoredRecipe(recipe)}`,
          ),
        );
      }
      const run = queue.then(async () => {
        const index = cache.findIndex((r) => r.id === recipe.id);
        // Candidate snapshot: the committed cache is replaced only AFTER
        // persistence succeeds, so a failed write can never contaminate
        // the base of later saves.
        const candidate =
          index === -1 ? [...cache, recipe] : cache.map((r) => (r.id === recipe.id ? recipe : r));
        await persistCandidate(candidate);
        cache = candidate;
      });
      // Keep the queue alive after failures: swallow for the chain,
      // surface the real error to this caller only.
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run.then(() => recipe);
    },

    remove(id) {
      const guardError = guardWrites();
      if (guardError) return Promise.reject(guardError);
      const run = queue.then(async () => {
        // Removing an absent id is a confirmed no-op — nothing to write.
        if (!cache.some((r) => r.id === id)) return;
        const candidate = cache.filter((r) => r.id !== id);
        await persistCandidate(candidate);
        cache = candidate;
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
