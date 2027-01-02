import type { PublicUser, UpdateUserRequest } from '@recipe-manager/shared';
import { ApiConfigError, ApiError, ApiNetworkError, ApiTimeoutError } from '@/lib/api-client';
import {
  isRestorable,
  nonce,
  VaultUnavailableError,
  type StoredEntry,
  type Vault,
  type VaultSnapshot,
} from '@/lib/secure-vault';
import type { AuthApi } from './api-auth';

/**
 * AuthController — framework-free core of the Phase 3D AuthProvider.
 *
 * Normative design: Revision 3.4 (proposed design §1–§4). Everything that can
 * mutate persistent credentials runs inside ONE serialized transition queue;
 * every asynchronous boundary re-validates the generation counter, on
 * fulfilled AND rejected paths. Two shared protocols:
 *
 *  A. Revision-scoped compensation (`compensate`) — one protocol for every
 *     superseded commit outcome: both guarded mechanisms attempted
 *     independently, denial classified from OBSERVED store state, an owned
 *     obligation appended whenever denial cannot be proven.
 *  B. Target attribution + identity-safe settlement (`draftTarget` /
 *     `retrySignOutCleanup`) — target identity comes from OBSERVED persisted
 *     reads only; memory is a non-attributive hint; an unreadable target is
 *     attributed solely by the unchanged mutation epoch; settlement removes
 *     only the targets it resolved (by id) and clears only its own notice.
 */

export type AuthStatus = 'loading' | 'guest' | 'connecting' | 'authenticated' | 'degraded';
export type NoticeKind =
  'LOGGED_OUT' | 'LOGGED_OUT_LOCAL' | 'SIGN_OUT_INCOMPLETE' | 'SESSION_EXPIRED';
export interface AuthNotice {
  kind: NoticeKind;
  id: number;
}
export interface AuthSnapshot {
  status: AuthStatus;
  user: PublicUser | null;
  notice: AuthNotice | null;
  /** True while any cleanup obligation is unresolved — drives the visible Retry control. */
  recoveryPending: boolean;
  /**
   * An unordered external profile write could not be ordered against the
   * applied profile (non-monotonic/equal `updatedAt`). Clears only when an
   * orderable read or mutation echo lands — never silently.
   */
  profileStale: boolean;
  /**
   * A profile PATCH settled with an uncertain outcome (timeout/network) and
   * may still commit server-side. Persists until the owner changes — reads
   * can never prove a timed-out request died. Blocks subsequent edits
   * (unless explicitly forced) and qualifies any "saved" copy.
   */
  unresolvedWrites: boolean;
}

export class StaleGenerationError extends Error {
  override name = 'StaleGenerationError';
  constructor() {
    super('generation superseded');
  }
}
export class NotAuthenticatedError extends Error {
  override name = 'NotAuthenticatedError';
  constructor() {
    super('not authenticated');
  }
}
/**
 * Terminal, typed session outcome for an authenticated request. A
 * `transient` outcome may carry the underlying `RemoteFailure` when the
 * refresh chain knew it (network/timeout/HTTP status) — information
 * preservation only, never a policy change: consumers that classify
 * user-facing causes can then tell genuine remote unreachability apart
 * from server errors or local failures instead of guessing.
 */
export class AuthSessionError extends Error {
  override name = 'AuthSessionError';
  constructor(
    readonly outcome: 'expired' | 'lost' | 'transient',
    readonly failure?: RemoteFailure,
  ) {
    super(`session ${outcome}`);
  }
}

export interface Owner {
  sid: string;
  userId: string;
}
export interface CleanupTarget {
  id: number;
  kind: 'logout' | 'expiry' | 'compensation';
  /** `rev` was derived from an OBSERVED store read (never from memory). */
  known: boolean;
  /** The only revision that could be restorable at the target's position (when known). */
  rev: string | null;
  owner: Owner | null;
  entryRev: string | null;
  permitRev: string | null;
  /** Memory-derived — NEVER used for attribution. */
  hint: { owner: Owner | null; rev: string } | null;
  epochAtLogout: number | null;
  noticeId: number | null;
}

type Active = StoredEntry & { accessToken: string | null };
interface Tokens {
  accessToken: string;
  refreshToken: string;
}
export interface Capture {
  gen: number;
  rev: string;
  sid: string;
  userId: string;
  secret: string;
  token: string;
  user: PublicUser;
}

export type RemoteFailure = {
  status: number | 'network' | 'timeout' | 'config';
  code?: string;
  retryAfterSec?: number;
  /**
   * The rejection was NOT a positively typed transport/HTTP error — the
   * transport layer types every genuine connectivity failure as
   * `ApiNetworkError`/`ApiTimeoutError`, so an untyped escape is a local
   * or unexpected failure whose `status` is a conservative fallback and
   * must NEVER be read as evidence of unreachability.
   */
  untyped?: boolean;
};
export type CommitResult =
  | { kind: 'ok' }
  | { kind: 'superseded' }
  | { kind: 'superseded-uncertain' }
  | { kind: 'write-uncertain' }
  | { kind: 'vault-unavailable' }
  | { kind: 'entropy-unavailable' }
  | { kind: 'write-failed'; priorRemains: boolean };
export type AuthenticateResult =
  CommitResult | { kind: 'rejected'; failure: RemoteFailure } | { kind: 'already-authenticated' };
export type SignOutOutcome = 'LOGGED_OUT' | 'LOGGED_OUT_LOCAL' | 'SIGN_OUT_INCOMPLETE';
export type RefreshOutcome =
  | { kind: 'rotated' }
  | { kind: 'rotated-elsewhere'; bearer: string }
  | { kind: 'expired' }
  | { kind: 'lost' }
  | { kind: 'transient'; failure?: RemoteFailure }
  | { kind: 'stale' };
export type RetryVerdict = 'confirmed' | 'superseded' | 'uncertain' | 'failed';
export type RetryResult =
  | { kind: 'noop' }
  | {
      kind: 'ok' | 'failed';
      verdict: RetryVerdict;
      results: { id: number; verdict: RetryVerdict }[];
    };

export interface RequestOptions {
  signal?: AbortSignal;
  /** Absolute deadline across dispatch → flight wait → retry → delivery. */
  deadlineMs?: number;
}

