import * as Crypto from 'expo-crypto';
import {
  GUEST_PARTITION_KEY,
  readGuestPartitionFile,
  type MigrationPhotoProof,
  type RecipeStore,
} from '../recipes/lib/local-recipe-store';
import { RemoteRecipeStoreError, type RemoteRecipeStore } from '../recipes/lib/remote-recipe-store';
import { mutableWireFields, recipeContentHash } from '../recipes/lib/sync-client';
import { withPartitionLock } from './storage-partitions';
import type { FavoritesStore } from '../recipes/lib/favorites-store';
import type {
  MigrationEntry,
  MigrationJournal,
  MigrationPhoto,
  MigrationRun,
} from './migration-journal';
import type { LocalRecipe } from '../recipes/data/local-recipe';
import { MigrationJournalError, TERMINAL_ENTRY_STATUSES } from './migration-journal';
import { generationOfPublicId } from './recipe-photo-transfer';
import { ApiError } from '@/lib/api-client';

/**
 * MigrationEngine — Phase 4D.5 (design §5, §7, §10).
 *
 * Drives the per-entry lifecycle of one owner's migration run over the
 * already-merged foundations:
 *
 * ```
 * queued → snapshotted → dispatched → created → photos → cleanup → done
 *              │             │                     (4D.6)     │
 *              └─ review ◀───┴── conflicted/deferred/uncertain ┘
 * ```
 *
 * Invariants enforced here (the seams enforce their own):
 *
 *  - ZERO remote writes before explicit consent — `startMigration` is
 *    the user act; consent+batch commit atomically inside the guest
 *    partition lock (P1-02), and the same act mints live runtime
 *    authorization. Nothing else in this module can produce traffic.
 *  - Snapshot publication is guest-lock → journal-lock ordered, reads
 *    the record FRESH from the partition (never a stale hydrated copy)
 *    and revalidates owner + journal + consent + live authz + run +
 *    entry inside the journal serialization — a veto publishes nothing
 *    (§5 step 1). Edits landing while the entry is still pre-freeze
 *    REFRESH the snapshot at dispatch preparation (E4D.22); once
 *    `dispatchedIntent` is persisted the bytes are frozen forever
 *    (E4D.23).
 *  - Create attribution: ONLY the frozen replay's server verdict —
 *    echo/replayed → `created`; 409 → `conflicted`; 410 → `deferred`;
 *    uncertain → `uncertain`. A GET/feed hit NEVER advances an entry
 *    (§5 P1-02).
 *  - Entries carrying photos transition `created → photos` and HOLD
 *    there in 4D.5: the transfer is 4D.6 — the local record is never
 *    released and its files stay protected by the non-terminal entry
 *    (§7.2). The explicit user act `finishWithoutPhotos` (E4D.45) is
 *    the only way past.
 *  - Cleanup is compare-and-delete with receipt binding + per-step
 *    authorization: a committed record deletion NEVER carries
 *    authorization to the favorite step (§7.1 case 4).
 *  - Post-abort hold: once abort lands (or is pending) every step
 *    vetoes; late outcomes are journaled as `lastObservedOutcome`
 *    evidence ONLY — no transition, no cleanup (E4D.68/77).
 *
 * NOT implemented here by design: photo transfer (4D.6), UI (4D.7),
 * manual photo cleanup (4D.8), the provider wiring.
 */

export class MigrationEngineError extends Error {
  constructor(
    public readonly reason:
      | 'stale-owner'
      | 'not-hydrated'
      | 'no-run'
      | 'empty-batch'
      | 'unreadable-partition'
      | 'intents-unresolved'
      | 'intents-unverified'
      | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'MigrationEngineError';
  }
}

export interface MigrationEngineDeps {
  /** Owner-bound journal instance — already hydrated by the caller. */
  journal: MigrationJournal;
  /** The migration-owned guest store (claims the partition while authed). */
  localStore: RecipeStore;
  /** Owner-bound remote store carrying the durable create intents. */
  remoteStore: RemoteRecipeStore;
  /** The serialized favorites seam (§7.3). */
  favorites: FavoritesStore;
  /** Guest partition storage adapter — the SAME one the local store uses. */
  storage: { getItem(key: string): Promise<string | null> };
  /** Owner binding check — re-evaluated at every boundary (§12). */
  isOwner: () => boolean;
  /**
   * Photo transfer seams (Phase 4D.6) — when absent, entries hold in
   * `photos` exactly as in 4D.5. Production wiring binds the granular
   * `recipe-photo-transfer` steps + `migration-photo-staging`.
   */
  photos?: MigrationPhotoDeps;
}

/** Transport + provenance seams the photo driver consumes (4D.6, §6). */
export interface MigrationPhotoDeps {
  transfer: {
    sign(input: { recipeId: string; photoId: string; signal?: AbortSignal }): Promise<{
      url: string;
      fields: Record<string, string>;
      publicId: string;
      generation: string;
    }>;
    upload(input: {
      url: string;
      fields: Record<string, string>;
      file: { uri: string; name: string; mimeType: string };
      signal?: AbortSignal;
    }): Promise<void>;
    register(input: {
      recipeId: string;
      photoId: string;
      publicId: string;
      baseRev: number;
      signal?: AbortSignal;
    }): Promise<{ recipe: { id: string; rev: number; photos: unknown }; replayed: boolean }>;
    /** Read-only reconcile probe — may run even for a revoked run. */
    getRecipe(input: {
      recipeId: string;
      signal?: AbortSignal;
    }): Promise<{ id: string; rev: number; photos: unknown }>;
  };
  staging: {
    readOriginalBytes(fileName: string): Promise<Uint8Array>;
    stage(blobKey: string, bytes: Uint8Array): Promise<void>;
    readStaged(blobKey: string): Promise<Uint8Array | null>;
    stagedUri(blobKey: string): string;
    /**
     * Removes a staged blob. Resolves `true` only when the key is
     * CONFIRMED absent (deleted, or never written); `false` when the
     * outcome is uncertain — implementations must never throw. The
     * orphan reconciler treats an unconfirmed discard as unresolved
     * state: no new attempt may be created while it persists, so
     * staging can never accumulate beyond what signed grants already
     * wrote (§6 lifecycle).
     */
    discard(blobKey: string): Promise<boolean>;
    /**
     * Enumerates every staged blob key — the restart-safe orphan
     * reconciliation input (§6 lifecycle): after process death the
     * journal is the only durable truth, and any key not referenced by
     * a journaled attempt (nor held by a live uncertain binding) can
     * never back a registration again. Never discarded while journal
     * integrity is unknown.
     */
    listStaged(): Promise<readonly string[]>;
  };
  /** sha256 hex over exact bytes. */
  sha256(bytes: Uint8Array): Promise<string>;
  /**
   * Dev JPEG→PNG transcode — present ONLY when
   * `EXPO_PUBLIC_PHOTO_UPLOAD_FORMAT=png` (§6 P2-03). Reads the
   * immutable staged snapshot, never the mutable original.
   */
  transcodeToPng?(input: { snapshotRef: string }): Promise<Uint8Array>;
  /** Clock for attempt timestamps — injectable for determinism. */
  now?(): number;
}

/** Progress surface slice — truthful counts for the UI (E4D.48 input). */
export interface MigrationProgress {
  decision: string;
  runId: string | null;
  total: number;
  done: number;
  /** seq of the first non-terminal entry, if any. */
  current: number | null;
  review: number[];
  conflicted: number[];
  deferred: number[];
  /** Non-terminal entries held (photos pending / cleanup held / uncertain). */
  held: number[];
}

const MIGRATED_SOURCE = { type: 'migrated' } as const;

type EntryStatus = MigrationEntry['status'];

/** States in which a frozen create may legitimately (re)dispatch. */
const CREATE_ALLOWED: ReadonlySet<EntryStatus> = new Set(['dispatched', 'uncertain']);
const RELEASE_ALLOWED: ReadonlySet<EntryStatus> = new Set(['cleanup']);
const PHOTO_ALLOWED: ReadonlySet<EntryStatus> = new Set(['photos']);

/** Per-photo attempt cap (§6) — no endless re-sign loop, bounded orphan noise. */
export const MAX_PHOTO_ATTEMPTS = 3;

/**
 * Photo failure codes after which a retry can never succeed with the
 * same deterministic bytes — the photo holds `pending` with evidence
 * until the user resolves it ("sin fotos" or a later re-run).
 */
const TERMINAL_PHOTO_ERRORS: ReadonlySet<string> = new Set([
  'unsupported-format',
  'upload-invalid',
  'upload-rejected',
  'provenance-undemonstrable',
  'attempts-exhausted',
]);

