import AsyncStorage from '@react-native-async-storage/async-storage';
import { withTimeout } from '@/lib/withTimeout';
import { validateStoredRecipe, type LocalRecipe } from '../data/local-recipe';

/**
 * PROVISIONAL local recipe storage — Phase 2D's offline stand-in for the
 * authenticated API planned in Phase 4.
 *
 * Guarantees:
 *  - Versioned payload (`{version, recipes}`) so future migrations can
 *    transform or reject older formats.
 *  - Hydration distinguishes 'empty' (nothing stored — writes allowed),
 *    'corrupt' (a payload exists but fails validation) and 'error' (the
 *    read itself failed/timed out). Only 'empty'/'ready' permit writes:
 *    a failed hydration must never clobber persisted data.
 *  - Writes are serialized through a promise queue — rapid consecutive
 *    saves settle in order and the persisted file always matches the
 *    final in-memory state.
 *  - `save` performs a read-modify-write over the in-memory cache —
 *    no duplicate ids, last write wins per recipe.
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
  | { status: 'corrupt' | 'error'; recipes: [] };

export interface RecipeStore {
  hydrate(): Promise<HydrationResult>;
  /** Create or update one recipe. Returns the persisted record. */
  save(recipe: LocalRecipe): Promise<LocalRecipe>;
}

export class LocalRecipeStoreError extends Error {
  constructor(
    public readonly reason: 'not-hydrated' | 'write-failed' | 'invalid',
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

export function createLocalRecipeStore(storage: StorageAdapter = AsyncStorage): RecipeStore {
  let hydrated = false;
  let writeAllowed = false;
  let cache: LocalRecipe[] = [];
  // Serializes every mutation — ordering guaranteed under concurrency.
  let queue: Promise<void> = Promise.resolve();

  async function persist(): Promise<void> {
    const payload: StoredFile = { version: STORAGE_VERSION, recipes: cache };
    await storage.setItem(LOCAL_RECIPES_STORAGE_KEY, JSON.stringify(payload));
  }

  return {
    async hydrate() {
      let raw: string | null;
      try {
        raw = await withTimeout(storage.getItem(LOCAL_RECIPES_STORAGE_KEY), LOAD_TIMEOUT_MS, null);
      } catch {
        hydrated = true;
        writeAllowed = false;
        return { status: 'error', recipes: [] };
      }
      hydrated = true;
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
          !parsed.recipes.every((r) => validateStoredRecipe(r) !== null)
        ) {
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
      if (!hydrated) {
        return Promise.reject(
          new LocalRecipeStoreError('not-hydrated', 'store used before hydrate()'),
        );
      }
      if (!writeAllowed) {
        return Promise.reject(
          new LocalRecipeStoreError('write-failed', 'hydration failed — refusing to overwrite'),
        );
      }
      if (validateStoredRecipe(recipe) === null) {
        return Promise.reject(
          new LocalRecipeStoreError('invalid', 'recipe fails storage validation'),
        );
      }
      const run = queue.then(async () => {
        const index = cache.findIndex((r) => r.id === recipe.id);
        if (index === -1) {
          cache = [...cache, recipe];
        } else {
          cache = cache.map((r) => (r.id === recipe.id ? recipe : r));
        }
        await persist();
      });
      // Keep the queue alive after failures: swallow for the chain,
      // surface the real error to this caller only.
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run.then(() => recipe);
    },
  };
}
