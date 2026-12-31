import type { ClientSession } from 'mongoose';
import {
  RetryableTransactionError,
  TransactionBudgetExhaustedError,
  TransactionOutcomeUncertainError,
  TX_BACKOFF_MS,
  TX_MAX_LOGICAL_ATTEMPTS,
  runManualTransaction,
  type TxRunnerDeps,
} from '../src/modules/categories/transactions';
import { startTestDb, stopTestDb } from './helpers/db';

/**
 * E5A.18/19/20 — manual transaction runner (design §3.2b v5).
 * Deterministic: labels are injected by monkeypatching the REAL session
 * the runner hands to the body — commit/abort spies observe the exact
 * call sequence on the real driver state machine (a single-node replica
 * set executes the transactions for real).
 */

/** Fabricates a driver-shaped error carrying the given error labels. */
const labeledError = (label: string, extraLabels: string[] = []): Error => {
  const err = new Error(`injected:${label}`);
  const labels = [label, ...extraLabels];
  (err as { errorLabels?: string[] }).errorLabels = labels;
  (err as { hasErrorLabel?: unknown }).hasErrorLabel = (l: string) => labels.includes(l);
  return err;
};

interface SessionSpies {
  abortCalls: number;
  commitCalls: number;
}

/**
 * Body factory — wraps the session handed to the body so tests can
 * fail commits deterministically and count abort/commit invocations.
 */
const INSTRUMENTED = Symbol('tx-test-instrumented');

const instrument = (
  session: ClientSession,
  spies: SessionSpies,
  commitFailures: Array<() => Error>,
): void => {
  // Idempotent: the runner reuses ONE session across body re-runs, so
  // a re-instrumented body must not double-wrap (double counting).
  if ((session as unknown as Record<symbol, unknown>)[INSTRUMENTED]) return;
  (session as unknown as Record<symbol, unknown>)[INSTRUMENTED] = true;
  const realCommit = session.commitTransaction.bind(session);
  const realAbort = session.abortTransaction.bind(session);
  let failureIndex = 0;
  session.commitTransaction = (async (...args: unknown[]) => {
    spies.commitCalls += 1;
    if (failureIndex < commitFailures.length) {
      const make = commitFailures[failureIndex]!;
      failureIndex += 1;
      // Fidelity (verified against mongodb 7.9.x sessions.js): the real
      // driver transitions the transaction to TRANSACTION_COMMITTED in
      // a `finally` EVEN WHEN THE COMMIT FAILS. The injection reproduces
      // that transition exactly — otherwise the simulated failure would
      // exercise a state the driver can never actually be in.
      (
        session as unknown as { transaction: { transition: (s: string) => void } }
      ).transaction.transition('TRANSACTION_COMMITTED');
      throw make();
    }
    return realCommit(...(args as []));
  }) as typeof session.commitTransaction;
  session.abortTransaction = (async (...args: unknown[]) => {
    spies.abortCalls += 1;
    return realAbort(...(args as []));
  }) as typeof session.abortTransaction;
};

/**
 * Real write inside the transaction — an EMPTY transaction never
 * exists server-side, so without a genuine write the commit semantics
 * under test would be degenerate. The probe documents also make
 * exactly-once verifiable by counting.
 */
const probeWrite = async (session: ClientSession, tag: string): Promise<void> => {
  const mongoose = (await import('mongoose')).default;
  await mongoose.connection.db!.collection('tx_probes').insertOne({ tag }, { session });
};

const countProbes = async (tag: string): Promise<number> => {
  const mongoose = (await import('mongoose')).default;
  return mongoose.connection.db!.collection('tx_probes').countDocuments({ tag });
};

const instantDeps = (overrides: Partial<TxRunnerDeps> = {}): TxRunnerDeps => ({
  sleep: async () => {},
  random: () => 0,
  ...overrides,
});

beforeAll(async () => {
  await startTestDb();
});
afterAll(async () => {
  await stopTestDb();
});

