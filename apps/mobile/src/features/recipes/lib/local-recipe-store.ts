import AsyncStorage from '@react-native-async-storage/async-storage';
import { withTimeout } from '@/lib/withTimeout';
import {
  claimPartition,
  createPartitionClaim,
  holdsPartitionClaim,
  withPartitionLock,
} from '../../sync/storage-partitions';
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
/** The guest partition key — the local store's storage key IS the partition. */
export const GUEST_PARTITION_KEY = LOCAL_RECIPES_STORAGE_KEY;

/**
 * Guest-partition change notification (4D.7, P2): EVERY write of the
 * guest partition — saves, removals, migration releases, proof/receipt
 * appends — funnels through this module's persist lane, so a confirmed
 * persist is the complete signal for the owning process. The
 * notification carries no state: subscribers re-read the partition
 * themselves and fail closed on unreadable/unknown content. Listener
 * errors never propagate into the writer.
 */
const guestPartitionListeners = new Set<() => void>();

export function subscribeGuestPartition(listener: () => void): () => void {
  guestPartitionListeners.add(listener);
  return () => {
    guestPartitionListeners.delete(listener);
  };
}

function notifyGuestPartitionChanged(): void {
  for (const listener of [...guestPartitionListeners]) {
    try {
      listener();
    } catch {
      // A listener's failure never affects the write that notified it.
    }
  }
}
export const STORAGE_VERSION = 1;
const LOAD_TIMEOUT_MS = 2_000;

/** A record any RecipeStore may hold — local drafts or synced server records. */
export type StoredRecipe = OwnedRecipe;

/**
 * Typed cause of a hydration failure (Phase 5.2, design §3.6) — the
 * rejection surface is driven EXCLUSIVELY by this discriminator, never
 * inferred from error text or recipe counts:
 *  - `local-storage-error` — the durable cache could not be READ
 *    (adapter failure; `timeout`/`corrupt` carry their own status).
 *  - `local-persist-error` — the server WAS reachable, but the pulled
 *    state could not be durably recorded on this device.
 *  - `sync-remote-failed` — positively typed API/network failure during
 *    the pull; recoverable by reconnecting.
 *  - `stale-owner` — the owner binding rotated under the hydration.
 *    Session-neutral: never read as a logout.
 *  - `unknown` — none of the typed causes matched; generic honest copy.
 */
export type HydrationCause =
  'local-storage-error' | 'local-persist-error' | 'sync-remote-failed' | 'stale-owner' | 'unknown';

/** What hydrate() found — callers decide whether writes are allowed. */
export type HydrationResult =
  | { status: 'empty'; recipes: StoredRecipe[] }
  | { status: 'ready'; recipes: StoredRecipe[] }
  /** 'error' may serve the last confirmed cache (remote sync failure). */
  | { status: 'error'; recipes: StoredRecipe[]; cause?: HydrationCause }
  | { status: 'timeout' | 'corrupt'; recipes: [] }
  /**
   * A NEWER hydration of the same store instance displaced this one —
   * a typed NON-error outcome: the newer hydration owns the result.
   * Providers ignore it entirely (never committed, never a notice).
   */
  | { status: 'superseded'; recipes: [] };

/**
 * Migration binding for a create (Phase 4D.3, design §10 P1-03/P2-01):
 * the persisted `kind:'create'` intent carries `{runId, entrySeq}` and
 * is replayable ONLY through the engine; `authorize` is the synchronous
 * dispatch-position gate evaluated immediately before EVERY transport
 * handoff — only an exact `true` authorizes.
 */
export interface MigrationDispatchBinding {
  runId: string;
  entrySeq: number;
  authorize: (op: 'create') => boolean;
}

/** Create options — honored by the remote store; the guest store ignores them. */
export interface SaveOptions {
  /** Overrides the id-derived idempotency key (P2-03 `mr-` replacement). */
  clientId?: string;
  migration?: MigrationDispatchBinding;
}

