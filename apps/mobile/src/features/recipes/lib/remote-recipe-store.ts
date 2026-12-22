import AsyncStorage from '@react-native-async-storage/async-storage';
import { recipeSchema, type Recipe } from '@recipe-manager/shared';
import { ApiError, ApiNetworkError, ApiTimeoutError, type ApiClient } from '@/lib/api-client';
import { withTimeout } from '@/lib/withTimeout';
import {
  isSyncedRecipe,
  validateStoredRecipe,
  validateSyncedRecipe,
  type OwnedRecipe,
  type SyncedRecipe,
} from '../data/local-recipe';
import {
  claimPartition,
  createPartitionClaim,
  holdsPartitionClaim,
  withPartitionLock,
} from '../../sync/storage-partitions';
import {
  createRecipesApi,
  mutableWireFields,
  recipeContentHash,
  toSyncedRecipe,
  type RecipesApi,
} from './sync-client';
import type { HydrationResult, RecipeStore } from './local-recipe-store';
import { createId } from './recipe-photos';

/**
 * RemoteRecipeStore — the `RecipeStore` implementation for an
 * authenticated owner (Phase 4C, design §6.1).
 *
 * Guarantees:
 *  - CACHE PARTITION per owner: `@recipe-manager/recipes/<userId>/v1`
 *    holds `{version, ownerId, sinceSeq, pendingWatermark, recipes}`.
 *    A foreign `ownerId`, bad version or invalid record fails closed.
 *  - OWNER BINDING: the store is constructed bound to `{gen,sid,userId}`
 *    and re-verifies `isOwner()` at enqueue, at dispatch position inside
 *    the serialized queue, and before applying ANY result or mutating
 *    state after an error — a late settle can never touch another owner.
 *  - WATERMARK-FIRST initial sync (§3.4.1): `sync-head` → persist
 *    `pendingWatermark` → full paginated scan → `changes?since=<wm>`
 *    replay → `sinceSeq`. Writes during the scan land in the replay,
 *    never skipped; a mid-scan crash resumes via the persisted anchor.
 *  - DELTA hydrate: `changes?since=<sinceSeq>` paged until the cursor
 *    settles; `SYNC_WINDOW_EXPIRED` restarts the full protocol — never
 *    a repaired partial feed.
 *  - PULL FENCING: a pulled record applies only when `rev` advanced past
 *    the cached rev; echoes always apply. `pullSeq` invalidates older
 *    concurrent hydrates (3E's listSeq, generalized).
 *  - UNCERTAIN WRITES: timeout/abort/transport/5xx settle through ONE
 *    bounded reconcile read (changes-probe for create, GET for
 *    patch/delete — design §6.1). Unprovable outcomes mark the record
 *    `pendingSync` and block further writes to THAT record — never a
 *    blind overwrite.
 */

export const REMOTE_CACHE_PREFIX = '@recipe-manager/recipes/';
export const REMOTE_CACHE_VERSION = 1;
const LOAD_TIMEOUT_MS = 2_000;
const SCAN_PAGE_LIMIT = 100;
const FEED_PAGE_LIMIT = 200; // server bound: max 500
const MAX_FEED_PAGES = 50;

export const remoteCacheKey = (userId: string) => `${REMOTE_CACHE_PREFIX}${userId}/v1`;

export class RemoteRecipeStoreError extends Error {
  constructor(
    public readonly reason:
      | 'not-hydrated'
      | 'writes-blocked'
      | 'write-failed'
      | 'write-uncertain'
      | 'stale-owner'
      | 'conflict'
      | 'gone'
      | 'no-pending'
      | 'invalid',
    message: string,
    /** Confirmed collection AFTER the store applied observed server state. */
    public readonly collection?: SyncedRecipe[],
    /** The server record a conflict applied (present on 'conflict'). */
    public readonly recipe?: SyncedRecipe,
  ) {
    super(message);
    this.name = 'RemoteRecipeStoreError';
  }
}

export interface RemoteOwner {
  gen: number;
  sid: string;
  userId: string;
}

interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

/**
 * A persisted unconfirmed write — the original intent of an uncertain
 * update/delete so it can be REPLAYED explicitly with its original
 * baseRev (F1). Only the intent survives; the flag stays on the record.
 * Invariant: an entry exists ⟺ the record carries pendingSync.
 */
interface PendingWriteIntent {
  kind: 'update' | 'delete';
  serverId: string;
  /** The rev the user confirmed — a retry fences with EXACTLY this. */
  baseRev: number;
  /** update only — the wire body submitted (mutable fields). */
  fields?: Record<string, unknown>;
  /** update only — create-intent hash, distinguishes ours vs foreign. */
  contentHash?: string;
  /** Epoch ms when the intent was first marked unconfirmed. */
  markedAt: number;
}

