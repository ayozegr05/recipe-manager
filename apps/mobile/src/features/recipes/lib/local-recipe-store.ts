import AsyncStorage from '@react-native-async-storage/async-storage';
import { withTimeout } from '@/lib/withTimeout';
import {
  explainStoredRecipe,
  validateStoredRecipe,
  type LocalRecipe,
  type OwnedRecipe,
} from '../data/local-recipe';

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

/** A record any RecipeStore may hold — local drafts or synced server records. */
export type StoredRecipe = OwnedRecipe;

/** What hydrate() found — callers decide whether writes are allowed. */
export type HydrationResult =
  | { status: 'empty'; recipes: StoredRecipe[] }
  | { status: 'ready'; recipes: StoredRecipe[] }
  /** 'error' may serve the last confirmed cache (remote sync failure). */
  | { status: 'error'; recipes: StoredRecipe[] }
  | { status: 'timeout' | 'corrupt'; recipes: [] };

export interface RecipeStore {
  hydrate(): Promise<HydrationResult>;
  /** Create or update one recipe. Returns the persisted record. */
  save(recipe: StoredRecipe): Promise<StoredRecipe>;
  /**
   * Delete one recipe. `baseRev` is the revision the caller CONFIRMED
   * deleting — a synced store fences the DELETE with exactly that rev
   * (a queued write landing first must conflict, never silently rebase
   * onto a newer rev). Ignored by the local store, which has no revs.
   * Resolves once the write is confirmed (a missing id is a no-op);
   * rejects with the same guarantees as `save`, including
   * 'write-uncertain' when the outcome cannot be proven — callers must
   * then keep the recipe's photo files.
   */
  remove(id: string, baseRev?: number): Promise<void>;
  /** True while a persisted unconfirmed write intent exists for the record. */
  hasPendingWrite(id: string): boolean;
  /**
   * Re-dispatch the persisted uncertain write with its ORIGINAL baseRev —
   * never rebased; a moved record conflicts honestly. Resolves on commit,
   * rejects with the same guarantees as `save`/`remove` (or 'no-pending'
   * when nothing is persisted for the record).
   */
  retryPendingWrite(id: string): Promise<StoredRecipe | void>;
  /**
   * Drop the persisted intent and unblock the record — LOCAL only.
   * Does NOT cancel anything server-side: a late commit may still land
   * and surface on the next pull.
   */
  discardPendingWrite(id: string): Promise<void>;
}

export class LocalRecipeStoreError extends Error {
  constructor(
    public readonly reason:
      | 'not-hydrated'
      | 'write-failed'
      | 'write-uncertain'
      | 'writes-blocked'
      | 'no-pending'
      | 'invalid',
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

/**
 * Recognizes ONLY a well-formed file of this storage version: correct
 * structure, every record passing validateStoredRecipe, unique ids.
 * Anything else returns null — unrecognizable content (bad version,
 * wrong shape, invalid records) can prove neither that a write landed
 * nor that it failed.
 */
function parseStoredRecipes(raw: string): LocalRecipe[] | null {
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
      return null;
    }
    return parsed.recipes as LocalRecipe[];
  } catch {
    return null;
  }
}