/**
 * Originating binding for profile reads/writes — minted atomically by
 * `ownerContext()`. `opSeq` orders the caller's operations inside the
 * `{gen,sid}` owner; it does NOT establish server commit order.
 */
export interface OwnerContext {
  gen: number;
  sid: string;
  userId: string;
  opSeq: number;
}
export type RemoteApplySource = 'read' | 'mutation';
export type UpdateProfileResult =
  | { kind: 'saved'; user: PublicUser; qualified?: true }
  | { kind: 'unconfirmed' }
  | { kind: 'blocked' }
  | { kind: 'rejected'; failure: RemoteFailure }
  | { kind: 'dropped' };

/** Per-`{gen,sid}` profile ordering state — allocated lazily, reset on owner change. */
interface ProfileOrder {
  key: string;
  opSeq: number;
  appliedOpSeq: number;
  appliedSource: RemoteApplySource | null;
  /** Any read minted at or below this seq is fenced stale (pre-ack). */
  readBarrierSeq: number;
  reconcilePending: boolean;
  profileStale: boolean;
  unresolvedWrites: boolean;
}

const DEFAULT_REQUEST_DEADLINE_MS = 30_000;
const sidOf = (token: string) => token.split('.')[0]!;
const secretOf = (token: string) => token.split('.')[1] ?? '';
const ownerOfEntry = (e: StoredEntry | null): Owner | null =>
  e ? { sid: sidOf(e.refreshToken), userId: e.user.id } : null;

function failureOf(err: unknown): RemoteFailure {
  if (err instanceof ApiError)
    return { status: err.status, code: err.code, retryAfterSec: err.retryAfterSec };
  if (err instanceof ApiTimeoutError) return { status: 'timeout' };
  if (err instanceof ApiConfigError) return { status: 'config' };
  if (err instanceof ApiNetworkError) return { status: 'network' };
  return { status: 'network', untyped: true };
}

/** Failure detail for a transient refresh outcome — the untyped marker rides verbatim. */
function detailOf(res: RemoteFailure): RemoteFailure {
  const f: RemoteFailure = { status: res.status };
  if (res.code !== undefined) f.code = res.code;
  if (res.retryAfterSec !== undefined) f.retryAfterSec = res.retryAfterSec;
  if (res.untyped === true) f.untyped = true;
  return f;
}
async function settle<T>(
  p: Promise<T>,
): Promise<{ ok: true; data: T } | ({ ok: false } & RemoteFailure)> {
  try {
    return { ok: true, data: await p };
  } catch (e) {
    return { ok: false, ...failureOf(e) };
  }
}

/** Waiter-level bound: detaches on timeout/abort and cleans timers+listeners on EVERY path. */
function bounded<T>(
  work: Promise<T>,
  { signal, deadlineMs = DEFAULT_REQUEST_DEADLINE_MS }: RequestOptions = {},
): Promise<T> {
  if (signal?.aborted) {
    work.catch(() => {});
    return Promise.reject(
      Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      work.catch(() => {}); // the underlying flight/native work keeps running, independently
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    };
    const timer = setTimeout(() => {
      cleanup();
      work.catch(() => {});
      reject(new ApiTimeoutError(deadlineMs));
    }, deadlineMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        cleanup();
        resolve(v);
      },
      (e) => {
        cleanup();
        reject(e);
      },
    );
  });
}

export interface AuthControllerOptions {
  vault: Vault;
  api: AuthApi;
}

export class AuthController {
  private readonly vault: Vault;
  private readonly api: AuthApi;

  private generation = 0;
  private active: Active | null = null;
  private status: AuthStatus = 'loading';
  private vaultEpoch = 0;
  private logoutSentFor: string | null = null;
  private readonly obligations: CleanupTarget[] = [];
  private cleanupSeq = 0;
  private noticeSeq = 0;
  private notice: AuthNotice | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly flights = new Map<string, Promise<RefreshOutcome>>();
  private readonly listeners = new Set<() => void>();
  private profileOrder: ProfileOrder | null = null;
  private profileLane: Promise<unknown> = Promise.resolve();
  private snap: AuthSnapshot = {
    status: 'loading',
    user: null,
    notice: null,
    recoveryPending: false,
    profileStale: false,
    unresolvedWrites: false,
  };

  constructor({ vault, api }: AuthControllerOptions) {
    this.vault = vault;
    this.api = api;
  }

  /* ------------------------------ store plumbing ------------------------------ */

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  getSnapshot = (): AuthSnapshot => this.snap;

  private emit(): void {
    const user = this.active?.user ?? null;
    const recoveryPending = this.obligations.length > 0;
    const p = this.currentProfileOrder();
    const profileStale = p?.profileStale ?? false;
    const unresolvedWrites = p?.unresolvedWrites ?? false;
    const s = this.snap;
    if (
      s.status !== this.status ||
      s.user !== user ||
      s.notice?.id !== this.notice?.id ||
      s.recoveryPending !== recoveryPending ||
      s.profileStale !== profileStale ||
      s.unresolvedWrites !== unresolvedWrites
    ) {
      this.snap = {
        status: this.status,
        user,
        notice: this.notice,
        recoveryPending,
        profileStale,
        unresolvedWrites,
      };
    }
    for (const l of [...this.listeners]) l();
  }
  private setStatus(next: AuthStatus): void {
    this.status = next;
    this.emit();
  }
  private setNotice(kind: NoticeKind): number {
    this.notice = { kind, id: ++this.noticeSeq };
    return this.notice.id;
  }
  /** Dismisses a notice by its own identity. An incomplete-sign-out warning is only cleared by verified cleanup. */
  dismissNotice(id: number): void {
    if (this.notice?.id === id && this.notice.kind !== 'SIGN_OUT_INCOMPLETE') {
      this.notice = null;
      this.emit();
    }
  }

  /** Serialized transition queue — the ONLY place persistent credentials are mutated. */
  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.chain.then(op);
    this.chain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /* ----------------------- diagnostics (tests / acceptance) ----------------------- */