interface RemoteCacheFile {
  version: number;
  ownerId: string;
  /** Feed cursor — null until the initial protocol completes. */
  sinceSeq: number | null;
  /** Crash anchor: watermark captured before the (interrupted) scan. */
  pendingWatermark: number | null;
  recipes: SyncedRecipe[];
  /** Persisted uncertain update/delete intents — absent in old files. */
  pendingIntents?: PendingWriteIntent[];
}

export interface RemoteRecipeStoreDeps {
  api?: RecipesApi;
  /** Generation/session-bound authenticated request (AuthController). */
  authedRequest<T>(run: (bearer: string) => Promise<T>): Promise<T>;
  /** True while the originating {gen,sid,userId} still owns state. */
  isOwner(): boolean;
  owner: RemoteOwner;
  storage?: StorageAdapter;
  client?: ApiClient;
}

const LOAD_TIMEOUT = Symbol('load-timeout');

// Cross-instance partition coordination (P1 storage) lives in the
// shared `storage-partitions` seam — the guest store and the migration
// journal serialize on the same per-partition lock + claimant maps.

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function parseCacheFile(raw: string, userId: string): RemoteCacheFile | null {
  try {
    const parsed = JSON.parse(raw) as RemoteCacheFile;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.version !== REMOTE_CACHE_VERSION ||
      parsed.ownerId !== userId ||
      !(parsed.sinceSeq === null || (Number.isInteger(parsed.sinceSeq) && parsed.sinceSeq >= 0)) ||
      !(
        parsed.pendingWatermark == null ||
        (Number.isInteger(parsed.pendingWatermark) && parsed.pendingWatermark >= 0)
      ) ||
      !Array.isArray(parsed.recipes) ||
      !parsed.recipes.every((r) => validateSyncedRecipe(r) !== null) ||
      new Set(parsed.recipes.map((r) => (r as SyncedRecipe).id)).size !== parsed.recipes.length ||
      // pendingIntents validated in FULL: must be an array of
      // well-formed intents — each replayable (valid kind/baseRev, an
      // update carrying a record-shaped payload) and ASSOCIATED with a
      // cached record. Any malformed entry corrupts the whole file —
      // fail closed rather than drop or replay unsafe data (F1 §4).
      (parsed.pendingIntents != null &&
        (!Array.isArray(parsed.pendingIntents) ||
          !parsed.pendingIntents.every(
            (p) =>
              isPlainObject(p) &&
              (p.kind === 'update' || p.kind === 'delete') &&
              typeof p.serverId === 'string' &&
              p.serverId.length > 0 &&
              Number.isInteger(p.baseRev) &&
              (p.baseRev as number) >= 0 &&
              (p.contentHash == null || typeof p.contentHash === 'string') &&
              (p.markedAt == null || typeof p.markedAt === 'number') &&
              (p.kind !== 'update' || isPlainObject(p.fields)) &&
              parsed.recipes.some((r) => (r as SyncedRecipe).id === p.serverId),
          )))
    ) {
      return null;
    }
    return { ...parsed, pendingWatermark: parsed.pendingWatermark ?? null };
  } catch {
    return null;
  }
}

function staleOwnerError(): RemoteRecipeStoreError {
  return new RemoteRecipeStoreError('stale-owner', 'operation superseded by an owner change');
}

function isUncertain(err: unknown): boolean {
  if (err instanceof ApiNetworkError || err instanceof ApiTimeoutError) return true;
  const name = (err as Error).name;
  if (name === 'AbortError') return true;
  if (err instanceof ApiError && err.status >= 500) return true;
  // A transient session outcome means the request may still land.
  if (name === 'AuthSessionError') return (err as { outcome?: string }).outcome === 'transient';
  return false;
}

function isStaleSession(err: unknown): boolean {
  const name = (err as Error).name;
  return (
    name === 'StaleGenerationError' ||
    name === 'NotAuthenticatedError' ||
    (name === 'AuthSessionError' && (err as { outcome?: string }).outcome !== 'transient')
  );
}

/** `error.details.recipe` carried by 409 conflicts — the server's current record. */
function detailsRecipe(err: ApiError): Recipe | null {
  const parsed = recipeSchema.safeParse(err.details?.recipe);
  return parsed.success ? parsed.data : null;
}

interface SaveIntent {
  kind: 'create' | 'update' | 'delete';
  serverId?: string;
  baseRev?: number;
  clientId?: string;
  contentHash?: string;
  /** update payload — persisted so an uncertain write can be replayed. */
  fields?: Record<string, unknown>;
}

type MutationOutcome =
  | { kind: 'confirmed'; recipe: SyncedRecipe | null }
  | { kind: 'conflicted'; recipe: SyncedRecipe }
  | { kind: 'gone' }
  | { kind: 'unresolved' };

