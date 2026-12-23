import {
  GUEST_PARTITION_KEY,
  readGuestPartitionFile,
  type RecipeStore,
} from '../recipes/lib/local-recipe-store';
import { RemoteRecipeStoreError, type RemoteRecipeStore } from '../recipes/lib/remote-recipe-store';
import { mutableWireFields, recipeContentHash } from '../recipes/lib/sync-client';
import { withPartitionLock } from './storage-partitions';
import type { FavoritesStore } from '../recipes/lib/favorites-store';
import type { MigrationEntry, MigrationJournal, MigrationRun } from './migration-journal';
import type { LocalRecipe } from '../recipes/data/local-recipe';
import { MigrationJournalError } from './migration-journal';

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

export function createMigrationEngine(deps: MigrationEngineDeps) {
  const { journal, localStore, remoteStore, favorites, storage, isOwner } = deps;

  // ── Authorization predicate (§10 P2-01) ────────────────────────────
  // Synchronous and re-evaluated at EVERY boundary: owner binding,
  // journal parses + consent accepted + run alive (not aborted/done,
  // no abort in flight), live runtime authorization, exact entry
  // binding and the operation-specific allowed entry state.
  function authorizeOp(
    op: 'create' | 'release' | 'release-favorite',
    runId: string,
    entrySeq: number,
  ): boolean {
    if (!isOwner()) return false;
    const snap = journal.snapshot();
    if (!snap.hydrated || snap.quarantined || snap.doc == null) return false;
    if (!snap.liveAuthorization) return false;
    if (snap.abortRequested) return false;
    const doc = snap.doc;
    if (doc.consent !== 'accepted' || doc.run == null) return false;
    if (doc.run.id !== runId) return false;
    if (doc.run.abortedAt != null || doc.run.doneAt != null) return false;
    const entry = doc.run.entries.find((e) => e.seq === entrySeq);
    if (!entry) return false;
    if (op === 'create') return CREATE_ALLOWED.has(entry.status);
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
          case 'photos':
            // Photo transfer is 4D.6 — HELD, protected, recoverable.
            break;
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
        // drive/resume replays it (never a hot retry loop, §5).
        const after = currentRun();
        const now = after != null ? entryOf(after.run, seqEntry.seq) : undefined;
        if (now == null || now.status === before) break;
        if (
          now.status === 'done' ||
          now.status === 'review' ||
          now.status === 'conflicted' ||
          now.status === 'deferred' ||
          now.status === 'photos' ||
          now.status === 'uncertain'
        ) {
          break;
        }
      }
    }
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
        const run = await journal.startRun(ids);
        await journal.authorizeRun(run.id);
        return { status: 'started' as const, runId: run.id };
      });
      if (result.status === 'started') await drive();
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
      await drive();
    },

    /** Explicit user abort — unfinished entries hold (§3). */
    async abortMigration(): Promise<void> {
      const current = currentRun();
      if (current == null) throw new MigrationEngineError('no-run', 'no run to abort');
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
      await journal.updateEntry(
        current.run.id,
        entrySeq,
        { status: 'cleanup', lastObservedOutcome: 'finished-without-photos' },
        { requireLiveRun: true, requireAuthz: true },
      );
      await drive();
    },

    /** Process the batch once — resume driving after external waits. */
    drive,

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
