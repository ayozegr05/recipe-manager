import mongoose, { type ClientSession } from 'mongoose';
import { AppError } from '../../core/errors';

/**
 * Manual-control transaction runner (Phase 5.1a, design §3.2b v5).
 *
 * Why not `withTransaction`: the driver's convenience API internally
 * retries BOTH the whole transaction on TransientTransactionError AND
 * the commit on UnknownTransactionCommitResult — driver-timed,
 * uncountable from application code, and bounded by a 120-second
 * internal deadline, not our 5-second budget. Layering an application
 * loop on top would produce double-retry amplification. Explicit
 * `startTransaction`/`commitTransaction`/`abortTransaction` is the only
 * shape that can honor the unified logical-attempt budget exactly.
 *
 * Verified driver facts (mongodb 7.9.1):
 * - `commitTransaction` transitions the session to TRANSACTION_COMMITTED
 *   in a `finally` block EVEN WHEN THE COMMIT FAILS — abort after any
 *   commit attempt is invalid by construction and would throw
 *   `MongoTransactionError`, masking the real failure.
 * - The state machine permits TRANSACTION_COMMITTED → STARTING_TRANSACTION,
 *   so a full re-run needs no abort at all.
 * - `abortTransaction` is legal only from STARTING_TRANSACTION /
 *   TRANSACTION_IN_PROGRESS; its failures are spec-ignorable
 *   (server-side cleanup is automatic) and must never mask the
 *   original error.
 * - Error labels, not codes: UnknownTransactionCommitResult DOMINATES
 *   when both labels co-occur — commit may be durable, so only the
 *   commit is retried, never the body.
 *
 * Budget: max 5 LOGICAL attempts, unified — each full transaction
 * re-execution costs 1, each application-initiated commit retry costs 1.
 * Physical wire commands are NOT capped (driver-internal retries are
 * idempotent-safe by spec). The 5-second wall-clock deadline is a
 * SCHEDULING bound: checked before authorizing each new attempt — it
 * prevents new work, never interrupts work in flight (no Promise.race
 * anywhere; in-flight overrun falls to the response-timeout middleware
 * as honest uncertainty).
 */

export const TX_MAX_LOGICAL_ATTEMPTS = 5;
export const TX_DEADLINE_MS = 5_000;
/** Backoff bases for attempts 1..4 — at most 4 intervals for 5 attempts. */
export const TX_BACKOFF_MS = [25, 50, 100, 200] as const;

/** Injectable time/seam configuration — production defaults; tests pin them. */
export interface TxRunnerDeps {
  /** Millisecond-precision clock. */
  now?: () => number;
  /** Sleep primitive (backoff waits). */
  sleep?: (ms: number) => Promise<void>;
  /** Jitter source in [0,1). */
  random?: () => number;
}

const defaultNow = () => Date.now();
const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const defaultRandom = () => Math.random();

const hasLabel = (err: unknown, label: string): boolean =>
  typeof err === 'object' &&
  err !== null &&
  typeof (err as { hasErrorLabel?: unknown }).hasErrorLabel === 'function' &&
  (err as { hasErrorLabel: (l: string) => boolean }).hasErrorLabel(label);

const isTransient = (err: unknown) => hasLabel(err, 'TransientTransactionError');
const isUnknownCommit = (err: unknown) => hasLabel(err, 'UnknownTransactionCommitResult');

/**
 * Application-level retryable signal (Phase 5.1a): raised by SERVICE
 * code inside the transaction body when a conditional fence misses in
 * a way that can only be a lost race against already-committed state
 * (no WriteConflict surfaces because the winner committed before our
 * write arrived). Retrying the whole unit fresh is the correct
 * response, so the runner treats it exactly like a body-level
 * TransientTransactionError — it is NOT mislabeled toward the driver
 * because it never crosses the driver boundary; it is an honest
 * application-semantics retry signal.
 */
export class RetryableTransactionError extends Error {
  constructor(message = 'retryable transaction conflict') {
    super(message);
    this.name = 'RetryableTransactionError';
  }
}

const isRetryableBodyError = (err: unknown): boolean =>
  isTransient(err) || err instanceof RetryableTransactionError;

/**
 * State-checked abort — legal ONLY from STARTING_TRANSACTION /
 * TRANSACTION_IN_PROGRESS; failures are swallowed because server-side
 * cleanup is automatic per the transactions specification, and an
 * abort failure must never mask the error that triggered it.
 */
async function safeAbort(session: ClientSession): Promise<void> {
  // The mongoose ClientSession d.ts does not expose the underlying
  // driver session's transaction state machine — reach it structurally.
  const state = (session as unknown as { transaction?: { state?: string } }).transaction?.state;
  if (state !== 'STARTING_TRANSACTION' && state !== 'TRANSACTION_IN_PROGRESS') return;
  try {
    await session.abortTransaction();
  } catch {
    // Spec-ignorable — never masks the original error.
  }
}

export class TransactionBudgetExhaustedError extends AppError {
  constructor(cause: unknown) {
    super(
      409,
      'CATEGORY_CONCURRENT_MODIFICATION',
      'The operation conflicted with concurrent modifications — retry the action',
      { cause: cause instanceof Error ? cause.name : 'unknown' },
    );
    this.name = 'TransactionBudgetExhaustedError';
  }
}

