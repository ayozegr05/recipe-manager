import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import { withTimeout } from '@/lib/withTimeout';
import {
  claimPartition,
  createPartitionClaim,
  holdsPartitionClaim,
  withPartitionLock,
} from './storage-partitions';
import { validateStoredRecipe, type LocalRecipe } from '../recipes/data/local-recipe';

/**
 * Per-owner migration journal (Phase 4D.2) — ONE durable document at
 * `@recipe-manager/migration/<ownerId>/v1` holding consent AND the
 * committed batch (run + entries). Design contract (§3–§5, §13):
 *
 *  - **Atomic consent + batch membership:** consent `'accepted'` and
 *    `run:{id, entries}` commit in a SINGLE journal write — no durable
 *    state exists where consent is accepted but the batch is absent.
 *    The run migrates exactly the persisted `localId` list; entries
 *    are never rebuilt or extended after the commit.
 *  - **Fail-closed parse:** any malformed field → `corrupt`, never a
 *    guess — a corrupted journal reports the run `'error'` and nothing
 *    is dispatched or deleted.
 *  - **Read-modify-write serialization:** every mutation re-reads,
 *    re-validates and rewrites the doc INSIDE the journal's partition
 *    lock (`withPartitionLock` on the journal key) — an abort that
 *    lands its write first is seen by every later mutation.
 *  - **Lock order (global):** any operation needing BOTH locks takes
 *    the guest-partition lock FIRST, then the journal lock. This
 *    module is journal-only — it never touches the guest partition.
 *  - **Caller timeout ≠ cancellation:** the journal lock is tied to
 *    the underlying `setItem` promise — it stays held until the write
 *    SETTLES; a caller-side timeout detaches the caller only, and a
 *    queued mutation can never persist ahead of an unsettled write.
 *  - **Quarantine:** unreadable/unparsable/regressing state puts the
 *    journal in `quarantined` — ALL mutations refuse, consent is only
 *    what a validated re-read proves (a stale write can never
 *    "restore" consent).
 *  - **Runtime fencing (4D.4r4):** durable `consent:'accepted'` never
 *    reactivates an interrupted run. Every operation additionally
 *    requires a LIVE `authz` — `{runtimeId, runId, at}` minted by an
 *    explicit user act in the CURRENT JS runtime. Docs carry the
 *    writer's `runtimeId` + monotonic `writeSeq`; a doc with a lower
 *    seq than the observed baseline is stale DATA (quarantine), never
 *    authorization — late writes cannot grant authorization.
 */

export const MIGRATION_JOURNAL_PREFIX = '@recipe-manager/migration/';
export const MIGRATION_JOURNAL_VERSION = 1;
const LOAD_TIMEOUT_MS = 2_000;

/** Journal partition key — owns its own lock via `withPartitionLock`. */
export const migrationJournalKey = (ownerId: string) => `${MIGRATION_JOURNAL_PREFIX}${ownerId}/v1`;

/**
 * Identity of THIS JavaScript runtime — minted once per process. An
 * `authz` record only authorizes operations while
 * `authz.runtimeId === CURRENT_RUNTIME_ID`: a restart (or a late write
 * authored by an older runtime) can never mint live authorization.
 */
export const CURRENT_RUNTIME_ID = Crypto.randomUUID();

export type MigrationConsent = 'pending' | 'later' | 'never' | 'accepted';

/** Live-runtime authorization marker — minted by explicit user act only. */
export interface JournalAuthz {
  runtimeId: string;
  runId: string;
  at: string;
}

/** §11 settlement vocabulary — surfaced, never conflated. */
export type Settlement =
  | 'operation-confirmed'
  | 'desired-state-satisfied'
  | 'not-landed-observed'
  | 'operation-unresolved'
  | 'conflicted';

export type MigrationEntryStatus =
  | 'queued'
  | 'snapshotted'
  | 'dispatched'
  | 'created'
  | 'uncertain'
  | 'conflicted'
  | 'deferred'
  | 'photos'
  | 'cleanup'
  | 'review'
  | 'done';

export interface MigrationPhoto {
  photoId: string;
  fileName: string;
  state: 'pending' | 'register-dispatched' | 'registered' | 'released';
  /**
   * Bounded attempt history (last 3) — each attempt persists its hash
   * association BEFORE the register dispatches so a late landing binds
   * the correct attempt (4D.5r3+).
   */
  attempts?: {
    generation: string;
    publicId: string;
    /** Immutable copy of the original local bytes (4D.5r4). */
    snapshotRef: string;
    /** Frozen transformed bytes actually sent (4D.5r5). */
    uploadRef?: string;
    /** sha of the ORIGINAL local source bytes (the snapshot). */
    localContentHash: string;
    /** sha of frozen bytes sent (== local unless transformed). */
    uploadContentHash: string;
    at: number;
  }[];
  /** The generation actually present on the server subdoc — may be an
   *  older attempt that landed late, never assumed (P2-02). */
  registeredGeneration?: string;
  publicId?: string;
  generation?: string;
  /**
   * Per-photo failure evidence (4D.6): transport failure, unsupported
   * format, provenance break or attempt-cap exhaustion — the photo
   * stays `pending`, never blocks the recipe, never loses the file.
   */
  lastError?: { code: string; at: number };
}