export interface RecipeStore {
  hydrate(): Promise<HydrationResult>;
  /**
   * Warm revalidation for user-facing refresh gestures (Phase 5.1b).
   * Semantics differ per lane: the remote store re-runs the sync pull
   * coordinated through its write queue WITHOUT restart semantics (the
   * live intent ledger, photo-op object identities and partition claim
   * are all preserved); stores without a sync lane may omit it — the
   * caller falls back to `hydrate()`, which is safe for ledger-less
   * lanes. Implementations must never apply boot recovery transforms
   * to a live store.
   */
  refresh?(): Promise<HydrationResult>;
  /** Create or update one recipe. Returns the persisted record. */
  save(recipe: StoredRecipe, opts?: SaveOptions): Promise<StoredRecipe>;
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
  /**
   * Migration-owned compare-and-delete (Phase 4D): removes the record
   * ONLY when its `localRev` still equals `expectedLocalRev` — the
   * revision the migration entry snapshotted. Runs inside the same
   * serialized queue as saves, so no write can interleave between the
   * compare and the delete. The removal and its `releaseReceipts[]`
   * entry are committed in ONE partition write — a reader never sees
   * one without the other. The remote implementation rejects
   * `'invalid'` — `local-` ids never live there.
   */
  migrationRelease(id: string, expected: MigrationReleaseExpected): Promise<MigrationReleaseResult>;
  /**
   * Append one migration photo proof to the guest partition (4D.6, §6)
   * — serialized through the same write queue as every other mutation
   * and committed in ONE partition write. Idempotent by proof identity
   * `{runId, entrySeq, remotePhotoId, publicId}`: a re-drive never
   * duplicates. Resolves `'appended'`/`'duplicate'` on a confirmed
   * write; rejects with the store's write guarantees otherwise — a
   * caller must then treat provenance as unwritten. The remote
   * implementation rejects `'invalid'` — proofs only exist in the
   * guest partition.
   */
  appendMigrationPhotoProof(
    proof: MigrationPhotoProof,
  ): Promise<{ status: 'appended' | 'duplicate' }>;
  /**
   * The validated `migrationPhotoProofs[]` currently persisted on this
   * partition — byte-provenance evidence for the user-initiated
   * cleanup flow (4D.8). The remote store returns `[]`.
   */
  migrationPhotoProofs(): MigrationPhotoProof[];
  /**
   * The validated `releaseReceipts[]` currently persisted on this
   * partition — deletion-attribution evidence for the migration
   * journal's reconcile (4D.2). A record absent WITHOUT a matching
   * receipt is never proof of a migration-owned deletion. The remote
   * store has no guest partition and returns `[]`.
   */
  releaseReceipts(): ReleaseReceipt[];
}

/**
 * Durable deletion-attribution evidence (Phase 4D.2, §7.1): written in
 * the SAME guest-partition `setItem` as the record removal — the two
 * are atomic. A receipt attributes a deletion to the migration ONLY
 * when `runId`, `entryId`, `localId` and `expectedLocalRev` ALL match
 * the journal entry being recovered.
 */
export interface ReleaseReceipt {
  runId: string;
  entryId: string;
  localId: string;
  expectedLocalRev: number;
  at: string;
}

/**
 * Durable photo-provenance evidence (Phase 4D.6, §6): written inside
 * the GUEST PARTITION file under the partition lock BEFORE the
 * migration entry may advance to `cleanup`/`done`. The proof binds —
 * for one confirmed remote photo — the exact byte association:
 * `localContentHash` over the immutable snapshot of the ORIGINAL local
 * bytes and `uploadContentHash` over the exact frozen upload payload
 * (== localContentHash unless a dev transcode ran). A file without a
 * durable proof is never disposable (4D.8).
 */
export interface MigrationPhotoProof {
  fileName: string;
  /** sha256 of the immutable snapshot of the original local bytes. */
  localContentHash: string;
  /** sha256 of the exact frozen upload payload bytes. */
  uploadContentHash: string;
  ownerId: string;
  localId: string;
  /** Server recipe id the photo registered onto. */
  recipeId: string;
  /** The photoId on the remote recipe. */
  remotePhotoId: string;
  publicId: string;
  generation: string;
  runId: string;
  entrySeq: number;
  at: string;
}

/**
 * Proof fields are validated fully — a malformed proof fails the whole
 * file closed, like a malformed record (§6: provenance is never
 * trusted unvalidated).
 */