export class TransactionOutcomeUncertainError extends AppError {
  constructor() {
    super(
      503,
      'TRANSACTION_OUTCOME_UNCERTAIN',
      'The operation outcome could not be confirmed — it may have completed; verify before retrying',
    );
    this.name = 'TransactionOutcomeUncertainError';
  }
}

/**
 * Runs `body` inside a manually-controlled transaction with the unified
 * logical-attempt budget. `body` receives the session and performs ALL
 * reads/writes of the attempt — it is re-executed FRESH on every full
 * retry (nothing may be carried across attempts by callers).
 *
 * Error separation (design §3.2b v5 point 2):
 * - BODY error → state-checked abort, then classify the original:
 *   TransientTransactionError → full re-run; no label → propagate.
 * - COMMIT error → never abort; label priority:
 *   UnknownTransactionCommitResult (even when both labels co-occur) →
 *   commit-only retry; TransientTransactionError-only → full re-run via
 *   fresh startTransaction; no label → propagate honestly.
 */
export async function runManualTransaction<T>(
  body: (session: ClientSession) => Promise<T>,
  deps: TxRunnerDeps = {},
): Promise<T> {
  const now = deps.now ?? defaultNow;
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? defaultRandom;

  const startedAt = now();
  let attempts = 0;
  let backoffIndex = 0;

  /** Scheduling-bound check — authorizes new work only. */
  const withinDeadline = (upcomingBackoffMs: number): boolean =>
    now() - startedAt + upcomingBackoffMs < TX_DEADLINE_MS;

  const backoff = async (): Promise<void> => {
    const base = TX_BACKOFF_MS[Math.min(backoffIndex, TX_BACKOFF_MS.length - 1)]!;
    backoffIndex += 1;
    // jitter in [0.5, 1.5) of the base — spreads collisions without
    // ever exceeding 1.5× the documented schedule.
    await sleep(Math.round(base * (0.5 + random())));
  };

  const session = await mongoose.startSession();
  try {
    // One outer iteration per FULL transaction execution. Commit-only
    // retries happen in the inner loop and share the same budget.
    for (;;) {
      attempts += 1;
      if (attempts > TX_MAX_LOGICAL_ATTEMPTS) {
        throw new TransactionBudgetExhaustedError('attempt-budget');
      }
      // The deadline gates every NEW attempt, not only the backoff that
      // precedes it — a sleep that overran must not smuggle new work in.
      if (attempts > 1 && now() - startedAt >= TX_DEADLINE_MS) {
        throw new TransactionBudgetExhaustedError('scheduling-deadline');
      }
      session.startTransaction();

      // ── Body phase ──────────────────────────────────────────────
      let result: T;
      try {
        result = await body(session);
      } catch (bodyError) {
        await safeAbort(session);
        if (!isRetryableBodyError(bodyError)) throw bodyError;
        // Full re-run — costs one additional logical attempt.
        if (attempts + 1 > TX_MAX_LOGICAL_ATTEMPTS) {
          throw new TransactionBudgetExhaustedError(bodyError);
        }
        const base = TX_BACKOFF_MS[Math.min(backoffIndex, TX_BACKOFF_MS.length - 1)]!;
        if (!withinDeadline(base)) throw new TransactionBudgetExhaustedError(bodyError);
        await backoff();
        continue;
      }

      // ── Commit phase — NEVER abort after this point ─────────────
      for (;;) {
        try {
          await session.commitTransaction();
          return result;
        } catch (commitError) {
          // The driver already transitioned the session to
          // TRANSACTION_COMMITTED (finally, even on failure) — abort
          // is invalid here by construction and is never attempted.
          if (isUnknownCommit(commitError)) {
            // Dominates even when TransientTransactionError co-occurs:
            // the writes may be durable — retry ONLY the commit.
            attempts += 1;
            if (attempts > TX_MAX_LOGICAL_ATTEMPTS) {
              throw new TransactionOutcomeUncertainError();
            }
            const base = TX_BACKOFF_MS[Math.min(backoffIndex, TX_BACKOFF_MS.length - 1)]!;
            if (!withinDeadline(base)) throw new TransactionOutcomeUncertainError();
            await backoff();
            // Revalidate AFTER the backoff and BEFORE the retry: if the
            // deadline expired while we waited, the retry is new work the
            // budget no longer authorizes. The outcome stays honestly
            // uncertain — the body is never re-run and abort is never
            // attempted on this session.
            if (now() - startedAt >= TX_DEADLINE_MS) {
              throw new TransactionOutcomeUncertainError();
            }
            continue; // commit-only retry — same session, no body re-run
          }
          if (isTransient(commitError)) {
            // The transaction is definitively aborted server-side —
            // re-run the whole body via a fresh startTransaction
            // (TRANSACTION_COMMITTED → STARTING is legal; no abort).
            if (attempts + 1 > TX_MAX_LOGICAL_ATTEMPTS) {
              throw new TransactionBudgetExhaustedError(commitError);
            }
            const base = TX_BACKOFF_MS[Math.min(backoffIndex, TX_BACKOFF_MS.length - 1)]!;
            if (!withinDeadline(base)) throw new TransactionBudgetExhaustedError(commitError);
            await backoff();
            break; // → outer loop, full re-execution
          }
          // No retryable label — propagate honestly. The outcome is
          // uncertain in the general case and resolution belongs to
          // the client's durable-uncertainty machinery (design point 5).
          throw commitError;
        }
      }
    }
  } finally {
    await session.endSession();
  }
}