export interface MigrationEntry {
  seq: number;
  /** `local-<uuid>` — the local record id. */
  localId: string;
  /**
   * Immutable idempotency key (P2-03): `localId` when it satisfies the
   * wire contract, otherwise a `mr-<uuid>` replacement minted and
   * persisted at batch-commit — reused verbatim across retries,
   * reconciles and restarts; never re-minted.
   */
  clientId: string;
  status: MigrationEntryStatus;
  /** Exact stored record incl. localRev — persisted at snapshot. */
  snapshot?: LocalRecipe;
  snapshotLocalRev?: number;
  /** Canonical contentHash at snapshot. */
  snapshotHash?: string;
  /** Membership of the local favorites set at snapshot. */
  favoriteAtSnapshot?: boolean;
  /** Favorite moved after the snapshot — set preserved, flagged. */
  favoriteChanged?: boolean;
  /** Persisted BEFORE the create fires — the frozen replay body. */
  dispatchedIntent?: {
    fields: Record<string, unknown>;
    contentHash: string;
    dispatchedAt: number;
  };
  serverId?: string;
  /** Latest echo rev — fences photo ops. */
  serverRev?: number;
  settlement?: Settlement;
  photos?: MigrationPhoto[];
  lastError?: { code: string; at: number };
  /**
   * Evidence-only annotation (§7.1/§10, 4D.3r5) — journaled when a
   * late/committed outcome is observed but the entry must NOT advance
   * (post-abort hold, uncertain release boundary):
   * `'released'`/`'released-before-abort'`/`'release-uncertain'`/
   * `'create-echo-after-abort'`/… — it updates what the user sees,
   * NEVER performs a transition by itself.
   */
  lastObservedOutcome?: string;
}

/**
 * Evidence derivation (4D.7 physical-acceptance fix 3-B): per-photo
 * failure is journaled at `photos[i].lastError` — NEVER at entry level
 * — so any surface reasoning about photo failure must read the real
 * evidence, not the wrong field.
 */
export function entryHasPhotoFailureEvidence(entry: MigrationEntry): boolean {
  return (entry.photos ?? []).some((p) => p.lastError != null);
}

/**
 * Availability of the explicit "finish without photos" act, derived
 * from the REAL photo/engine state — mirroring exactly what the
 * engine's act can honor:
 *
 *  - the entry must actually be awaiting its photos;
 *  - at least one photo must carry journaled failure evidence (a
 *    recoverable sign/upload/provenance failure the act abandons) —
 *    a transfer merely in progress is NOT abandonable evidence;
 *  - NO photo may be `register-dispatched`: its register was already
 *    sent and the outcome is uncertain — the server may still bind
 *    the bytes, so offering the act would promise a false "without
 *    photos" outcome and risk discarding blobs a durable reference
 *    needs. The engine HOLDs such entries; the UI must not offer the
 *    act either.
 */
export function canFinishEntryWithoutPhotos(entry: MigrationEntry): boolean {
  if (entry.status !== 'photos') return false;
  const photos = entry.photos ?? [];
  if (!photos.some((p) => p.lastError != null)) return false;
  if (photos.some((p) => p.state === 'register-dispatched')) return false;
  return true;
}

export interface MigrationRun {
  /** `mr-run-<uuid>`. */
  id: string;
  /** JS runtime that started the run (fencing, §3). */
  runtimeId: string;
  startedAt: string;
  /** Ordered batch — replay in seq order; never rebuilt or extended. */
  entries: MigrationEntry[];
  doneAt?: string;
  abortedAt?: string;
}

export interface MigrationJournalFile {
  version: 1;
  ownerId: string;
  /** Writer identity + monotonic seq — a doc from an older runtime or
   *  a lower seq than the observed baseline is stale DATA, never
   *  authorization (regression detection only — AsyncStorage has no
   *  fencing token). */
  runtimeId: string;
  writeSeq: number;
  consent: MigrationConsent;
  consentAt: string;
  /** Live-runtime authorization marker — minted by an explicit user
   *  act in the CURRENT runtime; required (with consent) for any
   *  current-runtime operation. Absent/stale → run is `interrupted`. */
  authz?: JournalAuthz;
  /** One run at a time — `null` with `consent:'accepted'` is treated
   *  as unconsented (E4D.55: never rebuilt from partition state). */
  run: MigrationRun | null;
}

export type JournalHydration =
  | { status: 'empty' | 'ready'; doc: MigrationJournalFile }
  | { status: 'corrupt' | 'timeout' | 'error'; doc: null };

export type JournalDecision =
  /** Not hydrated, quarantined or unreadable — no decision derivable. */
  | 'unreadable'
  /** `'pending'` consent — OR `'accepted'` with no run: fresh consent
   *  is required (a missing batch is never rebuilt — E4D.55). */
  | 'prompt'
  /** `'later'` / `'never'` — durable suppression ('later' re-prompts
   *  on the next sign-in — an engine boundary, not journal state). */
  | 'suppressed'
  /** accepted + non-terminal run + NO live authz → resume required,
   *  zero dispatch (restart / JS reload — 4D.4r4). */
  | 'interrupted'
  /** An abort was REQUESTED in this runtime but not yet durably
   *  confirmed — the run is blocked and the outcome is uncertain:
   *  zero dispatch, abort intent still in flight. */
  | 'abort-pending'
  /** accepted + run.abortedAt — the batch is held, not replayable. */
  | 'aborted'
  /** accepted + run.doneAt — the batch completed. */
  | 'done'
  /** accepted + live run + live authz — operations may proceed. */
  | 'live';

export interface JournalSnapshot {
  hydrated: boolean;
  quarantined: boolean;
  /** A journal write is dispatched but not yet settled — a caller may
   *  detach, the fence stays held until the storage promise settles. */
  pendingWrite: boolean;
  doc: MigrationJournalFile | null;
  decision: JournalDecision;
  /**
   * True only while the IN-MEMORY authorization handle of THIS store
   * instance names the current run — minted solely by an explicit
   * `authorizeRun` act, revoked immediately by abort/invalidation.
   * The persisted `authz` marker is EVIDENCE — it never grants
   * authorization by itself (a new instance or a late write can never
   * resurrect a grant).
   */
  liveAuthorization: boolean;
  /**
   * An abort was requested for the current run in this runtime but the
   * durable `abortedAt` is not yet persisted — the run is blocked and
   * the outcome is uncertain (abort request ≠ durable confirmation).
   */
  abortRequested: boolean;
}

export class MigrationJournalError extends Error {
  constructor(
    public readonly reason:
      | 'not-hydrated'
      | 'quarantined'
      | 'stale-owner'
      | 'write-failed'
      | 'write-uncertain'
      /** A precondition/authorization veto — nothing was written. */
      | 'held'
      | 'run-exists'
      | 'no-run'
      | 'no-entry'
      | 'invalid',
    message: string,
  ) {
    super(message);
    this.name = 'MigrationJournalError';
  }
}