  get currentGeneration(): number {
    return this.generation;
  }
  get activeEntry(): Active | null {
    return this.active;
  }
  get cleanupObligations(): readonly CleanupTarget[] {
    return [...this.obligations];
  }
  get pendingCleanup(): CleanupTarget | null {
    return this.obligations.length ? this.obligations[this.obligations.length - 1]! : null;
  }
  get epoch(): number {
    return this.vaultEpoch;
  }

  /* --------------------- profile ordering (Phase 3E) --------------------- */

  /**
   * The ordering record for the CURRENT owner only — `null` when no session
   * is active or the stored record belongs to a previous `{gen,sid}`.
   */
  private currentProfileOrder(): ProfileOrder | null {
    const a = this.active;
    const key = a ? `${this.generation}|${sidOf(a.refreshToken)}` : null;
    return this.profileOrder && this.profileOrder.key === key ? this.profileOrder : null;
  }
  private profileOrderFor(gen: number, sid: string): ProfileOrder {
    const key = `${gen}|${sid}`;
    if (this.profileOrder?.key !== key) {
      this.profileOrder = {
        key,
        opSeq: 0,
        appliedOpSeq: 0,
        appliedSource: null,
        readBarrierSeq: 0,
        reconcilePending: false,
        profileStale: false,
        unresolvedWrites: false,
      };
    }
    return this.profileOrder;
  }

  /**
   * Mints the originating binding for a profile read/write — `{gen,sid,userId}`
   * plus the next `opSeq`, atomically and scoped to the current owner. The
   * allocator lives here so the sequence stays monotonic across screen
   * unmount/remount and multiple account-screen instances; a new owner
   * restarts it at 1 (the barrier is meaningless across owners anyway).
   */
  ownerContext(): OwnerContext | null {
    const a = this.active;
    if (!a || this.status === 'guest' || this.status === 'loading') return null;
    const sid = sidOf(a.refreshToken);
    const p = this.profileOrderFor(this.generation, sid);
    return { gen: this.generation, sid, userId: a.user.id, opSeq: ++p.opSeq };
  }

  /** Metadata rewrite preserving `rev`/`prevRev`/`refreshToken` — NOT a commit. */
  private async persistUser(user: PublicUser): Promise<void> {
    const a = this.active;
    if (!a) return;
    const entry: StoredEntry = {
      v: a.v,
      rev: a.rev,
      prevRev: a.prevRev,
      refreshToken: a.refreshToken,
      user,
      storedAt: new Date().toISOString(),
    };
    await this.vault.writeEntry(entry);
  }

  /**
   * Applies a remote profile document under the originating `{gen,sid,userId}`
   * binding, inside the serialized queue. Ordering (Rev 3.6):
   *  1. local operation fencing — a mutation echo always applies and raises
   *     `readBarrierSeq` (the controller's own counter captured synchronously
   *     at the ack, before any await); any read minted ≤ the barrier drops;
   *  2. strict `updatedAt` gate for unordered ops;
   *  3. explicit ambiguity for unordered EXTERNAL writes — ONE bounded
   *     reconcile; residual ambiguity keeps applied + `profileStale` (no
   *     unconditional convergence under a non-monotonic `updatedAt`).
   */
  applyRemoteUser(
    user: PublicUser,
    ctx: OwnerContext,
    source: RemoteApplySource,
  ): Promise<'applied' | 'dropped'> {
    // Barrier candidate read SYNCHRONOUSLY at the ack — before any await/queued work.
    const ackSeq =
      source === 'mutation'
        ? this.profileOrder && this.profileOrder.key === `${ctx.gen}|${ctx.sid}`
          ? this.profileOrder.opSeq
          : 0
        : 0;
    return this.enqueue(async () => {
      const a = this.active;
      if (
        this.generation !== ctx.gen ||
        !a ||
        sidOf(a.refreshToken) !== ctx.sid ||
        a.user.id !== ctx.userId ||
        user.id !== ctx.userId
      ) {
        return 'dropped';
      }
      const p = this.profileOrderFor(ctx.gen, ctx.sid);
      const apply = async (): Promise<'applied'> => {
        this.active = { ...a, user };
        try {
          await this.persistUser(user); // non-fatal: memory wins; a later applied read converges
        } catch {
          /* vault keeps the older profile — bounded divergence, not credential material */
        }
        this.emit();
        return 'applied';
      };

      if (source === 'mutation') {
        p.appliedOpSeq = ctx.opSeq;
        p.appliedSource = 'mutation';
        p.readBarrierSeq = Math.max(p.readBarrierSeq, ackSeq); // max-preserved per owner
        p.profileStale = false;
        return apply();
      }

      if (ctx.opSeq <= p.readBarrierSeq) return 'dropped'; // fenced: minted before the ack
      const cur = a.user;
      const same =
        user.displayName === cur.displayName &&
        user.email === cur.email &&
        user.avatarUrl === cur.avatarUrl &&
        user.locale === cur.locale;
      if (same) return 'applied'; // idempotent — no state change regardless of ts
      const cmp = user.updatedAt > cur.updatedAt ? 1 : user.updatedAt < cur.updatedAt ? -1 : 0;
      if (cmp > 0) {
        p.appliedOpSeq = ctx.opSeq;
        p.appliedSource = 'read';
        p.profileStale = false;
        return apply();
      }
      // `==`+different or `<`+different from a newer-issued read → unordered
      // EXTERNAL write evidence: never a silent pick, never a loop.
      if (p.reconcilePending) {
        p.profileStale = true; // reconcile could not establish ordering → flag stays
        this.emit();
        return 'dropped';
      }
      p.reconcilePending = true;
      this.reconcileProfile(ctx);
      return 'dropped';
    });
  }

  /**
   * ONE bounded read-after-ambiguity reconcile (fire-and-forget). The read is
   * minted strictly after, so it passes fencing and decides ordering via the
   * timestamp gate; if it cannot establish order the follow-up job raises
   * `profileStale` — under a non-monotonic `updatedAt` there is no guaranteed
   * convergence. A failed reconcile leaves `profileStale` raised.
   */
  private reconcileProfile(ctx: OwnerContext): void {
    const key = `${ctx.gen}|${ctx.sid}`;
    const markStale = () =>
      this.enqueue(async () => {
        const p = this.profileOrder;
        if (p?.key === key) {
          p.profileStale = true;
          this.emit();
        }
      });
    const clearPending = () =>
      this.enqueue(async () => {
        const p = this.profileOrder;
        if (p?.key === key) p.reconcilePending = false;
      });
    void (async () => {
      try {
        const fresh = this.ownerContext();
        if (!fresh || fresh.gen !== ctx.gen || fresh.sid !== ctx.sid || fresh.userId !== ctx.userId)
          return;
        const u = await this.authedRequest((b) => this.api.getMe(b));
        // an ambiguous reconcile hits the reconcilePending branch above → profileStale
        await this.applyRemoteUser(u, fresh, 'read');
      } catch {
        await markStale();
      } finally {
        await clearPending();
      }
    })();
  }

