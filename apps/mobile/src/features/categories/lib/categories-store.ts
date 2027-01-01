import AsyncStorage from '@react-native-async-storage/async-storage';
import { withTimeout } from '@/lib/withTimeout';
import {
  claimPartition,
  createPartitionClaim,
  holdsPartitionClaim,
  withPartitionLock,
} from '../../sync/storage-partitions';

/**
 * Per-owner durable cache of CUSTOM categories (Phase 5.1b, design §3.4)
 * — seeds are statically bundled and never persisted; only the owner's
 * customs live here. The cache exists so the read path never blocks on
 * the network: a previously-synced catalog renders complete labels in a
 * fully offline boot (E5B.3/E5B.10), and a refresh commits atomically
 * over it (E5B.9).
 *
 * Doctrine — verbatim from the recipe stores:
 *  - Versioned payload; hydration distinguishes 'empty' (nothing
 *    stored), 'ready', 'corrupt' (payload exists but fails validation),
 *    'timeout' and 'error'. Corruption is NEVER repaired by fabrication:
 *    the catalog degrades to seeds-only and the next successful refresh
 *    rewrites the partition — a corrupt read never crashes and never
 *    invents categories (E5B.4).
 *  - Owner-partitioned keys: one storage partition per userId — owner
 *    A's customs are byte-invisible to owner B's session (E5B.2).
 *  - Writes serialize through the shared partition lock and execute
 *    only while the writing generation holds the partition claim — a
 *    late persist of a dead generation never clobbers the live one's
 *    bytes.
 *  - ONE setItem commits the whole catalog — readers never observe a
 *    half-written list (atomic cache commit).
 */

export const CATEGORIES_STORAGE_VERSION = 1;
const LOAD_TIMEOUT_MS = 2_000;

/** Storage partition key for one owner's custom-category cache. */
export function categoriesPartitionKey(userId: string): string {
  return `@recipe-manager/categories/v1/${userId}`;
}

/** A validated custom-category cache entry — the durable shape. */
export interface CachedCategory {
  stableId: string;
  name: string;
  updatedAt: string;
}

export type CategoriesCacheRead =
  | { status: 'empty'; items: [] }
  | { status: 'ready'; items: CachedCategory[] }
  /** The owner generation died while the read waited for the
   * partition lock — zero claim, zero read performed (the recipe-store
   * audit-round-4 discipline). */
  | { status: 'stale-owner'; items: [] }
  | { status: 'corrupt' | 'timeout' | 'error'; items: [] };

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Fail-closed entry validation — mirrors the wire contract's semantics
 * (stableId 1..64 chars, non-empty name ≤ 40, ISO updatedAt). Anything
 * short of the complete shape invalidates the WHOLE payload: a partial
 * read is never served because entries cannot be independently trusted
 * (same all-or-nothing discipline as the recipe validators).
 */
function isValidCachedCategory(value: unknown): value is CachedCategory {
  if (!isRecord(value)) return false;
  return (
    typeof value.stableId === 'string' &&
    value.stableId.trim().length >= 1 &&
    value.stableId.length <= 64 &&
    typeof value.name === 'string' &&
    value.name.trim().length >= 1 &&
    value.name.length <= 40 &&
    typeof value.updatedAt === 'string' &&
    !Number.isNaN(Date.parse(value.updatedAt))
  );
}

function parsePayload(raw: string): CachedCategory[] | null {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(json) || json.version !== CATEGORIES_STORAGE_VERSION) return null;
  if (!Array.isArray(json.items)) return null;
  if (!json.items.every(isValidCachedCategory)) return null;
  return json.items;
}

export interface CategoriesCacheStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const defaultStorage: CategoriesCacheStorage = AsyncStorage;

