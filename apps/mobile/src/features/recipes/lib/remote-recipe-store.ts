import AsyncStorage from '@react-native-async-storage/async-storage';
import { recipeSchema, type CreateRecipeRequest, type Recipe } from '@recipe-manager/shared';
import {
  ApiError,
  ApiNetworkError,
  ApiTimeoutError,
  getDefaultApiClient,
  type ApiClient,
} from '@/lib/api-client';
import { withTimeout } from '@/lib/withTimeout';
import {
  MAX_RECIPE_PHOTOS,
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
  type MutableContentLike,
  type RecipesApi,
} from './sync-client';
import { productionPhotoLegs, type PhotoLegs } from './recipe-photo-legs';
import { upsertManualPhotoProof, type ManualPhotoProof } from './recipe-photo-proofs';
import { allowedUploadOrigins } from './photo-upload-config';
import {
  createMigrationPhotoStaging,
  sha256Hex,
  type MigrationPhotoStaging,
} from '../../sync/migration-photo-staging';
import { Directory, File, Paths } from 'expo-file-system';
import { RECIPE_PHOTOS_DIR } from '../data/local-recipe';
import { GUEST_PARTITION_KEY } from './local-recipe-store';
import type {
  HydrationCause,
  HydrationResult,
  MigrationDispatchBinding,
  RecipeStore,
  SaveOptions,
} from './local-recipe-store';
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
      | 'persist-failed'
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
  /** Last observed settlement (§11) — absent in pre-4D.3 files. */
  settlement?: Settlement;
}

/**
 * Settlement vocabulary (design §11) — surfaced, never conflated:
 * `operation-confirmed` ONLY on direct execution evidence (echo or a
 * `replayed` answer); observed matching state is `desired-state-
 * satisfied`; an unchanged rev is `not-landed-observed` (a late commit
 * is still possible); a failed/ambiguous read is `operation-unresolved`.
 */
export type Settlement =
  | 'operation-confirmed'
  | 'desired-state-satisfied'
  | 'not-landed-observed'
  | 'operation-unresolved'
  | 'conflicted'
  /**
   * 4F.3 (§3.3.2): a probe-hit observed a record under this clientId,
   * but existence is never authorship — the create stays frozen until a
   * verbatim replay returns direct execution evidence. No manual path
   * exists. Only meaningful for creates carrying photoRefs.
   */
  | 'unresolved-attribution';

const SETTLEMENTS = new Set<string>([
  'operation-confirmed',
  'desired-state-satisfied',
  'not-landed-observed',
  'operation-unresolved',
  'conflicted',
  'unresolved-attribution',
]);
const CLIENT_ID = /^(local|mr)-[A-Za-z0-9_-]{1,64}$/;
const RUN_ID = /^mr-run-[A-Za-z0-9_-]{1,64}$/;
/** Exact SHA-256 lowercase-hex digest — anything else is malformed (E4D.40). */
const SHA256_HEX = /^[0-9a-f]{64}$/;

/**
 * Durable create intent (Phase 4D.3, design §10) — persisted BEFORE the
 * first dispatch; `fields` + `contentHash` + `clientId` are FROZEN: every
 * retry, replay and recovery sends exactly these bytes. Keyed on
 * `clientId` — an unconfirmed create legitimately has no cache record.
 *
 * `migration` binds the intent to `{runId, entrySeq}`: such an intent is
 * NEVER auto-replayed by hydrate — only the engine may replay it, through
 * the dispatch-position `authorize` gate (§10 P1-03).
 */
/**
 * Frozen photo reference carried INSIDE a create intent (4F.3, design
 * §3.3.1): travels only in the durable journal — NEVER in the wire
 * body. The bytes are frozen in staging at `pa-<photoId>` before the
 * intent is persisted, so the later photo-add intents born by the
 * transaction have byte provenance from the moment of the create.
 */
interface CreatePhotoRef {
  photoId: string;
  fileName: string;
  localContentHash: string;
  uploadContentHash: string;
}

interface PendingCreateIntent {
  kind: 'create';
  clientId: string;
  fields: Record<string, unknown>;
  contentHash: string;
  markedAt: number;
  migration?: { runId: string; entrySeq: number };
  /** `conflicted` → consumed: surfaced via `pendingCreates`, never replayed. */
  settlement?: Settlement;
  /** 4F.3 — frozen photos of the creation draft; absent for photoless creates. */
  photoRefs?: CreatePhotoRef[];
}

/** A surfaced photo intent — what `pendingPhotoOps()` exposes (4F.2). */
export interface PendingPhotoOp {
  kind: 'photo-add' | 'photo-del';
  recipeId: string;
  photoId: string;
  state: PhotoOpState;
  cancelled: boolean;
  /** Durable cancellation write failed — session veto only (P2.4). */
  cancelUndurable?: boolean;
  settlement?: Settlement;
  attempts: number;
  markedAt: number;
  fileName?: string;
  /** Durable revision of the intent — the UI captures it at gesture
   *  time and passes it back to retryPhotoOp (anti double-tap, §4). */
  revision?: number;
  /** Consumed sign slots (any source, excluding released) — evidence. */
  signsCommitted?: number;
  /** False when the absolute sign cap is reached: retry would be inert,
   *  so no honest surface may offer it (DEFECTO-2 §6). */
  retryOfferable?: boolean;
}

/** A surfaced create intent — what `pendingCreates()` exposes. */
export interface PendingCreate {
  clientId: string;
  markedAt: number;
  settlement?: Settlement;
  migration?: { runId: string; entrySeq: number };
  /** Migration-bound — held until the engine authorizes a replay. */
  held: boolean;
  /** `RECIPE_CLIENTID_CONFLICT` — never replayed; view server record / discard. */
  conflicted: boolean;
  /** Frozen bytes fail their content hash — held for review, never dispatched. */
  corrupt: boolean;
  /** 4F.3 — frozen photos carried by this create (0 for photoless creates). */
  photoCount: number;
  /**
   * 4F.3 (§3.3.2): a probe-hit observed a record under this clientId but
   * authorship is unproven — ONLY an explicit replay of the frozen create
   * resolves attribution (retry) or the user discards locally. No manual
   * association path exists.
   */
  unresolvedAttribution: boolean;
}

// ── Phase 4F.1 — durable photo intents (design 4F v4) ───────────────

/**
 * One sign attempt of a photo-add intent — the generation history is
 * NEVER forgotten (P2.2): a probe compares the remote subdoc against
 * EVERY generation here, so a late landing of an older generation is
 * recognized as our own, never mistaken for a foreign photo.
 */
export interface PhotoAttempt {
  generation: string;
  publicId: string;
  signedAt: number;
  outcome: 'in-flight' | 'uncertain' | 'retired' | 'confirmed';
}

export type PhotoOpState = 'active' | 'recovery-pending' | 'held';

/**
 * Durable photo-add intent — persisted BEFORE any traffic. `photoId`
 * is stable end-to-end (D2): minted by the caller at attach time and
 * reused verbatim by every retry/resume, so the server dedups
 * exactly-once by `{photoId, publicId}`. `state` is the durable birth
 * and recovery vocabulary: `active` (live flow), `recovery-pending`
 * (born of a post-restart recovery OR interrupted by a crash — zero
 * traffic until explicit user authorization, P2.4/P2.3-v4), `held`
 * (chain halted by a foreign-write conflict, P2.1).
 */
/**
 * DEFECTO-2 v4 — durable sign-budget accounting. Every unit of budget
 * is a permission to dispatch ONE sign; every unit is RESERVED durably
 * BEFORE the sign flies. `slots` is append-only evidence: a recovered
 * `reserved` slot always consumes (no durable proof of non-dispatch
 * can exist post-crash); `released` may only be written by the live
 * process that witnessed the pre-flight failure in its own session.
 */
export interface BudgetSlot {
  seq: number;
  reservedAt: number;
  source: 'automatic' | 'migrated-excess' | { extensionId: string };
  outcome: 'reserved' | 'released' | 'sign-lost' | 'bound';
  generation?: string;
}

/** Explicit user authorization — durable unique identity, bound to the
 *  revision the gesture was captured against (double-tap/replay safe). */
export interface BudgetExtension {
  extensionId: string;
  mintedAt: number;
  boundRevision: number;
}

export interface PhotoSignBudget {
  /** Single-application guard of the §9 migration. */
  budgetVersion: number;
  automaticGranted: number;
  extensions: BudgetExtension[];
  slots: BudgetSlot[];
}

export interface PendingPhotoAddIntent {
  kind: 'photo-add';
  recipeId: string;
  photoId: string;
  fileName: string;
  mimeType: string;
  localContentHash: string;
  uploadContentHash: string;
  /** Frozen payload blob key in the staging seam. */
  stagingKey: string;
  baseRev: number;
  markedAt: number;
  attempts: PhotoAttempt[];
  state: PhotoOpState;
  /** Monotonic durable revision — bumped in the same commit as every
   *  reactivation; explicit authorizations are validated against it. */
  revision?: number;
  /** Sign budget accounting — absent ONLY in pre-v4 legacy files, which
   *  are migrated at hydrate (§9); always present on live intents. */
  budget?: PhotoSignBudget;
  /** Durable explicit cancellation — a permanent traffic veto (P2.4). */
  cancelledAt?: number;
  settlement?: Settlement;
}

export interface PendingPhotoDelIntent {
  kind: 'photo-del';
  recipeId: string;
  photoId: string;
  /** The remote binding being deleted — reconcile discriminates generations. */
  publicId: string;
  generation: string;
  baseRev: number;
  markedAt: number;
  state: PhotoOpState;
  cancelledAt?: number;
  settlement?: Settlement;
  /** Exactly-one verbatim replay allowance after a proven not-landed probe (E4F.16). */
  attemptsReplayed?: boolean;
}

type PendingPhotoIntent = PendingPhotoAddIntent | PendingPhotoDelIntent;

type PersistedIntent = PendingWriteIntent | PendingCreateIntent | PendingPhotoIntent;

interface RemoteCacheFile {
  version: number;
  ownerId: string;
  /** Feed cursor — null until the initial protocol completes. */
  sinceSeq: number | null;
  /** Crash anchor: watermark captured before the (interrupted) scan. */
  pendingWatermark: number | null;
  recipes: SyncedRecipe[];
  /** Persisted unconfirmed intents (update/delete/create) — absent in old files. */
  pendingIntents?: PersistedIntent[];
}

/** Remote-store surface beyond `RecipeStore` (Phase 4D.3). */
export interface RemoteRecipeStore extends RecipeStore {
  /**
   * Warm revalidation (Phase 5.1b pull-to-refresh): re-runs the sync
   * pull coordinated through the write queue — behind in-flight writes
   * and photo ops — preserving the live intent ledger, photo-op object
   * identities and the partition claim verbatim. Never applies restart
   * semantics (no ledger rebuild, no recovery-pending flips, no
   * writeAllowed degradation on pull failure). A dead owner produces
   * zero claims, zero storage reads and zero network traffic.
   */
  refresh(): Promise<HydrationResult>;
  /** Persisted create intents — held (bound), uncertain or conflicted. */
  pendingCreates(): PendingCreate[];
  /**
   * Verifiable hydration state of the create-intent ledger (4D.7r3):
   * `'loading'` — no hydrate ever completed (the in-memory list is
   * EMPTY BY ABSENCE OF KNOWLEDGE, never proof of zero intents);
   * `'unknown'` — a hydrate completed but the cache read was
   * corrupt/timeout/error, so persisted intents cannot be verified;
   * `'ready'` — the ledger was loaded and validated from durable state
   * (possibly empty — that IS proof). Fail-closed consumers (the
   * migration batch veto) must treat anything other than `'ready'` as
   * "cannot prove zero blocking intents".
   */
  intentsState(): 'loading' | 'unknown' | 'ready';
  /**
   * Engine-driven replay of a migration-bound create (§10): the binding
   * must match the persisted `{runId, entrySeq}` EXACTLY and `authorize`
   * is re-evaluated immediately before every transport handoff. Any
   * mismatch or veto → `no-pending`, ZERO requests, intent held.
   */
  replayMigrationCreate(clientId: string, binding: MigrationDispatchBinding): Promise<SyncedRecipe>;
  /** LOCAL drop of a create intent — cancels nothing server-side. */
  discardPendingCreate(clientId: string): Promise<void>;
  /**
   * 4F.3 — explicit attribution retry of a frozen create (§3.3.2): the
   * ONLY resolution path for `unresolved-attribution`. Re-dispatches the
   * frozen intent verbatim; recovery provenance (derived photo-adds born
   * recovery-pending). Idempotent by server dedup.
   */
  retryPendingCreate(clientId: string): Promise<SyncedRecipe>;
  /** Last observed settlement for a server id (update/delete) or clientId (create). */
  settlementOf(key: string): Settlement | undefined;

  // ── Phase 4F.1 — manual photo ops on synced recipes (design 4F v4) ──
  /**
   * Immediate photo attach on a SYNCED recipe (D1): copies nothing and
   * deletes nothing itself — the local copy already exists (editor
   * pipeline); this store freezes a staging payload, persists the
   * durable intent BEFORE any traffic and dispatches
   * sign→revalidate→register inside the serialized queue. Resolves
   * with the echoed recipe on direct confirmation.
   *
   * `birthState` is the 4F.3 contract: `'recovery-pending'` births the
   * intent with zero traffic until explicit authorization — used when
   * the attaching evidence comes from a post-restart recovery replay.
   */
  addSyncedPhoto(input: {
    recipeId: string;
    photoId: string;
    fileName: string;
    birthState?: 'active' | 'recovery-pending';
  }): Promise<SyncedRecipe>;
  /**
   * Remote photo delete — never touches the local copy (D3). The fence
   * is captured at call time; a foreign write conflicts honestly.
   */
  removeSyncedPhoto(input: { recipeId: string; photoId: string }): Promise<void>;
  /**
   * Explicit cancellation (P2.4): the in-memory veto is synchronous —
   * activated BEFORE any await, so no further leg dispatches — then
   * `cancelledAt` is persisted. `durable: false` means the durable
   * write failed: the veto still holds for this session, but after a
   * crash the op is indistinguishable from an interrupted active one
   * (recovered as recovery-pending — never auto-resumed).
   */
  cancelPhotoOp(recipeId: string, photoId: string): Promise<{ durable: boolean }>;
  /**
   * Explicit authorization for recovery-pending ops (P2.4/§3.5): the
   * ONLY way a photo op dispatches after a restart. Requires owner
   * binding + writes allowed + staging present per op; ops failing a
   * requirement stay recovery-pending (or settle unresolved honestly).
   * When `recipeId` is given the authorization is scoped to that
   * recipe's ops ONLY — an editor consenting to what it sees must
   * never silently re-arm another recipe's pending deletions.
   */
  resumePhotoOps(recipeId?: string): Promise<void>;
  /**
   * Explicit retry of an uncertain/failed/cancelled op: same stable
   * photoId, attempts history PRESERVED (late landings of pre-cancel
   * generations are still reconciled as our own). Clears the durable
   * cancellation for a photo-add the user deliberately re-drives.
   */
  retryPhotoOp(recipeId: string, photoId: string, expectedRevision?: number): Promise<void>;
  /**
   * LOCAL consume of an op — cancels nothing server-side; a late
   * landing is probed once so the honest remote state surfaces in the
   * result (`remotePhotoPresent` — the UI can offer deleting it).
   */
  discardPhotoOp(recipeId: string, photoId: string): Promise<{ remotePhotoPresent: boolean }>;
  /**
   * Explicit resolution of held chain ops after a foreign-write
   * conflict (P2.1): re-fences every held photo-add of the recipe at
   * the CURRENT cache rev — authorized by the user, never automatic.
   */
  resumeHeldPhotoOps(recipeId: string): Promise<void>;
  /** LOCAL consume of every held op of the recipe — zero traffic. */
  discardHeldPhotoOps(recipeId: string): Promise<void>;
  /** Surfaced durable state of every photo intent (4F.2 consumes this). */
  pendingPhotoOps(): PendingPhotoOp[];
  /**
   * Read-only snapshot of the confirmed cache (4F.2 observation) — a
   * shallow array copy; records themselves are never mutated in place
   * by the echo-applier, so reference identity already detects change.
   * Purely additive read: no write path, no lock, no traffic.
   */
  snapshotRecipes(): SyncedRecipe[];
}

/**
 * The dispatch-position veto (§10 P2-01). Deliberately NOT an
 * `ApiError`: thrown inside `run`, it exits `authedRequest` without
 * triggering the 401 refresh path, and settles as HELD — never as a
 * dispatch.
 */
class MigrationNotAuthorizedError extends Error {
  constructor() {
    super('migration dispatch not authorized');
    this.name = 'MigrationNotAuthorizedError';
  }
}

/** Only an exact synchronous `true` authorizes — thenables are swallowed. */
function isMigrationAuthorized(authorize: ((op: 'create') => boolean) | undefined): boolean {
  if (typeof authorize !== 'function') return false;
  let verdict: unknown;
  try {
    verdict = authorize('create');
  } catch {
    return false;
  }
  if (verdict != null && typeof (verdict as { then?: unknown }).then === 'function') {
    (verdict as Promise<unknown>).then(undefined, () => undefined);
    return false;
  }
  return verdict === true;
}