function isValidPhotoProof(value: unknown): value is MigrationPhotoProof {
  return (
    isRecordShape(value) &&
    typeof value.fileName === 'string' &&
    value.fileName !== '' &&
    typeof value.localContentHash === 'string' &&
    /^[0-9a-f]{64}$/.test(value.localContentHash) &&
    typeof value.uploadContentHash === 'string' &&
    /^[0-9a-f]{64}$/.test(value.uploadContentHash) &&
    typeof value.ownerId === 'string' &&
    value.ownerId !== '' &&
    typeof value.localId === 'string' &&
    value.localId.startsWith('local-') &&
    typeof value.recipeId === 'string' &&
    value.recipeId !== '' &&
    typeof value.remotePhotoId === 'string' &&
    value.remotePhotoId !== '' &&
    typeof value.publicId === 'string' &&
    value.publicId !== '' &&
    typeof value.generation === 'string' &&
    value.generation !== '' &&
    typeof value.runId === 'string' &&
    value.runId !== '' &&
    typeof value.entrySeq === 'number' &&
    Number.isInteger(value.entrySeq) &&
    value.entrySeq >= 0 &&
    typeof value.at === 'string' &&
    !Number.isNaN(Date.parse(value.at))
  );
}

/** Proof identity — a re-drive never duplicates the same provenance record. */
function proofMatches(proof: MigrationPhotoProof, candidate: MigrationPhotoProof): boolean {
  return (
    proof.runId === candidate.runId &&
    proof.entrySeq === candidate.entrySeq &&
    proof.remotePhotoId === candidate.remotePhotoId &&
    proof.publicId === candidate.publicId
  );
}

/** The fence a migration release checks before deleting (4D.1 subset). */
export interface MigrationReleaseExpected {
  /**
   * The `localRev` the migration entry captured at snapshot time —
   * `?? 0` normalization applies to the CACHED record (legacy = 0).
   */
  expectedLocalRev: number;
  /**
   * Authorization predicate supplied by the migration engine —
   * REQUIRED and synchronous: invoked at the compare boundary AND
   * re-invoked inside the partition lock immediately before the
   * `setItem` dispatch. The release proceeds ONLY when it returns
   * exactly `true` — absent, `false`, a throw or a non-`true` result
   * (a Promise from an incorrect async callback included) → `'held'`,
   * zero writes.
   */
  authorize: (op: 'release') => boolean;
  /**
   * The receipt identity the migration engine binds this release to —
   * REQUIRED: `{runId, entryId, localId, expectedLocalRev}` must match
   * the record being released (`localId === id`, `expectedLocalRev`
   * === the fence above); a missing or mismatched receipt fails closed
   * as `'held'` — an unattributed deletion is never committed.
   */
  receipt: { runId: string; entryId: string; localId: string; expectedLocalRev: number };
}

export interface MigrationReleaseResult {
  /**
   * `'released'` — the record was deleted and persisted WITH its
   *                receipt, or the record is absent AND a persisted
   *                receipt matches ALL of `{runId, entryId, localId,
   *                expectedLocalRev}` (the deletion already committed
   *                — idempotent re-entry).
   * `'absent'`   — the record is gone already with NO matching
   *                receipt: ownership unattributable, never a
   *                migration-owned-deletion claim (§7.5
   *                `record-absent` → `release-uncertain`, HELD).
   * `'edited'`   — `localRev` moved since the snapshot: nothing
   *                deleted (the engine maps this to `review`).
   * `'held'`     — `authorize('release')` vetoed, or the receipt
   *                binding was missing/mismatched: record, photos and
   *                favorites untouched.
   */
  released: 'released' | 'absent' | 'edited' | 'held';
}