export interface CategoriesCacheStore {
  /**
   * Reads + validates the owner's partition. NEVER throws — every
   * failure mode is a typed status (the read path must degrade, never
   * crash).
   *
   * HYDRATION-SERIALIZED (audit round 3): the read executes INSIDE the
   * partition lock, so it can never bypass a pending write of the same
   * partition — a rotation landing while a confirmed mutation's
   * setItem is in flight used to read pre-write bytes, and every later
   * write-through built on that stale base silently dropped the
   * confirmed entries. Claiming happens in the same critical section
   * (the documented hydrate pattern): one lock acquisition, zero
   * reacquisition, existing lock order preserved. When `isLive` is
   * given it is revalidated AT LOCK ACQUISITION — a generation that
   * died while queued produces zero claim and zero read.
   */
  load(ownerId: string, isLive?: () => boolean): Promise<CategoriesCacheRead>;
  /**
   * Atomically replaces the owner's cached catalog. The write executes
   * inside the partition lock ONLY while this generation still holds
   * the claim — the `isLive` oracle is re-evaluated in the same
   * critical section as the setItem dispatch (the store/generation
   * supersession discipline), so a superseded refresh commits zero
   * bytes. Returns false when the write was skipped or failed — the
   * caller treats persistence failure as refresh failure (the in-memory
   * commit is a separate decision).
   */
  persist(ownerId: string, items: CachedCategory[], isLive: () => boolean): Promise<boolean>;
}

/**
 * Creates the cache store bound to one owner generation. `claim`/
 * `claimKey` implement the same generation protocol as the recipe
 * stores: the LATEST generation claims the partition inside the lock at
 * hydrate time, and every later persist revalidates the claim inside
 * the lock — stale generations can queue but never land bytes.
 */
export function createCategoriesCacheStore(
  deps: { storage?: CategoriesCacheStorage } = {},
): CategoriesCacheStore & { claim(ownerId: string): void; holdsClaim(ownerId: string): boolean } {
  const storage = deps.storage ?? defaultStorage;
  const claims = new Map<string, ReturnType<typeof createPartitionClaim>>();

  const claimFor = (ownerId: string) => {
    let claim = claims.get(ownerId);
    if (!claim) {
      claim = createPartitionClaim(`categories:${ownerId}`);
      claims.set(ownerId, claim);
    }
    return claim;
  };

  return {
    claim(ownerId) {
      const key = categoriesPartitionKey(ownerId);
      claimPartition(key, claimFor(ownerId));
    },
    holdsClaim(ownerId) {
      return holdsPartitionClaim(categoriesPartitionKey(ownerId), claimFor(ownerId));
    },
    async load(ownerId, isLive) {
      const key = categoriesPartitionKey(ownerId);
      return withPartitionLock(key, async (): Promise<CategoriesCacheRead> => {
        // Owner revalidation AT LOCK ACQUISITION — the rotation can
        // land while this generation WAITS for the lock behind a
        // pending write; the entry-time check cannot cover that
        // window. A dead owner produces zero claim and zero read.
        if (isLive && !isLive()) return { status: 'stale-owner', items: [] };
        // Hydrate claims the partition inside the lock (the documented
        // pattern): a stale generation's in-flight write can only
        // queue BEFORE this claim (and land, consistent — confirmed
        // truth) or AFTER it (and be skipped in persist). One lock
        // acquisition covers claim + read — no reacquisition.
        claimPartition(key, claimFor(ownerId));
        // withTimeout resolves a sentinel on expiry (it never throws) —
        // a hung read degrades to the typed 'timeout' status instead of
        // freezing hydration; a THROWN read is the typed 'error'.
        const TIMEOUT = Symbol('categories-cache-load-timeout');
        let raw: string | null | typeof TIMEOUT;
        try {
          raw = await withTimeout<string | null | typeof TIMEOUT>(
            storage.getItem(key),
            LOAD_TIMEOUT_MS,
            TIMEOUT,
          );
        } catch {
          return { status: 'error', items: [] };
        }
        if (raw === TIMEOUT) return { status: 'timeout', items: [] };
        if (raw == null) return { status: 'empty', items: [] };
        const items = parsePayload(raw);
        if (items == null) return { status: 'corrupt', items: [] };
        return { status: 'ready', items };
      });
    },
    async persist(ownerId, items, isLive) {
      const key = categoriesPartitionKey(ownerId);
      const payload = JSON.stringify({ version: CATEGORIES_STORAGE_VERSION, items });
      try {
        return await withPartitionLock(key, async () => {
          // Same critical section as the byte write: a generation that
          // lost the claim (or a refresh superseded mid-flight — the
          // isLive oracle composes both) commits nothing.
          if (!holdsPartitionClaim(key, claimFor(ownerId)) || !isLive()) return false;
          await storage.setItem(key, payload);
          return true;
        });
      } catch {
        return false;
      }
    },
  };
}