export function createRemoteRecipeStore(deps: RemoteRecipeStoreDeps): RecipeStore {
  const storage = deps.storage ?? AsyncStorage;
  const api = deps.api ?? createRecipesApi(deps.client);
  const key = remoteCacheKey(deps.owner.userId);
  const { isOwner } = deps;

  let hydrated = false;
  let writeAllowed = false;
  // True while the committed cache may diverge from persisted state —
  // cleared only by a reliable hydrate (mirrors the local store).
  let writesBlocked = false;
  let cache: SyncedRecipe[] = [];
  let sinceSeq: number | null = null;
  let pendingWatermark: number | null = null;
  /** Persisted uncertain update/delete intents — replayable recovery. */
  let pendingIntents: PendingWriteIntent[] = [];
  let pullSeq = 0;
  let queue: Promise<void> = Promise.resolve();
  /** This generation's claim on the partition — set at hydrate. */
  const writerToken = createPartitionClaim('remote-store-writer');

  const assertOwner = () => {
    if (!isOwner()) throw staleOwnerError();
  };

  /** Owner re-verified at dispatch AND before any result is applied. */
  const call = async <T>(run: (bearer: string) => Promise<T>): Promise<T> => {
    assertOwner();
    const r = await deps.authedRequest(run);
    assertOwner();
    return r;
  };

  /**
   * Returns whether the write actually reached storage. A stale
   * generation NEVER writes — its in-flight persist may complete after
   * a same-user re-login claimed the partition, but it is skipped here,
   * preserving the freshest persisted intents. `persistIntent` relies
   * on the result: a skipped persist must never count as durable.
   */
  const persist = async (): Promise<boolean> =>
    withPartitionLock(key, async () => {
      if (!holdsPartitionClaim(key, writerToken)) return false;
      await storage.setItem(
        key,
        JSON.stringify({
          version: REMOTE_CACHE_VERSION,
          ownerId: deps.owner.userId,
          sinceSeq,
          pendingWatermark,
          recipes: cache,
          pendingIntents,
        } satisfies RemoteCacheFile),
      );
      return true;
    });

  /**
   * Flag + persist an uncertain intent — the record stays write-blocked
   * until a pull resolves it or the user explicitly retries/discards.
   * The ORIGINAL baseRev is kept on re-mark (a retry re-marks after a
   * second uncertain attempt — the fence never moves).
   */
  const markPending = (serverId: string, intent: SaveIntent): void => {
    const i = cache.findIndex((r) => r.id === serverId);
    if (i >= 0) cache[i] = { ...cache[i]!, pendingSync: true };
    const prev = pendingIntents.find((p) => p.serverId === serverId);
    pendingIntents = pendingIntents
      .filter((p) => p.serverId !== serverId)
      .concat([
        {
          kind: intent.kind === 'delete' ? 'delete' : 'update',
          serverId,
          baseRev: prev?.baseRev ?? intent.baseRev!,
          ...(intent.fields
            ? { fields: intent.fields }
            : prev?.fields
              ? { fields: prev.fields }
              : {}),
          ...(intent.contentHash
            ? { contentHash: intent.contentHash }
            : prev?.contentHash
              ? { contentHash: prev.contentHash }
              : {}),
          markedAt: prev?.markedAt ?? Date.now(),
        },
      ]);
  };

  /**
   * Durable intent BEFORE dispatch (F1 §1): a process death between
   * dispatch and settle leaves a replayable record of exactly what was
   * sent. A persistence failure aborts the caller BEFORE any network
   * traffic — never dispatch a write that could not be recovered.
   */
  const persistIntent = async (intent: SaveIntent): Promise<void> => {
    const entry: PendingWriteIntent = {
      kind: intent.kind as 'update' | 'delete',
      serverId: intent.serverId!,
      baseRev: intent.baseRev!,
      ...(intent.fields ? { fields: intent.fields } : {}),
      ...(intent.contentHash ? { contentHash: intent.contentHash } : {}),
      markedAt: Date.now(),
    };
    pendingIntents = pendingIntents.filter((p) => p.serverId !== entry.serverId).concat([entry]);
    let written: boolean;
    try {
      written = await persist();
    } catch (e) {
      pendingIntents = pendingIntents.filter((p) => p !== entry);
      throw e;
    }
    if (!written) {
      // A newer generation claimed the partition — a skipped persist
      // means the intent is NOT durable, so the dispatch must not run:
      // there would be nothing to recover it from on a crash.
      pendingIntents = pendingIntents.filter((p) => p !== entry);
      throw staleOwnerError();
    }
  };

  /** Intent resolved — pull proved a newer state, tombstone, or discard. */
  const clearPending = (serverId: string): void => {
    pendingIntents = pendingIntents.filter((p) => p.serverId !== serverId);
  };

  /** rev-gated pull application — pulled wins ONLY when strictly newer. */
  const applyItem = (doc: Recipe): void => {
    const synced = toSyncedRecipe(doc);
    const i = cache.findIndex((r) => r.id === synced.id);
    const cur = i >= 0 ? cache[i]! : null;
    if (cur && cur.rev >= synced.rev) return; // equal = identical; older = stale pull
    // A strictly-newer applied state resolves the pending intent — the
    // uncertain write either landed or lost authoritatively (§4 F1:
    // observed newer state, never a proof the prior op finished). The
    // intent clears even without the flag: a pre-dispatch persisted
    // intent (crash mid-flight) is resolved by the same observation.
    clearPending(synced.id);
    if (i >= 0) cache[i] = synced;
    else cache.push(synced);
  };

  const applyDeleted = (ids: string[]): void => {
    if (ids.length === 0) return;
    const gone = new Set(ids);
    cache = cache.filter((r) => !gone.has(r.id));
    gone.forEach(clearPending);
  };

  /** Feed replay until the cursor stops advancing — items + tombstones. */
  const replay = async (since: number, live: () => boolean): Promise<number> => {
    let s = since;
    for (let page = 0; page < MAX_FEED_PAGES; page += 1) {
      const res = await call((b) => api.changes(b, s, { limit: FEED_PAGE_LIMIT }));
      if (!live()) throw staleOwnerError();
      res.items.forEach(applyItem);
      applyDeleted(res.deleted);
      if (res.nextSince <= s) return Math.max(s, res.nextSince);
      s = res.nextSince;
    }
    return s; // pathological churn — progress is still monotonic
  };

  /** Initial protocol: watermark → persist anchor → scan → replay. */
  const fullSync = async (live: () => boolean): Promise<void> => {
    const { seq: watermark } = await call((b) => api.syncHead(b));
    if (!live()) throw staleOwnerError();
    // The watermark is persisted BEFORE the scan: a mid-scan crash
    // resumes the protocol (scan + same-anchor or fresh watermark).
    pendingWatermark = watermark;
    await persist();
    const scanned: SyncedRecipe[] = [];
    let cursor: string | undefined;
    do {
      const page = await call((b) => api.list(b, { cursor, limit: SCAN_PAGE_LIMIT }));
      if (!live()) throw staleOwnerError();
      page.items.forEach((d) => scanned.push(toSyncedRecipe(d)));
      cursor = page.nextCursor;
    } while (cursor != null);
    // The scan is authoritative — but a local pendingSync flag survives
    // at equal rev (the uncertain write may still be landing).
    const prior = new Map(cache.map((r) => [r.id, r]));
    cache = scanned.map((fresh) => {
      const old = prior.get(fresh.id);
      return old && old.rev === fresh.rev && old.pendingSync === true
        ? { ...fresh, pendingSync: true }
        : fresh;
    });
    // Keep intents only for records still flagged after the merge —
    // a moved rev dropped the flag (and resolved the intent) above.
    const stillPending = new Set(cache.filter((r) => r.pendingSync).map((r) => r.id));
    pendingIntents = pendingIntents.filter((p) => stillPending.has(p.serverId));
    sinceSeq = await replay(watermark, live);
    pendingWatermark = null;
    await persist();
  };

  /** Delta hydrate: replay from the persisted cursor; window expiry → full restart. */
  const deltaSync = async (live: () => boolean): Promise<void> => {
    try {
      sinceSeq = await replay(sinceSeq!, live);
      await persist();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.code === 'SYNC_WINDOW_EXPIRED') {
        // Never repair a partial feed — restart the whole protocol.
        sinceSeq = null;
        await fullSync(live);
        return;
      }
      throw e;
    }
  };

  const loadCache = async (): Promise<RemoteCacheFile | null | 'corrupt' | 'timeout' | 'error'> =>
    withPartitionLock(key, async () => {
      // Hydrate claims the partition inside the lock: a stale
      // generation's in-flight write can only queue BEFORE this claim
      // (and land, consistent) or AFTER it (and be skipped in persist).
      claimPartition(key, writerToken);
      let raw: string | null | typeof LOAD_TIMEOUT;
      try {
        raw = await withTimeout<string | null | typeof LOAD_TIMEOUT>(
          storage.getItem(key),
          LOAD_TIMEOUT_MS,
          LOAD_TIMEOUT,
        );
      } catch {
        return 'error'; // adapter threw — no cache state observable
      }
      if (raw === LOAD_TIMEOUT) return 'timeout';
      if (raw == null) return null;
      return parseCacheFile(raw, deps.owner.userId) ?? 'corrupt';
    });

  const guardWrites = (): RemoteRecipeStoreError | null => {
    if (!hydrated) {
      return new RemoteRecipeStoreError('not-hydrated', 'store used before hydrate()');
    }
    if (writesBlocked) {
      return new RemoteRecipeStoreError(
        'writes-blocked',
        'previous write outcome unknown — writes blocked until re-hydration or app restart',
      );
    }
    if (!writeAllowed) {
      return new RemoteRecipeStoreError('write-failed', 'hydration failed — refusing to write');
    }
    return null;
  };

  /** The pendingSync record block — subsequent writes to THAT record only. */
  const recordBlocked = (r: SyncedRecipe): RemoteRecipeStoreError | null =>
    r.pendingSync === true
      ? new RemoteRecipeStoreError(
          'writes-blocked',
          'previous write to this record is unconfirmed — blocked until a pull resolves it',
          [...cache],
          r,
        )
      : null;

  /** Apply a cache mutation + persist inside the queue. */
  const settleCache = async (mutate: () => void): Promise<void> => {
    mutate();
    await persist();
  };

  /** The write was definitively rejected — resolve the persisted intent. */
  const dropIntent = async (serverId?: string): Promise<void> => {
    if (serverId && pendingIntents.some((p) => p.serverId === serverId)) {
      await settleCache(() => clearPending(serverId));
    }
  };

  /**
   * ONE bounded reconcile read after an uncertain write (design §6.1) —
   * never a blind overwrite:
   *   create  → `changes?since` probe for our clientId (feed items carry it)
   *   patch   → `GET /recipes/:id` → rev/content comparison vs intent
   *   delete  → `GET /recipes/:id` → 410/404 = satisfied; alive at
   *             baseRev = not-landed; alive past baseRev = conflicted.
   */
  const reconcileCreate = async (intent: SaveIntent): Promise<SyncedRecipe | null> => {
    let s = sinceSeq ?? 0;
    for (let page = 0; page < MAX_FEED_PAGES; page += 1) {
      const res = await call((b) => api.changes(b, s, { limit: FEED_PAGE_LIMIT }));
      if (!isOwner()) throw staleOwnerError();
      // EVERY consumed page applies in full — unrelated upserts and
      // tombstones the probe walked past must survive: advancing
      // sinceSeq past unapplied events would skip them permanently
      // (P1: feed continuity). Collection and cursor persist together
      // so a crash mid-probe replays the whole window cleanly.
      res.items.forEach(applyItem);
      applyDeleted(res.deleted);
      const advanced = res.nextSince > s;
      s = Math.max(s, res.nextSince);
      const hit = res.items.find((d) => d.clientId === intent.clientId);
      if (hit || !advanced) {
        sinceSeq = s;
        await persist();
        return hit ? toSyncedRecipe(hit) : null;
      }
    }
    sinceSeq = s;
    await persist();
    return null;
  };

  const reconcileMutation = async (intent: SaveIntent): Promise<MutationOutcome> => {
    let doc: Recipe;
    try {
      doc = (await call((b) => api.get(b, intent.serverId!))).recipe;
    } catch (e) {
      if (e instanceof ApiError && (e.status === 410 || e.status === 404)) {
        await settleCache(() => applyDeleted([intent.serverId!]));
        // DELETE intent: gone = desired state satisfied. UPDATE intent:
        // the record is gone — the tombstone is the honest state.
        return { kind: 'gone' };
      }
      return { kind: 'unresolved' };
    }
    if (doc.rev === intent.baseRev) {
      // not-landed-observed — the write may still land; never settle failed.
      return { kind: 'unresolved' };
    }
    if (intent.kind === 'update') {
      const synced = toSyncedRecipe(doc);
      const same = intent.contentHash === (await recipeContentHash(mutableWireFields(doc)));
      await settleCache(() => applyItem(doc));
      if (same) return { kind: 'confirmed', recipe: synced };
      const marked = { ...synced, conflicted: true as const };
      const i = cache.findIndex((r) => r.id === marked.id);
      if (i >= 0) {
        cache[i] = marked;
        clearPending(marked.id); // intent resolved: rejected
        await persist();
      }
      return { kind: 'conflicted', recipe: marked };
    }
    // DELETE reconcile: alive past baseRev → another write committed;
    // the delete may be lost or land late — surface as conflict, never
    // auto-replay (design §10.2 delete strictness).
    await settleCache(() => applyItem(doc));
    clearPending(doc.id);
    return { kind: 'conflicted', recipe: { ...toSyncedRecipe(doc), conflicted: true } };
  };

  /**
   * Error settlement for a dispatched mutation — classified against the
   * ORIGINATING intent, with the owner binding re-verified before ANY
   * cache mutation. Returns the confirmed record when a reconcile proves
   * the operation landed; otherwise throws a typed store error carrying
   * the updated collection when it changed.
   */
  const settleError = async (err: unknown, intent: SaveIntent): Promise<SyncedRecipe> => {
    // A dead owner may never touch the cache — not even its own.
    if (!isOwner() || isStaleSession(err)) throw staleOwnerError();
    if (err instanceof ApiError) {
      const carried = err.status === 409 ? detailsRecipe(err) : null;
      if (carried) {
        // Server record applied verbatim — it is authoritative.
        const marked = { ...toSyncedRecipe(carried), conflicted: true as const };
        await settleCache(() => {
          applyItem(carried);
          const i = cache.findIndex((r) => r.id === marked.id);
          if (i >= 0) cache[i] = marked;
          clearPending(marked.id);
        });
        throw new RemoteRecipeStoreError(
          'conflict',
          'recipe changed on the server — local intent did not apply',
          [...cache],
          marked,
        );
      }
      if (err.status === 409) {
        // RECIPE_CLIENTID_CONFLICT (or a 409 without a record) — apply
        // whatever the server carried; still a conflict, never an overwrite.
        await dropIntent(intent.serverId);
        throw new RemoteRecipeStoreError(
          'conflict',
          'conflicting state on the server — local intent did not apply',
          [...cache],
        );
      }
      if (err.status === 410 || (err.status === 404 && intent.kind !== 'create')) {
        // Tombstoned/absent — consume the local record honestly.
        if (intent.serverId) await settleCache(() => applyDeleted([intent.serverId!]));
        throw new RemoteRecipeStoreError('gone', 'recipe was deleted on the server', [...cache]);
      }
      if (err.status === 422) {
        await dropIntent(intent.serverId);
        throw new RemoteRecipeStoreError('invalid', `server rejected the record: ${err.code}`);
      }
      if (!isUncertain(err)) {
        await dropIntent(intent.serverId);
        throw err;
      }
    } else if (!isUncertain(err)) {
      await dropIntent(intent.serverId);
      throw err;
    }

    // ── Uncertain outcome — ONE bounded reconcile (§6.1/§10.2) ──
    try {
      if (intent.kind === 'create') {
        const synced = await reconcileCreate(intent);
        if (synced) return synced;
      } else {
        const outcome = await reconcileMutation(intent);
        if (outcome.kind === 'confirmed') return outcome.recipe!;
        if (outcome.kind === 'conflicted') {
          throw new RemoteRecipeStoreError(
            'conflict',
            'server state moved past the dispatched intent',
            [...cache],
            outcome.recipe,
          );
        }
        if (outcome.kind === 'gone') {
          throw new RemoteRecipeStoreError('gone', 'recipe was deleted on the server', [...cache]);
        }
        // 'unresolved' → pendingSync below
      }
    } catch (e) {
      if (e instanceof RemoteRecipeStoreError) throw e;
      // The probe itself failed → unresolved.
    }
    if (!isOwner()) throw staleOwnerError();
    // Unprovable — mark the known record pendingSync and block it; an
    // unconfirmed create stays OUT of the collection (the server may
    // have committed it — a later sync resolves the clientId).
    if (intent.serverId) {
      const i = cache.findIndex((r) => r.id === intent.serverId);
      if (i >= 0) {
        await settleCache(() => {
          markPending(intent.serverId!, intent);
        });
        throw new RemoteRecipeStoreError(
          'write-uncertain',
          'write outcome unknown — record blocked until a pull resolves it',
          [...cache],
          cache.find((r) => r.id === intent.serverId),
        );
      }
    }
    writesBlocked = true;
    throw new RemoteRecipeStoreError(
      'write-uncertain',
      'create outcome unknown — the server may have committed it; the draft stays local until a sync resolves the clientId',
    );
  };

  return {
    async hydrate(): Promise<HydrationResult> {
      const pull = ++pullSeq;
      const live = () => pull === pullSeq && isOwner();
      const file = await loadCache();
      if (file === 'corrupt' || file === 'timeout' || file === 'error') {
        hydrated = true;
        writeAllowed = false;
        return { status: file, recipes: [] };
      }
      hydrated = true;
      if (file) {
        cache = file.recipes;
        sinceSeq = file.sinceSeq;
        pendingWatermark = file.pendingWatermark;
        // Fully validated at parse (§4) — legacy files carry no field.
        pendingIntents = file.pendingIntents ?? [];
        // Conservative recovery: a persisted intent means a write may
        // have dispatched before the process died — re-flag the record
        // so the block + UI survive until a pull or the user resolves
        // it. A pull observing newer state clears flag + intent.
        if (pendingIntents.length > 0) {
          const intentIds = new Set(pendingIntents.map((p) => p.serverId));
          cache = cache.map((r) =>
            intentIds.has(r.id) && r.pendingSync !== true ? { ...r, pendingSync: true } : r,
          );
        }
      }
      try {
        if (sinceSeq == null) await fullSync(live);
        else await deltaSync(live);
      } catch (e) {
        if (e instanceof RemoteRecipeStoreError && e.reason === 'stale-owner') {
          return { status: 'error', recipes: [] };
        }
        writeAllowed = false;
        return { status: 'error', recipes: [...cache] };
      }
      writeAllowed = true;
      writesBlocked = false;
      return { status: cache.length > 0 ? 'ready' : 'empty', recipes: [...cache] };
    },

    save(recipe) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      // Input shape: synced record → synced validator; local draft → local validator.
      const valid = isSyncedRecipe(recipe)
        ? validateSyncedRecipe(recipe) !== null
        : validateStoredRecipe(recipe) !== null;
      if (!valid) {
        return Promise.reject(
          new RemoteRecipeStoreError('invalid', 'recipe fails record validation'),
        );
      }
      // The intent is drafted synchronously at enqueue time — the queued
      // op re-derives serverId/baseRev from the cache AT DISPATCH.
      const run = queue.then(async () => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const existing = cache.find((r) => r.id === recipe.id);
        if (existing) {
          const blocked = recordBlocked(existing);
          if (blocked) throw blocked;
        }
        if (isSyncedRecipe(recipe) && !existing) {
          // A stale synced draft whose id left the confirmed cache
          // (tombstoned/foreign) — refuse BEFORE persisting an intent:
          // an intent for a record absent from the file would fail the
          // association check on next hydrate and corrupt the cache.
          throw new RemoteRecipeStoreError(
            'gone',
            'recipe is no longer in the confirmed collection',
            [...cache],
          );
        }
        const intent: SaveIntent = { kind: 'create' };
        if (isSyncedRecipe(recipe)) {
          // A synced record is ALWAYS an update to its server id —
          // never a duplicate create. The fence is the rev captured by
          // the EDITING SNAPSHOT (the input record): a cache refresh
          // mid-queue must not silently rebase the write onto a newer
          // rev — a moved record conflicts honestly instead (P1.4).
          intent.kind = 'update';
          intent.serverId = recipe.id;
          intent.baseRev = recipe.rev;
        } else if (existing) {
          intent.kind = 'update';
          intent.serverId = existing.id;
          intent.baseRev = existing.rev;
        } else {
          intent.clientId = /^(local|mr)-[A-Za-z0-9_-]{1,64}$/.test(recipe.id)
            ? recipe.id
            : `mr-${createId()}`;
        }
        const fields = mutableWireFields(recipe as OwnedRecipe);
        intent.contentHash = await recipeContentHash(fields);
        if (intent.kind === 'update') intent.fields = fields as Record<string, unknown>;
        // Durable intent BEFORE dispatch — a crash mid-flight leaves it
        // replayable; a persistence failure aborts before any traffic.
        if (intent.kind === 'update') await persistIntent(intent);
        try {
          if (intent.kind === 'update') {
            const { recipe: doc } = await call((b) =>
              api.update(b, intent.serverId!, { ...fields, baseRev: intent.baseRev! }),
            );
            assertOwner();
            const synced = toSyncedRecipe(doc);
            await settleCache(() => applyItem(doc));
            return synced;
          }
          const { recipe: doc } = await call((b) =>
            api.create(b, {
              ...fields,
              clientId: intent.clientId!,
              contentHash: intent.contentHash!,
            }),
          );
          assertOwner();
          const synced = toSyncedRecipe(doc);
          await settleCache(() => applyItem(doc));
          return synced;
        } catch (e) {
          return settleError(e, intent);
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    remove(id, baseRev) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      // The fence is captured AT CALL TIME — the rev the confirmer saw
      // (caller's snapshot, else the cache at enqueue) — never re-derived
      // at dispatch: a queued write landing first must conflict honestly,
      // not silently rebase the delete onto a newer rev (P1 stale delete).
      const snapshotRev = baseRev ?? cache.find((r) => r.id === id)?.rev;
      const run = queue.then(async () => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const existing = cache.find((r) => r.id === id);
        if (!existing) return; // confirmed no-op
        const blocked = recordBlocked(existing);
        if (blocked) throw blocked;
        const intent: SaveIntent = {
          kind: 'delete',
          serverId: id,
          baseRev: snapshotRev ?? existing.rev,
        };
        // Durable intent BEFORE dispatch — same crash guarantee.
        await persistIntent(intent);
        try {
          await call((b) => api.remove(b, id, intent.baseRev!));
          assertOwner();
          await settleCache(() => applyDeleted([id]));
        } catch (e) {
          // DELETE has its own reconcile strictness — handled inside
          // settleError via the mutation probe (410/404 = satisfied).
          const outcome = await settleDeleteError(e, intent);
          return outcome;
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    hasPendingWrite(id: string): boolean {
      return pendingIntents.some((p) => p.serverId === id);
    },

    retryPendingWrite(id: string) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      const persisted = pendingIntents.find((p) => p.serverId === id);
      if (!persisted) {
        return Promise.reject(
          new RemoteRecipeStoreError('no-pending', 'no persisted uncertain write for this record'),
        );
      }
      // The retry fences with the ORIGINAL baseRev — never rebased (F1):
      // a record that moved since conflicts honestly instead of
      // overwriting newer server state. The retry bypasses the
      // pendingSync record block on purpose — it IS the unblock path.
      const run = queue.then(async () => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        // Re-validate the EXACT intent at dispatch: a discard or a
        // superseding mark queued between enqueue and here removed or
        // replaced it — abort with no-pending, ZERO network traffic.
        const current = pendingIntents.find((p) => p.serverId === id);
        if (current !== persisted) {
          throw new RemoteRecipeStoreError(
            'no-pending',
            'the persisted intent was discarded or superseded',
          );
        }
        if (persisted.kind === 'delete') {
          const intent: SaveIntent = { kind: 'delete', serverId: id, baseRev: persisted.baseRev };
          try {
            await call((b) => api.remove(b, id, persisted.baseRev));
            assertOwner();
            await settleCache(() => applyDeleted([id]));
          } catch (e) {
            await settleDeleteError(e, intent);
          }
          return undefined;
        }
        const intent: SaveIntent = {
          kind: 'update',
          serverId: id,
          baseRev: persisted.baseRev,
          contentHash: persisted.contentHash,
          fields: persisted.fields,
        };
        try {
          const { recipe: doc } = await call((b) =>
            api.update(b, id, {
              ...persisted.fields,
              baseRev: persisted.baseRev,
            } as Parameters<typeof api.update>[2]),
          );
          assertOwner();
          const synced = toSyncedRecipe(doc);
          await settleCache(() => applyItem(doc));
          return synced;
        } catch (e) {
          return settleError(e, intent);
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    discardPendingWrite(id: string) {
      const run = queue.then(async () => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        // LOCAL unblock ONLY — the caller (UI) warns that discarding
        // does not cancel anything server-side: a late commit may still
        // land and surface on the next pull (F1 owner decision §5).
        clearPending(id);
        const i = cache.findIndex((r) => r.id === id);
        if (i >= 0 && cache[i]!.pendingSync === true) {
          cache[i] = { ...cache[i]!, pendingSync: undefined };
        }
        await persist();
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    // `local-` ids never live in an owner partition — the guest
    // compare-and-delete is meaningless (and impossible) here.
    migrationRelease() {
      return Promise.reject(
        new RemoteRecipeStoreError('invalid', 'migration release is a local-store operation'),
      );
    },

    // Release receipts are guest-partition evidence — none exist here.
    releaseReceipts() {
      return [];
    },
  };

  /** DELETE-specific settle — 410/404 on the probe means satisfied. */
  async function settleDeleteError(err: unknown, intent: SaveIntent): Promise<void> {
    if (!isOwner() || isStaleSession(err)) throw staleOwnerError();
    if (err instanceof ApiError) {
      if (err.status === 409) {
        const carried = detailsRecipe(err);
        if (carried) {
          const marked = { ...toSyncedRecipe(carried), conflicted: true as const };
          await settleCache(() => {
            applyItem(carried);
            const i = cache.findIndex((r) => r.id === marked.id);
            if (i >= 0) cache[i] = marked;
            clearPending(marked.id);
          });
          throw new RemoteRecipeStoreError(
            'conflict',
            'recipe changed on the server — delete did not apply',
            [...cache],
            marked,
          );
        }
        await dropIntent(intent.serverId);
        throw new RemoteRecipeStoreError(
          'conflict',
          'conflicting state on the server — delete did not apply',
          [...cache],
        );
      }
      if (err.status === 410 || err.status === 404) {
        await settleCache(() => applyDeleted([intent.serverId!]));
        return; // desired state satisfied — tombstone is truth
      }
      if (!isUncertain(err)) {
        await dropIntent(intent.serverId);
        throw err;
      }
    } else if (!isUncertain(err)) {
      await dropIntent(intent.serverId);
      throw err;
    }
    // Uncertain — ONE bounded GET probe.
    try {
      const doc = (await call((b) => api.get(b, intent.serverId!))).recipe;
      if (doc.rev === intent.baseRev) {
        // not-landed-observed — mark pendingSync; never settle failed.
        throw new Error('unresolved');
      }
      // Alive past baseRev → another write committed — conflicted,
      // never auto-replay (design §10.2 delete strictness).
      const marked = { ...toSyncedRecipe(doc), conflicted: true as const };
      await settleCache(() => {
        applyItem(doc);
        const i = cache.findIndex((r) => r.id === marked.id);
        if (i >= 0) cache[i] = marked;
        clearPending(marked.id);
      });
      throw new RemoteRecipeStoreError(
        'conflict',
        'server state moved past the dispatched delete',
        [...cache],
        marked,
      );
    } catch (e) {
      if (e instanceof RemoteRecipeStoreError) throw e;
      if (e instanceof ApiError && (e.status === 410 || e.status === 404)) {
        await settleCache(() => applyDeleted([intent.serverId!]));
        return; // gone = desired state satisfied
      }
      // Probe failed OR record still at baseRev → unresolved: mark pendingSync.
      if (!isOwner()) throw staleOwnerError();
      const i = cache.findIndex((r) => r.id === intent.serverId);
      if (i >= 0) {
        await settleCache(() => {
          markPending(intent.serverId!, intent);
        });
        throw new RemoteRecipeStoreError(
          'write-uncertain',
          'delete outcome unknown — record blocked until a pull resolves it',
          [...cache],
          cache.find((r) => r.id === intent.serverId),
        );
      }
      writesBlocked = true;
      throw new RemoteRecipeStoreError('write-uncertain', 'delete outcome unknown');
    }
  }
}