describe('E5A.18 — body errors: state-checked abort + honest classification', () => {
  it('unlabeled body error propagates verbatim after exactly one abort', async () => {
    const spies: SessionSpies = { abortCalls: 0, commitCalls: 0 };
    const original = new Error('business-rule');
    let bodyRuns = 0;
    await expect(
      runManualTransaction(async (session) => {
        bodyRuns += 1;
        instrument(session, spies, []);
        throw original;
      }, instantDeps()),
    ).rejects.toBe(original);
    expect(bodyRuns).toBe(1);
    expect(spies.abortCalls).toBe(1);
    expect(spies.commitCalls).toBe(0);
  });

  it('TransientTransactionError in the body → abort + full re-run; second attempt succeeds', async () => {
    const spies: SessionSpies = { abortCalls: 0, commitCalls: 0 };
    let bodyRuns = 0;
    const result = await runManualTransaction(async (session) => {
      bodyRuns += 1;
      instrument(session, spies, []);
      if (bodyRuns === 1) throw labeledError('TransientTransactionError');
      return 'ok';
    }, instantDeps());
    expect(result).toBe('ok');
    expect(bodyRuns).toBe(2);
    expect(spies.abortCalls).toBe(1); // only the failing attempt aborted
    expect(spies.commitCalls).toBe(1); // only the surviving attempt committed
  });

  it('RetryableTransactionError is an honest application-level full re-run signal', async () => {
    let bodyRuns = 0;
    const result = await runManualTransaction(async () => {
      bodyRuns += 1;
      if (bodyRuns === 1) throw new RetryableTransactionError();
      return 'ok';
    }, instantDeps());
    expect(result).toBe('ok');
    expect(bodyRuns).toBe(2);
  });

  it('persistent transient body errors exhaust the logical budget at exactly 5 attempts', async () => {
    let bodyRuns = 0;
    await expect(
      runManualTransaction(async () => {
        bodyRuns += 1;
        throw labeledError('TransientTransactionError');
      }, instantDeps()),
    ).rejects.toBeInstanceOf(TransactionBudgetExhaustedError);
    expect(bodyRuns).toBe(TX_MAX_LOGICAL_ATTEMPTS);
  });

  it('at most 4 backoff intervals for 5 logical attempts', async () => {
    const sleeps: number[] = [];
    const deps = instantDeps({
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    await expect(
      runManualTransaction(async () => {
        throw labeledError('TransientTransactionError');
      }, deps),
    ).rejects.toBeInstanceOf(TransactionBudgetExhaustedError);
    expect(sleeps.length).toBe(TX_BACKOFF_MS.length); // 4 intervals, never 5
    // Deterministic jitter of 0 → 0.5× base each time.
    expect(sleeps).toEqual(TX_BACKOFF_MS.map((b) => Math.round(b * 0.5)));
  });

  it('deadline is a scheduling bound: expired budget of time blocks the NEXT attempt', async () => {
    let clock = 0;
    const deps = instantDeps({
      now: () => clock,
      sleep: async () => {
        clock += 6_000; // each backoff blows past the 5s deadline
      },
    });
    let bodyRuns = 0;
    await expect(
      runManualTransaction(async () => {
        bodyRuns += 1;
        throw labeledError('TransientTransactionError');
      }, deps),
    ).rejects.toBeInstanceOf(TransactionBudgetExhaustedError);
    // First failure → backoff authorized (0 elapsed) → clock jumps past
    // the deadline → second re-run never starts.
    expect(bodyRuns).toBe(1);
  });
});

describe('E5A.19 — commit errors: TransientTransactionError → full re-run, zero aborts', () => {
  it('transient commit failure re-runs the whole body via fresh startTransaction', async () => {
    const spies: SessionSpies = { abortCalls: 0, commitCalls: 0 };
    let bodyRuns = 0;
    const result = await runManualTransaction(async (session) => {
      bodyRuns += 1;
      instrument(session, spies, [() => labeledError('TransientTransactionError')]);
      await probeWrite(session, 'transient-rerun');
      return 'ok';
    }, instantDeps());
    expect(result).toBe('ok');
    expect(bodyRuns).toBe(2);
    // Attempt 1 fails the injected commit, then its instrumented wrapper
    // is still in place for the re-run (idempotent) — commits are
    // counted across the session: 1 injected + 1 real.
    expect(spies.commitCalls).toBe(2);
    // THE critical assertion: aborting a session already transitioned
    // to TRANSACTION_COMMITTED would be invalid — the runner never tries.
    expect(spies.abortCalls).toBe(0);
    // The first attempt aborted server-side, the re-run committed —
    // exactly one probe survives, never two.
    expect(await countProbes('transient-rerun')).toBe(1);
  });

  it('persistent transient commit failures exhaust the logical budget at 5 attempts', async () => {
    let bodyRuns = 0;
    await expect(
      runManualTransaction(async (session) => {
        bodyRuns += 1;
        await probeWrite(session, 'persist-transient');
        // EVERY commit fails transient — driver-faithful transition.
        session.commitTransaction = (async () => {
          (
            session as unknown as { transaction: { transition: (s: string) => void } }
          ).transaction.transition('TRANSACTION_COMMITTED');
          throw labeledError('TransientTransactionError');
        }) as typeof session.commitTransaction;
        return 'never';
      }, instantDeps()),
    ).rejects.toBeInstanceOf(TransactionBudgetExhaustedError);
    expect(bodyRuns).toBe(TX_MAX_LOGICAL_ATTEMPTS);
    // Zero writes leaked — every attempt aborted definitively.
    expect(await countProbes('persist-transient')).toBe(0);
  });

  it('unlabeled commit error propagates honestly without abort or retry', async () => {
    const spies: SessionSpies = { abortCalls: 0, commitCalls: 0 };
    const original = new Error('commit blew up without labels');
    let bodyRuns = 0;
    await expect(
      runManualTransaction(async (session) => {
        bodyRuns += 1;
        instrument(session, spies, [() => original]);
        return 'never';
      }, instantDeps()),
    ).rejects.toBe(original);
    expect(bodyRuns).toBe(1);
    expect(spies.abortCalls).toBe(0);
    expect(spies.commitCalls).toBe(1);
  });
});

describe('E5A.20 — UnknownTransactionCommitResult: commit-only retry, exactly-once, no blind body re-run', () => {
  it('uncertain commit retries ONLY the commit — body executes exactly once', async () => {
    const spies: SessionSpies = { abortCalls: 0, commitCalls: 0 };
    let bodyRuns = 0;
    const result = await runManualTransaction(async (session) => {
      bodyRuns += 1;
      instrument(session, spies, [() => labeledError('UnknownTransactionCommitResult')]);
      await probeWrite(session, 'uncertain-once');
      return 'ok';
    }, instantDeps());
    expect(result).toBe('ok');
    expect(bodyRuns).toBe(1); // never blindly re-run — writes may be durable
    expect(spies.commitCalls).toBe(2);
    expect(spies.abortCalls).toBe(0);
    // Exactly-once, verified against the real database: the commit
    // retry landed the writes of the single body execution once.
    expect(await countProbes('uncertain-once')).toBe(1);
  });

  it('label priority: Unknown dominates when both labels co-occur → still commit-only', async () => {
    let bodyRuns = 0;
    const result = await runManualTransaction(async (session) => {
      bodyRuns += 1;
      instrument(session, { abortCalls: 0, commitCalls: 0 }, [
        () => labeledError('UnknownTransactionCommitResult', ['TransientTransactionError']),
      ]);
      await probeWrite(session, 'label-priority');
      return 'ok';
    }, instantDeps());
    expect(result).toBe('ok');
    expect(bodyRuns).toBe(1);
    expect(await countProbes('label-priority')).toBe(1);
  });

  it('uncertain commit retries consume the shared logical budget', async () => {
    let bodyRuns = 0;
    let commitCalls = 0;
    await expect(
      runManualTransaction(async (session) => {
        bodyRuns += 1;
        // EVERY commit attempt fails uncertain — with the same
        // driver-faithful state transition as instrument().
        session.commitTransaction = (async () => {
          commitCalls += 1;
          (
            session as unknown as { transaction: { transition: (s: string) => void } }
          ).transaction.transition('TRANSACTION_COMMITTED');
          throw labeledError('UnknownTransactionCommitResult');
        }) as typeof session.commitTransaction;
        return 'never';
      }, instantDeps()),
    ).rejects.toBeInstanceOf(TransactionOutcomeUncertainError);
    expect(bodyRuns).toBe(1);
    expect(commitCalls).toBe(TX_MAX_LOGICAL_ATTEMPTS);
  });

  it('deadline expiring DURING the commit-retry backoff stops the retry — zero further commits', async () => {
    let clock = 0;
    let commitCalls = 0;
    let bodyRuns = 0;
    const deps: TxRunnerDeps = {
      now: () => clock,
      random: () => 0,
      sleep: async () => {
        clock += 6_000; // the backoff itself overruns the 5s deadline
      },
    };
    await expect(
      runManualTransaction(async (session) => {
        bodyRuns += 1;
        await probeWrite(session, 'deadline-during-backoff');
        session.commitTransaction = (async () => {
          commitCalls += 1;
          (
            session as unknown as { transaction: { transition: (s: string) => void } }
          ).transaction.transition('TRANSACTION_COMMITTED');
          throw labeledError('UnknownTransactionCommitResult');
        }) as typeof session.commitTransaction;
        return 'never';
      }, deps),
    ).rejects.toBeInstanceOf(TransactionOutcomeUncertainError);
    // Exactly ONE commit attempt — the retry was never authorized after
    // the backoff overran the deadline; the body never re-ran; no abort.
    expect(commitCalls).toBe(1);
    expect(bodyRuns).toBe(1);
  });

  it('uncertain-commit exhaustion reports honest uncertainty (503 TRANSACTION_OUTCOME_UNCERTAIN)', async () => {
    await expect(
      runManualTransaction(async (session) => {
        session.commitTransaction = (async () => {
          (
            session as unknown as { transaction: { transition: (s: string) => void } }
          ).transaction.transition('TRANSACTION_COMMITTED');
          throw labeledError('UnknownTransactionCommitResult');
        }) as typeof session.commitTransaction;
        return 'never';
      }, instantDeps()),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: 'TRANSACTION_OUTCOME_UNCERTAIN',
    });
  });
});

describe('E5A.18/19/20 — real-driver state machine sanity (positive control)', () => {
  it('aborting after a real commit attempt throws MongoTransactionError (driver-verified premise)', async () => {
    const mongoose = (await import('mongoose')).default;
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      await session.commitTransaction();
      await expect(session.abortTransaction()).rejects.toThrow(
        /Cannot call abortTransaction after calling commitTransaction/,
      );
    } finally {
      await session.endSession();
    }
  });
});