export class LocalRecipeStoreError extends Error {
  constructor(
    public readonly reason:
      | 'not-hydrated'
      | 'write-failed'
      | 'write-uncertain'
      | 'writes-blocked'
      | 'no-pending'
      | 'invalid'
      /** Edit fence on a record that no longer exists (released/deleted). */
      | 'released'
      /** Edit fence mismatch — or a create colliding with a present id. */
      | 'stale-revision'
      /** A newer store generation claimed the partition mid-write. */
      | 'stale-owner',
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
  releaseReceipts?: unknown[];
  migrationPhotoProofs?: unknown[];
}

function isRecordShape(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Receipt fields are validated fully — a malformed receipt fails the
 * whole file closed, like a malformed record (§7.1: a receipt is
 * never trusted unvalidated).
 */
function isValidReleaseReceipt(value: unknown): value is ReleaseReceipt {
  return (
    isRecordShape(value) &&
    typeof value.runId === 'string' &&
    value.runId !== '' &&
    typeof value.entryId === 'string' &&
    value.entryId !== '' &&
    typeof value.localId === 'string' &&
    value.localId.startsWith('local-') &&
    typeof value.expectedLocalRev === 'number' &&
    Number.isInteger(value.expectedLocalRev) &&
    value.expectedLocalRev >= 0 &&
    typeof value.at === 'string' &&
    !Number.isNaN(Date.parse(value.at))
  );
}

/** ALL four fields must match — partial matches attribute nothing (§7.1). */
function receiptMatches(
  receipt: ReleaseReceipt,
  expected: { runId: string; entryId: string; localId: string; expectedLocalRev: number },
): boolean {
  return (
    receipt.runId === expected.runId &&
    receipt.entryId === expected.entryId &&
    receipt.localId === expected.localId &&
    receipt.expectedLocalRev === expected.expectedLocalRev
  );
}

/**
 * Sentinel for a timed-out read — deliberately NOT null, so a hung
 * AsyncStorage call can never masquerade as "nothing stored".
 */
const LOAD_TIMEOUT = Symbol('load-timeout');

/**
 * Internal signal: the release's `authorize` predicate was revoked at
 * the storage-dispatch boundary (inside the partition lock). Never
 * surfaces to callers — `migrationRelease` maps it to `'held'`.
 */
class ReleaseHeldError extends Error {
  constructor() {
    super('release vetoed at the storage-dispatch boundary');
    this.name = 'ReleaseHeldError';
  }
}

/**
 * Evaluates the release authorization — ONLY `=== true` authorizes.
 * An absent/non-function predicate, a `false`, a throw or any other
 * value fails closed. A thenable result (an incorrect async callback)
 * is never authorized AND its rejection is swallowed — nothing may
 * reject unhandled because a caller violated the sync contract.
 */
function isReleaseAuthorized(expected: MigrationReleaseExpected): boolean {
  if (typeof expected.authorize !== 'function') return false;
  let verdict: unknown;
  try {
    verdict = expected.authorize('release');
  } catch {
    return false;
  }
  if (verdict === true) return true;
  if (verdict != null && typeof (verdict as Promise<unknown>).then === 'function') {
    (verdict as Promise<unknown>).then(undefined, () => {});
  }
  return false;
}

/**
 * The receipt binding must name THIS release exactly — a missing or
 * mismatched binding fails closed: an unattributed deletion is never
 * committed (§7.1).
 */
function receiptBinds(
  receipt: MigrationReleaseExpected['receipt'],
  id: string,
  localRev: number,
): boolean {
  return (
    receipt != null &&
    typeof receipt === 'object' &&
    typeof receipt.runId === 'string' &&
    receipt.runId !== '' &&
    typeof receipt.entryId === 'string' &&
    receipt.entryId !== '' &&
    receipt.localId === id &&
    receipt.expectedLocalRev === localRev
  );
}

/**
 * Recognizes ONLY a well-formed file of this storage version: correct
 * structure, every record passing validateStoredRecipe, unique ids.
 * Anything else returns null — unrecognizable content (bad version,
 * wrong shape, invalid records) can prove neither that a write landed
 * nor that it failed.
 */
function parseStoredRecipes(raw: string): {
  recipes: LocalRecipe[];
  releaseReceipts: ReleaseReceipt[];
  migrationPhotoProofs: MigrationPhotoProof[];
} | null {
  try {
    const parsed = JSON.parse(raw) as StoredFile;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.version !== STORAGE_VERSION ||
      !Array.isArray(parsed.recipes) ||
      !parsed.recipes.every((r) => validateStoredRecipe(r) !== null) ||
      // Duplicate recipe ids would silently overwrite each other.
      new Set(parsed.recipes.map((r) => (r as LocalRecipe).id)).size !== parsed.recipes.length ||
      // Receipts are validated fully — a malformed one fails the
      // whole file closed (a receipt is never trusted unvalidated).
      (parsed.releaseReceipts != null &&
        (!Array.isArray(parsed.releaseReceipts) ||
          !parsed.releaseReceipts.every(isValidReleaseReceipt))) ||
      // Proofs are validated fully too — provenance is never trusted
      // unvalidated (§6).
      (parsed.migrationPhotoProofs != null &&
        (!Array.isArray(parsed.migrationPhotoProofs) ||
          !parsed.migrationPhotoProofs.every(isValidPhotoProof)))
    ) {
      return null;
    }
    return {
      recipes: parsed.recipes as LocalRecipe[],
      releaseReceipts: (parsed.releaseReceipts ?? []) as ReleaseReceipt[],
      migrationPhotoProofs: (parsed.migrationPhotoProofs ?? []) as MigrationPhotoProof[],
    };
  } catch {
    return null;
  }
}

/**
 * Fresh re-read of the guest partition file (Phase 4D.5, §5 step 1) —
 * the migration engine's snapshot publication must never trust a stale
 * hydrated copy. Pure read+parse, NO lock acquisition and NO mutation:
 * callers must hold the guest partition lock (`withPartitionLock(
 * GUEST_PARTITION_KEY)`) for the read→publish interleaving discipline
 * — invoked outside the lock it is just a racy read.
 *
 * Discriminated result: `'empty'` (no file — provably nothing stored),
 * `'ready'` (validated records+receipts), `'unreadable'` (missing,
 * unparseable or malformed bytes — unknown state, never proof of
 * anything: fail closed).
 */
export async function readGuestPartitionFile(storage: {
  getItem(key: string): Promise<string | null>;
}): Promise<
  | {
      status: 'ready';
      recipes: LocalRecipe[];
      releaseReceipts: ReleaseReceipt[];
      migrationPhotoProofs: MigrationPhotoProof[];
    }
  | { status: 'empty' }
  | { status: 'unreadable' }
> {
  let raw: string | null;
  try {
    raw = await storage.getItem(LOCAL_RECIPES_STORAGE_KEY);
  } catch {
    return { status: 'unreadable' };
  }
  if (raw == null) return { status: 'empty' };
  const parsed = parseStoredRecipes(raw);
  if (parsed == null) return { status: 'unreadable' };
  return {
    status: 'ready',
    recipes: parsed.recipes,
    releaseReceipts: parsed.releaseReceipts,
    migrationPhotoProofs: parsed.migrationPhotoProofs,
  };
}

export function createLocalRecipeStore(storage: StorageAdapter = AsyncStorage): RecipeStore {
  /** This generation's claim on the guest partition — set at hydrate. */
  const writerToken = createPartitionClaim('local-store-writer');
  let hydrated = false;
  let writeAllowed = false;
  // Set once a write's landing can neither be confirmed nor disproven:
  // the committed cache may no longer match the persisted file, so a
  // candidate built on it could silently resurrect a deleted recipe or
  // drop one that secretly landed. Mutations stay refused until a
  // fresh, reliable hydrate() — conservative by design.
  let writesBlocked = false;
  let cache: LocalRecipe[] = [];
  // Durable deletion-attribution evidence — persisted alongside the
  // records in the SAME file so removal+receipt is ONE atomic write.
  let receipts: ReleaseReceipt[] = [];
  // Durable photo-provenance evidence (4D.6) — same file, same write
  // serialization; a proof never exists without the partition write.
  let proofs: MigrationPhotoProof[] = [];
  // The exact bytes of the last confirmed persisted state — null when
  // the known state is "no file" (empty hydration, before any write).
  // Reconciliation is byte-exact: only what we provably know counts.
  let lastConfirmedRaw: string | null = null;
  // Serializes every mutation — ordering guaranteed under concurrency.
  let queue: Promise<void> = Promise.resolve();

  function serialize(
    recipes: LocalRecipe[],
    releaseReceipts: ReleaseReceipt[] = receipts,
    migrationPhotoProofs: MigrationPhotoProof[] = proofs,
  ): string {
    const payload: StoredFile = {
      version: STORAGE_VERSION,
      recipes,
      releaseReceipts,
      migrationPhotoProofs,
    };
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
  async function persistCandidate(
    candidate: LocalRecipe[],
    /** Optional release authorization — re-validated inside the lock. */
    authorize?: () => void,
    /** Receipt set to persist — defaults to the current one. */
    nextReceipts: ReleaseReceipt[] = receipts,
    /** Proof set to persist — defaults to the current one. */
    nextProofs: MigrationPhotoProof[] = proofs,
  ): Promise<void> {
    const expectedRaw = serialize(candidate, nextReceipts, nextProofs);
    await withPartitionLock(GUEST_PARTITION_KEY, async () => {
      // A newer store generation claimed the partition — this persist
      // is skipped entirely: a stale generation's write may never
      // clobber the freshest claimed state (never silently durable).
      if (!holdsPartitionClaim(GUEST_PARTITION_KEY, writerToken)) {
        throw new LocalRecipeStoreError(
          'stale-owner',
          'guest partition superseded by a newer store generation',
        );
      }
      // Authorization is RE-validated at the real dispatch boundary:
      // a revocation landing while this op waited on the partition
      // lock must veto the write before any bytes move. Once setItem
      // IS dispatched its outcome is real or uncertain — never
      // assumed cancelled.
      if (authorize) {
        try {
          authorize();
        } catch {
          throw new ReleaseHeldError();
        }
      }
      try {
        await storage.setItem(LOCAL_RECIPES_STORAGE_KEY, expectedRaw);
        lastConfirmedRaw = expectedRaw;
        notifyGuestPartitionChanged();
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
          notifyGuestPartitionChanged();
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
    });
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
      // Hydrate claims the partition inside the lock: a stale
      // generation's in-flight write can only queue BEFORE this claim
      // (and land, consistent) or AFTER it (and be skipped in
      // persistCandidate's claimant check).
      return withPartitionLock(GUEST_PARTITION_KEY, async () => {
        claimPartition(GUEST_PARTITION_KEY, writerToken);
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
          receipts = [];
          lastConfirmedRaw = null;
          return { status: 'empty', recipes: [] };
        }
        const parsedFile = parseStoredRecipes(raw);
        if (parsedFile == null) {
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
              bad >= 0
                ? `recipes[${bad}] → ${explainStoredRecipe(parsed?.recipes?.[bad])}`
                : 'shape'
            }`,
          );
          writeAllowed = false;
          return { status: 'corrupt', recipes: [] };
        }
        cache = parsedFile.recipes;
        receipts = parsedFile.releaseReceipts;
        proofs = parsedFile.migrationPhotoProofs;
        writeAllowed = true;
        writesBlocked = false;
        lastConfirmedRaw = raw;
        return { status: 'ready', recipes: [...cache] };
      });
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
        // Create-vs-edit is decided by the presence of the editor's
        // fence on the wire record (the draft propagates `localRev`
        // iff `editBase` exists), NEVER by truthiness — a normalized
        // legacy base of 0 is still an edit (Phase 4D §7.4).
        const editing = (recipe as LocalRecipe).localRev != null;
        if (editing) {
          if (index < 0) {
            // The record was released (migration) or deleted while the
            // editor held it — resurrecting it would create a zombie
            // duplicate. The draft survives; the caller may offer a
            // "guardar como copia" (fresh id → clean create).
            throw new LocalRecipeStoreError(
              'released',
              'the record no longer exists — released or deleted since the editor opened',
            );
          }
          if ((cache[index]!.localRev ?? 0) !== (recipe as LocalRecipe).localRev) {
            throw new LocalRecipeStoreError(
              'stale-revision',
              'the record changed since the editor opened — save rejected to protect the newer write',
            );
          }
        } else if (index >= 0) {
          // A create-path save colliding with a present id is
          // ambiguous — fail closed instead of silently rebasing.
          throw new LocalRecipeStoreError(
            'stale-revision',
            'a record with this id already exists — open the editor to change it',
          );
        }
        // localRev is the store-managed local fencing token (Phase 4D
        // compare-and-delete): bumped on EVERY persisted save, seeded at
        // 1 on first write; persisted records always carry >= 1.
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

    releaseReceipts() {
      // Copies — callers never mutate the committed evidence.
      return receipts.map((r) => ({ ...r }));
    },

    migrationPhotoProofs() {
      return proofs.map((p) => ({ ...p }));
    },

    appendMigrationPhotoProof(proof) {
      const guardError = guardWrites();
      if (guardError) return Promise.reject(guardError);
      if (!isValidPhotoProof(proof)) {
        return Promise.reject(
          new LocalRecipeStoreError('invalid', 'photo proof fails validation — never persisted'),
        );
      }
      const run = queue.then(async () => {
        const queueGuard = guardWrites();
        if (queueGuard) throw queueGuard;
        // Idempotent by identity — a re-drive after a crash between the
        // partition write and the journal marking never duplicates.
        if (proofs.some((p) => proofMatches(p, proof))) {
          return { status: 'duplicate' as const };
        }
        const nextProofs = [...proofs, { ...proof }];
        // The proof rides the SAME serialized partition write every
        // other mutation uses — the candidate carries the current
        // recipes/receipts verbatim, so a proof append can never
        // clobber concurrent record state.
        await persistCandidate(cache, undefined, receipts, nextProofs);
        proofs = nextProofs;
        return { status: 'appended' as const };
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },

    migrationRelease(id, expected) {
      const guardError = guardWrites();
      if (guardError) return Promise.reject(guardError);
      const run = queue.then(async () => {
        const queueGuard = guardWrites();
        if (queueGuard) throw queueGuard;
        // Authorization runs INSIDE the serialized queue position,
        // after the compares pass and before the storage write is
        // dispatched — a veto holds the release, touching nothing.
        const index = cache.findIndex((r) => r.id === id);
        if (index < 0) {
          // NO ownership claim: bare absence never proves a
          // migration-owned deletion. Only a persisted receipt whose
          // {runId, entryId, localId, expectedLocalRev} ALL match the
          // caller's binding attributes the deletion to this
          // migration (idempotent re-entry → 'released').
          if (
            receiptBinds(expected.receipt, id, expected.expectedLocalRev) &&
            receipts.some((r) => receiptMatches(r, expected.receipt))
          ) {
            return { released: 'released' as const };
          }
          return { released: 'absent' as const };
        }
        const current = cache[index]!;
        if ((current.localRev ?? 0) !== expected.expectedLocalRev) {
          return { released: 'edited' as const };
        }
        // Authorization is explicit and synchronous — only an
        // authorize('release') === true verdict may proceed. The
        // receipt binding must name THIS release exactly — a missing
        // or mismatched binding can never produce an attributed
        // deletion.
        if (
          !receiptBinds(expected.receipt, id, expected.expectedLocalRev) ||
          !isReleaseAuthorized(expected)
        ) {
          return { released: 'held' as const };
        }
        const candidate = cache.filter((r) => r.id !== id);
        // Removal + receipt ride the SAME candidate write — a reader
        // can never observe one without the other (§7.1 atomicity).
        const nextReceipts = [...receipts, { ...expected.receipt, at: new Date().toISOString() }];
        try {
          // The predicate is re-invoked inside the partition lock,
          // immediately before setItem dispatches — a revocation
          // landing while this release waited on the lock vetoes
          // here. The check rides the SAME lock hold as the write
          // (the partition lock is not reentrant — never acquire it
          // twice).
          await persistCandidate(
            candidate,
            () => {
              if (!isReleaseAuthorized(expected)) throw new ReleaseHeldError();
            },
            nextReceipts,
          );
        } catch (e) {
          // A held release leaves NOTHING behind: cache, persisted
          // bytes and confirmations all untouched.
          if (e instanceof ReleaseHeldError) return { released: 'held' as const };
          throw e;
        }
        cache = candidate;
        receipts = nextReceipts;
        return { released: 'released' as const };
      });
      queue = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
  };
}