export function createLocalRecipeStore(storage: StorageAdapter = AsyncStorage): RecipeStore {
  let hydrated = false;
  let writeAllowed = false;
  // Set once a write's landing can neither be confirmed nor disproven:
  // the committed cache may no longer match the persisted file, so a
  // candidate built on it could silently resurrect a deleted recipe or
  // drop one that secretly landed. Mutations stay refused until a
  // fresh, reliable hydrate() — conservative by design.
  let writesBlocked = false;
  let cache: LocalRecipe[] = [];
  // The exact bytes of the last confirmed persisted state — null when
  // the known state is "no file" (empty hydration, before any write).
  // Reconciliation is byte-exact: only what we provably know counts.
  let lastConfirmedRaw: string | null = null;
  // Serializes every mutation — ordering guaranteed under concurrency.
  let queue: Promise<void> = Promise.resolve();

  function serialize(recipes: LocalRecipe[]): string {
    const payload: StoredFile = { version: STORAGE_VERSION, recipes };
    return JSON.stringify(payload);
  }

  /**
   * Persists a candidate snapshot, reconciling ambiguous failures
   * byte-exactly against the KNOWN states — nothing else proves
   * anything:
   *  - read-back === candidate bytes          → the write landed:
   *                                             confirmed, resolves.
   *  - read-back === last confirmed bytes
   *    (or both null — a vanished file only
   *    proves failure when absence was the
   *    known state)                          → previous confirmed
   *                                             snapshot intact:
   *                                             ordinary write error.
   *  - anything else (other snapshot, corrupt
   *    content, vanished file, read error or
   *    read timeout)                         → 'write-uncertain' and
   *                                             writes blocked until
   *                                             a reliable hydrate().
   */
  async function persistCandidate(candidate: LocalRecipe[]): Promise<void> {
    const expectedRaw = serialize(candidate);
    try {
      await storage.setItem(LOCAL_RECIPES_STORAGE_KEY, expectedRaw);
      lastConfirmedRaw = expectedRaw;
    } catch (writeError) {
      // Ambiguous failure: the adapter may have raised AFTER the
      // bytes were already flushed. Read the storage back before
      // reporting — bounded by the same timeout as hydration.
      let raw: string | null | typeof LOAD_TIMEOUT | undefined;
      try {
        raw = await withTimeout<string | null | typeof LOAD_TIMEOUT>(
          storage.getItem(LOCAL_RECIPES_STORAGE_KEY),
          LOAD_TIMEOUT_MS,
          LOAD_TIMEOUT,
        );
      } catch {
        raw = undefined;
      }
      if (raw === expectedRaw) {
        // The candidate snapshot landed despite the reported failure.
        lastConfirmedRaw = expectedRaw;
        return;
      }
      if (raw === lastConfirmedRaw) {
        // Byte-equal to the last confirmed persisted state — the
        // write provably did not land: ordinary failure, previous
        // content intact, the real error surfaces. (null === null:
        // absence confirmed only because absence was the known state.)
        throw writeError;
      }
      // Any other outcome — a different snapshot, unrecognizable or
      // vanished content, a read error or a read timeout — proves
      // nothing: the cache can no longer be trusted to match the
      // persisted file. It may already reference this recipe's photo
      // files (callers keep them — the orphan sweeper reaps them
      // later) AND any further candidate would be built on a stale
      // base. Writes stay blocked until hydrate() confirms a state.
      writesBlocked = true;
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
    if (writesBlocked) {
      return new LocalRecipeStoreError(
        'writes-blocked',
        'previous write outcome unknown — writes blocked until re-hydration or app restart',
      );
    }
    if (!writeAllowed) {
      return new LocalRecipeStoreError('write-failed', 'hydration failed — refusing to overwrite');
    }
    return null;
  };

  return {
    async hydrate() {
      // Writes stay blocked while a re-hydration is pending — only a
      // CONFIRMED valid state below lifts the block.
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
        writesBlocked = false;
        cache = [];
        lastConfirmedRaw = null;
        return { status: 'empty', recipes: [] };
      }
      const recipes = parseStoredRecipes(raw);
      if (recipes == null) {
        // Surface WHY the payload failed — without this a rejected
        // record is indistinguishable from a missing one on-device.
        let parsed: StoredFile | undefined;
        try {
          parsed = JSON.parse(raw) as StoredFile;
        } catch {
          parsed = undefined;
        }
        const bad = Array.isArray(parsed?.recipes)
          ? parsed.recipes.findIndex((r) => validateStoredRecipe(r) === null)
          : -1;
        console.warn(
          `[recipes] stored file rejected: ${
            bad >= 0 ? `recipes[${bad}] → ${explainStoredRecipe(parsed?.recipes?.[bad])}` : 'shape'
          }`,
        );
        writeAllowed = false;
        return { status: 'corrupt', recipes: [] };
      }
      cache = recipes;
      writeAllowed = true;
      writesBlocked = false;
      lastConfirmedRaw = raw;
      return { status: 'ready', recipes: [...cache] };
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
        // Re-checked INSIDE the queue: an operation enqueued while
        // writes were still allowed must refuse to run if an earlier
        // write went 'uncertain' — its candidate would be built on a
        // cache that may no longer match the persisted file.
        const queueGuard = guardWrites();
        if (queueGuard) throw queueGuard;
        const index = cache.findIndex((r) => r.id === recipe.id);
        // localRev is the store-managed local fencing token (Phase 4D
        // compare-and-delete): bumped on EVERY persisted save, seeded at
        // 1 on first write; the form never sets it.
        const saved: LocalRecipe = {
          ...(recipe as LocalRecipe),
          localRev: (index >= 0 ? (cache[index]!.localRev ?? 0) : 0) + 1,
        };
        // Candidate snapshot: the committed cache is replaced only AFTER
        // persistence succeeds, so a failed write can never contaminate
        // the base of later saves.
        const candidate =
          index === -1 ? [...cache, saved] : cache.map((r) => (r.id === saved.id ? saved : r));
        await persistCandidate(candidate);
        cache = candidate;
        return saved;
      });
      // Keep the queue alive after failures: swallow for the chain,
      // surface the real error to this caller only.
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    remove(id) {
      const guardError = guardWrites();
      if (guardError) return Promise.reject(guardError);
      const run = queue.then(async () => {
        const queueGuard = guardWrites();
        if (queueGuard) throw queueGuard;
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

    // Local drafts never have uncertain remote writes — no recovery.
    hasPendingWrite: () => false,
    retryPendingWrite: () =>
      Promise.reject(new LocalRecipeStoreError('no-pending', 'local store has no pending writes')),
    discardPendingWrite: () => Promise.resolve(),
  };
}