  /**
   * Serialized profile-mutation lane per `{gen,sid,userId}` owner — at most
   * ONE PATCH in flight per owner (separate from the vault queue, which is
   * never held during network). The ORIGINATING owner is captured at enqueue
   * time and re-verified at dispatch position — a queued step can never mint
   * its binding under a later owner (A queues → logout → B logs in → the
   * queued edit drops, never sent). An unresolved write blocks subsequent
   * edits (`blocked`) unless the caller explicitly forces — a forced save is
   * qualified, never a guaranteed final state.
   */
  updateRemoteProfile(
    patch: UpdateUserRequest,
    o?: { signal?: AbortSignal; force?: boolean },
  ): Promise<UpdateProfileResult> {
    const origin = this.ownerContext(); // captured at ENQUEUE — the originating binding
    const step = async (): Promise<UpdateProfileResult> => {
      const ctx = origin;
      const a = this.active;
      if (
        !ctx ||
        o?.signal?.aborted ||
        this.generation !== ctx.gen ||
        !a ||
        sidOf(a.refreshToken) !== ctx.sid ||
        a.user.id !== ctx.userId
      )
        return { kind: 'dropped' };
      const p = this.profileOrderFor(ctx.gen, ctx.sid);
      if (p.unresolvedWrites && !o?.force) return { kind: 'blocked' };
      try {
        const u = await this.authedRequest((b) => this.api.updateMe(b, patch), {
          signal: o?.signal,
        });
        const applied = await this.applyRemoteUser(u, ctx, 'mutation');
        if (applied === 'dropped') return { kind: 'dropped' };
        const owner = this.currentProfileOrder();
        return {
          kind: 'saved',
          user: this.active?.user ?? u,
          qualified: owner?.unresolvedWrites ? true : undefined,
        };
      } catch (e) {
        if (e instanceof StaleGenerationError || e instanceof NotAuthenticatedError)
          return { kind: 'dropped' };
        if (e instanceof AuthSessionError)
          return e.outcome === 'transient'
            ? { kind: 'rejected', failure: { status: 'network' } }
            : { kind: 'dropped' };
        const name = (e as Error).name;
        const aborted = name === 'AbortError';
        const uncertain = aborted || e instanceof ApiTimeoutError || e instanceof ApiNetworkError;
        if (!uncertain) return { kind: 'rejected', failure: failureOf(e) };
        // Uncertain: the request may have landed AND may still be landing.
        // The lane holds through ONE bounded reconcile; `unresolvedWrites`
        // raises on EVERY settle branch (observed value ≠ proven completion).
        // Re-validate the originating owner BEFORE touching profileOrder —
        // `profileOrderFor` REPLACES the single record on key mismatch, so a
        // late error from a dead owner would wipe the CURRENT owner's opSeq
        // allocator, barriers and flags.
        const stillActive = this.active;
        if (
          this.generation !== ctx.gen ||
          !stillActive ||
          sidOf(stillActive.refreshToken) !== ctx.sid ||
          stillActive.user.id !== ctx.userId
        )
          return { kind: 'dropped' };
        const owner = this.profileOrderFor(ctx.gen, ctx.sid);
        owner.unresolvedWrites = true;
        this.emit();
        let unconfirmed: UpdateProfileResult = aborted
          ? { kind: 'dropped' }
          : { kind: 'unconfirmed' };
        try {
          const fresh = this.ownerContext();
          if (
            !fresh ||
            fresh.gen !== ctx.gen ||
            fresh.sid !== ctx.sid ||
            fresh.userId !== ctx.userId
          )
            return unconfirmed;
          const u2 = await this.authedRequest((b) => this.api.getMe(b));
          await this.applyRemoteUser(u2, fresh, 'read'); // server truth applies if orderable
          const matches =
            (patch.displayName === undefined || u2.displayName === patch.displayName) &&
            (patch.avatarUrl === undefined || u2.avatarUrl === patch.avatarUrl) &&
            (patch.locale === undefined || u2.locale === patch.locale);
          if (matches && !aborted)
            unconfirmed = { kind: 'saved', user: this.active?.user ?? u2, qualified: true };
        } catch {
          /* stays unconfirmed — the read cannot disprove a still-running write */
        }
        return unconfirmed;
      }
    };
    const run = this.profileLane.then(step, step);
    this.profileLane = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /* ------------------------- Protocol B: target attribution ------------------------- */

  /**
   * A restorable pair needs entry.rev === permit.rev, so ANY single observed
   * store at the job's position names the only revision that could be
   * restorable. Neither observed → `known:false` (attribution by epoch only).
   */
  private candidateOf(snap: VaultSnapshot): { known: boolean; rev: string | null } {
    const { permit, entry } = snap;
    if (permit === 'unknown' && entry === 'unknown') return { known: false, rev: null };
    if (permit === null || entry === null) return { known: true, rev: null }; // an observed store proves unrestorable
    if (permit !== 'unknown' && entry !== 'unknown') {
      return { known: true, rev: permit.rev === entry.rev ? permit.rev : null };
    }
    return { known: true, rev: permit !== 'unknown' ? permit.rev : (entry as StoredEntry).rev };
  }

  private draftTarget(
    kind: CleanupTarget['kind'],
    snap: VaultSnapshot,
    captured: Active | null,
  ): CleanupTarget {
    const c = this.candidateOf(snap);
    return {
      id: ++this.cleanupSeq,
      kind,
      known: c.known,
      rev: c.rev,
      owner: snap.entry !== 'unknown' ? ownerOfEntry(snap.entry) : null, // OBSERVED only
      entryRev: snap.entry !== 'unknown' ? (snap.entry?.rev ?? null) : null,
      permitRev: snap.permit !== 'unknown' ? (snap.permit?.rev ?? null) : null,
      hint: captured ? { owner: ownerOfEntry(captured), rev: captured.rev } : null, // memory — never attributive
      epochAtLogout: this.vaultEpoch,
      noticeId: null,
    };
  }
  private addObligation(t: CleanupTarget): CleanupTarget {
    this.obligations.push(t); // append-only: never replaces an existing obligation
    this.emit(); // the visible Retry control follows the ledger, whichever path appended
    return t;
  }
  private fallbackTarget(kind: 'logout' | 'expiry', captured: Active | null): CleanupTarget {
    return {
      id: ++this.cleanupSeq,
      kind,
      known: false,
      rev: null,
      owner: null,
      entryRev: null,
      permitRev: null,
      hint: captured ? { owner: ownerOfEntry(captured), rev: captured.rev } : null,
      epochAtLogout: null,
      noticeId: null,
    };
  }

  /* ----------------------- Protocol A: revision-scoped compensation ----------------------- */

  private async compensate(entry: StoredEntry): Promise<'superseded' | 'superseded-uncertain'> {
    const rev = entry.rev;
    try {
      await this.vault.invalidatePermitIfRev(rev);
    } catch {
      /* mechanism unavailable — independent fallback */
    }
    try {
      await this.vault.eraseEntryIfRev(rev);
    } catch {
      /* ditto */
    }
    const snap = await this.vault.snapshot(); // never throws; 'unknown' is not evidence
    const mismatched = (s: StoredEntry | { rev: string } | null | 'unknown') =>
      s !== 'unknown' && !(s && s.rev === rev);
    if (mismatched(snap.permit) || mismatched(snap.entry)) return 'superseded';
    this.addObligation({
      id: ++this.cleanupSeq,
      kind: 'compensation',
      known: true,
      rev,
      owner: ownerOfEntry(entry),
      entryRev: rev,
      permitRev: rev,
      hint: null,
      epochAtLogout: this.vaultEpoch,
      noticeId: null,
    });
    return 'superseded-uncertain';
  }

  /* ------------------------------- credential commit ------------------------------- */

  /**
   * Guarded two-store commit with lineage — invalidate old permit FIRST.
   * Mutation, verification and supersession compensation all happen inside
   * ONE queue job. Memory is published ONLY by a synchronous check→apply.
   */
  async commitCredentials(
    tokens: Tokens,
    user: PublicUser,
    { gen, prevRev }: { gen: number; prevRev: string | null },
  ): Promise<CommitResult> {
    if (gen !== this.generation) return { kind: 'superseded' };
    let rev: string;
    try {
      rev = await nonce(); // native CSPRNG — a failure is a controlled outcome, never a stuck 'connecting'
    } catch {
      return { kind: 'entropy-unavailable' };
    }
    if (gen !== this.generation) return { kind: 'superseded' }; // re-validate across the async boundary
    const entry: StoredEntry = {
      v: 1,
      rev,
      prevRev,
      refreshToken: tokens.refreshToken,
      user,
      storedAt: new Date().toISOString(),
    };
    let outcome: CommitResult['kind'] = 'write-failed';
    let priorRemains = false;
    await this.enqueue(async () => {
      this.vaultEpoch++; // mutation ownership claimed FIRST — independent of publication
      const apply = () => {
        this.active = { ...entry, accessToken: tokens.accessToken };
        this.status = 'authenticated';
        this.emit();
      };
      let unavailable = false;
      try {
        if (gen !== this.generation) throw new StaleGenerationError();
        await this.vault.invalidatePermit();
        if (gen !== this.generation) throw new StaleGenerationError();
        // Phase 3E merge — a mid-flight applied profile must survive the
        // refresh's pre-captured `user`. Runs only when the FULL originating
        // binding still holds at queue position (gen + sid + user.id); the
        // applied profile wins on a mutation echo regardless of `updatedAt`,
        // otherwise the newer `updatedAt` document is kept. `user.id` alone
        // is insufficient — a same-user re-login must not leak the previous
        // session's profile into the new session's commit.
        const cur = this.active;
        if (
          cur &&
          sidOf(cur.refreshToken) === sidOf(entry.refreshToken) &&
          cur.user.id === entry.user.id &&
          (this.currentProfileOrder()?.appliedSource === 'mutation' ||
            cur.user.updatedAt >= entry.user.updatedAt)
        ) {
          entry.user = cur.user;
        }
        try {
          await this.vault.writeEntry(entry);
        } catch (e) {
          unavailable = e instanceof VaultUnavailableError;
          throw e;
        }
        if (gen !== this.generation) throw new StaleGenerationError();
        await this.vault.writePermit(entry.rev);
        if (gen !== this.generation) throw new StaleGenerationError();
        apply(); // no await between the final ownership check and publication
        outcome = 'ok';
      } catch {
        const v = await this.vault.reconcileCommit(entry.rev);
        // ownership is re-evaluated AFTER reconciliation returns
        const superseded = gen !== this.generation;
        if (v === 'committed' && !superseded) {
          apply();
          outcome = 'ok';
          return;
        }
        if (superseded && (v === 'committed' || v === 'uncertain')) {
          outcome = await this.compensate(entry);
          return;
        }
        if (v === 'uncertain') {
          outcome = 'write-uncertain';
          return;
        }
        priorRemains = v === 'prior-remains';
        outcome = superseded
          ? 'superseded'
          : unavailable && v === 'clean'
            ? 'vault-unavailable'
            : 'write-failed';
      }
    }).catch(() => {
      if (outcome !== 'ok') outcome = 'write-uncertain'; // unexpected escape — never silent
    });
    if (outcome === 'write-failed') return { kind: 'write-failed', priorRemains };
    return { kind: outcome } as CommitResult;
  }

  /* ----------------------------------- sign in/up ----------------------------------- */

  signIn(email: string, password: string): Promise<AuthenticateResult> {
    return this.authenticate(() => this.api.login({ email, password }));
  }
  signUp(displayName: string, email: string, password: string): Promise<AuthenticateResult> {
    return this.authenticate(() => this.api.register({ displayName, email, password }));
  }

  private async authenticate(
    call: () => ReturnType<AuthApi['login']>,
  ): Promise<AuthenticateResult> {
    if (this.active) return { kind: 'already-authenticated' };
    const g = ++this.generation; // captured BEFORE the first await
    this.setStatus('connecting');
    const res = await settle(call());
    if (g !== this.generation) return { kind: 'superseded' }; // discard success AND failure
    if (!res.ok) {
      this.setStatus('guest');
      return {
        kind: 'rejected',
        failure: { status: res.status, code: res.code, retryAfterSec: res.retryAfterSec },
      };
    }
    const result = await this.commitCredentials(res.data.tokens, res.data.user, {
      gen: g,
      prevRev: null,
    });
    if (result.kind !== 'ok' && g === this.generation) this.setStatus('guest');
    /**
     * Successful authentication retires an obsolete SESSION_EXPIRED notice —
     * a live session supersedes the expiry warning. Superseded/failed
     * attempts never reach this point, and obligation-bound warnings
     * (SIGN_OUT_INCOMPLETE) are preserved: they settle only via verified
     * cleanup (Protocol B).
     */
    if (result.kind === 'ok' && g === this.generation && this.notice?.kind === 'SESSION_EXPIRED') {
      this.notice = null;
      this.emit();
    }
    return result;
  }

  /* ------------------------------------- sign out ------------------------------------- */

  /**
   * Durable denial via EITHER confirmed mechanism. The cleanup TARGET is
   * drafted by Protocol B from the persisted snapshot at the job's queue
   * position; memory (`captured`) feeds only the remote-revocation identity
   * and a non-attributive hint. The FINAL outcome is derived from settled
   * evidence: an obligation retired by a verified retry while the remote call
   * was pending is NOT reported as incomplete (D34-01).
   */
  async signOut(): Promise<{ outcome: SignOutOutcome; remote: number | string }> {
    const g = ++this.generation;
    const captured = this.active;
    this.active = null; // cleared unconditionally
    this.setStatus('guest');

    let remoteP: Promise<number | string>;
    if (captured && this.logoutSentFor !== captured.refreshToken) {
      this.logoutSentFor = captured.refreshToken; // session-scoped dedupe
      remoteP = this.api.logout(captured.refreshToken).then(
        () => 200,
        (e) => {
          const f = failureOf(e);
          return f.status;
        },
      );
    } else remoteP = Promise.resolve(captured ? 'already-dispatched' : 'no-token');

    let denied = false;
    let target: CleanupTarget | null = null;
    await this.enqueue(async () => {
      const snapshot = await this.vault.snapshot(); // tolerant — one bad read can't block denial
      target = this.draftTarget('logout', snapshot, captured); // INSIDE the serialized boundary
      denied = (await this.vault.denyAtPosition()).denied;
    }).catch(() => {});
    if (!denied) {
      target ??= this.fallbackTarget('logout', captured);
      this.addObligation(target);
      this.emit();
    }

    const remoteStatus = await remoteP;
    // D34-01: derive the local outcome from SETTLED evidence, not the stale initial result.
    const settledTarget = target as CleanupTarget | null;
    const resolvedLocally =
      denied || (settledTarget != null && !this.obligations.some((o) => o.id === settledTarget.id));
    const outcome: SignOutOutcome = !resolvedLocally
      ? 'SIGN_OUT_INCOMPLETE'
      : remoteStatus === 200
        ? 'LOGGED_OUT'
        : 'LOGGED_OUT_LOCAL';
    if (g === this.generation) {
      const nid = this.setNotice(outcome);
      if (!resolvedLocally && settledTarget) settledTarget.noticeId = nid;
      this.emit();
    }
    return { outcome, remote: remoteStatus };
  }

  /**
   * Protocol B retry — settles each target ONLY on evidence:
   *  known target   → a restorable pair carrying target.rev IS the target (deny → 'confirmed');
   *                   any OTHER restorable rev proves the target unrestorable (single permit slot)
   *                   → 'superseded', untouched;
   *  unknown target → memory is NOT attribution; an unchanged mutation epoch proves no pair-writing
   *                   job ran since the target's position, so the present pair is the target;
   *                   advanced epoch → 'uncertain'.
   * Settlement removes ONLY the targets this retry resolved (by id) and clears a notice only when it
   * is the SAME notice (by id) those targets raised and no remaining target references it.
   */
  async retrySignOutCleanup(marker?: CleanupTarget): Promise<RetryResult> {
    const targets = marker ? [marker] : [...this.obligations];
    if (!targets.length) return { kind: 'noop' };

    const denyOurs = async (): Promise<boolean> => {
      let denied = false;
      try {
        await this.vault.invalidatePermit();
        denied = true;
      } catch {
        /* independent fallback below */
      }
      if (!denied) {
        try {
          const r = await this.vault.eraseEntry();
          denied = r === 'deleted' || r === 'absent';
        } catch {
          /* stays */
        }
      }
      if (denied)
        await this.vault.eraseEntry().catch(() => {}); // hygiene
      else {
        const chk = await this.vault.snapshot();
        if (chk.entry !== 'unknown' && chk.permit !== 'unknown') denied = !isRestorable(chk);
      }
      return denied;
    };

    const verdictFor = async (t: CleanupTarget): Promise<RetryVerdict> => {
      const chk = await this.vault.snapshot();
      if (chk.entry === 'unknown' || chk.permit === 'unknown') return 'uncertain';
      if (!isRestorable(chk)) {
        if (t.known && t.rev != null) {
          // guarded hygiene on the OBSERVED rev only
          await this.vault.invalidatePermitIfRev(t.rev).catch(() => {});
          await this.vault.eraseEntryIfRev(t.rev).catch(() => {});
        }
        return 'confirmed';
      }
      if (t.known) {
        return t.rev != null && chk.entry.rev === t.rev
          ? (await denyOurs())
            ? 'confirmed'
            : 'failed'
          : 'superseded';
      }
      if (t.epochAtLogout != null && this.vaultEpoch === t.epochAtLogout) {
        return (await denyOurs()) ? 'confirmed' : 'failed';
      }
      return 'uncertain';
    };

    const results: { id: number; verdict: RetryVerdict }[] = [];
    try {
      await this.enqueue(async () => {
        for (const t of targets) {
          let v: RetryVerdict;
          try {
            v = await verdictFor(t);
          } catch {
            v = 'failed';
          }
          results.push({ id: t.id, verdict: v });
        }
      });
    } catch {
      return { kind: 'failed', verdict: 'failed', results };
    }

    for (const r of results) {
      if (r.verdict !== 'confirmed' && r.verdict !== 'superseded') continue;
      const i = this.obligations.findIndex((o) => o.id === r.id); // identity-checked settlement
      if (i < 0) continue;
      const [gone] = this.obligations.splice(i, 1);
      if (
        gone!.noticeId != null &&
        this.notice?.id === gone!.noticeId &&
        !this.obligations.some((o) => o.noticeId === gone!.noticeId)
      ) {
        this.notice = null;
      }
    }
    this.emit();
    const open = results.find((r) => r.verdict !== 'confirmed' && r.verdict !== 'superseded');
    const lead = open ?? results[results.length - 1]!;
    return { kind: open ? 'failed' : 'ok', verdict: lead.verdict, results };
  }

  /* ------------------------------ refresh + 409 recovery ------------------------------ */

  private capture(): Capture | null {
    const a = this.active;
    if (!a) return null;
    return {
      gen: this.generation,
      rev: a.rev,
      sid: sidOf(a.refreshToken),
      userId: a.user.id,
      secret: secretOf(a.refreshToken),
      token: a.refreshToken,
      user: a.user,
    };
  }

  /** Scoped single-flight — `${gen}|${sid}`; waiters detach independently; cleared by identity. */
  refreshScoped(cap: Capture): Promise<RefreshOutcome> {
    const key = `${cap.gen}|${cap.sid}`;
    let p = this.flights.get(key);
    if (!p) {
      const created: Promise<RefreshOutcome> = this.doRefresh(cap)
        .catch((): RefreshOutcome => ({
          kind: this.generation === cap.gen ? 'transient' : 'stale',
        }))
        .finally(() => {
          if (this.flights.get(key) === created) this.flights.delete(key);
        });
      this.flights.set(key, created);
      p = created;
    }
    return p;
  }

  async doRefresh(cap: Capture): Promise<RefreshOutcome> {
    const res = await settle(this.api.refresh(cap.token));
    if (cap.gen !== this.generation) return { kind: 'stale' };
    if (res.ok) {
      const c = await this.commitCredentials(res.data.tokens, cap.user, {
        gen: cap.gen,
        prevRev: cap.rev,
      });
      if (c.kind === 'ok') return { kind: 'rotated' };
      if (c.kind === 'superseded' || c.kind === 'superseded-uncertain') return { kind: 'stale' };
      return { kind: 'expired' }; // vault write failure after a rotation → the rotated secret is unrecoverable
    }
    // The settled failure rides with the transient outcome (PR#58
    // DEFECT-1): network/timeout are genuine remote unreachability —
    // distinguishable downstream from 429/5xx server errors, which
    // must never wear a connectivity cause. Information only: the
    // outcome itself is unchanged.
    const failure: RemoteFailure = detailOf(res);
    if (res.status === 401)
      return {
        kind: res.code === 'INVALID_CREDENTIALS' ? 'expired' : 'transient',
        ...(res.code === 'INVALID_CREDENTIALS' ? {} : { failure }),
      };
    if (res.status === 409)
      return res.code === 'TOKEN_ROTATED' ? this.recover409(cap) : { kind: 'transient', failure };
    return { kind: 'transient', failure }; // 429/5xx/network/timeout/malformed
  }

  /**
   * Bounded 409 recovery — ONE ordered re-read; freshness = direct lineage
   * (entry.prevRev === presented rev). Ownership is re-validated after the
   * reread, before the successor exchange, AND after the post-exchange
   * commit (D34-02): nothing dereferences a cleared/superseded active entry.
   */
  async recover409(cap: Capture): Promise<RefreshOutcome> {
    const rd = await this.vault.read();
    if (cap.gen !== this.generation) return { kind: 'stale' };
    if (rd.kind === 'error') return { kind: 'transient' };
    if (rd.kind !== 'valid') return { kind: 'lost' };
    const e = rd.entry;
    if (sidOf(e.refreshToken) !== cap.sid || e.user.id !== cap.userId) return { kind: 'lost' };
    if (e.rev === cap.rev || secretOf(e.refreshToken) === cap.secret) return { kind: 'lost' };
    if (e.prevRev !== cap.rev) return { kind: 'lost' }; // lineage miss → older/foreign
    const cur = this.active;
    if (cur && cur.rev === e.rev && cur.accessToken && this.generation === cap.gen) {
      return { kind: 'rotated-elsewhere', bearer: cur.accessToken }; // ONLY with a usable bearer
    }
    const res = await settle(this.api.refresh(e.refreshToken));
    if (cap.gen !== this.generation) return { kind: 'stale' };
    if (res.ok) {
      const c = await this.commitCredentials(res.data.tokens, e.user, {
        gen: cap.gen,
        prevRev: e.rev,
      });
      // D34-02: revalidate generation, session, active revision and a usable bearer after the commit await
      if (cap.gen !== this.generation) return { kind: 'stale' };
      if (c.kind !== 'ok') return { kind: 'lost' };
      const now = this.active;
      if (!now || !now.accessToken || sidOf(now.refreshToken) !== cap.sid) return { kind: 'stale' };
      return { kind: 'rotated-elsewhere', bearer: now.accessToken };
    }
    if (res.status === 401 && res.code === 'INVALID_CREDENTIALS') return { kind: 'lost' };
    if (res.status === 409 && res.code === 'TOKEN_ROTATED') return { kind: 'lost' };
    return { kind: 'transient', failure: detailOf(res) };
  }

  /**
   * Definitive expiry — FULL provider transition through the SAME shared
   * deny + target protocols as signOut. The expiry notice is never settled by
   * cleanup retries (its obligations carry `noticeId: null`).
   */
  async expireSession(cap: Capture): Promise<void> {
    if (cap.gen !== this.generation) return;
    ++this.generation;
    const captured = this.active;
    this.active = null;
    this.status = 'guest';
    this.setNotice('SESSION_EXPIRED');
    this.emit();
    let denied = false;
    let target: CleanupTarget | null = null;
    await this.enqueue(async () => {
      const snap = await this.vault.snapshot();
      target = this.draftTarget('expiry', snap, captured);
      denied = (await this.vault.denyAtPosition()).denied;
    }).catch(() => {});
    if (!denied) {
      this.addObligation(target ?? this.fallbackTarget('expiry', captured));
      this.emit();
    }
  }

  /* -------------------------------- hydration / reconnect -------------------------------- */

  /** Restores a session after launch. Any transition that supersedes it discards its result. */
  async hydrate(): Promise<void> {
    const g = this.generation;
    const rd = await this.vault.read();
    if (g !== this.generation) return; // a transition won
    if (rd.kind !== 'valid') {
      this.setStatus('guest'); // absent/corrupt/denied/error → guest; a read error NEVER clears anything
      return;
    }
    this.active = { ...rd.entry, accessToken: null };
    this.setStatus('connecting');
    await this.reconnectFlight();
  }

  /** Foreground retry while degraded (offline). */
  async reconnect(): Promise<void> {
    if (this.status !== 'degraded' || !this.active) return;
    await this.reconnectFlight();
  }

  private async reconnectFlight(): Promise<void> {
    const cap = this.capture();
    if (!cap) return;
    const out = await this.refreshScoped(cap);
    if (cap.gen !== this.generation) return;
    if (out.kind === 'expired' || out.kind === 'lost') await this.expireSession(cap);
    else if (out.kind === 'transient') this.markDegraded(cap);
  }

  private markDegraded(cap: Capture): void {
    if (
      cap.gen === this.generation &&
      (this.status === 'authenticated' || this.status === 'connecting')
    ) {
      this.setStatus('degraded');
    }
  }

  /* ------------------------------- authenticated requests ------------------------------- */

  /**
   * Generation- and session-bound request. `run(bearer)` must throw an
   * `ApiError` for non-2xx; a 401 triggers the scoped refresh path with at
   * most ONE retry. Gen is re-validated before EVERY delivery — fulfilled
   * and rejected — so an obsolete result/error is never surfaced.
   */
  authedRequest<T>(run: (bearer: string) => Promise<T>, options?: RequestOptions): Promise<T> {
    // an already-aborted caller never starts work (no protected call, no flight join)
    if (options?.signal?.aborted) return bounded(Promise.resolve() as Promise<T>, options);
    /**
     * Inner cancellation probe — mirrors the waiter's abort/deadline bound.
     * `bounded` only detaches the WAITER; without this probe the detached
     * coroutine could still start a refresh flight or dispatch a protected
     * retry. Checked after every await and immediately before every dispatch.
     * It never touches the SHARED flight itself: another caller's waiter may
     * still need it — a dead caller simply stops waiting and stops starting.
     */
    const deadlineMs = options?.deadlineMs ?? DEFAULT_REQUEST_DEADLINE_MS;
    const deadlineAt = Date.now() + deadlineMs;
    const dead = (): Error | null =>
      options?.signal?.aborted
        ? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
        : Date.now() >= deadlineAt
          ? new ApiTimeoutError(deadlineMs)
          : null;
    return bounded(this.authedCore(run, dead), options);
  }

  private currentBearer(cap: Capture): string {
    if (cap.gen !== this.generation) throw new StaleGenerationError();
    const cur = this.active;
    if (!cur || !cur.accessToken || sidOf(cur.refreshToken) !== cap.sid)
      throw new StaleGenerationError();
    return cur.accessToken;
  }

  private async finishFlight(cap: Capture, out: RefreshOutcome): Promise<string> {
    if (cap.gen !== this.generation) throw new StaleGenerationError();
    if (out.kind === 'rotated' || out.kind === 'rotated-elsewhere') return this.currentBearer(cap);
    if (out.kind === 'stale') throw new StaleGenerationError();
    if (out.kind === 'expired' || out.kind === 'lost') {
      await this.expireSession(cap);
      throw new AuthSessionError(out.kind);
    }
    this.markDegraded(cap);
    throw new AuthSessionError('transient', out.failure);
  }

  private async authedCore<T>(
    run: (bearer: string) => Promise<T>,
    dead: () => Error | null,
  ): Promise<T> {
    const throwIfDead = () => {
      const e = dead();
      if (e) throw e;
    };
    const cap = this.capture();
    const a = this.active;
    if (!cap || !a || this.status === 'guest' || this.status === 'loading')
      throw new NotAuthenticatedError();
    const call = async (bearer: string): Promise<T> => {
      try {
        const r = await run(bearer);
        if (cap.gen !== this.generation) throw new StaleGenerationError();
        throwIfDead(); // cancelled/expired during the flight → never deliver, never retry
        return r;
      } catch (e) {
        if (cap.gen !== this.generation) throw new StaleGenerationError(); // obsolete rejection → stale
        throwIfDead(); // cancelled/expired during the flight → no 401 refresh path
        throw e;
      }
    };

    let bearer = a.accessToken;
    if (!bearer) {
      throwIfDead(); // dead caller must not start/join a refresh flight
      const out = await this.refreshScoped(cap);
      throwIfDead(); // died while the flight was pending → no finishFlight, no dispatch
      // authenticated/degraded without a bearer → JOIN the scoped flight; never a bearerless probe
      bearer = await this.finishFlight(cap, out);
    }
    throwIfDead(); // immediately before dispatch
    try {
      return await call(bearer);
    } catch (e) {
      throwIfDead(); // cancelled/expired during the initial request → no retry path at all
      if (!(e instanceof ApiError && e.status === 401)) throw e;
    }
    // a REAL commit under this gen+session advanced the revision → reuse its bearer once (no rotation)
    throwIfDead();
    const cur = this.active;
    if (
      cur &&
      cur.accessToken &&
      sidOf(cur.refreshToken) === cap.sid &&
      cur.rev !== cap.rev &&
      cur.user.id === cap.userId
    ) {
      return call(cur.accessToken);
    }
    const out = await this.refreshScoped(cap);
    throwIfDead(); // died while the retry flight was pending → no dispatch
    const next = await this.finishFlight(cap, out);
    throwIfDead(); // immediately before the retry dispatch
    return call(next);
  }
}