function isValidBindingShape(m: unknown): m is { runId: string; entrySeq: number } {
  return (
    isPlainObject(m) &&
    typeof m.runId === 'string' &&
    RUN_ID.test(m.runId) &&
    Number.isInteger(m.entrySeq) &&
    (m.entrySeq as number) >= 0
  );
}

function isValidCreatePhotoRef(r: unknown): boolean {
  if (!isPlainObject(r)) return false;
  const rec = r as Record<string, unknown>;
  return (
    typeof rec.photoId === 'string' &&
    SAFE_ID.test(rec.photoId) &&
    typeof rec.fileName === 'string' &&
    rec.fileName.length > 0 &&
    typeof rec.localContentHash === 'string' &&
    SHA256_HEX.test(rec.localContentHash) &&
    typeof rec.uploadContentHash === 'string' &&
    SHA256_HEX.test(rec.uploadContentHash)
  );
}

function isValidCreateIntent(p: Record<string, unknown>): boolean {
  if (!(
    p.kind === 'create' &&
    p.serverId == null &&
    typeof p.clientId === 'string' &&
    CLIENT_ID.test(p.clientId) &&
    isPlainObject(p.fields) &&
    typeof p.contentHash === 'string' &&
    SHA256_HEX.test(p.contentHash) &&
    typeof p.markedAt === 'number' &&
    Number.isFinite(p.markedAt) &&
    (p.migration == null || isValidBindingShape(p.migration)) &&
    (p.settlement == null || SETTLEMENTS.has(p.settlement as string))
  )) {
    return false;
  }
  // 4F.3 — photoRefs coherence (fail-closed): when present they must be
  // a bounded list of well-formed frozen references with unique
  // photoIds — a crafted or torn journal can never launder traffic.
  if (p.photoRefs == null) return true;
  if (!Array.isArray(p.photoRefs) || p.photoRefs.length > MAX_RECIPE_PHOTOS) return false;
  if (!p.photoRefs.every(isValidCreatePhotoRef)) return false;
  const ids = p.photoRefs.map((r) => (r as { photoId: string }).photoId);
  return new Set(ids).size === ids.length;
}

const PHOTO_OP_STATES = new Set<string>(['active', 'recovery-pending', 'held']);
const PHOTO_ATTEMPT_OUTCOMES = new Set<string>(['in-flight', 'uncertain', 'retired', 'confirmed']);
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function isValidPhotoAttempt(a: unknown): boolean {
  return (
    isPlainObject(a) &&
    typeof a.generation === 'string' &&
    a.generation.length > 0 &&
    typeof a.publicId === 'string' &&
    a.publicId.length > 0 &&
    typeof a.signedAt === 'number' &&
    Number.isFinite(a.signedAt) &&
    typeof a.outcome === 'string' &&
    PHOTO_ATTEMPT_OUTCOMES.has(a.outcome)
  );
}

function isValidPhotoIntentCommon(p: Record<string, unknown>): boolean {
  return (
    typeof p.recipeId === 'string' &&
    p.recipeId.length > 0 &&
    typeof p.photoId === 'string' &&
    SAFE_ID.test(p.photoId) &&
    Number.isInteger(p.baseRev) &&
    (p.baseRev as number) >= 1 &&
    typeof p.markedAt === 'number' &&
    Number.isFinite(p.markedAt) &&
    typeof p.state === 'string' &&
    PHOTO_OP_STATES.has(p.state) &&
    (p.cancelledAt == null ||
      (typeof p.cancelledAt === 'number' && Number.isFinite(p.cancelledAt))) &&
    (p.settlement == null || SETTLEMENTS.has(p.settlement as string))
  );
}

/** Full validation — a malformed photo intent corrupts the whole file (fail closed). */
function isValidBudgetSlot(s: unknown): boolean {
  if (!isPlainObject(s)) return false;
  const src = s.source;
  const srcOk =
    src === 'automatic' ||
    src === 'migrated-excess' ||
    (isPlainObject(src) &&
      typeof (src as Record<string, unknown>).extensionId === 'string' &&
      ((src as Record<string, unknown>).extensionId as string).length > 0);
  return (
    Number.isInteger(s.seq) &&
    (s.seq as number) >= 1 &&
    typeof s.reservedAt === 'number' &&
    Number.isFinite(s.reservedAt) &&
    srcOk &&
    typeof s.outcome === 'string' &&
    ['reserved', 'released', 'sign-lost', 'bound'].includes(s.outcome) &&
    (s.generation == null || typeof s.generation === 'string')
  );
}

function isValidBudget(b: unknown): boolean {
  return (
    isPlainObject(b) &&
    b.budgetVersion === 1 &&
    typeof b.automaticGranted === 'number' &&
    Array.isArray(b.extensions) &&
    (b.extensions as unknown[]).every(
      (e) =>
        isPlainObject(e) &&
        typeof e.extensionId === 'string' &&
        e.extensionId.length > 0 &&
        typeof e.mintedAt === 'number' &&
        Number.isFinite(e.mintedAt) &&
        Number.isInteger(e.boundRevision) &&
        (e.boundRevision as number) >= 0,
    ) &&
    Array.isArray(b.slots) &&
    (b.slots as unknown[]).every(isValidBudgetSlot)
  );
}

/**
 * Accounting coherence invariants of the v4 design (audit hardening) —
 * shape alone is not enough: a crafted intent with 8 attempts but empty
 * slots would otherwise launder fresh budget. Fail-closed rules:
 *
 *  1. `seq` is exactly 1..N in order.
 *  2. A slot carries a generation IFF it is `bound` — legitimate
 *     `sign-lost`/`reserved`/`released` slots never have one.
 *  3. attempts ↔ bound slots are in 1:1 correspondence by generation
 *     (the binding is written in the same atomic commit as the attempt,
 *     so no coherent durable state can violate this).
 *  4. automatic-source slots never exceed automaticGranted; slots
 *     referencing an extension never exceed the extension's units and
 *     must reference a minted extension.
 *  5. extensionIds are unique; boundRevisions are unique and strictly
 *     below the current revision (minting is transactional with the
 *     reactivation bump).
 *  6. a present budget REQUIRES a present valid revision — post-v4
 *     intents always carry both in the same commit.
 *
 * Any inconsistency corrupts the file (fail closed): traffic blocked,
 * history and files fully conserved — nothing is ever dropped or
 * "repaired" by rewriting evidence.
 */
function isValidBudgetCoherent(
  b: Record<string, unknown>,
  attempts: unknown[],
  revision: unknown,
): boolean {
  if (!Number.isInteger(revision) || (revision as number) < 0) return false;
  const rev = revision as number;
  const slots = b.slots as Record<string, unknown>[];
  const extensions = b.extensions as Record<string, unknown>[];
  // 1 — seq 1..N in order
  for (let i = 0; i < slots.length; i += 1) {
    if (slots[i]!.seq !== i + 1) return false;
  }
  // 2 — generation ⟺ bound
  for (const slot of slots) {
    const hasGen = typeof slot.generation === 'string' && slot.generation.length > 0;
    if (hasGen !== (slot.outcome === 'bound')) return false;
  }
  // 3 — attempts ↔ bound slots 1:1 by generation (multiset equality)
  const attemptGens = (attempts as { generation: string }[]).map((a) => a.generation).sort();
  const boundGens = slots
    .filter((x) => x.outcome === 'bound')
    .map((x) => x.generation as string)
    .sort();
  if (attemptGens.length !== boundGens.length) return false;
  for (let i = 0; i < attemptGens.length; i += 1) {
    if (attemptGens[i] !== boundGens[i]) return false;
  }
  // 4 — per-source ceilings. CONSUMPTION rule aligned with the runtime
  // (slotConsumes): `released` slots stay in the append-only history as
  // evidence but NEVER consume budget — a live witness proved no byte
  // flew. `reserved`, `sign-lost` and `bound` do consume. References
  // and structural rules above still apply to every slot, released or not.
  const consumes = (x: Record<string, unknown>): boolean => x.outcome !== 'released';
  const automaticGranted = b.automaticGranted as number;
  if (automaticGranted !== 2) return false; // the design grants exactly 2 — anything else is crafted
  if (slots.filter((x) => x.source === 'automatic' && consumes(x)).length > automaticGranted) {
    return false;
  }
  const extIds = new Set(extensions.map((e) => e.extensionId as string));
  for (const slot of slots) {
    if (typeof slot.source === 'object' && slot.source != null) {
      const id = (slot.source as { extensionId: string }).extensionId;
      if (!extIds.has(id)) return false;
      const used = slots.filter(
        (x) =>
          typeof x.source === 'object' &&
          x.source != null &&
          (x.source as { extensionId: string }).extensionId === id &&
          consumes(x),
      ).length;
      if (used > 2) return false;
    }
  }
  // 5 — unique ids and boundRevisions strictly below the current revision
  if (extIds.size !== extensions.length) return false;
  const boundRevs = extensions.map((e) => e.boundRevision as number);
  if (new Set(boundRevs).size !== boundRevs.length) return false;
  for (const br of boundRevs) {
    if (br >= rev) return false;
  }
  return true;
}

function isValidPhotoIntent(p: Record<string, unknown>): boolean {
  if (!isValidPhotoIntentCommon(p)) return false;
  if (p.kind === 'photo-add') {
    return (
      typeof p.fileName === 'string' &&
      p.fileName.length > 0 &&
      typeof p.mimeType === 'string' &&
      p.mimeType.length > 0 &&
      typeof p.localContentHash === 'string' &&
      SHA256_HEX.test(p.localContentHash) &&
      typeof p.uploadContentHash === 'string' &&
      SHA256_HEX.test(p.uploadContentHash) &&
      typeof p.stagingKey === 'string' &&
      SAFE_ID.test(p.stagingKey) &&
      Array.isArray(p.attempts) &&
      (p.attempts as unknown[]).every(isValidPhotoAttempt) &&
      // DEFECTO-2 v4: absent budget/revision is the legacy pre-v4 shape
      // (migrated at hydrate, §9); when present they must be well-formed
      // AND accounting-coherent — corruption fails closed (traffic
      // blocked, history and files conserved).
      (p.revision == null || (Number.isInteger(p.revision) && (p.revision as number) >= 0)) &&
      // Budget and revision are born in the SAME atomic commit — a
      // revision with no budget is never a genuine legacy intent and
      // must not migrate silently into fresh accounting (fail closed).
      (p.budget != null || p.revision == null) &&
      (p.budget == null ||
        (isValidBudget(p.budget) &&
          isValidBudgetCoherent(
            p.budget as Record<string, unknown>,
            p.attempts as unknown[],
            p.revision,
          )))
    );
  }
  if (p.kind === 'photo-del') {
    return (
      typeof p.publicId === 'string' &&
      p.publicId.length > 0 &&
      typeof p.generation === 'string' &&
      p.generation.length > 0
    );
  }
  return false;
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
  // ── Phase 4F.1 photo-op seams — production defaults, injected in tests ──
  /** Neutral transfer legs (sign/upload/register/probe/delete). */
  photoLegs?: PhotoLegs;
  /** Byte-provenance staging — the frozen per-attempt payload blobs. */
  photoStaging?: MigrationPhotoStaging;
  /** Exact origins the provider upload URL may target. */
  uploadOrigins?: readonly string[];
  /** Local-copy existence re-stat — coordination commit check (§3.8.2). */
  photoFileExists?: (fileName: string) => Promise<boolean>;
}

/**
 * Production local-copy existence check (P1-#49): the authoritative
 * re-stat of the reference coordination — runs INSIDE the guest
 * partition lock immediately before a publish write commits. ANY read
 * error is fail-closed (`false` — unknown existence never publishes a
 * reference). Injectable in tests via `deps.photoFileExists`.
 */
async function defaultPhotoFileExists(fileName: string): Promise<boolean> {
  try {
    return new File(new Directory(Paths.document, RECIPE_PHOTOS_DIR), fileName).exists;
  } catch {
    return false;
  }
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
              // 4D.3 create intents key on clientId and need NO record
              // association (an unconfirmed create has no cache record);
              // a malformed one (non-record fields, bad clientId, missing
              // hash, bad binding) corrupts the file (E4D.40).
              (p.kind === 'create'
                ? isValidCreateIntent(p)
                : p.kind === 'photo-add' || p.kind === 'photo-del'
                  ? // Photo intents are self-contained (they carry every
                    // byte needed for replay) — no cache association is
                    // required: the recipe may leave the cache
                    // legitimately (server-side deletion) while the
                    // intent is still resolving.
                    isValidPhotoIntent(p)
                  : (p.kind === 'update' || p.kind === 'delete') &&
                    typeof p.serverId === 'string' &&
                    p.serverId.length > 0 &&
                    Number.isInteger(p.baseRev) &&
                    (p.baseRev as number) >= 0 &&
                    (p.contentHash == null || typeof p.contentHash === 'string') &&
                    (p.markedAt == null || typeof p.markedAt === 'number') &&
                    (p.settlement == null || SETTLEMENTS.has(p.settlement as string)) &&
                    (p.kind !== 'update' || isPlainObject(p.fields)) &&
                    parsed.recipes.some((r) => (r as SyncedRecipe).id === p.serverId)),
          ) ||
          // One create intent per clientId — a duplicate key is ambiguous.
          new Set(
            parsed.pendingIntents
              .filter((p) => p.kind === 'create')
              .map((p) => (p as PendingCreateIntent).clientId),
          ).size !== parsed.pendingIntents.filter((p) => p.kind === 'create').length))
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

/**
 * Phase 5.2 (design §3.6) — a NEWER hydration of the same store
 * instance displaced this one (`pull !== pullSeq` with the owner
 * binding intact). NOT a user-facing failure: the newer hydration owns
 * the outcome. Module-private — it never escapes the store: the
 * terminal classification converts it into `{status:'superseded'}`.
 */
class SupersededHydrationError extends Error {
  constructor() {
    super('hydration superseded by a newer pull');
    this.name = 'SupersededHydrationError';
  }
}

/**
 * Phase 5.2 (design §3.6) — cause-preserving wrapper for a storage
 * exception escaping `persist()` inside the pull: the server WAS
 * reachable, but the pulled state could not be durably recorded on
 * this device. Typed store errors (stale-owner, superseded, dangling
 * photo references) are NEVER wrapped — they keep their own cause.
 */
class LocalPersistError extends Error {
  constructor() {
    super('pulled state could not be persisted locally');
    this.name = 'LocalPersistError';
  }
}

function isUncertain(err: unknown): boolean {
  if (err instanceof ApiNetworkError || err instanceof ApiTimeoutError) return true;
  const name = (err as Error).name;
  if (name === 'AbortError') return true;
  if (err instanceof ApiError && err.status >= 500) return true;
  // A 2xx whose body fails validation is NEVER a rejection: the server
  // answered success, so the write may well be committed — the outcome
  // is unknown and only the probe/replay path may resolve it. Treating
  // it as definitive would drop the frozen intent of a remote commit.
  if (
    err instanceof ApiError &&
    err.code === 'INVALID_RESPONSE' &&
    err.status >= 200 &&
    err.status < 300
  )
    return true;
  // A transient session outcome means the request may still land.
  if (name === 'AuthSessionError') return (err as { outcome?: string }).outcome === 'transient';
  return false;
}

/**
 * Genuine remote-unreachability session-verification failure (PR#58
 * DEFECT-1): a cold boot never persists the access token, so EVERY
 * offline start must refresh before the first pull — and that refresh
 * failing for network/timeout means the server could not be reached,
 * exactly the `sync-remote-failed` reality. The transient outcome also
 * covers 429/5xx server errors, malformed answers, local vault failures
 * and unknown exceptions — NONE of those may wear a connectivity cause,
 * so only an explicitly carried network/timeout detail qualifies; an
 * absent detail classifies unknown, never inferred.
 */