// ─── Fail-closed validation ──────────────────────────────────────────────
// Same doctrine as `parseCacheFile`: ANY malformed field → corrupt,
// never a guess — a corrupted journal means nothing is dispatched or
// deleted.

const CLIENT_ID = /^(local|mr)-[A-Za-z0-9_-]{1,64}$/;
const RUN_ID = /^mr-run-[A-Za-z0-9_-]{1,64}$/;
const SERVER_ID = /^[0-9a-f]{24}$/i;
const ENTRY_STATUSES = new Set<string>([
  'queued',
  'snapshotted',
  'dispatched',
  'created',
  'uncertain',
  'conflicted',
  'deferred',
  'photos',
  'cleanup',
  'review',
  'done',
]);
const SETTLEMENTS = new Set<string>([
  'operation-confirmed',
  'desired-state-satisfied',
  'not-landed-observed',
  'operation-unresolved',
  'conflicted',
]);
const CONSENTS = new Set<string>(['pending', 'later', 'never', 'accepted']);
const PHOTO_STATES = new Set<string>(['pending', 'register-dispatched', 'registered', 'released']);

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isIso(v: unknown): v is string {
  return typeof v === 'string' && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
}

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isValidAttempt(v: unknown): boolean {
  return (
    isRec(v) &&
    typeof v.generation === 'string' &&
    v.generation !== '' &&
    typeof v.publicId === 'string' &&
    v.publicId !== '' &&
    typeof v.snapshotRef === 'string' &&
    v.snapshotRef !== '' &&
    (v.uploadRef == null || typeof v.uploadRef === 'string') &&
    typeof v.localContentHash === 'string' &&
    v.localContentHash !== '' &&
    typeof v.uploadContentHash === 'string' &&
    v.uploadContentHash !== '' &&
    typeof v.at === 'number' &&
    Number.isFinite(v.at)
  );
}

function isValidPhoto(v: unknown): v is MigrationPhoto {
  return (
    isRec(v) &&
    typeof v.photoId === 'string' &&
    v.photoId !== '' &&
    typeof v.fileName === 'string' &&
    v.fileName !== '' &&
    typeof v.state === 'string' &&
    PHOTO_STATES.has(v.state) &&
    (v.attempts == null ||
      (Array.isArray(v.attempts) && v.attempts.length <= 3 && v.attempts.every(isValidAttempt))) &&
    (v.registeredGeneration == null || typeof v.registeredGeneration === 'string') &&
    (v.publicId == null || typeof v.publicId === 'string') &&
    (v.generation == null || typeof v.generation === 'string') &&
    (v.lastError == null ||
      (isRec(v.lastError) &&
        typeof v.lastError.code === 'string' &&
        typeof v.lastError.at === 'number'))
  );
}

function isValidDispatchedIntent(v: unknown): boolean {
  return (
    isRec(v) &&
    isRec(v.fields) &&
    typeof v.contentHash === 'string' &&
    v.contentHash !== '' &&
    typeof v.dispatchedAt === 'number' &&
    Number.isFinite(v.dispatchedAt)
  );
}

function isValidEntry(v: unknown): v is MigrationEntry {
  return (
    isRec(v) &&
    isNonNegativeInt(v.seq) &&
    typeof v.localId === 'string' &&
    v.localId.startsWith('local-') &&
    typeof v.clientId === 'string' &&
    CLIENT_ID.test(v.clientId) &&
    typeof v.status === 'string' &&
    ENTRY_STATUSES.has(v.status) &&
    (v.snapshot == null || validateStoredRecipe(v.snapshot) !== null) &&
    (v.snapshotLocalRev == null || isNonNegativeInt(v.snapshotLocalRev)) &&
    (v.snapshotHash == null || typeof v.snapshotHash === 'string') &&
    (v.favoriteAtSnapshot == null || typeof v.favoriteAtSnapshot === 'boolean') &&
    (v.favoriteChanged == null || typeof v.favoriteChanged === 'boolean') &&
    (v.dispatchedIntent == null || isValidDispatchedIntent(v.dispatchedIntent)) &&
    (v.serverId == null || (typeof v.serverId === 'string' && SERVER_ID.test(v.serverId))) &&
    (v.serverRev == null ||
      (typeof v.serverRev === 'number' && Number.isInteger(v.serverRev) && v.serverRev >= 1)) &&
    (v.settlement == null || (typeof v.settlement === 'string' && SETTLEMENTS.has(v.settlement))) &&
    (v.photos == null || (Array.isArray(v.photos) && v.photos.every(isValidPhoto))) &&
    (v.lastError == null ||
      (isRec(v.lastError) &&
        typeof v.lastError.code === 'string' &&
        typeof v.lastError.at === 'number')) &&
    (v.lastObservedOutcome == null || typeof v.lastObservedOutcome === 'string')
  );
}

function isValidRun(v: unknown): v is MigrationRun {
  return (
    isRec(v) &&
    typeof v.id === 'string' &&
    RUN_ID.test(v.id) &&
    typeof v.runtimeId === 'string' &&
    v.runtimeId !== '' &&
    isIso(v.startedAt) &&
    Array.isArray(v.entries) &&
    v.entries.every(isValidEntry) &&
    // Entries replay strictly in seq order — gaps or duplicates would
    // make resume order ambiguous (fail closed).
    (v.entries as MigrationEntry[]).every((e, i, all) => i === 0 || e.seq > all[i - 1]!.seq) &&
    (v.doneAt == null || isIso(v.doneAt)) &&
    (v.abortedAt == null || isIso(v.abortedAt))
  );
}

function isValidAuthz(v: unknown): v is JournalAuthz {
  return (
    isRec(v) &&
    typeof v.runtimeId === 'string' &&
    v.runtimeId !== '' &&
    typeof v.runId === 'string' &&
    RUN_ID.test(v.runId) &&
    isIso(v.at)
  );
}