export function createMigrationEngine(deps: MigrationEngineDeps) {
  const { journal, localStore, remoteStore, favorites, storage, isOwner } = deps;
  const photosDeps = deps.photos;

  // ── Authorization predicate (§10 P2-01) ────────────────────────────
  // Synchronous and re-evaluated at EVERY boundary: owner binding,
  // journal parses + consent accepted + run alive (not aborted/done,
  // no abort in flight), live runtime authorization, exact entry
  // binding and the operation-specific allowed entry state.
  function authorizeOp(
    op:
      'create' | 'release' | 'release-favorite' | 'photo-sign' | 'photo-upload' | 'photo-register',
    runId: string,
    entrySeq: number,
  ): boolean {
    if (!isOwner()) return false;
    const snap = journal.snapshot();
    if (!snap.hydrated || snap.quarantined || snap.doc == null) return false;
    if (!snap.liveAuthorization) return false;
    if (snap.abortRequested) return false;
    // Synchronous terminal veto: abortMigration fires the run controller
    // BEFORE the journal write commits — a not-yet-dispatched handoff is
    // vetoed immediately, never with pre-abort authorization (§6).
    if (runAbort != null && runAbort.runId === runId && runAbort.controller.signal.aborted) {
      return false;
    }
    const doc = snap.doc;
    if (doc.consent !== 'accepted' || doc.run == null) return false;
    if (doc.run.id !== runId) return false;
    if (doc.run.abortedAt != null || doc.run.doneAt != null) return false;
    const entry = doc.run.entries.find((e) => e.seq === entrySeq);
    if (!entry) return false;
    if (op === 'create') return CREATE_ALLOWED.has(entry.status);
    if (op === 'photo-sign' || op === 'photo-upload' || op === 'photo-register') {
      return PHOTO_ALLOWED.has(entry.status);
    }
    return RELEASE_ALLOWED.has(entry.status);
  }

  function currentRun(): { run: MigrationRun } | null {
    const snap = journal.snapshot();
    if (!snap.hydrated || snap.quarantined) return null;
    const doc = snap.doc;
    if (doc == null || doc.consent !== 'accepted' || doc.run == null) return null;
    return { run: doc.run };
  }

  function entryOf(run: MigrationRun, seq: number): MigrationEntry | undefined {
    return run.entries.find((e) => e.seq === seq);
  }

  /**
   * Transition under authorization, evidence on veto — the ONLY two
   * ways an entry may be written. A guarded transition vetoed because
   * the run died mid-flight NEVER writes the transition: the outcome
   * is journaled as `lastObservedOutcome` evidence instead (E4D.68/77).
   */
  async function transitionOrEvidence(
    runId: string,
    seq: number,
    patch: Parameters<MigrationJournal['updateEntry']>[2],
    evidenceOutcome: string,
  ): Promise<'transitioned' | 'evidence'> {
    try {
      await journal.updateEntry(runId, seq, patch, {
        requireLiveRun: true,
        requireAuthz: true,
      });
      return 'transitioned';
    } catch (e) {
      if (
        e instanceof MigrationJournalError &&
        (e.reason === 'held' || e.reason === 'stale-owner')
      ) {
        try {
          await journal.updateEntry(runId, seq, { lastObservedOutcome: evidenceOutcome }, {});
        } catch {
          // Evidence is best-effort — a dead journal surfaces through refresh.
        }
        return 'evidence';
      }
      throw e;
    }
  }

  // ── Step 1: snapshot publication (§5, 4D.4r2) ──────────────────────
  // Guest-partition lock FIRST, journal lock inside — the global order.
  // Re-reads the record FRESH, captures favorite membership + photo
  // obligations, merge-writes the journal inside ITS serialization.
  // Returns the freshly published entry state, or null when held.
  async function captureSnapshot(run: MigrationRun, entry: MigrationEntry): Promise<boolean> {
    return withPartitionLock(GUEST_PARTITION_KEY, async () => {
      if (!isOwner()) throw new MigrationEngineError('stale-owner', 'owner binding lost');
      const fresh = await readGuestPartitionFile(storage);
      if (fresh.status === 'unreadable') {
        // Unknown partition state — never guess at snapshot data.
        await journal
          .updateEntry(
            run.id,
            entry.seq,
            { lastError: { code: 'partition-unreadable', at: Date.now() } },
            {},
          )
          .catch(() => {});
        return false;
      }
      const record =
        fresh.status === 'ready' ? fresh.recipes.find((r) => r.id === entry.localId) : undefined;
      if (record == null) {
        // The user deleted the record before its snapshot — nothing to
        // migrate, nothing to release. Surfaced as review for explicit
        // resolution; photo files are ordinary orphans (retained).
        await journal
          .updateEntry(
            run.id,
            entry.seq,
            {
              status: 'review',
              lastError: { code: 'record-absent-at-snapshot', at: Date.now() },
            },
            { requireLiveRun: true, requireAuthz: true },
          )
          .catch(() => {});
        return false;
      }
      // Favorite membership at snapshot — a raced toggle is caught at
      // release time by the fence (P2-01); unresolvable membership
      // holds the publication (never guesses).
      const favRead = await favorites.readFavorites();
      if (favRead.status !== 'ok') {
        await journal
          .updateEntry(
            run.id,
            entry.seq,
            { lastError: { code: 'favorites-unreadable', at: Date.now() } },
            {},
          )
          .catch(() => {});
        return false;
      }
      const favoriteAtSnapshot = favRead.set.has(entry.localId);
      const fields = mutableWireFields({
        ...record,
        source: MIGRATED_SOURCE,
        favorite: favoriteAtSnapshot,
      } as Parameters<typeof mutableWireFields>[0]);
      const snapshotHash = await recipeContentHash(fields);
      // Photo obligations journal with the snapshot — the filenames
      // become protected the instant this write lands (§7.2, 4D.4r1).
      const photos =
        record.photos.length > 0
          ? record.photos.map((p) => ({
              photoId: p.id,
              fileName: p.fileName,
              state: 'pending' as const,
            }))
          : undefined;
      try {
        await journal.updateEntry(
          run.id,
          entry.seq,
          {
            status: 'snapshotted',
            snapshot: { ...record },
            snapshotLocalRev: record.localRev ?? 0,
            snapshotHash,
            favoriteAtSnapshot,
            ...(photos ? { photos } : {}),
          },
          { requireLiveRun: true, requireAuthz: true },
        );
        return true;
      } catch (e) {
        if (e instanceof MigrationJournalError && e.reason === 'held') return false;
        throw e;
      }
    });
  }

  /**
   * Pre-freeze refresh (E4D.22): while the entry is still `snapshotted`
   * nothing is frozen — a newer local edit is picked up by re-capturing
   * the snapshot at dispatch preparation, so exactly ONE create carries
   * the newest content. Once `dispatchedIntent` persists, the bytes are
   * frozen and later edits survive only via compare-and-delete review
   * (E4D.23).
   */
  async function refreshSnapshotIfEdited(
    run: MigrationRun,
    entry: MigrationEntry,
  ): Promise<boolean> {
    return withPartitionLock(GUEST_PARTITION_KEY, async () => {
      const fresh = await readGuestPartitionFile(storage);
      if (fresh.status !== 'ready') return true; // unknown — keep the existing snapshot, replay decides
      const record = fresh.recipes.find((r) => r.id === entry.localId);
      if (record == null) {
        await journal
          .updateEntry(
            run.id,
            entry.seq,
            {
              status: 'review',
              lastError: { code: 'record-absent-at-dispatch', at: Date.now() },
            },
            { requireLiveRun: true, requireAuthz: true },
          )
          .catch(() => {});
        return false;
      }
      if ((record.localRev ?? 0) === (entry.snapshotLocalRev ?? 0)) return true; // unchanged
      const favoriteAtSnapshot = entry.favoriteAtSnapshot ?? false;
      const fields = mutableWireFields({
        ...record,
        source: MIGRATED_SOURCE,
        favorite: favoriteAtSnapshot,
      } as Parameters<typeof mutableWireFields>[0]);
      const snapshotHash = await recipeContentHash(fields);
      const photos =
        record.photos.length > 0
          ? record.photos.map((p) => ({
              photoId: p.id,
              fileName: p.fileName,
              state: 'pending' as const,
            }))
          : undefined;
      try {
        await journal.updateEntry(
          run.id,
          entry.seq,
          {
            snapshot: { ...record },
            snapshotLocalRev: record.localRev ?? 0,
            snapshotHash,
            ...(photos ? { photos } : {}),
          },
          { requireLiveRun: true, requireAuthz: true },
        );
        return true;
      } catch (e) {
        if (e instanceof MigrationJournalError && e.reason === 'held') return false;
        throw e;
      }
    });
  }

  // ── Steps 3–5: freeze, persist, dispatch, attribute ───────────────
  async function persistDispatchedIntent(
    run: MigrationRun,
    entry: MigrationEntry,
  ): Promise<boolean> {
    const snapshot = entry.snapshot;
    if (snapshot == null) return false;
    const fields = mutableWireFields({
      ...snapshot,
      source: MIGRATED_SOURCE,
      favorite: entry.favoriteAtSnapshot ?? false,
    } as Parameters<typeof mutableWireFields>[0]);
    const contentHash = await recipeContentHash(fields);
    try {
      // Persisted BEFORE any network traffic — a veto or write failure
      // means zero dispatch, identical to the persistIntent doctrine.
      await journal.updateEntry(
        run.id,
        entry.seq,
        {
          status: 'dispatched',
          dispatchedIntent: {
            fields: fields as Record<string, unknown>,
            contentHash,
            dispatchedAt: Date.now(),
          },
        },
        { requireLiveRun: true, requireAuthz: true },
      );
      return true;
    } catch (e) {
      if (e instanceof MigrationJournalError && e.reason === 'held') return false;
      throw e;
    }
  }

  /**
   * The create dispatch/replay — first send and recovery share this
   * path. The frozen bytes are decided by the STORE's persisted intent
   * when present (byte-identical by construction — both derive from the
   * immutable snapshot); otherwise `save` re-persists the identical
   * intent. EVERY transport handoff re-passes the authorize gate.
   */
  async function dispatchCreate(run: MigrationRun, entry: MigrationEntry): Promise<void> {
    const entrySeq = entry.seq;
    const runId = run.id;
    const authorize = (op: 'create') => {
      void op;
      return authorizeOp('create', runId, entrySeq);
    };
    try {
      const hasIntent = remoteStore
        .pendingCreates()
        .some((c) => c.clientId === entry.clientId && !c.corrupt);
      const snapshot = entry.snapshot as LocalRecipe;
      const doc = hasIntent
        ? await remoteStore.replayMigrationCreate(entry.clientId, {
            runId,
            entrySeq,
            authorize,
          })
        : await remoteStore.save(
            {
              ...snapshot,
              source: MIGRATED_SOURCE,
              favorite: entry.favoriteAtSnapshot ?? false,
            },
            {
              clientId: entry.clientId,
              migration: { runId, entrySeq, authorize },
            },
          );
      // Echo 201 / replayed — server-attested original-intent identity,
      // the ONLY confirmation. The transition itself requires a live
      // authorized run; an echo landing after abort is evidence only.
      if (!('rev' in doc)) {
        // A migration-bound create can only ever produce a server
        // document — a local-shaped result is a store contract breach.
        throw new MigrationEngineError('invalid', 'create returned a non-server document');
      }
      const transitioned = await transitionOrEvidence(
        runId,
        entrySeq,
        {
          status: 'created',
          serverId: doc.id,
          serverRev: doc.rev,
          settlement: 'operation-confirmed',
        },
        'create-echo-after-abort',
      );
      void transitioned;
    } catch (e) {
      if (e instanceof MigrationJournalError) throw e;
      if (!(e instanceof RemoteRecipeStoreError)) throw e;
      switch (e.reason) {
        case 'conflict':
          // 409 RECIPE_CLIENTID_CONFLICT — foreign claim: local record
          // AND photos preserved verbatim, zero cleanup ever.
          await transitionOrEvidence(
            runId,
            entrySeq,
            { status: 'conflicted', settlement: 'conflicted' },
            'create-conflict-after-abort',
          );
          return;
        case 'gone':
          // 410 — tombstoned clientId, never resurrect.
          await transitionOrEvidence(
            runId,
            entrySeq,
            { status: 'deferred' },
            'create-gone-after-abort',
          );
          return;
        case 'invalid':
          // 422 — payload rejected permanently: conflicted is the SAFE
          // terminal state (preserves everything, never cleans up).
          await transitionOrEvidence(
            runId,
            entrySeq,
            {
              status: 'conflicted',
              settlement: 'conflicted',
              lastError: { code: 'server-invalid', at: Date.now() },
            },
            'create-invalid-after-abort',
          );
          return;
        case 'write-uncertain':
          await transitionOrEvidence(
            runId,
            entrySeq,
            { status: 'uncertain', settlement: 'operation-unresolved' },
            'create-uncertain-after-abort',
          );
          return;
        case 'no-pending':
        case 'writes-blocked':
          // The dispatch-position gate vetoed (or the store is blocked
          // pending a rehydrating pull) — zero traffic, the entry is
          // already HELD in its current state. Nothing to journal; the
          // next drive/hydrate cycle re-attempts through the gate.
          return;
        case 'stale-owner':
          throw new MigrationEngineError('stale-owner', 'owner binding lost mid-dispatch');
        default:
          throw e;
      }
    }
  }

  // ── Created → photos|cleanup ───────────────────────────────────────
  async function advanceAfterCreated(run: MigrationRun, entry: MigrationEntry): Promise<void> {
    const hasPhotos = (entry.photos ?? []).length > 0 || (entry.snapshot?.photos.length ?? 0) > 0;
    if (hasPhotos) {
      // Photos are 4D.6 — the entry HOLDS here: the local record is
      // never released and its files stay protected by this
      // non-terminal obligation. Only the explicit user act
      // `finishWithoutPhotos` (E4D.45) moves past this state in 4D.5.
      await transitionOrEvidence(
        run.id,
        entry.seq,
        { status: 'photos' },
        'photos-hold-after-abort',
      );
    } else {
      await transitionOrEvidence(
        run.id,
        entry.seq,
        { status: 'cleanup' },
        'cleanup-hold-after-abort',
      );
    }
  }

  // ── Cleanup: compare-and-delete + per-step authorization (§7/§7.1) ─
  async function releaseFlow(run: MigrationRun, entry: MigrationEntry): Promise<void> {
    const expectedLocalRev = entry.snapshotLocalRev ?? 0;
    const receipt = {
      runId: run.id,
      entryId: `${run.id}/${entry.seq}`,
      localId: entry.localId,
      expectedLocalRev,
    };
    let result: Awaited<ReturnType<RecipeStore['migrationRelease']>>;
    try {
      result = await localStore.migrationRelease(entry.localId, {
        expectedLocalRev,
        authorize: (op) => {
          void op;
          return authorizeOp('release', run.id, entry.seq);
        },
        receipt,
      });
    } catch {
      // The release write's outcome is UNPROVEN (rejected/ambiguous —
      // the store blocks its own writes honestly). Never guess: the
      // entry holds with release-uncertain evidence; the next drive
      // re-reads the partition FIRST and the receipt-binding reconcile
      // decides — committed (absent+receipt) or retry (present).
      await journal
        .updateEntry(run.id, entry.seq, { lastObservedOutcome: 'release-uncertain' }, {})
        .catch(() => {});
      return;
    }
    switch (result.released) {
      case 'edited': {
        // A newer local edit exists — the record is kept and flagged
        // for the user ("tenías una edición más reciente"). Best-effort
        // flag write: a concurrent newer edit wins the fence honestly.
        try {
          const fresh = await readGuestPartitionFile(storage);
          if (fresh.status === 'ready') {
            const current = fresh.recipes.find((r) => r.id === entry.localId);
            if (current != null && current.migrationReview !== true) {
              await localStore.save({
                ...current,
                migrationReview: true,
                localRev: current.localRev ?? 0,
              });
            }
          }
        } catch {
          // The review transition below still surfaces — the flag write
          // is enhancement, never a correctness requirement.
        }
        await transitionOrEvidence(run.id, entry.seq, { status: 'review' }, 'review-after-abort');
        return;
      }
      case 'absent': {
        // Record absent with NO matching receipt — ownership
        // unattributable (manual delete / foreign write). NOTHING is
        // claimed: entry stays `cleanup` HELD with release-uncertain
        // evidence; favorites untouched; photos stay protected (§7.5).
        await journal
          .updateEntry(run.id, entry.seq, { lastObservedOutcome: 'release-uncertain' }, {})
          .catch(() => {});
        return;
      }
      case 'held':
        // authorize('release') vetoed at the commit boundary — zero
        // deletion, awaiting renewed authorization. Nothing to journal.
        return;
      case 'released': {
        // Deletion committed AND receipt-attributed (settled write or
        // idempotent re-entry). A committed deletion NEVER authorizes
        // the next step — the favorite drop re-authorizes immediately
        // before its side effect (§7.1 case 4).
        const snap = journal.snapshot();
        const abortLanded = snap.doc?.run?.abortedAt != null || snap.abortRequested;
        if (!authorizeOp('release-favorite', run.id, entry.seq)) {
          // HELD — record-only. Evidence distinguishes the abort case.
          await journal
            .updateEntry(
              run.id,
              entry.seq,
              { lastObservedOutcome: abortLanded ? 'released-before-abort' : 'released' },
              {},
            )
            .catch(() => {});
          return;
        }
        const fav = await favorites.releaseFavorite(
          entry.localId,
          entry.favoriteAtSnapshot ?? false,
          {
            // Re-evaluated INSIDE the favorites lock at the persist
            // position — an abort landing while this step queued behind
            // another favorites operation vetoes there, never here.
            authorize: (op) => {
              void op;
              return authorizeOp('release-favorite', run.id, entry.seq);
            },
          },
        );
        if (fav === 'held') {
          // Vetoed at the persist position — the abort (or revocation)
          // won the race for the lock. record-only: the entry HELDS in
          // cleanup for explicit recovery, the membership is intact.
          const snap2 = journal.snapshot();
          const abortLanded2 = snap2.doc?.run?.abortedAt != null || snap2.abortRequested;
          await journal
            .updateEntry(
              run.id,
              entry.seq,
              { lastObservedOutcome: abortLanded2 ? 'released-before-abort' : 'released' },
              {},
            )
            .catch(() => {});
          return;
        }
        if (fav === 'removed' || fav === 'unchanged') {
          await transitionOrEvidence(run.id, entry.seq, { status: 'done' }, 'done-after-abort');
        } else if (fav === 'changed') {
          // A user toggle raced the release — the newer preference is
          // preserved, entry review + favoriteChanged (P2-01).
          await transitionOrEvidence(
            run.id,
            entry.seq,
            { status: 'review', favoriteChanged: true },
            'review-after-abort',
          );
        } else {
          // 'unresolvable' — membership unverifiable: review for
          // explicit user resolution; nothing else is touched.
          await transitionOrEvidence(
            run.id,
            entry.seq,
            {
              status: 'review',
              lastError: { code: 'favorites-unresolvable', at: Date.now() },
            },
            'review-after-abort',
          );
        }
        return;
      }
    }
  }

  // ── Photo transfer driver (Phase 4D.6, design §6) ─────────────────
  //
  // Per-photo lifecycle inside a `photos` entry:
  //   pending → (sign → upload → register-dispatched →) registered
  // Every transport handoff re-passes authorize('photo-*') immediately
  // before dispatching and carries the run's AbortSignal; every
  // boundary is journaled BEFORE the next handoff (persist-before-
  // dispatch). Recovery reconciles the ACTUAL server landing by exact
  // attempt identity — never assumed (P2-02). Provenance is bound
  // end-to-end: the snapshot blob freezes the original bytes, the
  // upload blob freezes the exact payload, and the durable
  // `migrationPhotoProofs[]` record lands in the guest partition
  // BEFORE the entry may advance to cleanup/done.

  /** One AbortController per run — abortMigration fires it into every
   *  in-flight transfer. Once aborted it is NEVER re-minted for the
   *  same run: abort is terminal (4D.5 doctrine), so a vetoed flow can
   *  never accidentally dispatch under a fresh signal — any transport
   *  that somehow still gets called receives the already-aborted one. */
  let runAbort: { runId: string; controller: AbortController } | null = null;
  function photoSignalFor(runId: string): AbortSignal {
    if (runAbort == null || runAbort.runId !== runId) {
      runAbort = { runId, controller: new AbortController() };
    }
    return runAbort.controller.signal;
  }

  function isAbortError(e: unknown): boolean {
    return e instanceof Error && e.name === 'AbortError';
  }

  /** Defensive subdoc extraction — the probe/echo photos wire field. */
  function photoSubdocPublicId(photos: unknown, photoId: string): string | null {
    if (!Array.isArray(photos)) return null;
    for (const p of photos) {
      if (typeof p === 'object' && p != null) {
        const rec = p as Record<string, unknown>;
        if (rec.id === photoId && typeof rec.publicId === 'string') return rec.publicId;
      }
    }
    return null;
  }

  function freshEntryOf(runId: string, seq: number): MigrationEntry | null {
    const snap = journal.snapshot();
    const run = snap.doc?.run;
    if (run == null || run.id !== runId) return null;
    return run.entries.find((e) => e.seq === seq) ?? null;
  }

  function freshPhotoOf(
    runId: string,
    seq: number,
    photoId: string,
  ): { entry: MigrationEntry; photo: MigrationPhoto } | null {
    const entry = freshEntryOf(runId, seq);
    const photo = entry?.photos?.find((p) => p.photoId === photoId);
    return entry != null && photo != null ? { entry, photo } : null;
  }

  /**
   * Photo-state journal write. `guarded` writes veto on a dead/
   * unauthorized run; the evidence fallback re-writes the SAME truth
   * unguarded (photo state is evidence of outcomes that already
   * landed — never an entry transition, which stays guarded).
   */
  async function writePhotoState(
    runId: string,
    seq: number,
    photoId: string,
    mutate: (photo: MigrationPhoto) => MigrationPhoto,
    extra: Partial<MigrationEntry>,
    opts: { evidenceOnVeto: boolean },
  ): Promise<'written' | 'held' | 'gone'> {
    const current = freshPhotoOf(runId, seq, photoId);
    if (current == null) return 'gone';
    const photos = (current.entry.photos ?? []).map((p) => (p.photoId === photoId ? mutate(p) : p));
    const patch: Partial<MigrationEntry> = { photos, ...extra };
    try {
      await journal.updateEntry(runId, seq, patch, {
        requireLiveRun: true,
        requireAuthz: true,
      });
      return 'written';
    } catch (e) {
      if (
        e instanceof MigrationJournalError &&
        (e.reason === 'held' || e.reason === 'stale-owner')
      ) {
        if (!opts.evidenceOnVeto) return 'held';
        try {
          await journal.updateEntry(runId, seq, patch, {});
          return 'written';
        } catch {
          return 'held';
        }
      }
      throw e;
    }
  }

  async function markPhotoError(
    runId: string,
    seq: number,
    photoId: string,
    code: string,
  ): Promise<void> {
    // Evidence is durable truth, not a heartbeat: re-marking the SAME
    // code adds nothing and a stuck photo would otherwise rewrite the
    // journal on EVERY drive pass forever — unbounded storage churn and
    // constant re-renders on device (4D.7 fix 3-B supporting fix).
    const existing = freshPhotoOf(runId, seq, photoId);
    if (existing?.photo.lastError?.code === code) return;
    const at = photosDeps?.now?.() ?? Date.now();
    await writePhotoState(
      runId,
      seq,
      photoId,
      (p) => ({ ...p, lastError: { code, at } }),
      {},
      { evidenceOnVeto: true },
    ).catch(() => {});
  }

  /** Append the signed attempt — evidence of an act already committed
   *  server-side: unguarded (still run-bound), bounded to the last 3.
   *  The result is explicit: when the attempt with its snapshotRef/
   *  uploadRef, hashes, publicId and generation is NOT durably
   *  journaled the caller must NOT upload/register — no byte of the
   *  payload may cross the wire without its durable binding (§6). */
  async function appendPhotoAttempt(
    runId: string,
    seq: number,
    photoId: string,
    attempt: NonNullable<MigrationPhoto['attempts']>[number],
  ): Promise<boolean> {
    const current = freshPhotoOf(runId, seq, photoId);
    if (current == null) return false;
    const photos = (current.entry.photos ?? []).map((p) =>
      p.photoId === photoId ? { ...p, attempts: [...(p.attempts ?? []), attempt].slice(-3) } : p,
    );
    try {
      await journal.updateEntry(runId, seq, { photos }, {});
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Staging lifecycle (§6): blobs are provenance staging, never kept
   * copies. They are retained exactly while a journaled attempt may
   * still need them — a pending reconcile of register-dispatched or a
   * proof yet to be minted — and discarded best-effort the moment they
   * can no longer back any registration/proof: unlinked preparations
   * (veto or sign failure BEFORE the attempt is journaled), confirmed
   * registrations, and the explicit sin-fotos act. The original recipe
   * file is NEVER touched here. Writes whose durability is uncertain
   * keep their blobs — bounded noise over unproven loss.
   */
  async function discardPrepBlobs(prep: AttemptPrep): Promise<void> {
    const depsP = photosDeps!;
    await depsP.staging.discard(prep.snapshotRef).catch(() => {});
    if (prep.uploadRef !== prep.snapshotRef) {
      await depsP.staging.discard(prep.uploadRef).catch(() => {});
    }
  }

  async function discardPhotoBlobs(photo: MigrationPhoto): Promise<void> {
    const depsP = photosDeps!;
    for (const a of photo.attempts ?? []) {
      await depsP.staging.discard(a.snapshotRef).catch(() => {});
      const upRef = a.uploadRef ?? a.snapshotRef;
      if (upRef !== a.snapshotRef) await depsP.staging.discard(upRef).catch(() => {});
    }
  }

  // ── Uncertain attempt-binding resolution (§6 lifecycle) ───────────
  // When the append write fails its durability is ambiguous: the write
  // may have landed (journal write-uncertain) or never persisted. The
  // photo HOLDS — no new attempts — until the binding is resolved by
  // exact identity against a fresh journal read:
  //  - found     → durable after all: the blobs are tracked by the
  //    journaled attempt and normal driving resumes (the uncertain
  //    continuation itself never dispatches upload);
  //  - confirmed absent → the blobs can never be tracked nor back any
  //    registration: discard exactly them and allow a fresh attempt;
  //  - unreadable → keep everything, hold, retry resolution on later
  //    drives. No repeated attempts means no accumulation: every
  //    staging write is tied to a signed grant, so per photo the total
  //    is bounded by the attempt cap plus at most one held binding.
  type AttemptRecord = NonNullable<MigrationPhoto['attempts']>[number];

  // ── Owner-isolated staging keys (§6 lifecycle) ────────────────────
  // The staging directory is shared device-wide, so every blob key
  // minted here embeds a durable owner tag — sha256(ownerId) truncated
  // to 32 hex chars (128 bits: the same order of collision resistance
  // the random key suffix already relies on). The orphan sweep only
  // ever discards keys carrying THIS owner's tag: a sweep running for
  // owner B structurally cannot touch owner A's staging whatever the
  // journal state, across restarts and process death. Keys with any
  // other shape (foreign, legacy, corrupt) are never discarded either.
  function utf8Bytes(s: string): Uint8Array {
    const out: number[] = [];
    for (let i = 0; i < s.length; i += 1) {
      let cp = s.charCodeAt(i);
      if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < s.length) {
        const lo = s.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i += 1;
        }
      }
      if (cp < 0x80) out.push(cp);
      else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
      else if (cp < 0x10000)
        out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
      else
        out.push(
          0xf0 | (cp >> 18),
          0x80 | ((cp >> 12) & 0x3f),
          0x80 | ((cp >> 6) & 0x3f),
          0x80 | (cp & 0x3f),
        );
    }
    return new Uint8Array(out);
  }

  let cachedOwnerTag: string | null = null;
  /** sha256(ownerId) truncated — '' when the owner's identity is unknown. */
  async function stagingOwnerTag(): Promise<string> {
    if (cachedOwnerTag != null) return cachedOwnerTag;
    const ownerId = journal.snapshot().doc?.ownerId;
    if (ownerId == null || ownerId === '') return '';
    cachedOwnerTag = (await photosDeps!.sha256(utf8Bytes(ownerId))).slice(0, 32);
    return cachedOwnerTag;
  }

  function isOwnStagingKey(key: string, tag: string): boolean {
    if (tag === '') return false;
    return key.startsWith(`mgs${tag}`) || key.startsWith(`mgu${tag}`);
  }

  const uncertainBindings = new Map<string, AttemptRecord>();

  function uncertainKey(runId: string, seq: number, photoId: string): string {
    return `${runId}/${seq}/${photoId}`;
  }

  function sameAttemptIdentity(a: AttemptRecord, b: AttemptRecord): boolean {
    return (
      a.publicId === b.publicId &&
      a.generation === b.generation &&
      a.snapshotRef === b.snapshotRef &&
      (a.uploadRef ?? a.snapshotRef) === (b.uploadRef ?? b.snapshotRef) &&
      a.localContentHash === b.localContentHash &&
      a.uploadContentHash === b.uploadContentHash
    );
  }

  async function resolveUncertainBinding(
    run: MigrationRun,
    entry: MigrationEntry,
    photoId: string,
  ): Promise<void> {
    const key = uncertainKey(run.id, entry.seq, photoId);
    const binding = uncertainBindings.get(key);
    if (binding == null) return;
    const snap = journal.snapshot();
    const readable =
      snap.hydrated && !snap.quarantined && snap.doc != null && snap.doc.run?.id === run.id;
    if (!readable) {
      // Journal unreadable — the uncertainty is unresolved: hold the
      // photo, never dispatch new attempts, never discard blobs whose
      // association is unproven either way.
      return;
    }
    const fresh = freshPhotoOf(run.id, entry.seq, photoId);
    const found = (fresh?.photo.attempts ?? []).some((a) => sameAttemptIdentity(a, binding));
    uncertainBindings.delete(key);
    if (found) return; // durable — tracked by the journaled attempt
    const depsP = photosDeps!;
    await depsP.staging.discard(binding.snapshotRef).catch(() => {});
    const upRef = binding.uploadRef ?? binding.snapshotRef;
    if (upRef !== binding.snapshotRef) await depsP.staging.discard(upRef).catch(() => {});
  }

  interface AttemptPrep {
    snapshotRef: string;
    uploadRef: string;
    localContentHash: string;
    uploadContentHash: string;
    mimeType: string;
  }

  /**
   * Provenance preparation (§6 step 1): copy the original bytes into a
   * private immutable snapshot blob FIRST, hash the snapshot, freeze
   * the upload payload (transcoded when the dev flag is active) and
   * hash exactly those bytes. Null return = journaled outcome already.
   */
  async function prepareAttempt(
    run: MigrationRun,
    entry: MigrationEntry,
    photo: MigrationPhoto,
  ): Promise<AttemptPrep | null> {
    const depsP = photosDeps!;
    let originalBytes: Uint8Array;
    try {
      originalBytes = await depsP.staging.readOriginalBytes(photo.fileName);
    } catch {
      // A protected file missing when the photo stage reaches it is
      // NEVER silently "sin fotos" — the entry surfaces for explicit
      // resolution with everything preserved (§13 risk table).
      await transitionOrEvidence(
        run.id,
        entry.seq,
        { status: 'review', lastError: { code: 'protected-photo-missing', at: Date.now() } },
        'review-after-abort',
      );
      return null;
    }
    // Owner-tagged keys — the durable isolation the orphan sweep
    // relies on: foreign sweeps structurally cannot match them.
    const ownerTag = await stagingOwnerTag();
    if (ownerTag === '') {
      await markPhotoError(run.id, entry.seq, photo.photoId, 'staging-failed');
      return null;
    }
    const snapshotRef = `mgs${ownerTag}${Crypto.randomUUID().replace(/-/g, '')}`;
    try {
      await depsP.staging.stage(snapshotRef, originalBytes);
    } catch {
      await markPhotoError(run.id, entry.seq, photo.photoId, 'staging-failed');
      return null;
    }
    const localContentHash = await depsP.sha256(originalBytes);
    let uploadRef = snapshotRef;
    let uploadContentHash = localContentHash;
    let mimeType = 'image/jpeg';
    if (depsP.transcodeToPng != null) {
      let payload: Uint8Array;
      try {
        payload = await depsP.transcodeToPng({ snapshotRef });
      } catch {
        // Conversion unavailable/failed — the photo is retained with
        // the honest format outcome; never blocks nor loses the recipe.
        await depsP.staging.discard(snapshotRef);
        await markPhotoError(run.id, entry.seq, photo.photoId, 'unsupported-format');
        return null;
      }
      uploadContentHash = await depsP.sha256(payload);
      uploadRef = `mgu${ownerTag}${Crypto.randomUUID().replace(/-/g, '')}`;
      try {
        await depsP.staging.stage(uploadRef, payload);
      } catch {
        await depsP.staging.discard(snapshotRef);
        await markPhotoError(run.id, entry.seq, photo.photoId, 'staging-failed');
        return null;
      }
      mimeType = 'image/png';
    }
    return { snapshotRef, uploadRef, localContentHash, uploadContentHash, mimeType };
  }

  /** The attempt matching a publicId — late landings bind by identity. */
  function attemptOf(photo: MigrationPhoto, publicId: string) {
    return (photo.attempts ?? []).find((a) => a.publicId === publicId) ?? null;
  }

  /**
   * Provenance demonstration: re-read the staged blobs and re-hash —
   * the association must be demonstrable from the persisted attempt
   * or NO proof is minted and the photo is retained (§6).
   */
  async function provenanceDemonstrable(attempt: {
    snapshotRef: string;
    uploadRef?: string;
    localContentHash: string;
    uploadContentHash: string;
  }): Promise<boolean> {
    const depsP = photosDeps!;
    const uploadRef = attempt.uploadRef ?? attempt.snapshotRef;
    const [snapBytes, upBytes] = await Promise.all([
      depsP.staging.readStaged(attempt.snapshotRef),
      depsP.staging.readStaged(uploadRef),
    ]);
    if (snapBytes == null || upBytes == null) return false;
    const [snapHash, upHash] = await Promise.all([depsP.sha256(snapBytes), depsP.sha256(upBytes)]);
    return snapHash === attempt.localContentHash && upHash === attempt.uploadContentHash;
  }

  /**
   * Confirmed landing — echo or reconciled probe, current or late.
   * Mints the durable proof BEFORE the photo may be journaled
   * registered; when the association is not demonstrable NO proof is
   * emitted and the photo is retained unverifiable (§6).
   */
  async function handlePhotoRegistered(
    runId: string,
    seq: number,
    photoId: string,
    serverPublicId: string,
    recipe: { id: string; rev: number },
  ): Promise<void> {
    const depsP = photosDeps!;
    const current = freshPhotoOf(runId, seq, photoId);
    if (current == null) return;
    const { entry, photo } = current;
    const attempt = attemptOf(photo, serverPublicId);
    const generation = generationOfPublicId(serverPublicId);
    if (attempt == null || !(await provenanceDemonstrable(attempt))) {
      // The photo IS on the server but its bytes cannot be bound to
      // the attempt — never marked registered, NO proof, the file is
      // retained unverifiable forever (§6). Surfaced, never silent.
      await markPhotoError(runId, seq, photoId, 'provenance-undemonstrable');
      return;
    }
    const ownerId = journal.snapshot().doc?.ownerId;
    if (ownerId == null) return;
    const proof: MigrationPhotoProof = {
      fileName: photo.fileName,
      localContentHash: attempt.localContentHash,
      uploadContentHash: attempt.uploadContentHash,
      ownerId,
      localId: entry.localId,
      recipeId: recipe.id,
      remotePhotoId: photoId,
      publicId: serverPublicId,
      generation,
      runId,
      entrySeq: seq,
      at: new Date(depsP.now?.() ?? Date.now()).toISOString(),
    };
    try {
      // Durable in the guest partition BEFORE the registered marking —
      // the entry can never reach cleanup/done without its proofs.
      await localStore.appendMigrationPhotoProof(proof);
    } catch {
      // Unproven proof write — the photo stays register-dispatched;
      // the reconcile redrives idempotently (proof dedupe by identity).
      return;
    }
    await writePhotoState(
      runId,
      seq,
      photoId,
      (p) => ({
        ...p,
        state: 'registered',
        registeredGeneration: generation,
        publicId: serverPublicId,
        generation,
      }),
      { serverRev: recipe.rev },
      { evidenceOnVeto: true },
    );
    // Attempt resolved — the registration is confirmed and the proof
    // is durable: the staging blobs can no longer back anything.
    await discardPhotoBlobs(photo);
  }

  /**
   * upload → register for the attempt of `grant` — shared by the fresh
   * drive and the re-sign continuation of the reconcile. Every handoff
   * re-passes authorization; every boundary persists before dispatch.
   */
  async function uploadAndRegister(
    run: MigrationRun,
    entry: MigrationEntry,
    photoId: string,
    grant: { url: string; fields: Record<string, string>; publicId: string; generation: string },
    prep: AttemptPrep,
  ): Promise<void> {
    const depsP = photosDeps!;
    // ── upload ────────────────────────────────────────────────────
    if (!authorizeOp('photo-upload', run.id, entry.seq)) return;
    // Pre-handoff re-hash: the bytes about to be handed over must be
    // exactly the frozen payload — a mismatch means the association
    // is broken BEFORE anything is sent (tamper/eviction signal).
    if (!(await provenanceDemonstrable({ ...prep, uploadRef: prep.uploadRef }))) {
      await markPhotoError(run.id, entry.seq, photoId, 'provenance-undemonstrable');
      return;
    }
    // Revalidate at the REAL handoff: the async provenance proof above
    // may span an abort — a not-yet-dispatched upload is vetoed here,
    // never sent with pre-abort authorization. Only object construction
    // (no await) stands between this check and the transport call.
    // The sin-fotos intent is revalidated here too: appendPhotoAttempt
    // is async and the explicit act may have landed while it was
    // pending — no upload may leave after that decision, even though
    // the attempt is already durably journaled (the act resolves it
    // explicitly before any blob is discarded).
    if (
      sinFotosIntents.has(sinFotosKey(run.id, entry.seq)) ||
      !authorizeOp('photo-upload', run.id, entry.seq)
    )
      return;
    try {
      await depsP.transfer.upload({
        url: grant.url,
        fields: grant.fields,
        file: {
          uri: depsP.staging.stagedUri(prep.uploadRef),
          name: `${photoId}.${prep.mimeType === 'image/png' ? 'png' : 'jpg'}`,
          mimeType: prep.mimeType,
        },
        signal: photoSignalFor(run.id),
      });
    } catch (e) {
      if (isAbortError(e)) return; // detached — the journaled state stands
      if (e instanceof ApiError && e.code === 'PHOTO_PROVIDER_REJECTED') {
        // Deterministic bytes — a provider refusal can never succeed on
        // retry: terminal for the photo, never for the recipe.
        await markPhotoError(
          run.id,
          entry.seq,
          photoId,
          depsP.transcodeToPng != null ? 'upload-rejected' : 'unsupported-format',
        );
        return;
      }
      // Timeout/network — outcome unknown server-side: the photo stays
      // pending, entry stays photos, the recipe is NEVER rolled back
      // (E4D.43). The retry re-signs; the orphan asset is bounded noise.
      await markPhotoError(run.id, entry.seq, photoId, 'upload-uncertain');
      return;
    }
    // Post-upload re-hash — extra tamper signal only: a mismatch proves
    // the end-state changed, so provenance can no longer be demonstrated.
    if (!(await provenanceDemonstrable({ ...prep, uploadRef: prep.uploadRef }))) {
      await markPhotoError(run.id, entry.seq, photoId, 'provenance-undemonstrable');
      return;
    }
    // ── register ──────────────────────────────────────────────────
    // The sin-fotos intent vetoes BEFORE the register-dispatched write
    // too: with no dispatch ever following, that state would be a lie
    // — the photo simply stays pending (truthfully never-dispatched).
    if (
      sinFotosIntents.has(sinFotosKey(run.id, entry.seq)) ||
      !authorizeOp('photo-register', run.id, entry.seq)
    )
      return;
    // Persist BEFORE dispatch — strict guard: a veto means zero
    // dispatch and zero state change (nothing landed to evidence).
    const dispatched = await writePhotoState(
      run.id,
      entry.seq,
      photoId,
      (p) => ({
        ...p,
        state: 'register-dispatched',
        publicId: grant.publicId,
        generation: grant.generation,
        // Forward progress clears the failure evidence of earlier attempts.
        lastError: undefined,
      }),
      {},
      { evidenceOnVeto: false },
    );
    if (dispatched !== 'written') return;
    const freshEntry = freshEntryOf(run.id, entry.seq);
    if (freshEntry == null || freshEntry.serverId == null) return;
    // Revalidate AFTER the persist boundary: the register-dispatched
    // write is async and may span an abort — the register must never
    // dispatch with authorization validated before that write began.
    // Only synchronous reads stand between this check and the call.
    // The sin-fotos intent is revalidated here too: if the explicit
    // act landed while the register-dispatched write was pending, no
    // register request may leave — the photo stays register-dispatched
    // exactly as journaled and the act resolves it explicitly.
    if (
      sinFotosIntents.has(sinFotosKey(run.id, entry.seq)) ||
      !authorizeOp('photo-register', run.id, entry.seq)
    ) {
      if (sinFotosIntents.has(sinFotosKey(run.id, entry.seq))) {
        // The register was NEVER dispatched for this attempt — proven
        // in THIS runtime at the real handoff (the intent was already
        // set when the continuation arrived here). Restore the truth
        // durably: the register-dispatched write above is superseded
        // by never-dispatched evidence a later finish can rely on.
        // If THIS write cannot land the photo stays register-dispatched
        // and the finish HOLDS — conservative, honest.
        await writePhotoState(
          run.id,
          entry.seq,
          photoId,
          (p) => ({
            ...p,
            state: 'pending',
            lastError: {
              code: 'sin-fotos-register-never-dispatched',
              at: depsP.now?.() ?? Date.now(),
            },
          }),
          {},
          { evidenceOnVeto: true },
        );
      }
      return;
    }
    try {
      const res = await depsP.transfer.register({
        recipeId: freshEntry.serverId,
        photoId,
        publicId: grant.publicId,
        baseRev: freshEntry.serverRev ?? 1,
        signal: photoSignalFor(run.id),
      });
      await handlePhotoRegistered(run.id, entry.seq, photoId, grant.publicId, {
        id: freshEntry.serverId,
        rev: res.recipe.rev,
      });
    } catch (e) {
      if (isAbortError(e)) return;
      if (e instanceof ApiError && e.status === 409 && e.code === 'PHOTO_GENERATION_RETIRED') {
        // The grant was consumed/retired — count the attempt; below the
        // bound the drive re-signs, at the bound the photo holds with
        // evidence — never an endless re-sign loop (E4D.61).
        const latest = freshPhotoOf(run.id, entry.seq, photoId);
        const exhausted = (latest?.photo.attempts?.length ?? 0) >= MAX_PHOTO_ATTEMPTS;
        // Back to pending either way — at the bound the photo holds
        // there with evidence; below it the next drive re-signs (§6).
        await writePhotoState(
          run.id,
          entry.seq,
          photoId,
          (p) => ({
            ...p,
            state: 'pending',
            ...(exhausted ? { lastError: { code: 'attempts-exhausted', at: Date.now() } } : {}),
          }),
          {},
          { evidenceOnVeto: true },
        );
        return;
      }
      if (e instanceof ApiError && e.status === 409 && e.code === 'RECIPE_VERSION_CONFLICT') {
        // The carried recipe decides own-vs-foreign by exact identity.
        const carried = (e.details?.recipe ?? null) as {
          rev?: number;
          photos?: unknown;
        } | null;
        const subdocPublicId =
          carried != null ? photoSubdocPublicId(carried.photos, photoId) : null;
        const latest = freshPhotoOf(run.id, entry.seq, photoId);
        if (subdocPublicId != null && latest != null) {
          if ((latest.photo.attempts ?? []).some((a) => a.publicId === subdocPublicId)) {
            // OUR late landing — zero further dispatch (E4D.60).
            await handlePhotoRegistered(run.id, entry.seq, photoId, subdocPublicId, {
              id: freshEntry.serverId,
              rev: typeof carried?.rev === 'number' ? carried.rev : (freshEntry.serverRev ?? 1),
            });
            return;
          }
          // Foreign subdoc owns the photoId — never overwritten,
          // never deleted: the entry surfaces for resolution.
          await transitionOrEvidence(
            run.id,
            entry.seq,
            { status: 'review', lastError: { code: 'foreign-photo-subdoc', at: Date.now() } },
            'review-after-abort',
          );
          return;
        }
        // Plain rev-fence conflict — the registration did NOT land:
        // fence the retry on the latest observed rev, back to pending.
        if (carried != null && typeof carried.rev === 'number') {
          await writePhotoState(
            run.id,
            entry.seq,
            photoId,
            (p) => ({ ...p, state: 'pending' }),
            { serverRev: carried.rev },
            { evidenceOnVeto: true },
          );
        }
        return;
      }
      if (e instanceof ApiError && e.status === 422) {
        // Verify failed for these exact bytes — deterministic, terminal.
        await markPhotoError(
          run.id,
          entry.seq,
          photoId,
          depsP.transcodeToPng != null ? 'upload-invalid' : 'unsupported-format',
        );
        return;
      }
      // Timeout/network AFTER the dispatch — outcome unknown: the photo
      // stays register-dispatched exactly as journaled; the reconcile
      // probe resolves the actual landing on the next drive (E4D.44).
      return;
    }
  }

  /**
   * Restart-safe staging reconciliation (§6 lifecycle) — runs BEFORE
   * any new attempt may be created. The journal is the only durable
   * truth that survives process death: every staged blob key not
   * referenced by a journaled attempt of the run (nor held by a live
   * uncertain binding) can never back a registration again — discard
   * exactly those. When the journal's integrity is UNKNOWN (unreadable/
   * quarantined) or the enumeration itself fails, NOTHING is discarded
   * and NO new attempt is created: unproven state never authorizes
   * loss, and unbounded accumulation is impossible because retries
   * re-run this reconciliation before every single preparation.
   */
  async function reconcileStagingBeforeAttempt(run: MigrationRun): Promise<boolean> {
    const depsP = photosDeps!;
    const readableDoc = () => {
      const snap = journal.snapshot();
      return snap.hydrated && !snap.quarantined && snap.doc != null && snap.doc.run?.id === run.id
        ? snap.doc
        : null;
    };
    if (readableDoc() == null) return false;
    const tag = await stagingOwnerTag();
    if (tag === '') return false; // owner identity unknown — nothing may be discarded nor created
    let keys: readonly string[];
    try {
      keys = await depsP.staging.listStaged();
    } catch {
      return false; // enumeration uncertain — neither discard nor accumulate
    }
    let allDiscardsConfirmed = true;
    for (const key of keys) {
      // Owner isolation: foreign-owner keys are NEVER candidates, and
      // neither is anything not provably minted by this owner — a sweep
      // can only ever discard keys carrying this owner's durable tag.
      if (!isOwnStagingKey(key, tag)) continue;
      // Publication coordination: the final check AND the discard run
      // INSIDE the journal's write-serialization lane, consuming the
      // lane's FRESH validated storage read — never this instance's
      // in-memory snapshot. That covers both in-flight writes of this
      // instance (the lane is held until settle) AND publications
      // already landed by another live instance of the same owner: a
      // stale instance reading its own old snapshot can never discard
      // a blob another instance durably published. Claim lost, run
      // mismatch or unreadable/unconfirmable state fail closed — zero
      // discards, zero new attempts. The lane is not reentrant: the
      // critical section never calls a journal mutation.
      const outcome = await journal.runSerialized(async ({ doc, holdsClaim }) => {
        if (!holdsClaim || doc == null || doc.run?.id !== run.id) {
          return 'unreadable' as const;
        }
        let referenced = false;
        for (const e of doc!.run!.entries) {
          for (const p of e.photos ?? []) {
            for (const a of p.attempts ?? []) {
              if (a.snapshotRef === key || (a.uploadRef ?? a.snapshotRef) === key)
                referenced = true;
            }
          }
        }
        if (!referenced) {
          for (const b of uncertainBindings.values()) {
            if (b.snapshotRef === key || (b.uploadRef ?? b.snapshotRef) === key) referenced = true;
          }
        }
        if (referenced) return 'referenced' as const;
        const confirmed = await depsP.staging.discard(key).catch(() => false);
        return confirmed ? ('discarded' as const) : ('unconfirmed' as const);
      });
      if (outcome === 'unreadable') return false; // integrity lost mid-sweep — no attempt either
      if (outcome === 'unconfirmed') {
        // Discard unconfirmed — the orphan MAY still exist. No new
        // attempt while the staging state is unresolved: retries
        // re-run this reconciliation on every later drive, so staging
        // cannot accumulate beyond what signed grants already wrote.
        allDiscardsConfirmed = false;
      }
    }
    return allDiscardsConfirmed;
  }

  /** Fresh drive of a `pending` photo — prepare, sign, upload, register. */
  async function drivePhotoPending(
    run: MigrationRun,
    entry: MigrationEntry,
    photo: MigrationPhoto,
  ): Promise<void> {
    const depsP = photosDeps!;
    // Reconcile staging orphans against the durable journal BEFORE
    // creating another attempt — the only restart-safe point: after
    // process death an unresolved append uncertainty is settled here
    // by exact durable truth, never by memory (§6 lifecycle).
    if (!(await reconcileStagingBeforeAttempt(run))) return;
    if ((photo.attempts?.length ?? 0) >= MAX_PHOTO_ATTEMPTS) {
      await markPhotoError(run.id, entry.seq, photo.photoId, 'attempts-exhausted');
      return;
    }
    const prep = await prepareAttempt(run, entry, photo);
    if (prep == null) return;
    if (entry.serverId == null) {
      await discardPrepBlobs(prep);
      return;
    }
    // The sin-fotos intent is checked at the REAL handoff too:
    // prepareAttempt is async byte-io and the explicit act may land
    // while it is still pending — in that case NO sign request may
    // leave at all (a grant minted after the user's decision would be
    // server-side evidence of an act they already revoked), and of
    // course no upload/register either.
    if (
      sinFotosIntents.has(sinFotosKey(run.id, entry.seq)) ||
      !authorizeOp('photo-sign', run.id, entry.seq)
    ) {
      // Vetoed before any attempt references the blobs — they can
      // never back a registration; discard or every vetoed drive
      // would accumulate unbounded staging (§6 lifecycle).
      await discardPrepBlobs(prep);
      return;
    }
    let grant: {
      url: string;
      fields: Record<string, string>;
      publicId: string;
      generation: string;
    };
    try {
      grant = await depsP.transfer.sign({
        recipeId: entry.serverId,
        photoId: photo.photoId,
        signal: photoSignalFor(run.id),
      });
    } catch (e) {
      // Sign failures do NOT consume the attempt bound — without the
      // grant the blobs can never back anything, whatever landed
      // server-side: discard or repeated drives accumulate them
      // without limit (§6 lifecycle).
      await discardPrepBlobs(prep);
      if (isAbortError(e)) return;
      await markPhotoError(run.id, entry.seq, photo.photoId, 'sign-failed');
      return;
    }
    // The sign is committed server-side — but an explicit sin-fotos
    // act meanwhile vetoes EVERYTHING before publication: no durable
    // attempt may reference blobs that act will discard, and no
    // upload/register may follow the decision. Exactly like a vetoed
    // sign, the unprepared grant can never back anything — discard.
    if (sinFotosIntents.has(sinFotosKey(run.id, entry.seq))) {
      await discardPrepBlobs(prep);
      return;
    }
    // The attempt is journaled as evidence even if revocation lands
    // right here (unguarded, run-bound).
    const attemptRecord: AttemptRecord = {
      generation: grant.generation,
      publicId: grant.publicId,
      snapshotRef: prep.snapshotRef,
      uploadRef: prep.uploadRef,
      localContentHash: prep.localContentHash,
      uploadContentHash: prep.uploadContentHash,
      at: depsP.now?.() ?? Date.now(),
    };
    const journaled = await appendPhotoAttempt(run.id, entry.seq, photo.photoId, attemptRecord);
    if (!journaled) {
      // The write failed — its durability is ambiguous. NO upload may
      // dispatch in this continuation; instead resolve the binding by
      // exact identity against a fresh journal read: durable → blobs
      // tracked and kept; confirmed absent → blobs discarded; unreadable
      // → the photo HOLDS (no new attempts) until resolution.
      uncertainBindings.set(uncertainKey(run.id, entry.seq, photo.photoId), attemptRecord);
      await resolveUncertainBinding(run, entry, photo.photoId);
      return;
    }
    await uploadAndRegister(run, entry, photo.photoId, grant, prep);
  }

  /**
   * Conservative reconcile of `register-dispatched` (restart/uncertain
   * register): probe the ACTUAL landing by exact attempt identity —
   * own late landing → registered with zero further dispatch; foreign
   * subdoc → review; absent → re-sign, re-probe once, then continue
   * (E4D.44/60). The probe is read-only and may run post-abort; every
   * consequence still passes the journal guards.
   */
  async function reconcileRegisterDispatched(
    run: MigrationRun,
    entry: MigrationEntry,
    photo: MigrationPhoto,
  ): Promise<void> {
    const depsP = photosDeps!;
    if (entry.serverId == null) return;
    let recipe: { id: string; rev: number; photos: unknown };
    try {
      recipe = await depsP.transfer.getRecipe({
        recipeId: entry.serverId,
        signal: photoSignalFor(run.id),
      });
    } catch {
      return; // probe uncertain — held; the next drive retries
    }
    // Latest-observed-rev fencing: the probe refreshes what the next
    // register fences on (§6 — never a rebase, a NEW operation).
    if (typeof recipe.rev === 'number' && recipe.rev > (entry.serverRev ?? 0)) {
      await writePhotoState(
        run.id,
        entry.seq,
        photo.photoId,
        (p) => p,
        { serverRev: recipe.rev },
        { evidenceOnVeto: true },
      );
    }
    const subdocPublicId = photoSubdocPublicId(recipe.photos, photo.photoId);
    if (subdocPublicId != null) {
      if ((photo.attempts ?? []).some((a) => a.publicId === subdocPublicId)) {
        await handlePhotoRegistered(run.id, entry.seq, photo.photoId, subdocPublicId, recipe);
      } else {
        await transitionOrEvidence(
          run.id,
          entry.seq,
          { status: 'review', lastError: { code: 'foreign-photo-subdoc', at: Date.now() } },
          'review-after-abort',
        );
      }
      return;
    }
    // Subdoc absent — re-sign a fresh generation, then re-probe ONCE
    // before dispatching the new register (E4D.60): the ORIGINAL
    // register may have committed in between.
    const latest = freshPhotoOf(run.id, entry.seq, photo.photoId);
    if (latest == null) return;
    if ((latest.photo.attempts?.length ?? 0) >= MAX_PHOTO_ATTEMPTS) {
      // The bound is reached — the photo holds pending with evidence,
      // never an endless re-sign loop (E4D.61).
      await writePhotoState(
        run.id,
        entry.seq,
        photo.photoId,
        (p) => ({
          ...p,
          state: 'pending',
          lastError: { code: 'attempts-exhausted', at: Date.now() },
        }),
        {},
        { evidenceOnVeto: true },
      );
      return;
    }
    if (!authorizeOp('photo-sign', run.id, entry.seq)) return;
    // The re-sign creates an attempt too — reconcile staging orphans
    // against the durable journal first (§6 lifecycle). The pending
    // register-dispatched attempt's own blobs are journal-referenced
    // and always survive the sweep.
    if (!(await reconcileStagingBeforeAttempt(run))) return;
    const prep = await prepareAttempt(run, entry, latest.photo);
    if (prep == null) return;
    // Revalidate at the REAL handoff: prepareAttempt is async byte-io
    // and may span an abort — a not-yet-dispatched re-sign is vetoed
    // here, never sent with pre-preparation authorization (§6).
    if (
      sinFotosIntents.has(sinFotosKey(run.id, entry.seq)) ||
      !authorizeOp('photo-sign', run.id, entry.seq)
    ) {
      await discardPrepBlobs(prep);
      return;
    }
    let grant: {
      url: string;
      fields: Record<string, string>;
      publicId: string;
      generation: string;
    };
    try {
      grant = await depsP.transfer.sign({
        recipeId: entry.serverId,
        photoId: photo.photoId,
        signal: photoSignalFor(run.id),
      });
    } catch (e) {
      await discardPrepBlobs(prep);
      if (isAbortError(e)) return;
      await markPhotoError(run.id, entry.seq, photo.photoId, 'sign-failed');
      return;
    }
    // The explicit sin-fotos act vetoes the re-sign continuation
    // identically — before any publication or transport.
    if (sinFotosIntents.has(sinFotosKey(run.id, entry.seq))) {
      await discardPrepBlobs(prep);
      return;
    }
    const attemptRecord2: AttemptRecord = {
      generation: grant.generation,
      publicId: grant.publicId,
      snapshotRef: prep.snapshotRef,
      uploadRef: prep.uploadRef,
      localContentHash: prep.localContentHash,
      uploadContentHash: prep.uploadContentHash,
      at: depsP.now?.() ?? Date.now(),
    };
    const journaled = await appendPhotoAttempt(run.id, entry.seq, photo.photoId, attemptRecord2);
    if (!journaled) {
      // No durable attempt binding — the re-sign must not continue as
      // if the association were available: no re-probe continuation,
      // no upload/register for this grant. Resolve by exact identity:
      // durable → blobs tracked/kept; confirmed absent → discarded;
      // unreadable → the photo holds until resolution (§6).
      uncertainBindings.set(uncertainKey(run.id, entry.seq, photo.photoId), attemptRecord2);
      await resolveUncertainBinding(run, entry, photo.photoId);
      return;
    }
    let recipe2: { id: string; rev: number; photos: unknown };
    try {
      recipe2 = await depsP.transfer.getRecipe({
        recipeId: entry.serverId,
        signal: photoSignalFor(run.id),
      });
    } catch {
      return; // second probe uncertain — held, nothing further dispatched
    }
    const subdoc2 = photoSubdocPublicId(recipe2.photos, photo.photoId);
    if (subdoc2 != null) {
      const latest2 = freshPhotoOf(run.id, entry.seq, photo.photoId);
      if ((latest2?.photo.attempts ?? []).some((a) => a.publicId === subdoc2)) {
        // The original register's LATE commit — registered at the
        // ORIGINAL generation, zero extra dispatch (E4D.60).
        await handlePhotoRegistered(run.id, entry.seq, photo.photoId, subdoc2, recipe2);
      } else {
        await transitionOrEvidence(
          run.id,
          entry.seq,
          { status: 'review', lastError: { code: 'foreign-photo-subdoc', at: Date.now() } },
          'review-after-abort',
        );
      }
      return;
    }
    await uploadAndRegister(run, entry, photo.photoId, grant, prep);
  }

  /**
   * The `photos` entry driver: each photo advances through its own
   * state machine in order; when ALL are registered the entry may
   * advance to cleanup — the transition itself re-passes the guards.
   */
  async function driveEntryPhotos(run: MigrationRun, entry: MigrationEntry): Promise<void> {
    if (photosDeps == null) return;
    const photoIds = (entry.photos ?? []).map((p) => p.photoId);
    for (const photoId of photoIds) {
      // ONE visit per photo per drive — never a hot retry loop: the
      // happy pipeline completes within the visit; ANY failure holds
      // the photo at its journaled state and a later drive/resume
      // continues from exactly there (§6 — bounded attempts, bounded
      // noise). Multi-photo recipes still flow within one drive
      // because each photo is visited in order.
      const fresh = freshPhotoOf(run.id, entry.seq, photoId);
      if (fresh == null || fresh.entry.status !== 'photos') return;
      const { photo } = fresh;
      if (photo.state === 'registered' || photo.state === 'released') continue;
      // An unresolved attempt-binding uncertainty HOLDS the photo:
      // resolution runs first — while the journal stays unreadable no
      // new attempt is ever created, so repeated drives cannot
      // accumulate staging blobs (§6 lifecycle).
      if (uncertainBindings.has(uncertainKey(run.id, entry.seq, photoId))) {
        // Resolution runs first — while the journal stays unreadable no
        // new attempt is ever created, so repeated drives cannot
        // accumulate staging blobs. Once resolved (either way) the NEXT
        // drive drives the photo cleanly from its journaled state —
        // never mid-loop against state the resolution just changed.
        await resolveUncertainBinding(run, fresh.entry, photoId);
        continue;
      }
      if (photo.lastError != null && TERMINAL_PHOTO_ERRORS.has(photo.lastError.code)) continue;
      if (photo.state === 'register-dispatched') {
        await reconcileRegisterDispatched(run, fresh.entry, photo);
      } else {
        await drivePhotoPending(run, fresh.entry, photo);
      }
    }
    const finalEntry = freshEntryOf(run.id, entry.seq);
    if (finalEntry == null || finalEntry.status !== 'photos') return;
    const allResolved = (finalEntry.photos ?? []).every(
      (p) => p.state === 'registered' || p.state === 'released',
    );
    if (allResolved && (finalEntry.photos ?? []).length > 0) {
      await transitionOrEvidence(
        run.id,
        entry.seq,
        { status: 'cleanup' },
        'cleanup-hold-after-abort',
      );
    }
  }

  // ── The driver ─────────────────────────────────────────────────────
  /**
   * One pass over the batch in seq order. Each entry advances through
   * as many transitions as its state allows until it reaches a
   * terminal state or a hold point (veto, uncertainty, photos pending,
   * release held). Every step re-reads fresh journal state — memory is
   * never trusted across an await.
   */
  async function drive(): Promise<void> {
    if (!isOwner()) throw new MigrationEngineError('stale-owner', 'owner binding lost');
    const current = currentRun();
    if (current == null) return; // no run — nothing to drive
    const runId = current.run.id;
    for (const seqEntry of [...current.run.entries].sort((a, b) => a.seq - b.seq)) {
      // Chase this entry through its pipeline until hold/terminal.
      for (;;) {
        const fresh = currentRun();
        if (fresh == null || fresh.run.id !== runId) return; // run superseded/vanished
        const entry = entryOf(fresh.run, seqEntry.seq);
        if (entry == null) break;
        const before = entry.status;
        switch (entry.status) {
          case 'queued': {
            await captureSnapshot(fresh.run, entry);
            break;
          }
          case 'snapshotted': {
            const fresh2 = await refreshSnapshotIfEdited(fresh.run, entry);
            if (!fresh2) break;
            // Re-read — the refresh may have republished the snapshot.
            const reread = currentRun();
            const refreshed = reread != null ? entryOf(reread.run, seqEntry.seq) : undefined;
            if (reread == null || refreshed == null || refreshed.status !== 'snapshotted') break;
            await persistDispatchedIntent(reread.run, refreshed);
            break;
          }
          case 'dispatched':
          case 'uncertain': {
            // Replay of the frozen intent through the gate — the only
            // attribution path (§5). 'uncertain' replays re-pass
            // authorize on every attempt (E4D.69).
            if (!authorizeOp('create', runId, entry.seq)) break;
            await dispatchCreate(fresh.run, entry);
            break;
          }
          case 'created': {
            await advanceAfterCreated(fresh.run, entry);
            break;
          }
          case 'photos': {
            // Photo transfer (4D.6) — each photo advances through its
            // journaled state machine; when the seam is absent the
            // entry holds exactly as in 4D.5.
            await driveEntryPhotos(fresh.run, entry);
            break;
          }
          case 'cleanup': {
            if (!authorizeOp('release', runId, entry.seq)) {
              // Even without live authorization the reconcile paths
              // (absent+receipt evidence, unattributed absence) are
              // safe evidence-only operations — but they require the
              // store compare, which itself authorizes. Held means held.
              break;
            }
            await releaseFlow(fresh.run, entry);
            break;
          }
          case 'done':
          case 'review':
          case 'conflicted':
          case 'deferred':
            break;
        }
        // Any status that didn't transition in this pass is a hold point.
        // `uncertain` is ALSO a hold point even when freshly transitioned
        // into — an unproven outcome pauses the entry until a later
        // drive/resume replays it (never a hot retry loop, §5). `photos`
        // is NOT a break: the photo driver either advances the pipeline
        // or leaves the status unchanged (the no-progress break above).
        const after = currentRun();
        const now = after != null ? entryOf(after.run, seqEntry.seq) : undefined;
        if (now == null || now.status === before) break;
        if (
          now.status === 'done' ||
          now.status === 'review' ||
          now.status === 'conflicted' ||
          now.status === 'deferred' ||
          now.status === 'uncertain'
        ) {
          break;
        }
      }
    }
    // Durable run closure (P1, 4D.7r): when EVERY entry is terminal the
    // batch has no further work — persist `doneAt` inside this same
    // serialized pass, so no handoff of this engine can be in flight
    // (each step was awaited) and no ambiguous journal write can race
    // (the mutation acquires the partition lane behind every settled
    // write; a never-settling write quarantines the lane and the close
    // never executes — fail closed). The journal re-validates under the
    // lane: a non-terminal entry, an in-flight abort or a superseded run
    // vetoes. Vetoes and write failures are swallowed here — closure is
    // re-attempted by every later pass (resume/finish/reconcile-drive);
    // entries preserve their outcomes and evidence verbatim regardless.
    const closing = currentRun();
    if (
      closing != null &&
      closing.run.id === runId &&
      closing.run.abortedAt == null &&
      closing.run.doneAt == null &&
      closing.run.entries.length > 0 &&
      closing.run.entries.every((e) => TERMINAL_ENTRY_STATUSES.has(e.status))
    ) {
      try {
        await journal.closeRun(runId);
      } catch {
        // Held/vetoed or the write is uncertain — the durable doc is the
        // truth either way; the next pass re-attempts closure.
      }
    }
  }

  /**
   * ONE public pass at a time per engine (§6 lifecycle): a photo flow
   * stages its blobs BEFORE sign() responds and publishes the attempt
   * only afterwards — while that response is pending the blobs are not
   * yet referenced by any durable or in-flight publication, so a
   * concurrent second pass sweeping orphans could discard them and the
   * late publication would reference nothing. Serializing the passes
   * closes the window structurally: no sweep of this engine ever runs
   * while another pass of this engine sits between stage and
   * publication. The chain never dies on a failed pass, and no pass
   * ever enqueues itself — the queue is entered only at the public
   * surface (start/resume/finish/direct), so lock ordering stays flat
   * and deadlock-free.
   */
  /**
   * Explicit "finalizar sin fotos" intent — recorded SYNCHRONOUSLY at
   * invocation, exactly like the abort controller: the durable
   * transition is serialized behind earlier passes and cannot possibly
   * land in time, so in-flight photo continuations consult this
   * in-memory intent and veto BEFORE publishing or dispatching
   * anything. Run-scoped; never cleared — a stale intent can only ever
   * hold a photo flow for an entry the user already abandoned (safe
   * direction), and the serialized operation performs the authoritative
   * fresh validation regardless.
   */
  const sinFotosIntents = new Set<string>();
  function sinFotosKey(runId: string, seq: number): string {
    return `${runId}/${seq}`;
  }

  let driveQueue: Promise<unknown> = Promise.resolve();
  function enqueueDrive(): Promise<void> {
    const pass = driveQueue.then(() => drive());
    driveQueue = pass.catch(() => {});
    return pass;
  }

  return {
    /**
     * "Sincronizar ahora" — THE explicit consent act (E4D.1). Reads the
     * guest records ONCE inside the guest partition lock and commits
     * consent+batch in a single journal write; the same act mints live
     * runtime authorization, then the batch drives. Recipes added
     * afterwards never join this run (P1-02).
     */
    async startMigration(): Promise<{ status: 'started'; runId: string } | { status: 'empty' }> {
      if (!isOwner()) throw new MigrationEngineError('stale-owner', 'owner binding lost');
      const snap = journal.snapshot();
      if (!snap.hydrated) throw new MigrationEngineError('not-hydrated', 'journal not hydrated');
      const result = await withPartitionLock(GUEST_PARTITION_KEY, async () => {
        const fresh = await readGuestPartitionFile(storage);
        if (fresh.status === 'unreadable') {
          throw new MigrationEngineError(
            'unreadable-partition',
            'guest partition unreadable — refusing to guess the batch',
          );
        }
        const ids = fresh.status === 'ready' ? fresh.recipes.map((r) => r.id) : [];
        if (ids.length === 0) return { status: 'empty' as const };
        // Unresolved migration-bound create intents of a PREVIOUS run
        // block a new batch (4D.7r audit P1): such an intent is bound to
        // its original `{runId, entrySeq}` — a replay under the new run
        // can never match it, and minting a fresh create for the same
        // record would risk duplicating a create whose outcome is still
        // uncertain. The user resolves them explicitly (review / discard
        // — never silently, never by default); a CONFLICTED intent is
        // already terminally settled (never replayable) and does not
        // block. The veto runs inside the same serialized lane as every
        // engine pass, so no dispatch of this engine can interleave.
        // Fail closed on unverifiable intent state (4D.7r3): the
        // blocking check below reads IN-MEMORY state — meaningful only
        // when the ledger was verifiably loaded from durable storage.
        // A store still hydrating (or one whose cache read was corrupt
        // or timed out) can hold bound intents it has not loaded yet;
        // starting a batch then would strand them exactly as the audit
        // describes. Zero startRun, zero journal writes until 'ready'.
        if (remoteStore.intentsState() !== 'ready') {
          throw new MigrationEngineError(
            'intents-unverified',
            'create-intent ledger not verifiably loaded — refusing to start a batch',
          );
        }
        const blocking = remoteStore
          .pendingCreates()
          .filter((c) => c.migration != null && !c.conflicted);
        if (blocking.length > 0) {
          throw new MigrationEngineError(
            'intents-unresolved',
            'unresolved migration-bound creates of a previous run — resolve them before a new batch',
          );
        }
        const run = await journal.startRun(ids);
        await journal.authorizeRun(run.id);
        return { status: 'started' as const, runId: run.id };
      });
      if (result.status === 'started') await enqueueDrive();
      return result;
    },

    /**
     * Explicit resume act — the ONLY way an interrupted run
     * (restart/JS reload) or an aborted run's held entries act again:
     * a fresh user act mints live runtime authorization for THIS run,
     * then drives (4D.4r4, E4D.77).
     */
    async resumeMigration(): Promise<void> {
      if (!isOwner()) throw new MigrationEngineError('stale-owner', 'owner binding lost');
      const current = currentRun();
      if (current == null) throw new MigrationEngineError('no-run', 'no run to resume');
      await journal.authorizeRun(current.run.id);
      await enqueueDrive();
    },

    /** Explicit user abort — unfinished entries hold (§3). */
    async abortMigration(): Promise<void> {
      const current = currentRun();
      if (current == null) throw new MigrationEngineError('no-run', 'no run to abort');
      // Detach in-flight photo transfers FIRST — the waiter drops
      // immediately; the underlying bytes may still land server-side
      // and are reconciled conservatively as evidence (E4D.76). The
      // controller is minted when missing so the synchronous veto in
      // authorizeOp covers runs that never touched a photo transfer.
      if (runAbort == null || runAbort.runId !== current.run.id) {
        runAbort = { runId: current.run.id, controller: new AbortController() };
      }
      runAbort.controller.abort();
      await journal.abortRun(current.run.id);
    },

    /**
     * "Finalizar sin fotos" (E4D.45) — explicit per-entry user act:
     * the photo transfer is abandoned, cleanup proceeds per
     * compare-and-delete and the remote copy keeps fewer photos. The
     * files stay protected until the entry resolves, then ordinary
     * orphans — never migration-deleted (§7.2).
     */
    async finishWithoutPhotos(entrySeq: number): Promise<void> {
      const current = currentRun();
      if (current == null) throw new MigrationEngineError('no-run', 'no run');
      const entry = entryOf(current.run, entrySeq);
      if (entry == null) throw new MigrationEngineError('invalid', 'no such entry');
      if (entry.status !== 'photos') {
        throw new MigrationEngineError('invalid', 'entry is not awaiting its photos');
      }
      // The intent is recorded SYNCHRONOUSLY: an in-flight photo
      // continuation (staged, sign pending, attempt unpublished) vetoes
      // before publishing or dispatching — the durable transition below
      // is serialized behind earlier passes and cannot land in time.
      sinFotosIntents.add(sinFotosKey(current.run.id, entrySeq));
      // The WHOLE operation — fresh validation, journal transition,
      // blob resolution/discard and the subsequent driving — is one
      // serialized pass: it can never interleave with a drive's
      // stage-to-publication window and misidentify in-preparation
      // blobs. The trailing drive runs INLINE inside this pass — an
      // already-queued operation never re-enqueues itself.
      const runId = current.run.id;
      const op = driveQueue.then(async () => {
        const fresh = currentRun();
        if (fresh == null || fresh.run.id !== runId) {
          throw new MigrationEngineError('invalid', 'run superseded before the act completed');
        }
        const freshEntry = entryOf(fresh.run, entrySeq);
        if (freshEntry == null) throw new MigrationEngineError('invalid', 'no such entry');
        if (freshEntry.status !== 'photos') {
          throw new MigrationEngineError('invalid', 'entry is not awaiting its photos');
        }
        // ── Evidence before resolution ────────────────────────────
        // A register-dispatched photo may have its register ALREADY
        // landed server-side (dispatched before the act, response
        // lost): treating it as abandoned would journal a FALSE
        // "without photos" outcome and discard blobs a durable
        // reference still needs. Probe the ACTUAL landing first —
        // the register of THIS instance is never in flight here (the
        // serialized pass settled behind the queue), so a double
        // probe-absent is sufficient evidence of not-landed; a probe
        // hit with own attempt identity is proof of landing (mint
        // the proof through the normal path — the blobs are still
        // present); anything else is UNCERTAIN and holds the entry.
        // Positive recognition ONLY: a probe hit with own attempt
        // identity recognizes the landing through the normal
        // proof-minting path. An ABSENT probe is NOT terminality
        // evidence — the server may still be processing the register
        // and commit after any number of probes. Without a server-side
        // signal proving the request can no longer land (none is
        // probeable through this seam), the uncertainty is irreducible:
        // the photo HOLDS.
        if (photosDeps != null) {
          for (const photo of freshEntry.photos ?? []) {
            if (photo.state !== 'register-dispatched' || freshEntry.serverId == null) continue;
            let recipe: { id: string; rev: number; photos: unknown };
            try {
              recipe = await photosDeps.transfer.getRecipe({
                recipeId: freshEntry.serverId,
                signal: photoSignalFor(runId),
              });
            } catch {
              continue; // probe uncertain — no evidence, the photo holds
            }
            const subdoc = photoSubdocPublicId(recipe.photos, photo.photoId);
            if (subdoc != null && (photo.attempts ?? []).some((a) => a.publicId === subdoc)) {
              // OUR late landing — recognize it through the normal
              // proof-minting path (exact identity, byte binding).
              await handlePhotoRegistered(runId, entrySeq, photo.photoId, subdoc, recipe);
            }
          }
        }
        // Re-read — the recognition above may have journaled photos
        // registered (and minted their proofs) just now.
        const afterProbeRun = currentRun();
        if (afterProbeRun == null || afterProbeRun.run.id !== runId) {
          throw new MigrationEngineError('invalid', 'run superseded before the act completed');
        }
        const afterProbe = entryOf(afterProbeRun.run, entrySeq);
        if (afterProbe == null) throw new MigrationEngineError('invalid', 'no such entry');
        const photosNow = afterProbe.photos ?? [];
        // Any STILL register-dispatched photo means the landing could
        // neither be confirmed nor ruled out — the honest resolution
        // is a HOLD: no released, no done, no finished-without-photos,
        // no blob discard. The entry stays in photos with durable
        // evidence for the caller/UI; later probes (drive reconcile or
        // a repeated act) resolve it once evidence suffices.
        if (photosNow.some((pp) => pp.state === 'register-dispatched')) {
          await journal
            .updateEntry(
              runId,
              entrySeq,
              {
                lastError: {
                  code: 'sin-fotos-held-register-uncertain',
                  at: photosDeps?.now?.() ?? Date.now(),
                },
              },
              {},
            )
            .catch(() => {});
          await drive();
          return;
        }
        // Explicit terminal resolution of every non-terminal photo in
        // the SAME durable write as the entry transition: the attempt
        // blob references become inoperative historical evidence IN
        // THE JOURNAL before any blob is discarded — the discard below
        // never leaves a live operative reference dangling at deleted
        // staging. 'released' is the photo-level terminal state for
        // "will not be transferred"; the entry outcome records WHY
        // (explicit user act) and lastError carries the per-photo
        // evidence. Registered photos keep their state — their proofs
        // were minted before the registered write landed.
        const photosResolved = photosNow.map((pp) =>
          pp.state === 'registered' || pp.state === 'released'
            ? pp
            : {
                ...pp,
                state: 'released' as const,
                lastError: {
                  code: 'sin-fotos-abandoned',
                  at: photosDeps?.now?.() ?? Date.now(),
                },
              },
        );
        // The outcome must tell the TRUTH about the remote copy:
        // 'finished-without-photos' only when NO photo is registered
        // server-side; when evidence proved landings the outcome
        // reflects them — never a false abandonment claim.
        const anyRegistered = photosNow.some((pp) => pp.state === 'registered');
        const allRegistered =
          photosNow.length > 0 && photosNow.every((pp) => pp.state === 'registered');
        const outcome = !anyRegistered
          ? 'finished-without-photos'
          : allRegistered
            ? 'finished-with-photos'
            : 'finished-partial-photos';
        await journal.updateEntry(
          runId,
          entrySeq,
          {
            status: 'cleanup',
            lastObservedOutcome: outcome,
            photos: photosResolved,
          },
          { requireLiveRun: true, requireAuthz: true },
        );
        // The resolution is durably persisted above — no reference can
        // ever become operative again (a cleanup entry never drives
        // photos), so the staging blobs can no longer back anything:
        // discard them. The original recipe files are NEVER touched
        // (§7.2).
        if (photosDeps != null) {
          for (const photo of photosNow) {
            await discardPhotoBlobs(photo);
          }
        }
        await drive();
      });
      driveQueue = op.catch(() => {});
      return op;
    },

    /** Process the batch once — resume driving after external waits. */
    drive: enqueueDrive,

    /** Truthful progress slice for the UI surface (E4D.48 input). */
    progress(): MigrationProgress {
      const snap = journal.snapshot();
      const doc = snap.doc;
      const run = doc?.run ?? null;
      if (run == null) {
        return {
          decision: snap.decision,
          runId: null,
          total: 0,
          done: 0,
          current: null,
          review: [],
          conflicted: [],
          deferred: [],
          held: [],
        };
      }
      const nonTerminal = run.entries.filter(
        (e) => !['done', 'review', 'conflicted', 'deferred'].includes(e.status),
      );
      return {
        decision: snap.decision,
        runId: run.id,
        total: run.entries.length,
        done: run.entries.filter((e) => e.status === 'done').length,
        current: nonTerminal.length > 0 ? nonTerminal[0]!.seq : null,
        review: run.entries.filter((e) => e.status === 'review').map((e) => e.seq),
        conflicted: run.entries.filter((e) => e.status === 'conflicted').map((e) => e.seq),
        deferred: run.entries.filter((e) => e.status === 'deferred').map((e) => e.seq),
        held: nonTerminal.map((e) => e.seq),
      };
    },
  };
}

export type MigrationEngine = ReturnType<typeof createMigrationEngine>;