function isRemoteUnreachableSessionFailure(err: unknown): boolean {
  if ((err as Error)?.name !== 'AuthSessionError') return false;
  const e = err as { outcome?: string; failure?: { status?: unknown; untyped?: boolean } };
  if (e.outcome !== 'transient') return false;
  if (e.failure?.untyped === true) return false; // never evidence — local/unexpected
  return e.failure?.status === 'network' || e.failure?.status === 'timeout';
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
  /** Observed matching state — `desired-state-satisfied`, never confirmed. */
  | { kind: 'confirmed'; recipe: SyncedRecipe | null }
  | { kind: 'conflicted'; recipe: SyncedRecipe }
  | { kind: 'gone' }
  | { kind: 'unresolved'; settlement: 'not-landed-observed' | 'operation-unresolved' };

export function createRemoteRecipeStore(deps: RemoteRecipeStoreDeps): RemoteRecipeStore {
  const storage = deps.storage ?? AsyncStorage;
  const api = deps.api ?? createRecipesApi(deps.client);
  const key = remoteCacheKey(deps.owner.userId);
  const { isOwner } = deps;

  let hydrated = false;
  let intentsVerifiable: 'loading' | 'unknown' | 'ready' = 'loading';
  let writeAllowed = false;
  // True while the committed cache may diverge from persisted state —
  // cleared only by a reliable hydrate (mirrors the local store).
  let writesBlocked = false;
  let cache: SyncedRecipe[] = [];
  let sinceSeq: number | null = null;
  let pendingWatermark: number | null = null;
  /** Persisted uncertain update/delete intents — replayable recovery. */
  let pendingIntents: PendingWriteIntent[] = [];
  /** Persisted create intents (4D.3) — frozen, keyed on clientId. */
  let createIntents: PendingCreateIntent[] = [];
  /** Persisted photo intents (4F.1) — durable before any traffic. */
  let photoIntents: PendingPhotoIntent[] = [];
  /**
   * In-memory cancel vetoes (P2.4) — keyed `recipeId/photoId`. Set
   * SYNCHRONOUSLY at cancel-request time, before any await: the
   * dispatch checks the veto at every leg boundary, so no further
   * traffic can dispatch for a vetoed op even while the durable
   * `cancelledAt` write is still in flight.
   */
  const cancelVetoes = new Set<string>();
  /** In-flight abort controllers per photo op — cancellation aborts the transport too. */
  const photoAbortControllers = new Map<string, AbortController>();
  /**
   * Ops whose durable `cancelledAt` write failed — the veto holds in
   * memory for the session, but the crash-indistinguishability is
   * surfaced honestly (`cancelUndurable`).
   */
  const undurableCancels = new Set<string>();
  /**
   * Rev of the last confirmed OWN queue write per recipe (P2.1) — the
   * re-fence oracle: a photo op may re-fence internally ONLY when the
   * cache rev is exactly the rev produced by the immediately-preceding
   * confirmed own op (the chain is fully accounted); any other
   * movement means a foreign write intervened → honest conflict.
   * In-memory by design: after a restart there is no chain — resumed
   * ops re-fence by explicit user authorization instead.
   */
  const ownChainRevs = new Map<string, number>();
  /**
   * clientIds whose frozen bytes fail their contentHash — corrupt
   * (altered/corrupted persistence). HELD for review: never dispatched,
   * never dropped, never confirmed. Recomputed at every hydrate scan;
   * dispatch re-verifies independently of this cache.
   */
  let corruptCreateIds = new Set<string>();
  /**
   * Settlements of RESOLVED operations this session (§11) — keyed by
   * server id (update/delete) or clientId (create). Pending intents
   * carry theirs durably on the intent itself.
   */
  const settlements = new Map<string, Settlement>();
  let pullSeq = 0;
  let queue: Promise<void> = Promise.resolve();
  /** This generation's claim on the partition — set at hydrate. */
  const writerToken = createPartitionClaim('remote-store-writer');

  const assertOwner = () => {
    if (!isOwner()) throw staleOwnerError();
  };

  /**
   * Typed pull-death error (5.2 §3.6) — owner evaluated FIRST: if the
   * session rotated, the whole generation is dead regardless of
   * pullSeq (`stale-owner`); `pull !== pullSeq` with the owner intact
   * means a NEWER hydration of this same store instance displaced this
   * one (`superseded`) — a typed non-error outcome, never a notice.
   * Only invoked at sites already guarded by `!live()`, so an alive
   * owner implies displacement by construction.
   */
  const deadPullError = (): Error =>
    isOwner() ? new SupersededHydrationError() : staleOwnerError();

  /**
   * Cause-preserving persist inside the pull (5.2 §3.6): a storage
   * exception escaping `persist()` here means the server WAS reachable
   * but the pulled state could not be durably recorded — wrapped as
   * `LocalPersistError` so the terminal classification types it
   * `local-persist-error`, distinct from any sync failure. Typed store
   * errors keep their own cause. The pull generation is threaded into
   * the write itself (in-lock re-evaluation before setItem).
   */
  const persistPull = async (live: () => boolean): Promise<void> => {
    try {
      await persist(live);
    } catch (e) {
      if (e instanceof RemoteRecipeStoreError || e instanceof SupersededHydrationError) throw e;
      throw new LocalPersistError();
    }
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
   *
   * `live` (Phase 5.2, design §3.6) — the pull generation's predicate,
   * re-evaluated INSIDE the partition lock in the same critical section
   * as the write: a pre-check outside the lock can be overtaken while
   * this persist queues behind another writer, and the stale bytes of
   * a displaced hydration would land on top of the living one's state.
   * A false evaluation aborts the write — zero bytes committed; the
   * pull's own generation checks classify the abandonment.
   */
  const persist = async (live?: () => boolean): Promise<boolean> =>
    withPartitionLock(key, async () =>
      // Reference coordination (design 4F §3.8.2): photo intents are
      // file references, and this write publishes them. The guest
      // partition lock is the shared coordination point "Manage local
      // photos" serializes its delete hold on — acquiring it INSIDE
      // the owner lock follows the global order `owner → guest →
      // journal` (never inverted anywhere: the guest store never
      // touches owner partitions), so the delete hold is mutually
      // exclusive with ANY reference commit. The lock is
      // non-reentrant; this is the single acquisition path and the
      // owner store never otherwise holds the guest lock, so no
      // double acquisition can happen by construction.
      withPartitionLock(GUEST_PARTITION_KEY, async () => {
        if (!holdsPartitionClaim(key, writerToken)) return false;
        // Reference revalidation (P1-#49): newly published photo-add
        // references are re-checked INSIDE this lock — a file deleted
        // while the writer waited can never be committed as a dangling
        // reference. A seam error is fail-closed (unknown existence
        // never publishes). The check throws BEFORE setItem: zero
        // partial write, zero traffic.
        const validatedRefs: string[] = [];
        for (const refName of pendingNewPhotoRefs) {
          const existsNow = await photoFileExists(refName).catch(() => false);
          if (!existsNow) {
            throw new RemoteRecipeStoreError(
              'gone',
              `the local copy '${refName}' no longer exists — refusing to publish a dangling reference`,
              [...cache],
            );
          }
          validatedRefs.push(refName);
        }
        // Claim AND owner revalidated after the last await, immediately
        // before setItem (P2-#49): the partition claim survives a logout
        // — only isOwner() proves this write still belongs to the live
        // session. A stale owner aborts the write entirely: nothing is
        // committed for a session that no longer exists.
        if (!holdsPartitionClaim(key, writerToken)) return false;
        if (!isOwner()) throw staleOwnerError();
        // Pull-generation revalidation (5.2 §3.6) — the LAST evaluation
        // before the bytes commit, inside the same critical section.
        if (live != null && !live()) return false;
        await storage.setItem(
          key,
          JSON.stringify({
            version: REMOTE_CACHE_VERSION,
            ownerId: deps.owner.userId,
            sinceSeq,
            pendingWatermark,
            recipes: cache,
            pendingIntents: [...pendingIntents, ...createIntents, ...photoIntents],
          } satisfies RemoteCacheFile),
        );
        // The publish committed — the validated references are durable now.
        for (const refName of validatedRefs) pendingNewPhotoRefs.delete(refName);
        return true;
      }),
    );

  /**
   * Flag + persist an uncertain intent — the record stays write-blocked
   * until a pull resolves it or the user explicitly retries/discards.
   * The ORIGINAL baseRev is kept on re-mark (a retry re-marks after a
   * second uncertain attempt — the fence never moves).
   */
  const markPending = (
    serverId: string,
    intent: SaveIntent,
    settlement: 'not-landed-observed' | 'operation-unresolved' = 'operation-unresolved',
  ): void => {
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
          settlement,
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
      // Honestly typed at the store boundary (PR#58 audit P2): a raw
      // storage-adapter exception escaping here means the intent never
      // became durable and the dispatch never ran — a LOCAL device
      // failure, never connectivity. Typed store errors (stale-owner,
      // dangling photo references) keep their own cause; only the raw
      // adapter failure is wrapped, so callers can surface the honest
      // local-persistence rejection instead of losing the gesture
      // silently. Rollback is already complete above: zero durable
      // intent, zero traffic, zero pending state.
      if (e instanceof RemoteRecipeStoreError) throw e;
      throw new RemoteRecipeStoreError(
        'persist-failed',
        'the write intent could not be persisted on this device — nothing was dispatched',
        [...cache],
      );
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

  /**
   * Durable create intent BEFORE the first dispatch (E4D.38) — the same
   * doctrine as `persistIntent`: a persistence failure or a skipped
   * persist (newer generation claimed the partition) aborts BEFORE any
   * network traffic, leaving no in-memory trace.
   */
  const persistCreateIntent = async (entry: PendingCreateIntent): Promise<void> => {
    createIntents = createIntents.concat([entry]);
    let written: boolean;
    try {
      written = await persist();
    } catch (e) {
      createIntents = createIntents.filter((c) => c !== entry);
      throw e;
    }
    if (!written) {
      createIntents = createIntents.filter((c) => c !== entry);
      throw staleOwnerError();
    }
  };

  const removeCreateIntent = (entry: PendingCreateIntent): void => {
    createIntents = createIntents.filter((c) => c !== entry);
    corruptCreateIds.delete(entry.clientId);
  };

  /**
   * The ONE integrity gate for a frozen create intent: the canonical
   * content hash is recomputed from the persisted `fields` and must
   * equal `contentHash` EXACTLY. A mismatch (or unhashable shape) means
   * the persisted bytes were altered or corrupted — the intent is held.
   * Create intents are self-certifying: one corrupt intent proves
   * nothing about the others, so they are verified independently.
   */
  const verifyCreateIntegrity = async (entry: PendingCreateIntent): Promise<boolean> => {
    try {
      return (
        (await recipeContentHash(entry.fields as unknown as MutableContentLike)) ===
        entry.contentHash
      );
    } catch {
      return false;
    }
  };

  /** Replace an intent object in place (identity changes → stale ops see it). */
  const replaceCreateIntent = (entry: PendingCreateIntent, next: PendingCreateIntent): void => {
    createIntents = createIntents.map((c) => (c === entry ? next : c));
  };

  /**
   * Local-file photos of a creation draft record (4F.3): `{photoId,
   * fileName}` pairs with draft-stable identities (D2). Anything
   * malformed fails the whole create closed — a partial photo set is
   * never silently truncated.
   */
  const creationPhotoInputs = (
    recipe: OwnedRecipe,
  ): readonly { photoId: string; fileName: string }[] => {
    const photos = (recipe as { photos?: unknown }).photos;
    if (!Array.isArray(photos) || photos.length === 0) return [];
    const out: { photoId: string; fileName: string }[] = [];
    for (const p of photos) {
      const rec = p as Record<string, unknown>;
      if (
        typeof rec !== 'object' ||
        rec === null ||
        typeof rec.id !== 'string' ||
        !SAFE_ID.test(rec.id) ||
        typeof rec.fileName !== 'string' ||
        rec.fileName.length === 0
      ) {
        throw new RemoteRecipeStoreError(
          'invalid',
          'creation photos fail validation — stable id and fileName are required',
        );
      }
      if (out.some((x) => x.photoId === rec.id)) {
        throw new RemoteRecipeStoreError(
          'invalid',
          'duplicate photo identity in the creation draft',
        );
      }
      out.push({ photoId: rec.id as string, fileName: rec.fileName as string });
    }
    return out;
  };

  /**
   * Settlement of pending update/delete intents resolved by PULLED state
   * (E4D.36/37): the pulled doc IS the fetched record — content is
   * compared against the intent before `desired-state-satisfied`; a feed
   * observation is never `operation-confirmed`. Runs BEFORE `applyItem`
   * clears the intent; only docs `applyItem` would actually apply count.
   */
  /**
   * Generation discipline (5.2 §3.6): `live` is re-evaluated after
   * EVERY `recipeContentHash()` await and before EVERY settlements
   * write — a superseded hydration abandons the loop immediately and
   * never resolves/consumes intents of the LIVING hydration. Mutations
   * performed while genuinely live stand; what never happens is a
   * POST-displacement write.
   */
  const notePulledResolution = async (
    items: Recipe[],
    deleted: string[],
    live?: () => boolean,
  ): Promise<void> => {
    const assertLive = (): void => {
      if (live != null && !live()) throw deadPullError();
    };
    for (const doc of items) {
      const p = pendingIntents.find((x) => x.serverId === doc.id);
      if (!p) continue;
      const cur = cache.find((r) => r.id === doc.id);
      if (cur && cur.rev >= doc.rev) continue; // not applied → not resolved
      if (p.kind === 'update' && p.contentHash != null) {
        const hash = await recipeContentHash(mutableWireFields(doc));
        assertLive();
        const same = p.contentHash === hash;
        settlements.set(doc.id, same ? 'desired-state-satisfied' : 'conflicted');
      } else {
        // A delete intent whose record is alive past baseRev — conflicted.
        assertLive();
        settlements.set(doc.id, 'conflicted');
      }
    }
    for (const id of deleted) {
      const p = pendingIntents.find((x) => x.serverId === id);
      assertLive();
      if (p) settlements.set(id, p.kind === 'delete' ? 'desired-state-satisfied' : 'conflicted');
    }
  };

  /** Serialized op on the store queue — failures never poison the chain. */
  const enqueue = <T>(op: () => Promise<T>): Promise<T> => {
    const run = queue.then(op);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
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
      if (!live()) throw deadPullError();
      await notePulledResolution(res.items, res.deleted, live);
      if (!live()) throw deadPullError();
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
    if (!live()) throw deadPullError();
    // The watermark is persisted BEFORE the scan: a mid-scan crash
    // resumes the protocol (scan + same-anchor or fresh watermark).
    pendingWatermark = watermark;
    await persistPull(live);
    const scanned: SyncedRecipe[] = [];
    const scannedDocs: Recipe[] = [];
    let cursor: string | undefined;
    do {
      const page = await call((b) => api.list(b, { cursor, limit: SCAN_PAGE_LIMIT }));
      if (!live()) throw deadPullError();
      page.items.forEach((d) => {
        scannedDocs.push(d);
        scanned.push(toSyncedRecipe(d));
      });
      cursor = page.nextCursor;
    } while (cursor != null);
    // Settlement of intents the authoritative scan resolves — moved rev
    // compared on content; a record absent from the scan is deleted.
    const scannedIds = new Set(scanned.map((r) => r.id));
    await notePulledResolution(
      scannedDocs,
      pendingIntents.map((p) => p.serverId).filter((id) => !scannedIds.has(id)),
      live,
    );
    if (!live()) throw deadPullError();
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
    // Post-replay caller continuation (5.2 §3.6 inventory item 4): the
    // await itself is the suspension point — a check INSIDE replay can
    // never protect this continuation. The result is captured in a
    // temporary, the generation re-evaluated after the await, and only
    // then assigned; a false evaluation abandons every mutation below.
    const replayed = await replay(watermark, live);
    if (!live()) throw deadPullError();
    sinceSeq = replayed;
    pendingWatermark = null;
    await persistPull(live);
  };

  /** Delta hydrate: replay from the persisted cursor; window expiry → full restart. */
  const deltaSync = async (live: () => boolean): Promise<void> => {
    try {
      // Same post-await continuation discipline as fullSync — the
      // cursor is assigned only after re-evaluating the generation.
      const replayed = await replay(sinceSeq!, live);
      if (!live()) throw deadPullError();
      sinceSeq = replayed;
      await persistPull(live);
    } catch (e) {
      // Generation re-evaluation FIRST (5.2 §3.6 item 4b): a
      // late-arriving error in a SUPERSEDED hydration must exit here —
      // zero cursor mutation, zero fullSync restart, zero syncHead
      // traffic, zero notices. The living hydration's SYNC_WINDOW_EXPIRED
      // recovers exactly as before; every other error rethrows.
      if (!live()) throw deadPullError();
      if (e instanceof ApiError && e.status === 409 && e.code === 'SYNC_WINDOW_EXPIRED') {
        // Never repair a partial feed — restart the whole protocol.
        sinceSeq = null;
        await fullSync(live);
        return;
      }
      throw e;
    }
  };

  const loadCache = async (): Promise<
    RemoteCacheFile | null | 'corrupt' | 'timeout' | 'error' | 'stale-owner'
  > =>
    withPartitionLock(key, async () => {
      // Owner revalidation AT LOCK ACQUISITION (audit round 4): the
      // rotation can land while this generation WAITS for the lock —
      // the entry-time check cannot cover that window. A dead owner
      // must produce zero claims, zero reads, zero writes: the claim
      // is conditional, and the storage read behind it never runs.
      if (!isOwner()) return 'stale-owner';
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
        if (intent.kind === 'delete') settlements.set(intent.serverId!, 'desired-state-satisfied');
        return { kind: 'gone' };
      }
      // The fetch itself failed — nothing observed (E4D.37).
      return { kind: 'unresolved', settlement: 'operation-unresolved' };
    }
    if (doc.rev === intent.baseRev) {
      // not-landed-observed — the write may still land; never settle failed.
      return { kind: 'unresolved', settlement: 'not-landed-observed' };
    }
    if (intent.kind === 'update') {
      const synced = toSyncedRecipe(doc);
      const same = intent.contentHash === (await recipeContentHash(mutableWireFields(doc)));
      await settleCache(() => applyItem(doc));
      // Matching content at a moved rev is OBSERVED state — possibly
      // written by another client (E4D.35) — never `operation-confirmed`.
      settlements.set(synced.id, same ? 'desired-state-satisfied' : 'conflicted');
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
    settlements.set(doc.id, 'conflicted');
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
        settlements.set(marked.id, 'conflicted');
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
    let unresolved: 'not-landed-observed' | 'operation-unresolved' = 'operation-unresolved';
    try {
      if (intent.kind === 'create') {
        const synced = await reconcileCreate(intent);
        if (synced) return synced;
      } else {
        const outcome = await reconcileMutation(intent);
        if (outcome.kind === 'unresolved') unresolved = outcome.settlement;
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
          markPending(intent.serverId!, intent, unresolved);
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

  /**
   * The ONE transport path for a persisted create intent — first send,
   * 401-refresh retry, hydrate replay and engine replay all pass here.
   * `run` re-checks, immediately before EVERY handoff (`authedRequest`
   * may call it twice): owner binding, partition claim, intent still
   * current (not discarded/superseded) and — for a bound intent — the
   * engine's `authorize` (§10 P1/P2-01). The frozen bytes are sent
   * verbatim: never the current local record.
   */
  const dispatchCreate = async (
    entry: PendingCreateIntent,
    authorize?: (op: 'create') => boolean,
    /**
     * 4F.3 (§3.3.1, P2.3-v4): the durable context this dispatch belongs
     * to — `'live'` only for the original creation flow's first send;
     * every replay of the frozen create (hydrate, engine, explicit
     * retry) is `'recovery'`. Recorded in the SAME atomic write as the
     * transaction: it decides the birth state of the derived photo-add
     * intents (active vs recovery-pending). Structural, never heuristic.
     */
    provenance: 'live' | 'recovery' = 'recovery',
  ): Promise<SyncedRecipe> => {
    // Integrity BEFORE any transport — this is the single dispatch path
    // (first send, 401-refresh retry, hydrate replay, engine replay), so
    // the frozen bytes are re-hashed exactly once here regardless of how
    // the intent arrived. A mismatch is HELD: never sent, never dropped,
    // never confirmed. The hash recomputation awaits; the guards (owner,
    // partition claim, intent currency, migration authorization) are NOT
    // trusted across it — `run` re-validates all of them synchronously
    // at invocation, which `authedRequest` performs only AFTER this
    // await, immediately before every handoff (including the post-401
    // retry).
    if (!(await verifyCreateIntegrity(entry))) {
      corruptCreateIds.add(entry.clientId);
      throw new RemoteRecipeStoreError(
        'invalid',
        'create intent bytes do not match their content hash — held, never dispatched',
      );
    }
    const run = (bearer: string) => {
      if (!isOwner() || !holdsPartitionClaim(key, writerToken)) throw staleOwnerError();
      if (!createIntents.includes(entry)) {
        throw new RemoteRecipeStoreError(
          'no-pending',
          'the create intent was discarded or superseded',
        );
      }
      if (entry.migration && !isMigrationAuthorized(authorize)) {
        throw new MigrationNotAuthorizedError();
      }
      return api.create(bearer, {
        ...entry.fields,
        clientId: entry.clientId,
        contentHash: entry.contentHash,
      } as CreateRecipeRequest);
    };
    // ── TRANSPORT PHASE — errors of the CREATE exchange itself (and only
    // those) enter settleCreateError: probe/drop/consume are TRANSPORT
    // uncertainty semantics. Local transaction failures below NEVER enter
    // that path — they are not transport errors and the frozen intent
    // must survive them untouched.
    let createOutcome: { recipe: Recipe; replayed: boolean; status?: number };
    try {
      createOutcome = await call(run);
      assertOwner();
    } catch (e) {
      return settleCreateError(e, entry);
    }
    const { recipe: doc, replayed, status } = createOutcome;
    // ── LOCAL EVIDENCE / TRANSACTION PHASE — anything thrown past this
    // point propagates to the caller verbatim. No probe, no drop, no
    // consume: the frozen create intent survives durable, and its
    // verbatim replay re-attempts the transition exactly once (the
    // server dedups the original frozen bytes).
    //
    // Echo `201` or `replayed` — direct execution evidence: the ONLY
    // `operation-confirmed` (server dedups on the ORIGINAL create hash).
    // 4F.3 (§3.3.1): for a create carrying photoRefs this echo is the
    // exclusive authorization for the CREATE → photo-adds transition —
    // a SINGLE atomic durable write: consume the create, persist N
    // photo-add intents (byte provenance frozen since the draft),
    // apply the echo. The three mutations commit together or not at all.
    const refs = entry.photoRefs ?? [];
    if (refs.length > 0) {
      // Direct-evidence gate (§3.3.1 hardened): exactly `201` (fresh
      // execution) or `200` + meta.replayed:true (dedup of THIS frozen
      // intent) authorizes the transition. ANY other successful shape —
      // a bare 200 without the replay marker, or an exchange whose HTTP
      // status never reached this layer — is AMBIGUOUS: zero photo-adds
      // minted, the echo applied nowhere, the create never consumed.
      // The verbatim replay of the same frozen bytes produces valid
      // evidence later (the server dedups), so nothing is lost.
      const directEvidence = status === 201 || (status === 200 && replayed === true);
      if (!directEvidence) {
        throw new RemoteRecipeStoreError(
          'write-uncertain',
          'the create response is not direct execution evidence (201, or 200 with meta.replayed) — zero photos authorized; the frozen intent stays persisted for its verbatim replay',
          [...cache],
        );
      }
    }
    // Pre-mint and validate BEFORE the commit: the mutation callback
    // must be infallible — a throw mid-mutation would leave partial
    // in-memory state, breaking the atomicity the transaction exists
    // to guarantee. A crafted or torn ref set fails the WHOLE dispatch
    // closed BEFORE anything mutates: the create intent survives
    // durable and untouched, recovery replays it verbatim.
    const minted: PendingPhotoAddIntent[] = refs.map((ref) => {
      const photoIntent: PendingPhotoAddIntent = {
        kind: 'photo-add',
        recipeId: doc.id,
        photoId: ref.photoId,
        fileName: ref.fileName,
        mimeType: mimeOf(ref.fileName),
        localContentHash: ref.localContentHash,
        uploadContentHash: ref.uploadContentHash,
        stagingKey: `pa-${ref.photoId}`,
        baseRev: doc.rev,
        markedAt: Date.now(),
        attempts: [],
        revision: 0,
        budget: {
          budgetVersion: 1,
          automaticGranted: AUTOMATIC_SIGN_BUDGET,
          extensions: [],
          slots: [],
        },
        state: provenance === 'live' ? 'active' : 'recovery-pending',
      };
      if (!isValidPhotoIntent(photoIntent as unknown as Record<string, unknown>)) {
        throw new RemoteRecipeStoreError(
          'invalid',
          'derived photo-add intent fails validation — transaction refused before any mutation',
        );
      }
      return photoIntent;
    });
    // THE TRANSACTION (§3.3.1) — one atomic durable write under the
    // partition lock: consume the create, persist N photo-adds, apply
    // the echo. Commit-all-or-nothing. The reference revalidation
    // inside persist (P1-#49) may refuse the write — a photo original
    // deleted externally mid-flight can never be committed as a
    // dangling reference. In-memory mutations are rolled back exactly,
    // so memory and disk never diverge: the create intent survives
    // durable, and the verbatim replay (stable photoIds, server dedup)
    // re-attempts the transaction — exactly-once by construction.
    if (minted.length > 0) {
      // Snapshot the EXACT prior state of every collection the commit
      // can touch — including indirect mutations (applyItem may clear
      // a pending update intent of the echoed id, and it REPLACES a
      // cache record already present). Position and identity both
      // matter: the rollback restores the arrays as they were, so a
      // pre-existing cache record survives byte-identical and the
      // frozen create keeps its position in the durable order.
      const cacheBefore = [...cache];
      const createsBefore = [...createIntents];
      const photoBefore = [...photoIntents];
      const pendingBefore = [...pendingIntents];
      const refsBefore = new Set(pendingNewPhotoRefs);
      let durable = false;
      let commitError: unknown = null;
      try {
        removeCreateIntent(entry);
        applyItem(doc);
        for (const photoIntent of minted) {
          pendingNewPhotoRefs.add(photoIntent.fileName);
          photoIntents = [...photoIntents, photoIntent];
        }
        durable = await persist();
      } catch (e) {
        commitError = e;
      }
      if (!durable) {
        // NOT COMMITTED — exact rollback of every mutation above.
        cache = cacheBefore;
        createIntents = createsBefore;
        photoIntents = photoBefore;
        pendingIntents = pendingBefore;
        pendingNewPhotoRefs.clear();
        for (const refName of refsBefore) pendingNewPhotoRefs.add(refName);
        // A persistence THROW propagates verbatim (storage failure,
        // dangling-reference refusal, stale owner) — never through
        // settleCreateError, never consuming the frozen create.
        if (commitError) throw commitError;
        // persist() === false: the partition claim was lost before the
        // write — the transition NEVER became durable. Zero confirmed,
        // zero success, zero photo traffic; the frozen create survives
        // recoverable. Owner/claim truth decides the honest error.
        if (!isOwner()) throw staleOwnerError();
        throw new RemoteRecipeStoreError(
          'write-uncertain',
          'the CREATE → photo-adds transition never became durable — the frozen create intent stays persisted and recovery replays it exactly once',
          [...cache],
        );
      }
    } else {
      // Photoless create — exactly the pre-4F.3 commit path.
      await settleCache(() => {
        removeCreateIntent(entry);
        applyItem(doc);
      });
    }
    // Keyed by clientId AND by the now-proven server id — the echo
    // or `replayed` answer attests the identity, so both lookups work.
    settlements.set(entry.clientId, 'operation-confirmed');
    settlements.set(doc.id, 'operation-confirmed');
    // Chain dispatch (§3.3.1): only live-born intents dispatch — the
    // recovery-born wait for explicit authorization with zero traffic.
    // The continuation rides the serialized queue AFTER this slot, so
    // the create resolves with the echo immediately while the chain
    // keeps total order. Per-op failures settle honestly inside the
    // photo doctrine — they never reject the already-committed create.
    const live = minted.filter((x) => x.state === 'active');
    if (live.length > 0) {
      const chain = async (): Promise<void> => {
        for (const x of live) {
          if (!isOwner()) return;
          if (!photoIntents.includes(x)) continue; // discarded/cancelled meanwhile
          await dispatchPhotoAdd(x).catch(() => undefined);
        }
      };
      queue = queue.then(chain, chain);
    }
    return toSyncedRecipe(doc);
  };

  /** Create-specific settle — the persisted intent decides what survives. */
  const settleCreateError = async (
    err: unknown,
    entry: PendingCreateIntent,
  ): Promise<SyncedRecipe> => {
    if (err instanceof MigrationNotAuthorizedError) {
      // Veto at the handoff — nothing was sent by THIS attempt; the
      // intent stays persisted (HELD) for an authorized replay.
      throw new RemoteRecipeStoreError(
        'no-pending',
        'migration dispatch not authorized — the create intent stays held',
      );
    }
    if (err instanceof RemoteRecipeStoreError) throw err;
    if (!isOwner() || isStaleSession(err)) throw staleOwnerError();
    const dropAndThrow = async (e: Error): Promise<never> => {
      await settleCache(() => removeCreateIntent(entry));
      throw e;
    };
    if (err instanceof ApiError) {
      if (err.status === 409) {
        // RECIPE_CLIENTID_CONFLICT — a foreign claim under the same key:
        // consumed (never replayed, never overwritten) and surfaced via
        // `pendingCreates` (view server record / discard locally).
        const conflicted: PendingCreateIntent = { ...entry, settlement: 'conflicted' };
        await settleCache(() => replaceCreateIntent(entry, conflicted));
        settlements.set(entry.clientId, 'conflicted');
        const carried = detailsRecipe(err);
        throw new RemoteRecipeStoreError(
          'conflict',
          'another record already owns this clientId — the create did not apply',
          [...cache],
          carried ? { ...toSyncedRecipe(carried), conflicted: true } : undefined,
        );
      }
      if (err.status === 410) {
        // Tombstoned clientId — never resurrect.
        return dropAndThrow(
          new RemoteRecipeStoreError('gone', 'this clientId was deleted on the server', [...cache]),
        );
      }
      if (err.status === 422) {
        return dropAndThrow(
          new RemoteRecipeStoreError('invalid', `server rejected the record: ${err.code}`),
        );
      }
      if (!isUncertain(err)) return dropAndThrow(err);
    } else if (!isUncertain(err)) {
      return dropAndThrow(err as Error);
    }
    // ── Uncertain — ONE bounded clientId probe; the intent stays durable ──
    let hit: SyncedRecipe | null = null;
    let probeFailed = false;
    try {
      hit = await reconcileCreate({ kind: 'create', clientId: entry.clientId });
    } catch (e) {
      if (e instanceof RemoteRecipeStoreError) throw e;
      probeFailed = true;
    }
    if (!isOwner()) throw staleOwnerError();
    if (hit && !entry.migration) {
      if (entry.photoRefs != null && entry.photoRefs.length > 0) {
        // 4F.3 (§3.3.2 — hardened v3): a probe-hit proves EXISTENCE,
        // never AUTHORSHIP of the original intent. For a photo-carrying
        // create the hit is purely informational: the intent stays
        // frozen as `unresolved-attribution` until a verbatim replay of
        // the SAME frozen create returns direct execution evidence
        // (201 or 200 replayed:true). NO manual confirmation path exists
        // — no user interaction can convert state evidence into
        // execution evidence. The hit does NOT block writes: existence
        // is proven and dedup guarantees exactly-once, so no late
        // landing can surprise any later write.
        if (createIntents.includes(entry)) {
          await settleCache(() =>
            replaceCreateIntent(entry, { ...entry, settlement: 'unresolved-attribution' }),
          );
        }
        settlements.set(entry.clientId, 'unresolved-attribution');
        throw new RemoteRecipeStoreError(
          'write-uncertain',
          'a record exists under this clientId but authorship is unproven — only a replay of the frozen create can resolve attribution',
          [...cache],
          { ...hit },
        );
      }
      // Ordinary create (4C parity): the clientId doc is observed state —
      // `desired-state-satisfied`, never `operation-confirmed`.
      await settleCache(() => removeCreateIntent(entry));
      settlements.set(entry.clientId, 'desired-state-satisfied');
      settlements.set(hit.id, 'desired-state-satisfied');
      return hit;
    }
    // A bound intent is NEVER consumed on feed evidence (§5 P1-02): a
    // hit proves existence, not original-intent identity — only the
    // authorized frozen replay decides. A complete probe with no hit is
    // `not-landed-observed` (a late commit is still possible).
    const settlement: Settlement =
      probeFailed || hit ? 'operation-unresolved' : 'not-landed-observed';
    if (createIntents.includes(entry)) {
      await settleCache(() => replaceCreateIntent(entry, { ...entry, settlement }));
    }
    writesBlocked = true;
    throw new RemoteRecipeStoreError(
      'write-uncertain',
      'create outcome unknown — the frozen intent stays persisted until a replay resolves it',
    );
  };

  /**
   * Ordinary (unbound) create intents replay automatically after a
   * successful pull (§10, E4D.58) in `markedAt` order — migration-bound
   * intents are NEVER touched here (E4D.56), and conflicted ones are
   * consumed. An uncertain replay pauses the rest (`writesBlocked`).
   */
  const replayOrdinaryCreates = async (live: () => boolean): Promise<void> => {
    const ordinary = createIntents
      .filter(
        (c) => !c.migration && c.settlement !== 'conflicted' && !corruptCreateIds.has(c.clientId),
      )
      .sort((a, b) => a.markedAt - b.markedAt);
    for (const entry of ordinary) {
      if (!live() || writesBlocked) return;
      try {
        await enqueue(async () => {
          const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
          if (queueGuard) throw queueGuard;
          if (!createIntents.includes(entry)) return; // resolved meanwhile
          // Recovery replay of the frozen create — even a 201/200-replayed
          // echo here births the derived photo-adds recovery-pending (§3.3.1).
          await dispatchCreate(entry, undefined, 'recovery');
        });
      } catch {
        // Surfaced via pendingCreates / writesBlocked — hydrate itself
        // succeeded; the intent's own settle decided what survives.
      }
    }
  };

  // ══ Phase 4F.1 — photo-op machinery (design 4F v4) ════════════════

  const client = deps.client ?? getDefaultApiClient();
  const legs = deps.photoLegs ?? productionPhotoLegs;
  const photoStaging = deps.photoStaging ?? createMigrationPhotoStaging();
  const uploadOrigins = deps.uploadOrigins ?? allowedUploadOrigins();
  const photoFileExists = deps.photoFileExists ?? defaultPhotoFileExists;
  /**
   * fileNames of photo-add intents whose PUBLISH write has not yet
   * committed (P1-#49): revalidated inside the guest partition lock
   * immediately before setItem — the check and the write are mutually
   * exclusive with any Manage-local-photos delete hold, so a file
   * deleted while this writer waited for the lock can never end up
   * referenced by the committed intents.
   */
  const pendingNewPhotoRefs = new Set<string>();
  /** DEFECTO-2 v4 — two-source sign budget: 2 automatic units born with
   *  the intent, +2 per durable explicit user authorization, hard cap of
   *  8 committed signs per intent enforced at EVERY reservation. */
  const AUTOMATIC_SIGN_BUDGET = 2;
  const SIGN_EXTENSION_UNITS = 2;
  const ABSOLUTE_SIGN_CAP = 8;

  /** A slot consumes budget unless a live witness released it pre-flight. */
  const slotConsumes = (s: BudgetSlot): boolean => s.outcome !== 'released';

  /** Committed signs — ANY source incl. migrated-excess: the cap input. */
  const signsCommitted = (entry: PendingPhotoAddIntent): number =>
    entry.budget?.slots.filter(slotConsumes).length ?? 0;

  /** Per-source accounting (§2.2): automatic remainder + per-extension
   *  remainders — never negative because migration assigns at most
   *  min(H,2) slots to the automatic source and reserves check saldo. */
  const signSaldo = (entry: PendingPhotoAddIntent): number => {
    const budget = entry.budget;
    if (!budget) return 0;
    const consumed = budget.slots.filter(slotConsumes);
    const autoUsed = consumed.filter((s) => s.source === 'automatic').length;
    let saldo = Math.max(0, AUTOMATIC_SIGN_BUDGET - autoUsed);
    for (const ext of budget.extensions) {
      const used = consumed.filter(
        (s) => typeof s.source === 'object' && s.source.extensionId === ext.extensionId,
      ).length;
      saldo += Math.max(0, SIGN_EXTENSION_UNITS - used);
    }
    return saldo;
  };

  /** A new reservation is allowed only with positive saldo AND cap headroom. */
  const canReserveSign = (entry: PendingPhotoAddIntent): boolean =>
    signSaldo(entry) > 0 && signsCommitted(entry) < ABSOLUTE_SIGN_CAP;

  /** Source of the next reservation: automatic first, then the oldest
   *  extension with live units (FIFO — evidence ordered by minting). */
  const reserveSourceFor = (entry: PendingPhotoAddIntent): BudgetSlot['source'] => {
    const budget = entry.budget!;
    const consumed = budget.slots.filter(slotConsumes);
    const autoUsed = consumed.filter((s) => s.source === 'automatic').length;
    if (autoUsed < AUTOMATIC_SIGN_BUDGET) return 'automatic';
    for (const ext of budget.extensions) {
      const used = consumed.filter(
        (s) => typeof s.source === 'object' && s.source.extensionId === ext.extensionId,
      ).length;
      if (used < SIGN_EXTENSION_UNITS) return { extensionId: ext.extensionId };
    }
    return 'automatic'; // unreachable — canReserveSign gates the caller
  };

  /** §9 migration — derives EXCLUSIVELY from the immutable append-only
   *  attempts history, never from prior migration output: idempotent
   *  across crashes and repeated hydrations. The first min(H,2)
   *  attempts account against the automatic source; the excess is
   *  `migrated-excess` — pure evidence with no allowance behind it: it
   *  never drags the automatic saldo negative but DOES count toward the
   *  absolute cap (the conservative half of the accounting). */
  const migratePhotoAddBudget = (x: PendingPhotoAddIntent): boolean => {
    let mutated = false;
    if (x.revision == null) {
      x.revision = 0;
      mutated = true;
    }
    if (x.budget == null) {
      x.budget = {
        budgetVersion: 1,
        automaticGranted: AUTOMATIC_SIGN_BUDGET,
        extensions: [],
        slots: x.attempts.map((a, i) => ({
          seq: i + 1,
          reservedAt: a.signedAt,
          source: i < AUTOMATIC_SIGN_BUDGET ? 'automatic' : 'migrated-excess',
          outcome: 'bound',
          generation: a.generation,
        })),
      };
      mutated = true;
    }
    return mutated;
  };

  /** Recovered reservations consume (§3 C2/C3 unified): no durable
   *  proof of non-dispatch can exist post-crash — every `reserved` slot
   *  found at hydrate settles `sign-lost`. Recovery NEVER writes
   *  `released`. Returns true when anything was mutated. */
  const settleRecoveredReservations = (x: PendingPhotoAddIntent): boolean => {
    let mutated = false;
    for (const slot of x.budget?.slots ?? []) {
      if (slot.outcome === 'reserved') {
        slot.outcome = 'sign-lost';
        mutated = true;
      }
    }
    return mutated;
  };

  /**
   * Explicit-authorization gate for retry/resume (DEFECTO-2 §4) —
   * runs INSIDE the serialized queue, BEFORE the reactivation commit:
   *
   * - `obsolete`: the gesture was captured against a revision the op
   *   has since left — no-op with zero effects (anti double-tap/replay:
   *   two gestures over the same revision can never mint two
   *   extensions, however late the second one is processed).
   * - `cap-blocked`: the absolute cap is reached — nothing may fly,
   *   retry must never act (no inert visible action, §6).
   * - `proceed`: the re-drive is authorized. When the saldo is zero
   *   and the cap allows, exactly ONE extension is minted — bound to
   *   the pre-bump revision — inside the same mutation that bumps the
   *   revision, so the caller's reactivation persist is the atomic
   *   commit (§4.2: no durable intermediate state can exist).
   *
   * The mutation happens in place; the caller persists transactionally
   * with the reactivation.
   */
  const authorizeReDrive = (
    entry: PendingPhotoAddIntent,
    expectedRevision: number | undefined,
  ): 'proceed' | 'obsolete' | 'cap-blocked' => {
    if (!entry.budget) migratePhotoAddBudget(entry);
    if (expectedRevision != null && expectedRevision !== entry.revision) return 'obsolete';
    if (!canReserveSign(entry)) {
      if (signsCommitted(entry) >= ABSOLUTE_SIGN_CAP) return 'cap-blocked';
      // Saldo zero, cap allows — mint exactly one extension (§4.5:
      // never mint when live units remain). The pair
      // {photoId, boundRevision} is unique per minting because every
      // reactivation bumps the revision — replay of the same gesture
      // can never satisfy this validation twice.
      entry.budget!.extensions.push({
        extensionId: createId(),
        mintedAt: Date.now(),
        boundRevision: entry.revision ?? 0,
      });
    }
    entry.revision = (entry.revision ?? 0) + 1;
    return 'proceed';
  };

  const photoKeyOf = (recipeId: string, photoId: string) => `${recipeId}/${photoId}`;
  const mimeOf = (fileName: string) => (/\.png$/i.test(fileName) ? 'image/png' : 'image/jpeg');

  /** The op's own abort controller — cancellation aborts the transport too. */
  const controllerFor = (key: string): AbortController => {
    const existing = photoAbortControllers.get(key);
    if (existing) return existing;
    const created = new AbortController();
    photoAbortControllers.set(key, created);
    return created;
  };

  /**
   * Cancellation must never depend on transport cooperation (P2.4): a
   * leg raced against the op's abort signal rejects the moment the veto
   * fires, even if the underlying transport is deaf and never settles.
   * The abandoned leg may still complete in the background — that is
   * exactly the late-landing case the reconciliation layer exists for.
   */
  const raceAbort = <T>(leg: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (signal.aborted) {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      const onAbort = () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      leg.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener('abort', onAbort);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });

  /**
   * Synchronous veto check — evaluated at EVERY leg boundary. A vetoed
   * op dispatches no further traffic regardless of what the transport
   * is doing (P2.4: the veto never depends on transport cooperation).
   */
  const isVetoed = (entry: PendingPhotoIntent): boolean =>
    entry.cancelledAt != null || cancelVetoes.has(photoKeyOf(entry.recipeId, entry.photoId));

  /**
   * Mutations of photo intents are IN PLACE by design: cancellation
   * mutates them OUTSIDE the op queue (it cannot queue behind the op
   * it cancels), so object identity must be stable across the
   * concurrent settle — array-replacement copies could lose the
   * cancellation in a last-write-wins persist race.
   */
  const persistPhotoIntents = async (): Promise<void> => {
    const written = await persist();
    if (!written) throw staleOwnerError();
  };

  /** Promote the durable proof BEFORE consuming the intent — every
   *  confirmation path passes here (P2.3-v4). The proof is built from
   *  the generation the SERVER actually recognized — a late landing
   *  binds the older generation, never the freshest sign. Failure
   *  leaves the intent alive and protected: no coverage gap, ever. */
  const promoteProof = async (
    entry: PendingPhotoAddIntent,
    recognized: { generation: string; publicId: string },
  ): Promise<void> => {
    const proof: ManualPhotoProof = {
      photoId: entry.photoId,
      recipeId: entry.recipeId,
      publicId: recognized.publicId,
      generation: recognized.generation,
      fileName: entry.fileName,
      localContentHash: entry.localContentHash,
      uploadContentHash: entry.uploadContentHash,
      ownerId: deps.owner.userId,
      confirmedAt: new Date().toISOString(),
    };
    await upsertManualPhotoProof(storage, deps.owner.userId, proof);
  };

  /** Consume the intent (post-promotion or non-proof path) + persist. */
  const consumePhotoIntent = async (entry: PendingPhotoIntent): Promise<void> => {
    photoIntents = photoIntents.filter((x) => x !== entry);
    cancelVetoes.delete(photoKeyOf(entry.recipeId, entry.photoId));
    undurableCancels.delete(photoKeyOf(entry.recipeId, entry.photoId));
    photoAbortControllers.delete(photoKeyOf(entry.recipeId, entry.photoId));
    await persist();
  };

  /** The re-fence oracle (P2.1): returns the rev to dispatch at, or
   *  null when the movement is foreign — an honest chain conflict. */
  const dispatchRevFor = (entry: PendingPhotoIntent): number | null => {
    const cur = cache.find((r) => r.id === entry.recipeId);
    if (!cur) return entry.baseRev; // absent from cache — the server fence decides honestly
    if (cur.rev === entry.baseRev) return entry.baseRev;
    if (ownChainRevs.get(entry.recipeId) === cur.rev) {
      // Every intervening write is our own queue's — exact accounting,
      // never a blind rebase. The re-fence is durable (in-place, then persist).
      entry.baseRev = cur.rev;
      return cur.rev;
    }
    return null; // foreign movement — conflict
  };

  /** Halt every other live photo op of the recipe (P2.1) — persisted,
   *  zero traffic, awaiting explicit user resolution. */
  /** Recipes whose photo chain is halted by a foreign-write conflict —
   *  covers intents not yet created (the queue is serialized: later ops
   *  persist their intent only after the conflict already settled). */
  const haltedChainRecipes = new Set<string>();

  const haltChain = (recipeId: string, except: PendingPhotoIntent): void => {
    haltedChainRecipes.add(recipeId);
    for (const other of photoIntents) {
      if (other !== except && other.recipeId === recipeId && other.state === 'active') {
        other.state = 'held';
      }
    }
  };

  /** Compare the remote subdoc against the FULL attempt history (P2.2). */
  const classifyRemotePhoto = (
    doc: { photos: { id: string; publicId: string }[] },
    entry: PendingPhotoAddIntent,
  ):
    | { kind: 'absent' }
    | { kind: 'own'; generation: string; publicId: string }
    | { kind: 'foreign' } => {
    const sub = doc.photos.find((x) => x.id === entry.photoId);
    if (!sub) return { kind: 'absent' };
    const exact = entry.attempts.find((a) => a.publicId === sub.publicId);
    if (exact) return { kind: 'own', generation: exact.generation, publicId: sub.publicId };
    const gen = sub.publicId.slice(sub.publicId.lastIndexOf('/') + 1);
    const own = entry.attempts.find((a) => a.generation === gen);
    if (own) return { kind: 'own', generation: own.generation, publicId: sub.publicId };
    return { kind: 'foreign' };
  };

  /** Confirmed — promote proof FIRST, then consume + apply echo (4F §3.8). */
  const settlePhotoAddConfirmed = async (
    entry: PendingPhotoAddIntent,
    recognized: { generation: string; publicId: string },
    doc: Parameters<typeof applyItem>[0],
  ): Promise<void> => {
    if (!isOwner()) throw staleOwnerError();
    await promoteProof(entry, recognized);
    await consumePhotoIntent(entry);
    await settleCache(() => applyItem(doc));
    ownChainRevs.set(entry.recipeId, doc.rev);
    settlements.set(photoKeyOf(entry.recipeId, entry.photoId), 'operation-confirmed');
  };

  /** Conflicted — consume honestly, halt the chain, surface. */
  const settlePhotoConflict = async (
    entry: PendingPhotoIntent,
    doc: Parameters<typeof applyItem>[0] | null,
    message: string,
  ): Promise<never> => {
    if (!isOwner()) throw staleOwnerError();
    haltChain(entry.recipeId, entry);
    entry.settlement = 'conflicted';
    await consumePhotoIntent(entry);
    if (doc) {
      await settleCache(() => applyItem(doc));
    } else {
      await persist();
    }
    settlements.set(photoKeyOf(entry.recipeId, entry.photoId), 'conflicted');
    throw new RemoteRecipeStoreError('conflict', message, [...cache]);
  };

  /** Unresolved — the intent STAYS active with an honest settlement;
   *  never settles failed, never blocks the store's text writes. */
  const settlePhotoUnresolved = async (
    entry: PendingPhotoIntent,
    settlement: 'not-landed-observed' | 'operation-unresolved',
    message: string,
  ): Promise<never> => {
    if (!isOwner()) throw staleOwnerError();
    entry.settlement = settlement;
    await persist();
    settlements.set(photoKeyOf(entry.recipeId, entry.photoId), settlement);
    throw new RemoteRecipeStoreError('write-uncertain', message, [...cache]);
  };

  /** Cancelled mid-flight — durable state honest; zero further traffic. */
  const settlePhotoCancelled = async (entry: PendingPhotoIntent): Promise<never> => {
    entry.settlement = entry.settlement ?? 'operation-unresolved';
    await persist().catch(() => undefined);
    throw new RemoteRecipeStoreError(
      'write-uncertain',
      'photo operation cancelled — no further traffic will dispatch for it',
      [...cache],
    );
  };

  /** AbortError factory local to the veto path — same classification. */
  function abortLike(): Error {
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
  }

  /**
   * The photo-add state machine — sign → upload → revalidate →
   * register, with generation-history reconciliation at every
   * decision point (design 4F §3.7). Runs INSIDE the serialized queue.
   */
  const dispatchPhotoAdd = async (entry: PendingPhotoAddIntent): Promise<SyncedRecipe> => {
    const key = photoKeyOf(entry.recipeId, entry.photoId);
    const controller = controllerFor(key);
    const signal = controller.signal;
    const authed = <T>(run: (input: { bearer: string; signal: AbortSignal }) => Promise<T>) =>
      raceAbort(
        call((bearer) => run({ bearer, signal })),
        signal,
      );

    // Frozen payload must exist — a missing blob is honest unresolved,
    // never a silent retry with different bytes.
    const staged = await photoStaging.readStaged(entry.stagingKey);
    if (staged == null) {
      return settlePhotoUnresolved(
        entry,
        'operation-unresolved',
        'the frozen upload payload is missing — cannot dispatch without byte provenance',
      );
    }
    if ((await sha256Hex(staged)) !== entry.uploadContentHash) {
      return settlePhotoUnresolved(
        entry,
        'operation-unresolved',
        'the frozen upload payload fails its content hash — held, never dispatched',
      );
    }

    for (;;) {
      if (isVetoed(entry)) return settlePhotoCancelled(entry);
      if (entry.state === 'held') {
        throw new RemoteRecipeStoreError(
          'writes-blocked',
          'photo chain is held after a foreign-write conflict — resolve it explicitly',
          [...cache],
        );
      }
      if (entry.state === 'recovery-pending') {
        throw new RemoteRecipeStoreError(
          'writes-blocked',
          'photo operation awaits explicit post-restart authorization',
          [...cache],
        );
      }
      const rev = dispatchRevFor(entry);
      if (rev == null) {
        const doc = await authed((i) =>
          legs.fetchState({
            api: client,
            bearer: i.bearer,
            recipeId: entry.recipeId,
            signal: i.signal,
          }),
        ).catch(() => null);
        return settlePhotoConflict(
          entry,
          doc,
          'the recipe moved under a foreign write — photo chain halted, resolve explicitly',
        );
      }
      if (!canReserveSign(entry)) {
        return settlePhotoUnresolved(
          entry,
          'operation-unresolved',
          'sign budget exhausted — outcome cannot be proven; explicit authorization or discard',
        );
      }

      // ── reserve BEFORE the flight (DEFECTO-2 §3): the slot is durable
      // evidence of budget consumption written before the first byte.
      // A crash anywhere after this persist can never un-spend the unit —
      // recovery settles every recovered `reserved` slot as sign-lost. ──
      const slot: BudgetSlot = {
        seq: entry.budget!.slots.length + 1,
        reservedAt: Date.now(),
        source: reserveSourceFor(entry),
        outcome: 'reserved',
      };
      entry.budget!.slots.push(slot);
      await persistPhotoIntents();

      // Live-witness release (§3 C2-α) — the ONLY release path: this
      // process proves synchronously that no byte can fly from here.
      if (isVetoed(entry) || !isOwner()) {
        slot.outcome = 'released';
        // Best-effort: a stale owner cannot persist — the failure mode
        // is conservative (recovery consumes), never a false release.
        await persist().catch(() => undefined);
        if (isVetoed(entry)) return settlePhotoCancelled(entry);
        throw staleOwnerError();
      }

      // ── sign ──
      let grant: Awaited<ReturnType<PhotoLegs['sign']>>;
      try {
        grant = await authed((i) =>
          legs.sign({
            api: client,
            bearer: i.bearer,
            recipeId: entry.recipeId,
            photoId: entry.photoId,
            signal: i.signal,
          }),
        );
      } catch (e) {
        if (isVetoed(entry)) return settlePhotoCancelled(entry);
        if (!isOwner() || isStaleSession(e)) throw staleOwnerError();
        if (e instanceof ApiError && (e.status === 404 || e.status === 410)) {
          // Post-flight definitive answer — the unit is CONSUMED (the
          // sign flew and committed a generation attempt server-side
          // or proved the recipe gone); never released (§3 C2-α note).
          await consumePhotoIntent(entry);
          throw new RemoteRecipeStoreError('gone', 'recipe was deleted on the server', [...cache]);
        }
        if (!isUncertain(e)) {
          await consumePhotoIntent(entry);
          throw e;
        }
        // Lost/uncertain sign response: the unit CONSUMES and the
        // evidence is durable — the grant may be alive (§2.2). The
        // settle below persists the slot closure in the same commit.
        slot.outcome = 'sign-lost';
        return settlePhotoUnresolved(
          entry,
          'operation-unresolved',
          'sign outcome unknown — no bytes were dispatched; retry explicitly',
        );
      }
      // Persist the attempt BEFORE the upload — a crash must never lose
      // the generation binding (P2.2 history is the reconcile oracle).
      // The slot binds in the SAME commit (§3 C4): generation written
      // exactly once, attempts and slots both reference it.
      slot.outcome = 'bound';
      slot.generation = grant.generation;
      entry.attempts.push({
        generation: grant.generation,
        publicId: grant.publicId,
        signedAt: Date.now(),
        outcome: 'in-flight',
      });
      await persistPhotoIntents();

      // ── upload the frozen payload ──
      const attempt = entry.attempts[entry.attempts.length - 1]!;
      try {
        if (isVetoed(entry)) throw abortLike();
        await raceAbort(
          legs.upload({
            allowedUploadOrigins: uploadOrigins,
            url: grant.url,
            fields: grant.fields,
            file: {
              uri: photoStaging.stagedUri(entry.stagingKey),
              name: entry.fileName,
              mimeType: entry.mimeType,
            },
            signal,
          }),
          signal,
        );
      } catch (e) {
        if (isVetoed(entry)) return settlePhotoCancelled(entry);
        if (!isOwner()) throw staleOwnerError();
        attempt.outcome = 'uncertain';
        await persistPhotoIntents();
        if ((e as Error).name === 'AbortError') return settlePhotoCancelled(entry);
        if (!isUncertain(e) && !(e instanceof ApiError && e.status >= 500)) {
          // Clean refusal BEFORE bytes — the bounded loop may re-sign.
          continue;
        }
        // Bytes may have landed — fall through to the reconcile probe.
      }
      if (isVetoed(entry)) return settlePhotoCancelled(entry);

      // ── revalidate pre-register against the FULL history (P2.2) ──
      let probe: Parameters<typeof applyItem>[0] | null;
      try {
        probe = await authed((i) =>
          legs.fetchState({
            api: client,
            bearer: i.bearer,
            recipeId: entry.recipeId,
            signal: i.signal,
          }),
        );
      } catch {
        probe = null; // probe failure is unavailability, never evidence
      }
      if (isVetoed(entry)) return settlePhotoCancelled(entry);
      if (probe) {
        const cls = classifyRemotePhoto(probe, entry);
        if (cls.kind === 'own') {
          attempt.outcome = 'confirmed';
          await settlePhotoAddConfirmed(
            entry,
            { generation: cls.generation, publicId: cls.publicId },
            probe,
          );
          return toSyncedRecipe(probe);
        }
        if (cls.kind === 'foreign') {
          return settlePhotoConflict(
            entry,
            probe,
            'a foreign photo occupies this photoId — never overwritten',
          );
        }
      }

      // ── register ──
      // The try covers the REGISTER LEG ONLY (E4F.23a): the settle
      // machinery — proof promotion, consume, echo application — must run
      // outside it, or a proof-write failure would be reclassified by the
      // register catch below and the intent could be consumed without its
      // durable proof. Inside this catch every error originates from the
      // transport or the server, never from our own settlement writes.
      let res: Awaited<ReturnType<PhotoLegs['register']>>;
      try {
        res = await authed((i) =>
          legs.register({
            api: client,
            bearer: i.bearer,
            recipeId: entry.recipeId,
            photoId: entry.photoId,
            publicId: grant.publicId,
            baseRev: rev,
            signal: i.signal,
          }),
        );
      } catch (e) {
        if (isVetoed(entry)) return settlePhotoCancelled(entry);
        if (!isOwner() || isStaleSession(e)) throw staleOwnerError();
        if (e instanceof ApiError) {
          const carried = e.status === 409 ? detailsRecipe(e) : null;
          if (e.status === 409 && e.code === 'PHOTO_GENERATION_RETIRED') {
            attempt.outcome = 'retired';
            await persistPhotoIntents();
            continue; // bounded re-sign — the loop enforces MAX_SIGNS
          }
          if (e.status === 409) {
            // Examine the carried recipe against the history FIRST —
            // a late landing of an own generation IS our photo (E4F.6).
            if (carried) {
              const cls = classifyRemotePhoto(carried, entry);
              if (cls.kind === 'own') {
                attempt.outcome = 'confirmed';
                await settlePhotoAddConfirmed(
                  entry,
                  { generation: cls.generation, publicId: cls.publicId },
                  carried,
                );
                return toSyncedRecipe(carried);
              }
            }
            return settlePhotoConflict(
              entry,
              carried,
              'recipe revision moved — photo chain halted, resolve explicitly',
            );
          }
          if (e.status === 404 || e.status === 410) {
            await consumePhotoIntent(entry);
            throw new RemoteRecipeStoreError('gone', 'recipe was deleted on the server', [
              ...cache,
            ]);
          }
          if (e.status === 422) {
            // Terminal for these bytes — consume honestly, never retried.
            await consumePhotoIntent(entry);
            throw new RemoteRecipeStoreError('invalid', `server rejected the upload: ${e.code}`);
          }
          if (!isUncertain(e)) {
            await consumePhotoIntent(entry);
            throw e;
          }
        } else if (!isUncertain(e)) {
          await consumePhotoIntent(entry);
          throw e;
        }
        // Uncertain register — ONE bounded probe against the history.
        attempt.outcome = 'uncertain';
        await persistPhotoIntents();
        let after: Parameters<typeof applyItem>[0] | null;
        try {
          after = await authed((i) =>
            legs.fetchState({
              api: client,
              bearer: i.bearer,
              recipeId: entry.recipeId,
              signal: i.signal,
            }),
          );
        } catch {
          after = null;
        }
        if (!isOwner()) throw staleOwnerError();
        if (after) {
          const cls = classifyRemotePhoto(after, entry);
          if (cls.kind === 'own') {
            attempt.outcome = 'confirmed';
            await settlePhotoAddConfirmed(
              entry,
              { generation: cls.generation, publicId: cls.publicId },
              after,
            );
            return toSyncedRecipe(after);
          }
          if (cls.kind === 'foreign') {
            return settlePhotoConflict(entry, after, 'a foreign photo occupies this photoId');
          }
          // Absent is NEVER proof of non-execution (P2.2) — loop to a
          // bounded re-sign only while attempts remain; the loop's
          // pre-register revalidation re-checks before any traffic.
          continue;
        }
        return settlePhotoUnresolved(
          entry,
          'operation-unresolved',
          'register outcome unknown and the probe failed — resolve explicitly',
        );
      }
      // ── register landed — settle OUTSIDE the leg's try (E4F.23a) ──
      if (isVetoed(entry)) {
        // The register may have LANDED — apply the echo honestly
        // (never hidden), but consume as cancelled: zero further ops.
        await settleCache(() => applyItem(res.recipe));
        return settlePhotoCancelled(entry);
      }
      attempt.outcome = 'confirmed';
      await settlePhotoAddConfirmed(
        entry,
        { generation: grant.generation, publicId: grant.publicId },
        res.recipe,
      );
      return toSyncedRecipe(res.recipe);
    }
  };

  /**
   * The photo-del state machine — delete with probe reconcile
   * implementing the 4D §9 delete doctrine finally wired (E4F.15–18).
   */
  const dispatchPhotoDel = async (entry: PendingPhotoDelIntent): Promise<void> => {
    const key = photoKeyOf(entry.recipeId, entry.photoId);
    const controller = controllerFor(key);
    const signal = controller.signal;
    const authed = <T>(run: (input: { bearer: string; signal: AbortSignal }) => Promise<T>) =>
      raceAbort(
        call((bearer) => run({ bearer, signal })),
        signal,
      );

    const probeState = async (): Promise<Parameters<typeof applyItem>[0] | null> => {
      try {
        return await authed((i) =>
          legs.fetchState({
            api: client,
            bearer: i.bearer,
            recipeId: entry.recipeId,
            signal: i.signal,
          }),
        );
      } catch {
        return null;
      }
    };
    const satisfied = async (doc: Parameters<typeof applyItem>[0] | null): Promise<void> => {
      entry.settlement = 'desired-state-satisfied';
      await consumePhotoIntent(entry);
      if (doc) {
        await settleCache(() => applyItem(doc));
        ownChainRevs.set(entry.recipeId, doc.rev);
      }
      settlements.set(key, 'desired-state-satisfied');
    };

    for (;;) {
      if (isVetoed(entry)) return settlePhotoCancelled(entry);
      if (entry.state !== 'active') {
        throw new RemoteRecipeStoreError(
          'writes-blocked',
          entry.state === 'held'
            ? 'photo chain is held after a foreign-write conflict — resolve it explicitly'
            : 'photo operation awaits explicit post-restart authorization',
          [...cache],
        );
      }
      const rev = dispatchRevFor(entry);
      if (rev == null) {
        return settlePhotoConflict(
          entry,
          await probeState(),
          'the recipe moved under a foreign write — photo chain halted, resolve explicitly',
        );
      }
      try {
        await authed((i) =>
          legs.delete({
            api: client,
            bearer: i.bearer,
            recipeId: entry.recipeId,
            photoId: entry.photoId,
            baseRev: rev,
            signal: i.signal,
          }),
        );
        if (isVetoed(entry)) return settlePhotoCancelled(entry);
        // 204 — direct confirmation. Probe once for fresh state
        // (the contract carries no echo body).
        entry.settlement = 'operation-confirmed';
        const after = await probeState();
        await consumePhotoIntent(entry);
        if (after) {
          await settleCache(() => applyItem(after));
          ownChainRevs.set(entry.recipeId, after.rev);
        }
        settlements.set(key, 'operation-confirmed');
        return;
      } catch (e) {
        if (isVetoed(entry)) return settlePhotoCancelled(entry);
        if (!isOwner() || isStaleSession(e)) throw staleOwnerError();
        if (e instanceof ApiError) {
          // 404 post-commit — the photo is already absent: desired state.
          if (e.status === 404) {
            await satisfied(await probeState());
            return;
          }
          if (e.status === 410) {
            await consumePhotoIntent(entry);
            throw new RemoteRecipeStoreError('gone', 'recipe was deleted on the server', [
              ...cache,
            ]);
          }
          if (e.status === 409) {
            // Foreign write moved the rev — NEVER auto-replay (E4F.15).
            return settlePhotoConflict(
              entry,
              detailsRecipe(e),
              'recipe revision moved — delete did not apply; chain halted',
            );
          }
          if (!isUncertain(e)) {
            await consumePhotoIntent(entry);
            throw e;
          }
        } else if (!isUncertain(e)) {
          await consumePhotoIntent(entry);
          throw e;
        }
        // Uncertain — ONE bounded probe with the delete doctrine.
        const probe = await probeState();
        if (!isOwner()) throw staleOwnerError();
        if (!probe) {
          return settlePhotoUnresolved(
            entry,
            'operation-unresolved',
            'delete outcome unknown and the probe failed — resolve explicitly',
          );
        }
        const sub = probe.photos.find((x) => x.id === entry.photoId);
        if (!sub) {
          await satisfied(probe);
          return;
        }
        const probeGen = sub.publicId.slice(sub.publicId.lastIndexOf('/') + 1);
        if (probeGen !== entry.generation || probe.rev > rev) {
          // A newer replacement or a foreign write — conflicted, NO
          // auto-retry (E4F.15 — the 4D doctrine finally implemented).
          return settlePhotoConflict(
            entry,
            probe,
            'the photo was replaced or the recipe moved — delete outcome conflicted, never auto-retried',
          );
        }
        // Same generation at the fenced rev — the delete did NOT land;
        // exactly ONE verbatim replay is allowed (E4F.16), then the
        // outcome is honest either way.
        if (entry.attemptsReplayed === true) {
          return settlePhotoUnresolved(
            entry,
            'not-landed-observed',
            'delete replay did not land either — resolve explicitly',
          );
        }
        entry.attemptsReplayed = true;
        await persistPhotoIntents();
        continue;
      }
    }
  };

  const hydrateImpl = async (): Promise<HydrationResult> => {
    // Owner truth BEFORE anything (audit round 4): loadCache claims
    // the partition unconditionally once inside the lock, so entering
    // the read path at all would steal the partition from the live
    // generation. A dead generation's hydrate is fully inert — zero
    // claims, zero reads, zero writes, zero traffic.
    if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
    const pull = ++pullSeq;
    const live = () => pull === pullSeq && isOwner();
    /**
     * Terminal classification (5.2 §3.6) — owner FIRST, then pullSeq:
     * a rotated generation is `stale-owner`; a displaced one is
     * `superseded` and classifies NOTHING further — zero writeAllowed
     * mutation, zero notices, the newer hydration owns the outcome.
     * Only a genuinely LIVE failure assigns `writeAllowed=false` and
     * surfaces its typed cause (positive-control doctrine).
     */
    const classifyFailure = (e: unknown): HydrationResult => {
      if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
      if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
      writeAllowed = false;
      const cause: HydrationCause =
        e instanceof LocalPersistError
          ? 'local-persist-error'
          : e instanceof ApiError || e instanceof ApiNetworkError || e instanceof ApiTimeoutError
            ? 'sync-remote-failed'
            : isRemoteUnreachableSessionFailure(e)
              ? 'sync-remote-failed'
              : 'unknown';
      return { status: 'error', recipes: [...cache], cause };
    };
    const file = await loadCache();
    if (file === 'stale-owner') {
      // Rotation landed while waiting for the lock — nothing was
      // claimed or read; mutating dead-generation state is pointless.
      return { status: 'error', recipes: [], cause: 'stale-owner' };
    }
    if (file === 'corrupt' || file === 'timeout' || file === 'error') {
      // Generation-guarded terminal assignments (5.2 §3.6): a hydration
      // displaced while it waited for the cache read assigns nothing —
      // the living generation's write state stands.
      if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
      if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
      hydrated = true;
      writeAllowed = false;
      // The ledger is NOT verifiable from this read — unless a
      // previous successful hydrate already loaded it (its in-memory
      // state is still the verified one: a failed re-read does not
      // erase verified knowledge, it proves nothing new either way).
      if (intentsVerifiable === 'loading') intentsVerifiable = 'unknown';
      // A storage adapter failure on the READ is typed distinctly from
      // corruption/timeout — the rejection copy never claims a
      // connectivity problem for a local-storage cause.
      return file === 'error'
        ? { status: 'error', recipes: [], cause: 'local-storage-error' }
        : { status: file, recipes: [] };
    }
    hydrated = true;
    intentsVerifiable = 'ready';
    if (file) {
      cache = file.recipes;
      sinceSeq = file.sinceSeq;
      pendingWatermark = file.pendingWatermark;
      // Fully validated at parse (§4) — legacy files carry no field.
      const persisted = file.pendingIntents ?? [];
      pendingIntents = persisted.filter(
        (p): p is PendingWriteIntent =>
          p.kind !== 'create' && p.kind !== 'photo-add' && p.kind !== 'photo-del',
      );
      createIntents = persisted.filter((p): p is PendingCreateIntent => p.kind === 'create');
      // Photo intents (4F.1): anything the process died in the middle
      // of is INDISTINGUISHABLE from a cancelled op whose durable
      // write failed (P2.4-v3) — so NOTHING photo-related ever
      // auto-resumes after a restart: every non-cancelled intent
      // flips durable `recovery-pending` and waits for the explicit
      // user authorization of `resumePhotoOps`. Cancelled intents
      // keep their permanent veto exactly as persisted.
      photoIntents = persisted.filter(
        (p): p is PendingPhotoIntent => p.kind === 'photo-add' || p.kind === 'photo-del',
      );
      // DEFECTO-2 v4: migrate legacy budget-less intents (§9 — derives
      // only from the immutable attempts history, idempotent) and
      // settle recovered reservations (every `reserved` slot consumes,
      // §3 C2/C3) BEFORE the recovery-pending persist below, so both
      // mutations land in the same durable commit.
      let budgetMigrated = false;
      for (const x of photoIntents) {
        if (x.kind === 'photo-add') {
          if (migratePhotoAddBudget(x)) budgetMigrated = true;
          if (settleRecoveredReservations(x)) budgetMigrated = true;
        }
        if (x.cancelledAt == null && x.state === 'active') x.state = 'recovery-pending';
      }
      // Integrity scan BEFORE any replay (E4D.40 ext): an intent whose
      // frozen bytes no longer hash to its contentHash was altered or
      // corrupted on disk — HELD for review: zero dispatch, never
      // dropped, never confirmed. Intents are self-certifying, so one
      // corrupt intent does not condemn the others or the partition.
      corruptCreateIds = new Set();
      for (const c of createIntents) {
        if (!(await verifyCreateIntegrity(c))) corruptCreateIds.add(c.clientId);
      }
      // Persist the recovery-pending flip BEFORE any traffic — the
      // durable record must never show resumable-active after a restart.
      // Same generation discipline as the pull (5.2 §3.6): the write
      // re-evaluates the generation inside the lock, and a storage
      // failure classifies through the same typed boundary.
      if (budgetMigrated || photoIntents.some((x) => x.state === 'recovery-pending')) {
        try {
          await persistPull(live);
        } catch (e) {
          return classifyFailure(e);
        }
      }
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
      return classifyFailure(e);
    }
    // Generation-guarded terminal assignments (5.2 §3.6): the pull may
    // have been displaced during its own in-flight writes — a
    // superseded hydration assigns nothing and the newer hydration's
    // write state stands. Positive control: the LIVING hydration's
    // success does assign.
    if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
    if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
    writeAllowed = true;
    writesBlocked = false;
    // After the pull completes — ordinary creates only (E4D.38/58).
    await replayOrdinaryCreates(live);
    if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
    if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
    return { status: cache.length > 0 ? 'ready' : 'empty', recipes: [...cache] };
  };

  /**
   * Warm refresh (Phase 5.1b pull-to-refresh — audit P1.1): revalidates
   * server truth on an ALREADY-HYDRATED store WITHOUT restart semantics.
   *
   * What this path deliberately never does — all of them boot-only
   * recovery transforms, dishonest on a live store:
   *  - it never re-reads the cache file nor rebuilds the intent ledger:
   *    the in-memory ledger is authoritative (every mutation persists
   *    through the same queue), and rebuilding it would orphan the
   *    object identity in-flight photo ops consume by reference
   *    (`consumePhotoIntent` removes by identity — a rebuilt copy would
   *    survive consumption as a phantom intent and replay duplicate
   *    traffic);
   *  - it never flips `active` photo ops to `recovery-pending` — the
   *    process is alive and the ops are running;
   *  - it never re-claims the partition — this generation claimed it at
   *    boot and the claim protocol already guards staleness;
   *  - a failed pull degrades NOTHING: `writeAllowed`/`writesBlocked`
   *    are untouched because a failed revalidation proves nothing about
   *    the already-verified state.
   *
   * Queue coordination: the sync pull serializes through the SAME write
   * queue as every write/photo-op, so pull mutations never interleave
   * with write mutations. The replay of ordinary creates happens after
   * the queued segment — replayOrdinaryCreates enqueues itself, and
   * awaiting it from INSIDE the queue would self-deadlock.
   */
  const refreshImpl = async (): Promise<HydrationResult> => {
    // Owner truth BEFORE ANY fallback (audit round 4): both fallbacks
    // below enter hydrateImpl, whose read path has partition-claiming
    // side effects — the generation check precedes even them. (The
    // boot path self-guards identically; this is the required
    // defense-in-depth ordering, not redundancy.)
    if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
    // Cold store — the boot path applies; concurrent hydrates compose
    // safely by the pullSeq supersede discipline (3E generalized).
    if (!hydrated) return hydrateImpl();
    // Unverified ledger (audit P1): a hydrate whose cache read failed
    // leaves hydrated=true with absence-of-knowledge in memory — the
    // intent arrays are EMPTY BY NON-OBSERVATION, not by truth, and any
    // persist would publish that emptiness over real durable intents.
    // Verified-storage is a HARD precondition of the warm path: an
    // unverified store recovers through the safe boot read, which only
    // proceeds to sync/persist AFTER the file parses — preserving every
    // existing intent. (Unverified ⟹ no hydrate ever completed ⟹
    // writeAllowed was never granted ⟹ zero live ops can exist, so the
    // boot path's rebuild semantics are safe here.)
    if (intentsVerifiable !== 'ready') return hydrateImpl();
    const pull = ++pullSeq;
    const live = () => pull === pullSeq && isOwner();
    try {
      await enqueue(async () => {
        if (!live()) throw deadPullError();
        if (sinceSeq == null) await fullSync(live);
        else await deltaSync(live);
      });
    } catch (e) {
      // Same terminal classification as the boot path (5.2 §3.6) —
      // except the warm failure doctrine holds: a LIVE failure degrades
      // NOTHING (writeAllowed/writesBlocked untouched) because a failed
      // revalidation proves nothing about the already-verified state.
      if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
      if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
      // Pull failure mutates nothing — the warm state stays exactly as
      // verified; recovery is exclusively the next explicit gesture.
      const cause: HydrationCause =
        e instanceof LocalPersistError
          ? 'local-persist-error'
          : e instanceof ApiError || e instanceof ApiNetworkError || e instanceof ApiTimeoutError
            ? 'sync-remote-failed'
            : isRemoteUnreachableSessionFailure(e)
              ? 'sync-remote-failed'
              : 'unknown';
      return { status: 'error', recipes: [...cache], cause };
    }
    if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
    if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
    // The pull is the sanctioned unblock path (same post-pull contract
    // as hydrate): uncertain intents reconciled by observation during
    // the sync; replays below re-establish the block honestly if a
    // replayed create turns out uncertain again. Ordering matters —
    // replays re-enter guardWrites(), so the block clears first.
    writesBlocked = false;
    // Write-capability rehabilitation (audit P2): an offline boot with
    // a valid cache leaves writeAllowed=false until a pull succeeds.
    // The transition fires ONLY here — after BOTH guarantees hold:
    // storage verified (the path precondition above) AND sync
    // completed (we are past the pull). A failed or unverifiable
    // storage never reaches this line.
    writeAllowed = true;
    await replayOrdinaryCreates(live);
    if (!isOwner()) return { status: 'error', recipes: [], cause: 'stale-owner' };
    if (pull !== pullSeq) return { status: 'superseded', recipes: [] };
    return { status: cache.length > 0 ? 'ready' : 'empty', recipes: [...cache] };
  };

  return {
    hydrate: hydrateImpl,
    refresh: refreshImpl,

    save(recipe, opts?: SaveOptions) {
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
      // Create options are validated — and the binding captured — at
      // ENQUEUE: a caller mutating its opts object later changes nothing.
      const migration = opts?.migration;
      const optClientId = opts?.clientId;
      const authorize = migration?.authorize;
      const binding =
        migration != null ? { runId: migration.runId, entrySeq: migration.entrySeq } : undefined;
      if (
        (opts != null && isSyncedRecipe(recipe) && (migration != null || optClientId != null)) ||
        (optClientId != null &&
          (typeof optClientId !== 'string' || !CLIENT_ID.test(optClientId))) ||
        (migration != null && (!isValidBindingShape(binding) || typeof authorize !== 'function'))
      ) {
        return Promise.reject(
          new RemoteRecipeStoreError('invalid', 'create options fail validation'),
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
          if (binding) {
            // A migration create never degrades into an update.
            throw new RemoteRecipeStoreError(
              'invalid',
              'a migration create cannot target an existing record',
            );
          }
          intent.kind = 'update';
          intent.serverId = existing.id;
          intent.baseRev = existing.rev;
        } else {
          intent.clientId =
            optClientId ?? (CLIENT_ID.test(recipe.id) ? recipe.id : `mr-${createId()}`);
          if (createIntents.some((c) => c.clientId === intent.clientId)) {
            // The frozen intent owns this key — a new payload under the
            // same clientId would break replay identity.
            throw new RemoteRecipeStoreError(
              'writes-blocked',
              'a create for this clientId is already pending — resolve it first',
            );
          }
        }
        const fields = mutableWireFields(recipe as OwnedRecipe);
        intent.contentHash = await recipeContentHash(fields);
        if (intent.kind === 'create') {
          // Re-check after the hash await, then FREEZE + persist before
          // any traffic (E4D.38); dispatch passes the handoff gate.
          const recheck = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
          if (recheck) throw recheck;
          if (createIntents.some((c) => c.clientId === intent.clientId)) {
            throw new RemoteRecipeStoreError(
              'writes-blocked',
              'a create for this clientId is already pending — resolve it first',
            );
          }
          // ── 4F.3 (§3.3.1): freeze the creation draft's photos INTO the
          // intent BEFORE it persists — bytes staged write-once, hashes
          // bound, identities stable from the draft (D2). Migration-bound
          // creates never carry refs: migration photos transfer through
          // their own engine. The refs never ride the wire body. ──
          let photoRefs: CreatePhotoRef[] | undefined;
          const draftPhotos = binding == null ? creationPhotoInputs(recipe) : [];
          if (draftPhotos.length > 0) {
            if (draftPhotos.length > MAX_RECIPE_PHOTOS) {
              // Fail-closed at the store even if the editor regressed (E4F.52).
              throw new RemoteRecipeStoreError(
                'invalid',
                'photo capacity exceeded — a create carries at most three photos',
              );
            }
            photoRefs = [];
            for (const p of draftPhotos) {
              const originalBytes = await photoStaging.readOriginalBytes(p.fileName);
              const localContentHash = await sha256Hex(originalBytes);
              const stagingKey = `pa-${p.photoId}`;
              const existingStage = await photoStaging.readStaged(stagingKey);
              let uploadContentHash: string;
              if (existingStage != null) {
                // Write-once reuse — only when byte-identical (same photoId
                // reattached after a discard, same doctrine as addSyncedPhoto).
                uploadContentHash = await sha256Hex(existingStage);
                if (uploadContentHash !== localContentHash) {
                  throw new RemoteRecipeStoreError(
                    'invalid',
                    'the frozen payload for this photoId does not match the local copy — held',
                  );
                }
              } else {
                await photoStaging.stage(stagingKey, originalBytes);
                uploadContentHash = localContentHash;
              }
              photoRefs.push({
                photoId: p.photoId,
                fileName: p.fileName,
                localContentHash,
                uploadContentHash,
              });
            }
            // Owner/partition re-check after the freeze awaits — the refs
            // freeze before the intent persists, never the reverse.
            const freezeRecheck = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
            if (freezeRecheck) throw freezeRecheck;
          }
          const entry: PendingCreateIntent = {
            kind: 'create',
            clientId: intent.clientId!,
            fields: fields as Record<string, unknown>,
            contentHash: intent.contentHash,
            markedAt: Date.now(),
            ...(binding ? { migration: binding } : {}),
            ...(photoRefs ? { photoRefs } : {}),
          };
          // Never persist an intent that fails its own validator — it
          // would corrupt the whole partition on the next hydrate.
          if (!isValidCreateIntent(entry as unknown as Record<string, unknown>)) {
            throw new RemoteRecipeStoreError('invalid', 'create intent fails validation');
          }
          if (photoRefs) {
            // Reference coordination at INITIAL publication (§3.8.2,
            // same doctrine as the photo-add publish): the refs point at
            // local files — a file deleted between the byte freeze and
            // this commit must never end up referenced by the durable
            // intent. No separate early re-stat is needed here: the byte
            // freeze already read every original (a pre-missing file
            // fails there), so the ONLY open window is freeze → publish,
            // and it is closed by the DECISIVE check inside the guest
            // lock within persist (pendingNewPhotoRefs) — mutually
            // exclusive with any Manage-local-photos delete hold. A
            // refusal aborts BEFORE setItem: zero durable intent
            // dangling, zero CREATE traffic.
            for (const ref of photoRefs) pendingNewPhotoRefs.add(ref.fileName);
          }
          try {
            await persistCreateIntent(entry);
          } catch (e) {
            if (photoRefs) {
              for (const ref of photoRefs) pendingNewPhotoRefs.delete(ref.fileName);
            }
            throw e;
          }
          return dispatchCreate(entry, authorize, 'live');
        }
        intent.fields = fields as Record<string, unknown>;
        // Durable intent BEFORE dispatch — a crash mid-flight leaves it
        // replayable; a persistence failure aborts before any traffic.
        await persistIntent(intent);
        try {
          const { recipe: doc } = await call((b) =>
            api.update(b, intent.serverId!, { ...fields, baseRev: intent.baseRev! }),
          );
          assertOwner();
          const synced = toSyncedRecipe(doc);
          await settleCache(() => applyItem(doc));
          ownChainRevs.set(synced.id, synced.rev);
          settlements.set(synced.id, 'operation-confirmed');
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
          settlements.set(id, 'operation-confirmed');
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
            settlements.set(id, 'operation-confirmed');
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
          settlements.set(id, 'operation-confirmed');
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

    addSyncedPhoto(input) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      if (
        typeof input.recipeId !== 'string' ||
        input.recipeId.length === 0 ||
        typeof input.photoId !== 'string' ||
        !SAFE_ID.test(input.photoId) ||
        typeof input.fileName !== 'string' ||
        input.fileName.length === 0 ||
        (input.birthState != null &&
          input.birthState !== 'active' &&
          input.birthState !== 'recovery-pending')
      ) {
        return Promise.reject(
          new RemoteRecipeStoreError('invalid', 'photo-add input fails validation'),
        );
      }
      const enqueueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (enqueueGuard) return Promise.reject(enqueueGuard);
      const run = queue.then(async (): Promise<SyncedRecipe> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const recipe = cache.find((r) => r.id === input.recipeId);
        if (!recipe) {
          throw new RemoteRecipeStoreError(
            'gone',
            'recipe is no longer in the confirmed collection',
            [...cache],
          );
        }
        const blocked = recordBlocked(recipe);
        if (blocked) throw blocked;
        if (
          photoIntents.some((x) => x.recipeId === input.recipeId && x.photoId === input.photoId)
        ) {
          throw new RemoteRecipeStoreError(
            'writes-blocked',
            'a photo operation for this photoId is already pending — resolve it first',
            [...cache],
          );
        }
        // Advisory slot check at enqueue — the authoritative fail-closed
        // check runs at dispatch position inside the queue (D5).
        const live = photoIntents.filter(
          (x) => x.recipeId === input.recipeId && x.kind === 'photo-add',
        ).length;
        if (recipe.photos.length + live >= MAX_RECIPE_PHOTOS) {
          throw new RemoteRecipeStoreError(
            'invalid',
            'photo capacity reached — confirmed plus pending photos already occupy every slot',
            [...cache],
          );
        }
        // ── Byte provenance: read the local copy ONCE, freeze a staging
        // blob, hash both sides — before any persistence or traffic. ──
        const originalBytes = await photoStaging.readOriginalBytes(input.fileName);
        const localContentHash = await sha256Hex(originalBytes);
        const stagingKey = `pa-${input.photoId}`;
        const existing = await photoStaging.readStaged(stagingKey);
        let uploadContentHash: string;
        if (existing != null) {
          // Same photoId reattached after a discard — the frozen blob is
          // write-once; reuse it ONLY when it is byte-identical.
          uploadContentHash = await sha256Hex(existing);
          if (uploadContentHash !== localContentHash) {
            throw new RemoteRecipeStoreError(
              'invalid',
              'the frozen payload for this photoId does not match the local copy — held',
            );
          }
        } else {
          await photoStaging.stage(stagingKey, originalBytes);
          uploadContentHash = localContentHash;
        }
        const recheck = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (recheck) throw recheck;
        // Early re-stat (coordination §3.8.2) — cheap rejection BEFORE
        // any work. NOT authoritative: the decisive check runs inside
        // the guest lock at publish time (P1-#49) — a deletion landing
        // while this op waits for the lock is caught there.
        if (!(await photoFileExists(input.fileName).catch(() => false))) {
          throw new RemoteRecipeStoreError(
            'gone',
            'the local copy no longer exists — refusing to publish a dangling reference',
            [...cache],
          );
        }
        const chainHalted =
          haltedChainRecipes.has(input.recipeId) ||
          photoIntents.some((x) => x.recipeId === input.recipeId && x.state === 'held');
        const entry: PendingPhotoAddIntent = {
          kind: 'photo-add',
          recipeId: input.recipeId,
          photoId: input.photoId,
          fileName: input.fileName,
          mimeType: mimeOf(input.fileName),
          localContentHash,
          uploadContentHash,
          stagingKey,
          baseRev: recipe.rev,
          markedAt: Date.now(),
          attempts: [],
          revision: 0,
          budget: {
            budgetVersion: 1,
            automaticGranted: AUTOMATIC_SIGN_BUDGET,
            extensions: [],
            slots: [],
          },
          state: chainHalted ? 'held' : (input.birthState ?? 'active'),
        };
        if (!isValidPhotoIntent(entry as unknown as Record<string, unknown>)) {
          throw new RemoteRecipeStoreError('invalid', 'photo-add intent fails validation');
        }
        // Durable intent BEFORE any traffic — a persistence failure
        // aborts before the first sign (same doctrine as text writes).
        // The reference is registered for in-lock revalidation: the
        // publish commit re-checks the file's existence inside the
        // guest lock (P1-#49) and fails the write atomically if the
        // file was deleted while this op waited.
        pendingNewPhotoRefs.add(input.fileName);
        photoIntents = [...photoIntents, entry];
        try {
          await persistPhotoIntents();
        } catch (e) {
          photoIntents = photoIntents.filter((x) => x !== entry);
          pendingNewPhotoRefs.delete(input.fileName);
          throw e;
        }
        if (entry.state === 'recovery-pending') {
          // Born awaiting explicit authorization — zero traffic (4F.3).
          throw new RemoteRecipeStoreError(
            'writes-blocked',
            'photo operation awaits explicit post-restart authorization',
            [...cache],
          );
        }
        if (entry.state === 'held') {
          // Born into a halted chain (E4F.20) — durable, zero traffic,
          // explicit resolution only.
          throw new RemoteRecipeStoreError(
            'writes-blocked',
            'photo chain is held after a foreign-write conflict — resolve it explicitly',
            [...cache],
          );
        }
        return dispatchPhotoAdd(entry);
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    removeSyncedPhoto(input) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      if (
        typeof input.recipeId !== 'string' ||
        input.recipeId.length === 0 ||
        typeof input.photoId !== 'string' ||
        !SAFE_ID.test(input.photoId)
      ) {
        return Promise.reject(
          new RemoteRecipeStoreError('invalid', 'photo-del input fails validation'),
        );
      }
      const snapshot = cache.find((r) => r.id === input.recipeId);
      const subdoc = snapshot?.photos.find((x) => x.id === input.photoId);
      const run = queue.then(async (): Promise<void> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const recipe = cache.find((r) => r.id === input.recipeId);
        if (!recipe) return; // confirmed no-op — the recipe is gone locally
        const blocked = recordBlocked(recipe);
        if (blocked) throw blocked;
        const current = recipe.photos.find((x) => x.id === input.photoId);
        if (!current) return; // already absent locally — desired state
        if (
          photoIntents.some((x) => x.recipeId === input.recipeId && x.photoId === input.photoId)
        ) {
          throw new RemoteRecipeStoreError(
            'writes-blocked',
            'a photo operation for this photoId is already pending — resolve it first',
            [...cache],
          );
        }
        const binding = subdoc ?? current;
        if (typeof binding.publicId !== 'string' || binding.publicId.length === 0) {
          throw new RemoteRecipeStoreError(
            'invalid',
            'the remote photo carries no provider binding — nothing to delete remotely',
            [...cache],
          );
        }
        const publicId = binding.publicId;
        const generation = publicId.slice(publicId.lastIndexOf('/') + 1);
        const entry: PendingPhotoDelIntent = {
          kind: 'photo-del',
          recipeId: input.recipeId,
          photoId: input.photoId,
          publicId,
          generation,
          baseRev: recipe.rev,
          markedAt: Date.now(),
          state: 'active',
        };
        if (!isValidPhotoIntent(entry as unknown as Record<string, unknown>)) {
          throw new RemoteRecipeStoreError('invalid', 'photo-del intent fails validation');
        }
        photoIntents = [...photoIntents, entry];
        try {
          await persistPhotoIntents();
        } catch (e) {
          photoIntents = photoIntents.filter((x) => x !== entry);
          throw e;
        }
        return dispatchPhotoDel(entry);
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    async cancelPhotoOp(recipeId, photoId) {
      const key = photoKeyOf(recipeId, photoId);
      // 1. SYNCHRONOUS in-memory veto — before ANY await (P2.4-v3): no
      //    further leg of this op can dispatch from this instant, even
      //    if the durable write below never completes.
      cancelVetoes.add(key);
      photoAbortControllers.get(key)?.abort();
      // 2. Durable cancelledAt — IN PLACE (the op may be settling
      //    concurrently; array copies could lose the cancellation).
      const entry = photoIntents.find((x) => x.recipeId === recipeId && x.photoId === photoId);
      if (!entry) return { durable: true }; // nothing persisted — the veto is moot but harmless
      entry.cancelledAt = Date.now();
      try {
        const written = await persist();
        if (!written) throw staleOwnerError();
        return { durable: true };
      } catch {
        // 3. Durable write failed — the veto STAYS in memory for the
        //    whole session and the surface is honest: after a crash
        //    this op is indistinguishable from an interrupted active
        //    one and will recover as recovery-pending (never auto-resumed).
        undurableCancels.add(key);
        return { durable: false };
      }
    },

    resumePhotoOps(recipeId?: string) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      const run = queue.then(async (): Promise<void> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const resumable = photoIntents.filter(
          (x) =>
            x.state === 'recovery-pending' &&
            x.cancelledAt == null &&
            (recipeId == null || x.recipeId === recipeId),
        );
        for (const entry of resumable) {
          // Staging presence is part of the authorization (§3.5): a
          // missing payload settles unresolved honestly, never traffic.
          if (entry.kind === 'photo-add') {
            const staged = await photoStaging.readStaged(entry.stagingKey);
            if (staged == null) {
              entry.settlement = 'operation-unresolved';
              await persist();
              continue;
            }
            // Budget gate (DEFECTO-2 §6.2): a capped op is NOT
            // authorizable — it stays recovery-pending with only
            // discard available, never an inert resume.
            const decision = authorizeReDrive(entry, undefined);
            if (decision === 'cap-blocked') continue;
          }
          entry.state = 'active';
          entry.settlement = undefined;
          await persistPhotoIntents();
          try {
            if (entry.kind === 'photo-add') await dispatchPhotoAdd(entry);
            else await dispatchPhotoDel(entry);
          } catch {
            // Each op's own settle decides what survives — the loop
            // continues authorizing the rest.
          }
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    retryPhotoOp(recipeId, photoId, expectedRevision) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      const run = queue.then(async (): Promise<void> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const entry = photoIntents.find((x) => x.recipeId === recipeId && x.photoId === photoId);
        if (!entry) {
          throw new RemoteRecipeStoreError('no-pending', 'no persisted photo op for this photoId');
        }
        if (entry.kind === 'photo-add') {
          // Explicit-authorization gate (DEFECTO-2 §4): revision-validated
          // inside the queue — an obsolete gesture is a no-op with zero
          // effects however late it is processed; the cap refuses honestly.
          const decision = authorizeReDrive(entry, expectedRevision);
          if (decision === 'obsolete') return;
          if (decision === 'cap-blocked') {
            throw new RemoteRecipeStoreError(
              'writes-blocked',
              'sign budget cap reached — no further signs may fly for this photo; discard is the only resolution',
              [...cache],
            );
          }
        }
        // Explicit user re-drive: the stable photoId and the FULL
        // attempts history are preserved — late landings of pre-cancel
        // generations keep reconciling as our own (P2.2/P2.4).
        entry.cancelledAt = undefined;
        cancelVetoes.delete(photoKeyOf(recipeId, photoId));
        undurableCancels.delete(photoKeyOf(recipeId, photoId));
        photoAbortControllers.delete(photoKeyOf(recipeId, photoId));
        entry.state = 'active';
        entry.settlement = undefined;
        // ONE atomic commit: extension minting (when it happened),
        // revision bump and reactivation land together (§4.2).
        await persistPhotoIntents();
        if (entry.kind === 'photo-add') await dispatchPhotoAdd(entry);
        else await dispatchPhotoDel(entry);
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    discardPhotoOp(recipeId, photoId) {
      const run = queue.then(async (): Promise<{ remotePhotoPresent: boolean }> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const entry = photoIntents.find((x) => x.recipeId === recipeId && x.photoId === photoId);
        if (!entry) return { remotePhotoPresent: false };
        // LOCAL consume — cancels nothing server-side. Probe ONCE so a
        // late landing surfaces honestly (the UI can offer deleting it).
        let present = false;
        try {
          const doc = await call((bearer) =>
            legs.fetchState({ api: client, bearer, recipeId, signal: undefined }),
          );
          present = doc.photos.some((x) => x.id === photoId);
          await settleCache(() => applyItem(doc));
        } catch {
          // The probe is best-effort evidence — its failure never
          // blocks the local discard.
        }
        await consumePhotoIntent(entry);
        return { remotePhotoPresent: present };
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    resumeHeldPhotoOps(recipeId) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      const run = queue.then(async (): Promise<void> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const cur = cache.find((r) => r.id === recipeId);
        if (!cur) {
          throw new RemoteRecipeStoreError(
            'gone',
            'recipe is no longer in the confirmed collection',
          );
        }
        const held = photoIntents.filter((x) => x.recipeId === recipeId && x.state === 'held');
        // User-AUTHORIZED re-fence (P2.1): the current cache rev becomes
        // the chain base — never automatic, never a blind rebase.
        for (const entry of held) {
          entry.baseRev = cur.rev;
          entry.state = 'active';
          entry.settlement = undefined;
        }
        if (held.length > 0) await persistPhotoIntents();
        haltedChainRecipes.delete(recipeId);
        ownChainRevs.set(recipeId, cur.rev);
        for (const entry of held) {
          try {
            if (entry.kind === 'photo-add') await dispatchPhotoAdd(entry);
            else await dispatchPhotoDel(entry);
          } catch {
            // Settled per-op — the rest of the chain continues.
          }
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    discardHeldPhotoOps(recipeId) {
      const run = queue.then(async (): Promise<void> => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const held = photoIntents.filter((x) => x.recipeId === recipeId && x.state === 'held');
        for (const entry of held) {
          photoIntents = photoIntents.filter((x) => x !== entry);
        }
        if (held.length > 0) await persist();
        if (!photoIntents.some((x) => x.recipeId === recipeId && x.state === 'held')) {
          haltedChainRecipes.delete(recipeId);
        }
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    pendingPhotoOps(): PendingPhotoOp[] {
      return photoIntents.map((x) => ({
        kind: x.kind,
        recipeId: x.recipeId,
        photoId: x.photoId,
        state: x.state,
        cancelled: x.cancelledAt != null,
        ...(undurableCancels.has(photoKeyOf(x.recipeId, x.photoId))
          ? { cancelUndurable: true }
          : {}),
        ...(x.settlement ? { settlement: x.settlement } : {}),
        attempts: x.kind === 'photo-add' ? x.attempts.length : x.attemptsReplayed === true ? 1 : 0,
        markedAt: x.markedAt,
        ...(x.kind === 'photo-add' ? { fileName: x.fileName } : {}),
        ...(x.kind === 'photo-add'
          ? {
              revision: x.revision ?? 0,
              signsCommitted: signsCommitted(x),
              // §6: retry is offerable only while at least one more sign
              // could ever fly — a capped op surfaces discard-only.
              retryOfferable: signsCommitted(x) < ABSOLUTE_SIGN_CAP,
            }
          : {}),
      }));
    },

    snapshotRecipes(): SyncedRecipe[] {
      return [...cache];
    },

    intentsState(): 'loading' | 'unknown' | 'ready' {
      return intentsVerifiable;
    },

    pendingCreates(): PendingCreate[] {
      return createIntents.map((c) => ({
        clientId: c.clientId,
        markedAt: c.markedAt,
        ...(c.settlement ? { settlement: c.settlement } : {}),
        ...(c.migration ? { migration: { ...c.migration } } : {}),
        held: c.migration != null,
        conflicted: c.settlement === 'conflicted',
        corrupt: corruptCreateIds.has(c.clientId),
        photoCount: c.photoRefs?.length ?? 0,
        unresolvedAttribution: c.settlement === 'unresolved-attribution',
      }));
    },

    replayMigrationCreate(clientId: string, binding: MigrationDispatchBinding) {
      const guard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
      if (guard) return Promise.reject(guard);
      // Captured at ENQUEUE — later mutation of the caller's object is inert.
      const expected =
        binding != null ? { runId: binding.runId, entrySeq: binding.entrySeq } : null;
      const authorize = binding?.authorize;
      if (!isValidBindingShape(expected) || typeof authorize !== 'function') {
        return Promise.reject(
          new RemoteRecipeStoreError('invalid', 'migration binding fails validation'),
        );
      }
      return enqueue(async () => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const entry = createIntents.find((c) => c.clientId === clientId);
        if (!entry) {
          throw new RemoteRecipeStoreError(
            'no-pending',
            'no persisted create intent for this clientId',
          );
        }
        if (corruptCreateIds.has(clientId)) {
          // Frozen bytes fail their content hash — integrity vetoes
          // replay REGARDLESS of the authorization act (held for review).
          throw new RemoteRecipeStoreError(
            'invalid',
            'create intent bytes do not match their content hash — held, never replayed',
          );
        }
        if (!entry.migration) {
          throw new RemoteRecipeStoreError(
            'invalid',
            'ordinary create intents recover through hydrate, not the engine',
          );
        }
        if (entry.settlement === 'conflicted') {
          throw new RemoteRecipeStoreError(
            'conflict',
            'the create intent is conflicted — resolve it explicitly, never replay',
          );
        }
        // The binding must name EXACTLY the persisted run/entry — a stale
        // or foreign binding can never reauthorize the intent (held).
        if (
          entry.migration.runId !== expected.runId ||
          entry.migration.entrySeq !== expected.entrySeq
        ) {
          throw new RemoteRecipeStoreError(
            'no-pending',
            'binding does not match the persisted migration intent — held',
          );
        }
        return dispatchCreate(entry, authorize);
      });
    },

    /**
     * 4F.3 (§3.3.2): explicit attribution retry — re-dispatches the SAME
     * frozen create verbatim. This is the ONLY resolution path for an
     * `unresolved-attribution` create and it deliberately bypasses the
     * writes gate when it is the very intent blocking them: the replay
     * is idempotent by server dedup, rebases nothing, and IS the unblock
     * path. Recovery provenance — derived photo-adds born recovery-pending.
     */
    retryPendingCreate(clientId: string) {
      // Deliberately NOT guardWrites(): a writes-blocked store must still
      // resolve the blocking intent — the replay can never rebase or
      // duplicate (server dedups on the frozen clientId+hash). Owner and
      // partition guards still apply at the handoff inside dispatchCreate.
      if (!isOwner()) return Promise.reject(staleOwnerError());
      if (!hydrated) {
        return Promise.reject(
          new RemoteRecipeStoreError('not-hydrated', 'store used before hydrate()'),
        );
      }
      if (!writeAllowed) {
        return Promise.reject(
          new RemoteRecipeStoreError('write-failed', 'hydration failed — refusing to write'),
        );
      }
      const run = queue.then(async (): Promise<SyncedRecipe> => {
        if (!isOwner()) throw staleOwnerError();
        const entry = createIntents.find((c) => c.clientId === clientId);
        if (!entry) {
          throw new RemoteRecipeStoreError(
            'no-pending',
            'no persisted create intent for this clientId',
          );
        }
        if (corruptCreateIds.has(clientId)) {
          throw new RemoteRecipeStoreError(
            'invalid',
            'create intent bytes do not match their content hash — held, never replayed',
          );
        }
        if (entry.migration) {
          throw new RemoteRecipeStoreError(
            'invalid',
            'migration creates recover through the engine, never this path',
          );
        }
        if (entry.settlement === 'conflicted') {
          throw new RemoteRecipeStoreError(
            'conflict',
            'the create intent is conflicted — resolve it explicitly, never replay',
          );
        }
        return dispatchCreate(entry, undefined, 'recovery');
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    discardPendingCreate(clientId: string) {
      return enqueue(async () => {
        const queueGuard = guardWrites() ?? (!isOwner() ? staleOwnerError() : null);
        if (queueGuard) throw queueGuard;
        const entry = createIntents.find((c) => c.clientId === clientId);
        if (!entry) return;
        // LOCAL drop only — a request already in flight may still land.
        // 4F.3: discarding releases the frozen photo references — the
        // protection scan no longer binds the files, which become ordinary
        // orphans eligible for explicit user cleanup. NOTHING is deleted
        // here (D3 / retention-first): neither the originals nor the
        // staged payloads — same doctrine as every photo path.
        await settleCache(() => removeCreateIntent(entry));
      });
    },

    settlementOf(key: string): Settlement | undefined {
      return (
        pendingIntents.find((p) => p.serverId === key)?.settlement ??
        createIntents.find((c) => c.clientId === key)?.settlement ??
        settlements.get(key)
      );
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

    appendMigrationPhotoProof() {
      return Promise.reject(
        new RemoteRecipeStoreError('invalid', 'photo proofs are a guest-partition operation'),
      );
    },

    // Photo proofs are guest-partition evidence — none exist here.
    migrationPhotoProofs() {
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
          settlements.set(marked.id, 'conflicted');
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
        settlements.set(intent.serverId!, 'desired-state-satisfied');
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
    let unresolved: 'not-landed-observed' | 'operation-unresolved' = 'operation-unresolved';
    try {
      const doc = (await call((b) => api.get(b, intent.serverId!))).recipe;
      if (doc.rev === intent.baseRev) {
        // not-landed-observed — mark pendingSync; never settle failed.
        unresolved = 'not-landed-observed';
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
      settlements.set(marked.id, 'conflicted');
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
        settlements.set(intent.serverId!, 'desired-state-satisfied');
        return; // gone = desired state satisfied
      }
      // Probe failed OR record still at baseRev → unresolved: mark pendingSync.
      if (!isOwner()) throw staleOwnerError();
      const i = cache.findIndex((r) => r.id === intent.serverId);
      if (i >= 0) {
        await settleCache(() => {
          markPending(intent.serverId!, intent, unresolved);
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