/** Full fail-closed doc validation — any malformed field → null. */
export function validateJournalFile(value: unknown): MigrationJournalFile | null {
  if (
    !isRec(value) ||
    value.version !== MIGRATION_JOURNAL_VERSION ||
    typeof value.ownerId !== 'string' ||
    value.ownerId === '' ||
    typeof value.runtimeId !== 'string' ||
    value.runtimeId === '' ||
    !isNonNegativeInt(value.writeSeq) ||
    typeof value.consent !== 'string' ||
    !CONSENTS.has(value.consent) ||
    !isIso(value.consentAt) ||
    (value.authz != null && !isValidAuthz(value.authz)) ||
    !(value.run === null || isValidRun(value.run))
  ) {
    return null;
  }
  return value as unknown as MigrationJournalFile;
}

// ─── Store ───────────────────────────────────────────────────────────────

interface StorageAdapter {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const READ_TIMEOUT = Symbol('journal-read-timeout');

/**
 * Synchronous `=== true` authorization — the 4D.1 doctrine: absent,
 * false, a throw or a thenable verdict all fail closed; a Promise from
 * an incorrect async callback has its rejection swallowed so nothing
 * rejects unhandled.
 */
function authorized(fn: ((op: 'journal-mutation') => boolean) | undefined): boolean {
  if (typeof fn !== 'function') return false;
  let verdict: unknown;
  try {
    verdict = fn('journal-mutation');
  } catch {
    return false;
  }
  if (verdict === true) return true;
  if (verdict != null && typeof (verdict as Promise<unknown>).then === 'function') {
    (verdict as Promise<unknown>).then(undefined, () => {});
  }
  return false;
}

function defaultDoc(ownerId: string): MigrationJournalFile {
  return {
    version: MIGRATION_JOURNAL_VERSION,
    ownerId,
    runtimeId: CURRENT_RUNTIME_ID,
    writeSeq: 0,
    consent: 'pending',
    consentAt: new Date().toISOString(),
    run: null,
  };
}

function isTerminal(run: MigrationRun): boolean {
  return run.doneAt != null || run.abortedAt != null;
}

/**
 * Creates the per-owner journal store. `runtimeId` is injectable ONLY
 * so tests can simulate a process restart — production callers always
 * use the default `CURRENT_RUNTIME_ID`.
 */
export function createMigrationJournal(
  storage: StorageAdapter = AsyncStorage,
  ownerId: string,
  opts?: { runtimeId?: string },
) {
  const journalKey = migrationJournalKey(ownerId);
  const runtimeId = opts?.runtimeId ?? CURRENT_RUNTIME_ID;
  const claim = createPartitionClaim(`migration-journal-${ownerId}`);

  let hydrated = false;
  /** Unknown/unreadable state → ALL mutations refuse (fail closed). */
  let quarantined = false;
  /** Last validated doc — the basis every mutation re-validates. */
  let lastDoc: MigrationJournalFile | null = null;
  /**
   * Highest `writeSeq` observed this runtime — a persisted doc with a
   * lower seq is a stale overwrite → quarantine, never authorization.
   */
  let baselineSeq = 0;
  /** Byte-exact last confirmed write — reconcile ambiguous settles. */
  let lastConfirmedRaw: string | null = null;
  /** A dispatched-but-unsettled write — surfaced, never interrupted. */
  let pendingWrite = false;
  /**
   * A durable doc was CONFIRMED this runtime (valid from-storage read
   * or our own committed write): a later `null` read is a
   * DISAPPEARANCE — quarantine, never a fresh "empty" journal.
   */
  let confirmedDocSeen = false;
  /**
   * THE live authorization — an in-memory handle bound to this owner,
   * this store generation and one runId. Minted ONLY by an explicit
   * `authorizeRun` act; revoked immediately on abort request, stale
   * generation or invalidation. Persisted `authz` is evidence — it can
   * never mint this handle (no pending or late write restores it).
   */
  let liveAuthzRunId: string | null = null;
  /**
   * The abort REQUEST (in-memory) — distinct from durable `abortedAt`:
   * set synchronously on `abortRun`, so a persistence failure still
   * leaves the run blocked and the state honestly uncertain. Cleared
   * only by a fresh explicit `authorizeRun` for the same run.
   */
  let abortRequestedForRunId: string | null = null;
  /**
   * Monotonic token bumped on EVERY abort request — an `authorizeRun`
   * observes it at call time; any newer abort landing before its write
   * settles wins (no settling write restores the handle).
   */
  let abortRequestToken = 0;
  /** Generation invalidated (logout/supersession) — mutations refuse. */
  let dead = false;

  function guard(): MigrationJournalError | null {
    if (dead) {
      return new MigrationJournalError(
        'stale-owner',
        'journal generation invalidated — mutations refused',
      );
    }
    if (!hydrated) {
      return new MigrationJournalError('not-hydrated', 'journal used before hydrate()');
    }
    if (quarantined) {
      return new MigrationJournalError(
        'quarantined',
        'journal state unknown — mutations held until a validated re-read',
      );
    }
    return null;
  }

  function parseDoc(raw: string): MigrationJournalFile | null {
    try {
      const doc = validateJournalFile(JSON.parse(raw));
      // The doc must name THIS owner — a foreign journal under this key
      // is corrupt for this partition.
      if (doc == null || doc.ownerId !== ownerId) return null;
      return doc;
    } catch {
      return null;
    }
  }

  /**
   * Read + validate the persisted doc — bounded by the load timeout.
   * `{doc:null}` marks the journal quarantined (unreadable/invalid/
   * regressed); `{fromStorage:false}` means the file was absent and
   * the doc is the synthesized default — never a persisted claim.
   */
  async function readDoc(): Promise<
    { doc: MigrationJournalFile; fromStorage: boolean } | { doc: null }
  > {
    let raw: string | null | typeof READ_TIMEOUT;
    try {
      raw = await withTimeout<string | null | typeof READ_TIMEOUT>(
        storage.getItem(journalKey),
        LOAD_TIMEOUT_MS,
        READ_TIMEOUT,
      );
    } catch {
      quarantined = true;
      return { doc: null };
    }
    if (raw === READ_TIMEOUT) {
      // A hung read leaves ordering unknown → quarantine (the abandoned
      // read may still settle — nothing subscribes to it).
      quarantined = true;
      return { doc: null };
    }
    if (raw == null) {
      // Absent file: legitimate ONLY before any confirmed doc existed.
      // A previously-confirmed journal that vanishes is a
      // DISAPPEARANCE — quarantine, never a rebuild or an overwrite:
      // retention obligations ride on the last validated doc.
      if (confirmedDocSeen) {
        quarantined = true;
        return { doc: null };
      }
      return { doc: defaultDoc(ownerId), fromStorage: false };
    }
    const doc = parseDoc(raw);
    if (doc == null) {
      quarantined = true;
      return { doc: null };
    }
    if (doc.writeSeq < baselineSeq) {
      // Stale-write regression: an older doc overwrote a newer one —
      // stale DATA, never authorization → quarantine.
      quarantined = true;
      return { doc: null };
    }
    confirmedDocSeen = true;
    lastConfirmedRaw = raw;
    return { doc, fromStorage: true };
  }

  /**
   * The ONLY journal write path — read-modify-write INSIDE the
   * partition lock, tied to the storage promise's real settle:
   *
   *  - caller-side timeouts detach the caller only — the lock stays
   *    held until `setItem` resolves or rejects, so a queued abort (or
   *    any later mutation) can NEVER persist ahead of an unsettled
   *    write; journal order is durable order;
   *  - a rejected write reconciles byte-exactly: landed candidate →
   *    commit; last-confirmed bytes → ordinary failure; anything else
   *    → `write-uncertain` + quarantine (state unknown — never guess).
   */
  async function mutate<T>(
    fn: (doc: MigrationJournalFile) => { doc: MigrationJournalFile; out: T },
  ): Promise<T> {
    const guardError = guard();
    if (guardError) throw guardError;
    return withPartitionLock(journalKey, async () => {
      // Re-validate generation/quarantine AFTER the lock wait — an
      // invalidate() or quarantine landing while queued must stop the
      // op before it reads or dispatches anything.
      const lockedGuard = guard();
      if (lockedGuard) throw lockedGuard;
      // A newer journal generation claimed the partition — this
      // mutation is skipped entirely (never silently durable) and the
      // stale generation's authorization dies with it.
      if (!holdsPartitionClaim(journalKey, claim)) {
        liveAuthzRunId = null;
        throw new MigrationJournalError(
          'stale-owner',
          'journal partition superseded by a newer generation',
        );
      }
      const read = await readDoc();
      if (read.doc == null) {
        throw new MigrationJournalError(
          'quarantined',
          'journal read failed validation — mutations held',
        );
      }
      // The read above awaited storage — re-check right before the
      // dispatch decision (invalidate() may have landed meanwhile).
      const preDispatchGuard = guard();
      if (preDispatchGuard) throw preDispatchGuard;
      const { doc: next, out } = fn(read.doc);
      const stamped: MigrationJournalFile = {
        ...next,
        ownerId,
        runtimeId,
        writeSeq: read.doc.writeSeq + 1,
      };
      // Never persist a doc that fails its own validator — a broken
      // mutation must not produce a corrupt journal.
      if (validateJournalFile(stamped) == null) {
        throw new MigrationJournalError(
          'invalid',
          'mutation produced an invalid journal doc — not persisted',
        );
      }
      const expectedRaw = JSON.stringify(stamped);
      pendingWrite = true;
      try {
        await storage.setItem(journalKey, expectedRaw);
      } catch (writeError) {
        // Ambiguous settle: reconcile byte-exactly AFTER the settle —
        // never instead of it, never a blind republish.
        let raw: string | null | typeof READ_TIMEOUT | undefined;
        try {
          raw = await withTimeout<string | null | typeof READ_TIMEOUT>(
            storage.getItem(journalKey),
            LOAD_TIMEOUT_MS,
            READ_TIMEOUT,
          );
        } catch {
          raw = undefined;
        }
        if (raw === expectedRaw) {
          lastConfirmedRaw = expectedRaw;
          lastDoc = stamped;
          baselineSeq = stamped.writeSeq;
          confirmedDocSeen = true;
          return out;
        }
        if (raw === lastConfirmedRaw) {
          // Previous confirmed state intact → ordinary failure.
          throw new MigrationJournalError(
            'write-failed',
            `journal write rejected: ${(writeError as Error)?.message ?? 'unknown'}`,
          );
        }
        // Unknown state → quarantine: nothing else is writable.
        quarantined = true;
        throw new MigrationJournalError(
          'write-uncertain',
          'journal write outcome unknown — mutations held until a validated re-read',
        );
      } finally {
        pendingWrite = false;
      }
      lastConfirmedRaw = expectedRaw;
      lastDoc = stamped;
      baselineSeq = stamped.writeSeq;
      confirmedDocSeen = true;
      return out;
    });
  }

  /**
   * Live authorization comes ONLY from the in-memory handle — never
   * from `doc.authz` (evidence). A persisted marker minted by a
   * previous instance, even in the same runtime, grants nothing to
   * this generation until its own explicit `authorizeRun` act.
   */
  function liveAuthorizationFor(doc: MigrationJournalFile): boolean {
    // Losing the partition claim to a newer generation revokes the
    // grant IMMEDIATELY — no write attempt needed to observe it.
    return (
      !dead &&
      hydrated &&
      holdsPartitionClaim(journalKey, claim) &&
      !quarantined &&
      doc.run != null &&
      !isTerminal(doc.run) &&
      liveAuthzRunId === doc.run.id
    );
  }

  /** Abort REQUEST for this run is in flight but not yet durable. */
  function abortPendingFor(doc: MigrationJournalFile): boolean {
    return doc.run != null && abortRequestedForRunId === doc.run.id;
  }

  return {
    /**
     * Read + validate the journal — claims the partition inside the
     * lock so a stale generation's late write can only land BEFORE
     * this claim (consistent) or be skipped afterwards.
     */
    async hydrate(): Promise<JournalHydration> {
      return withPartitionLock(journalKey, async () => {
        claimPartition(journalKey, claim);
        const read = await readDoc();
        hydrated = true;
        if (read.doc == null) {
          return { status: 'corrupt', doc: null };
        }
        baselineSeq = Math.max(baselineSeq, read.doc.writeSeq);
        lastDoc = read.doc;
        return { status: read.fromStorage ? 'ready' : 'empty', doc: read.doc };
      });
    },

    /** The derived view — what the durable doc + live authz permit. */
    snapshot(): JournalSnapshot {
      const doc = lastDoc;
      const liveAuth = doc != null && liveAuthorizationFor(doc);
      const decision: JournalDecision =
        dead || !hydrated || quarantined || doc == null
          ? 'unreadable'
          : doc.consent === 'pending'
            ? 'prompt'
            : doc.consent === 'later' || doc.consent === 'never'
              ? 'suppressed'
              : doc.run == null
                ? 'prompt' // accepted + no run → unconsented (E4D.55)
                : isTerminal(doc.run)
                  ? doc.run.doneAt != null
                    ? 'done'
                    : 'aborted'
                  : abortPendingFor(doc)
                    ? 'abort-pending' // abort intent ≠ durable confirmation
                    : liveAuth
                      ? 'live'
                      : 'interrupted';
      return {
        hydrated,
        quarantined,
        pendingWrite,
        doc,
        decision,
        liveAuthorization: liveAuth,
        abortRequested: doc != null && abortPendingFor(doc),
      };
    },

    /**
     * Consent decisions — 'later'/'never' suppression and 'pending'
     * re-enablement (settings reversal of 'never'). `'accepted'` is
     * NEVER writable directly: consent + batch commit atomically in
     * `startRun` only.
     */
    async recordConsent(consent: 'later' | 'never' | 'pending'): Promise<void> {
      await mutate((doc) => {
        if (doc.run != null && !isTerminal(doc.run)) {
          throw new MigrationJournalError(
            'held',
            'a live run exists — consent decisions are suspended',
          );
        }
        return {
          doc: { ...doc, consent, consentAt: new Date().toISOString() },
          out: undefined,
        };
      });
    },

    /**
     * Atomic consent + batch membership (P1-02 / E4D.54): the SINGLE
     * write commits `{consent:'accepted', run:{id, entries}}` — the
     * batch is exactly `localIds`, stable forever after; recipes added
     * to the guest partition afterwards never enter this run.
     *
     * `clientId` per entry follows P2-03: `localId` when it satisfies
     * the wire contract, else a `mr-<uuid>` replacement minted and
     * persisted in the SAME write — never re-minted.
     *
     * A live run vetoes (`run-exists`): a batch is never rebuilt or
     * extended — only a terminal run may be superseded.
     */
    async startRun(localIds: string[]): Promise<MigrationRun> {
      // Freeze the batch SYNCHRONOUSLY at the call boundary — a caller
      // mutating the original array during the await must never change
      // what commits. Invalid or duplicate ids reject BEFORE any
      // queueing or write.
      const batch = [...localIds];
      if (
        batch.length === 0 ||
        !batch.every((id) => typeof id === 'string' && id.startsWith('local-')) ||
        new Set(batch).size !== batch.length
      ) {
        throw new MigrationJournalError(
          'invalid',
          'batch must be non-empty, unique `local-*` recipe ids',
        );
      }
      return mutate((doc) => {
        if (doc.run != null && !isTerminal(doc.run)) {
          throw new MigrationJournalError(
            'run-exists',
            'a non-terminal run already exists — the batch is stable',
          );
        }
        const entries: MigrationEntry[] = batch.map((localId, seq) => ({
          seq,
          localId,
          clientId: CLIENT_ID.test(localId) ? localId : `mr-${Crypto.randomUUID()}`,
          status: 'queued',
        }));
        const run: MigrationRun = {
          id: `mr-run-${Crypto.randomUUID()}`,
          runtimeId,
          startedAt: new Date().toISOString(),
          entries,
        };
        return {
          doc: { ...doc, consent: 'accepted', consentAt: new Date().toISOString(), run },
          out: run,
        };
      });
    },

    /**
     * Live-runtime authorization (4D.4r4) — the ONLY explicit act that
     * mints the in-memory authorization handle for `runId`, bound to
     * this store generation. Persists `authz{runtimeId, runId, at}` as
     * durable EVIDENCE; the live grant lives only in this instance —
     * a restart, a sibling instance or a late write mints nothing.
     * A fresh act also clears a pending abort intent for the run.
     */
    async authorizeRun(runId: string): Promise<void> {
      // An authorizeRun invoked AFTER an abort was requested is itself
      // the explicit renewal act — it may clear the pending flag. But
      // ANY newer abort landing before this write settles wins: the
      // observed token proves no revoke raced the act.
      const observedAbortToken = abortRequestToken;
      await mutate((doc) => {
        if (doc.run == null) {
          throw new MigrationJournalError('no-run', 'no run to authorize');
        }
        if (doc.run.id !== runId) {
          throw new MigrationJournalError('held', 'authz must name the current run');
        }
        if (isTerminal(doc.run)) {
          throw new MigrationJournalError('held', 'a terminal run needs no authorization');
        }
        if (doc.consent !== 'accepted') {
          throw new MigrationJournalError('held', 'consent is not accepted');
        }
        return {
          doc: {
            ...doc,
            authz: { runtimeId, runId, at: new Date().toISOString() },
          },
          out: undefined,
        };
      });
      // A newer abort requested while this write was in flight wins —
      // the revoke stands; a settling write never restores the handle.
      if (abortRequestToken !== observedAbortToken) return;
      // The generation died while the write was pending (the write is
      // reconciled as landed evidence, never assumed cancelled) — NEVER
      // mint a grant after invalidation.
      if (dead || quarantined || !holdsPartitionClaim(journalKey, claim)) {
        throw new MigrationJournalError(
          'stale-owner',
          'journal generation invalidated before authorization could be granted',
        );
      }
      // The explicit act completed AND its evidence is durable —
      // mint the live handle now (never before the write settles).
      liveAuthzRunId = runId;
      abortRequestedForRunId = null;
    },

    /**
     * Explicit user abort — requested for `runId`. The request revokes
     * the in-memory authorization IMMEDIATELY (before any write): even
     * if `setItem` later fails, nothing may act under the old grant,
     * the run stays blocked (`abort-pending`) and the uncertain state
     * is surfaced. No pending or late write can restore the handle.
     *
     * `runId` binds the request to the expected run — a stale abort
     * aimed at a superseded run can never abort the current one.
     */
    /**
     * Durable run closure — the protocol-level completion the batch
     * earns when EVERY entry is terminal. Persisted as `run.doneAt` in
     * one atomic mutation; the derived decision becomes 'done' and a
     * later `startRun` may supersede the terminal run for a new batch.
     *
     * Vetoes (fail closed — a false close strands obligations):
     * - entries outstanding: ANY non-terminal entry (`queued`…`photos`
     *   …`cleanup`, `uncertain`, held states) blocks closure — their
     *   obligations are not resolved.
     * - an abort in flight (requested but not yet durable) — the two
     *   terminal outcomes never race: journal order decides.
     * - an already-aborted run can NEVER close done — abort semantics
     *   are preserved verbatim (held entries, unreplayable intents).
     * Idempotent when already done. Historical entries, intents and
     * evidence are never touched — closure writes `doneAt` and nothing
     * else.
     */
    async closeRun(expectedRunId: string): Promise<void> {
      return mutate((doc) => {
        if (doc.run == null) {
          throw new MigrationJournalError('no-run', 'no run to close');
        }
        if (doc.run.id !== expectedRunId) {
          throw new MigrationJournalError(
            'held',
            'close names a superseded run — the current run is untouched',
          );
        }
        if (doc.run.doneAt != null) {
          return { doc, out: undefined }; // idempotent — already closed
        }
        if (doc.run.abortedAt != null) {
          throw new MigrationJournalError('held', 'an aborted run never closes done');
        }
        if (abortPendingFor(doc)) {
          throw new MigrationJournalError('held', 'an abort request is in flight');
        }
        const outstanding = doc.run.entries.some((e) => !TERMINAL_ENTRY_STATUSES.has(e.status));
        if (outstanding) {
          throw new MigrationJournalError('held', 'entries outstanding — the run cannot close');
        }
        return {
          doc: { ...doc, run: { ...doc.run, doneAt: new Date().toISOString() } },
          out: undefined,
        };
      });
    },

    async abortRun(runId: string): Promise<void> {
      // Revoke synchronously — abort REQUEST ≠ durable confirmation.
      if (liveAuthzRunId === runId) liveAuthzRunId = null;
      abortRequestedForRunId = runId;
      abortRequestToken += 1;
      await mutate((doc) => {
        if (doc.run == null) {
          throw new MigrationJournalError('no-run', 'no run to abort');
        }
        if (doc.run.id !== runId) {
          throw new MigrationJournalError(
            'held',
            'abort names a superseded run — the current run is untouched',
          );
        }
        if (doc.run.doneAt != null) {
          throw new MigrationJournalError('held', 'a done run cannot be aborted');
        }
        if (doc.run.abortedAt != null) {
          return { doc, out: undefined }; // idempotent — abort already landed
        }
        return {
          doc: { ...doc, run: { ...doc.run, abortedAt: new Date().toISOString() } },
          out: undefined,
        };
      });
    },

    /**
     * Serialized entry-mutation seam — read-modify-write inside the
     * journal lock: the doc is RE-READ and re-validated before the
     * patch applies, so an abort (or any write) landing first is seen
     * — journal order decides the race, never memory.
     *
     * `expectedRunId` binds the update to the caller's run: a late op
     * whose run was superseded (terminal → a NEW run started) names a
     * different id → veto, zero writes — `seq` alone never identifies
     * an entry across runs.
     *
     * Identity fields (`seq`, `localId`, `clientId`) are immutable —
     * the persisted idempotency key is never re-minted (P2-03).
     *
     * `opts.requireLiveRun` — veto (`held`) when the run is
     * aborted/done OR an abort request is in flight (pending abort
     * blocks live ops even before it lands durably).
     * `opts.requireAuthz` — additionally requires the in-memory
     * authorization handle (§5 publication guard: durable consent or
     * persisted authz evidence alone never authorizes). `opts.authorize`
     * — synchronous `=== true` predicate evaluated on the FRESH doc
     * (missing/false/async all veto, thenables swallowed). Evidence-only
     * updates (no require*) stay available on non-live runs — late
     * arrival evidence never performs an authorized transition.
     */
    async updateEntry(
      expectedRunId: string,
      seq: number,
      patch: Partial<Omit<MigrationEntry, 'seq' | 'localId' | 'clientId'>>,
      opts?: {
        requireLiveRun?: boolean;
        requireAuthz?: boolean;
        authorize?: (op: 'journal-mutation') => boolean;
      },
    ): Promise<MigrationEntry> {
      return mutate((doc) => {
        if (doc.run == null) {
          throw new MigrationJournalError('no-run', 'no run to mutate');
        }
        if (doc.run.id !== expectedRunId) {
          // A late op on a superseded run — never modifies the new one.
          throw new MigrationJournalError(
            'held',
            'operation names a superseded run — the current run is untouched',
          );
        }
        if (opts?.requireLiveRun === true && (isTerminal(doc.run) || abortPendingFor(doc))) {
          // The abort landed (or was requested) first — publication vetoes.
          throw new MigrationJournalError('held', 'run is not live — mutation vetoed');
        }
        if (opts?.requireAuthz === true && !liveAuthorizationFor(doc)) {
          // Restart/interrupt/abort-revoked: no live handle — held.
          throw new MigrationJournalError('held', 'no live runtime authorization');
        }
        if (opts?.authorize != null && !authorized(opts.authorize)) {
          throw new MigrationJournalError('held', 'authorization vetoed the mutation');
        }
        const index = doc.run.entries.findIndex((e) => e.seq === seq);
        if (index < 0) {
          throw new MigrationJournalError('no-entry', `no entry at seq ${seq}`);
        }
        // Identity is immutable — a patch carrying seq/localId/clientId
        // (a JS caller bypassing the type) would rewrite the persisted
        // idempotency key: veto.
        if ('seq' in patch || 'localId' in patch || 'clientId' in patch) {
          throw new MigrationJournalError('invalid', 'entry identity fields are immutable');
        }
        const patched: MigrationEntry = { ...doc.run.entries[index]!, ...patch, seq };
        if (!isValidEntry(patched)) {
          throw new MigrationJournalError('invalid', 'patched entry fails validation');
        }
        const entries = doc.run.entries.map((e, i) => (i === index ? patched : e));
        return {
          doc: { ...doc, run: { ...doc.run, entries } },
          out: patched,
        };
      });
    },

    /** Force a fresh validated re-read — the recovery surface. */
    async refresh(): Promise<MigrationJournalFile | null> {
      return withPartitionLock(journalKey, async () => {
        const read = await readDoc();
        if (read.doc != null) {
          hydrated = true;
          quarantined = false;
          baselineSeq = Math.max(baselineSeq, read.doc.writeSeq);
          lastDoc = read.doc;
        }
        return read.doc;
      });
    },

    /**
     * Run `fn` inside the journal's write-serialization lane — the
     * SAME partition lock every mutation passes through. Because a
     * mutation holds the lane until its `setItem` settles, acquiring
     * the lane means every publication already queued or dispatched
     * has fully settled. Inside the lane this performs a FRESH
     * validated read from storage — not the instance's in-memory
     * snapshot — so writes published by ANOTHER instance of the owner
     * are visible too, and reports whether this generation still holds
     * the partition claim. A decision whose check-and-act must not
     * race a publication (the migration staging sweep, §6 lifecycle)
     * consumes exactly this read: claim lost, unreadable or
     * unconfirmable state must fail closed. The lane is not reentrant:
     * `fn` must never call back into journal mutations.
     */
    async runSerialized<T>(
      fn: (read: { doc: MigrationJournalFile | null; holdsClaim: boolean }) => Promise<T>,
    ): Promise<T> {
      return withPartitionLock(journalKey, async () => {
        const holdsClaim = holdsPartitionClaim(journalKey, claim);
        if (!holdsClaim) {
          return fn({ doc: null, holdsClaim });
        }
        const read = await readDoc();
        return fn({ doc: read.doc, holdsClaim });
      });
    },

    /**
     * Invalidate this generation (logout/supersession): the in-memory
     * authorization handle dies IMMEDIATELY and all later mutations
     * refuse — nothing this instance can do revives the grant.
     */
    invalidate(): void {
      liveAuthzRunId = null;
      dead = true;
    },
  };
}

export type MigrationJournal = ReturnType<typeof createMigrationJournal>;

// ─── Photo protection seam (Phase 4D.4, §7.2) ────────────────────────

/**
 * Terminal entry statuses — their photos need no obligation protection:
 * `done` resolves the obligation; `review`/`conflicted`/`deferred` all
 * preserve the local record verbatim, so its files stay referenced by
 * the record itself. Every other status is a non-terminal obligation —
 * including entries of an ABORTED run (a committed deletion authorizes
 * nothing further; the obligation holds until explicitly resolved).
 */
export const TERMINAL_ENTRY_STATUSES: ReadonlySet<MigrationEntryStatus> =
  new Set<MigrationEntryStatus>(['done', 'review', 'conflicted', 'deferred']);

export type ProtectedPhotoNames =
  | { status: 'ok'; names: ReadonlySet<string> }
  | {
      /**
       * Protection state cannot be established — a journal is missing-
       * mid-read, unparsable, malformed or storage/enumeration failed.
       * The caller must treat deletion as DISABLED (eligibility ∅):
       * unknown state is never proof a file is disposable.
       */
      status: 'unresolvable';
    };

/** Enumerable storage surface — AsyncStorage-shaped, injectable for tests. */
export interface JournalEnumerationStorage {
  getItem(key: string): Promise<string | null>;
  getAllKeys(): Promise<readonly string[]>;
}

/**
 * `readProtectedPhotoNames` — the union of photo file names covered by
 * NON-TERMINAL migration obligations across ALL device journals
 * (every owner — a signed-out owner's obligations still protect).
 *
 * Fail-closed: ANY journal key that fails to read or parse — or an
 * enumeration failure — makes the whole result `'unresolvable'`; a
 * partial union is never presented as complete (E4D.90/97). Each
 * journal is validated with the same fail-closed validator the journal
 * store itself uses; a doc naming a different owner under its key is
 * corrupt and also unresolvable.
 */
export async function readProtectedPhotoNames(
  storage: JournalEnumerationStorage,
): Promise<ProtectedPhotoNames> {
  let keys: readonly string[];
  try {
    keys = await storage.getAllKeys();
  } catch {
    return { status: 'unresolvable' };
  }
  const journalKeys = keys.filter(
    (k) => k.startsWith(MIGRATION_JOURNAL_PREFIX) && k.endsWith('/v1'),
  );
  const names = new Set<string>();
  for (const key of journalKeys) {
    const ownerId = key.slice(MIGRATION_JOURNAL_PREFIX.length, -'/v1'.length);
    let raw: string | null;
    try {
      raw = await storage.getItem(key);
    } catch {
      return { status: 'unresolvable' };
    }
    // A key that enumerates but reads back null vanished mid-scan —
    // state is unknown, never proof of anything.
    if (raw == null) return { status: 'unresolvable' };
    let doc: MigrationJournalFile | null;
    try {
      doc = validateJournalFile(JSON.parse(raw));
    } catch {
      doc = null;
    }
    if (doc == null || doc.ownerId !== ownerId) return { status: 'unresolvable' };
    if (doc.run == null) continue;
    for (const entry of doc.run.entries) {
      if (TERMINAL_ENTRY_STATUSES.has(entry.status)) continue;
      for (const photo of entry.photos ?? []) {
        if (typeof photo.fileName === 'string' && photo.fileName !== '') {
          names.add(photo.fileName);
        }
      }
    }
  }
  return { status: 'ok', names };
}
