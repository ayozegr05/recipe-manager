import mongoose from 'mongoose';
import type { RefreshResponse, SessionsResponse } from '@recipe-manager/shared';
import { AppError } from '../../core/errors';
import { isDatabaseUnavailableError } from '../../core/db';
import { assertAlive, ALWAYS_ALIVE, type RequestLiveness } from '../../core/liveness';
import { logger } from '../../core/logger';
import { toLogSafeError } from '../../core/logsafe';
import { config } from '../../core/config';
import {
  SESSION_ABSOLUTE_DAYS,
  SESSION_SLIDING_DAYS,
  generateRefreshSecret,
  hashRefreshSecret,
  invalidCredentials,
  parseRefreshToken,
  signAccessToken,
  type ParsedRefreshToken,
} from '../../core/tokens';
import { PREVIOUS_HASHES_LIMIT, Session } from './session.model';
import { User } from '../users/user.model';

/**
 * Refresh-token family lifecycle (Phase 3C, normative: docs/phase-3-plan.md
 * §5/§7–§8; approved design: phase-3c-proposed-design.md rev 4).
 *
 * - Rotation is ONE atomic aggregation-pipeline `findOneAndUpdate`: the
 *   filter carries the presented `tokenHash`, `revokedAt: null` and BOTH
 *   expiration deadlines evaluated on the database clock (`$expr`/`$$NOW`);
 *   the `$set` renews `expiresAt` = min(now+30d, createdAt+180d), stamps
 *   `rotatedAt` and mechanically bounds `previousHashes` to 10 via `$slice`
 *   — schema validators do NOT run on pipeline writes.
 * - A rejected presentation goes through `classifyRejected`: a bounded
 *   loop (≤2 CAS + ≤2 probes) whose reuse-detection CAS is a conventional
 *   `$currentDate` update revalidating the evidence db-side, and whose
 *   probe is a single aggregation evaluating all conditions on `$$NOW`.
 *   `parsed.sid` is a STRING — aggregations never cast, so it is converted
 *   to ObjectId once before use (audit V3-1).
 */

const DAY_MS = 86_400_000;
const SLIDING_MS = SESSION_SLIDING_DAYS * DAY_MS;
const ABSOLUTE_MS = SESSION_ABSOLUTE_DAYS * DAY_MS;
const GRACE_MS = 30_000;

const authUnavailable = () => new AppError(503, 'AUTH_UNAVAILABLE', 'Authentication unavailable');
const tokenRotated = () => new AppError(409, 'TOKEN_ROTATED', 'Token was rotated concurrently', {});

/** Maps recognized db outages to AUTH_UNAVAILABLE; anything else propagates (→500). */
const rethrowDb = (err: unknown): never => {
  if (isDatabaseUnavailableError(err)) throw authUnavailable();
  throw err;
};

/**
 * Wraps a mongoose operation with the failure contract: recognized db
 * outages → AUTH_UNAVAILABLE (CAS writes keep the uncertain-outcome
 * caveat — the write may have committed; §6.3). Queries/Aggregates are
 * thenables, not native Promises — awaiting inside unwraps them.
 */
async function dbCall<T>(op: PromiseLike<T>): Promise<T> {
  try {
    return await op;
  } catch (err) {
    return rethrowDb(err);
  }
}

/**
 * Rotates the session family addressed by `refreshTokenRaw`. Exactly one
 * concurrent caller wins the CAS; losers classify through §5.3.
 * Control flow is three-way on purpose: non-null → verify the user is
 * live; null → classify (always throws); throw → failure contract.
 */
export async function rotateRefreshToken(
  refreshTokenRaw: string,
  alive: RequestLiveness = ALWAYS_ALIVE,
): Promise<RefreshResponse> {
  const parsed = parseRefreshToken(refreshTokenRaw);
  if (!parsed) throw invalidCredentials();
  const presentedHash = hashRefreshSecret(parsed.secret);
  const newSecret = generateRefreshSecret();
  assertAlive(alive);

  // uncertain outcome if dbCall throws — the write may have committed (§6.3)
  const rotated = await dbCall(
    Session.findOneAndUpdate(
      {
        _id: parsed.sid, // query filters cast string→ObjectId; aggregates do NOT
        tokenHash: presentedHash,
        revokedAt: null,
        $expr: {
          $and: [
            { $gt: ['$expiresAt', '$$NOW'] }, // idle deadline — db clock
            { $gt: [{ $add: ['$createdAt', ABSOLUTE_MS] }, '$$NOW'] }, // absolute cap
          ],
        },
      },
      [
        {
          $set: {
            tokenHash: hashRefreshSecret(newSecret),
            rotatedAt: '$$NOW',
            expiresAt: {
              $min: [{ $add: ['$$NOW', SLIDING_MS] }, { $add: ['$createdAt', ABSOLUTE_MS] }],
            },
            previousHashes: {
              $slice: [
                {
                  $concatArrays: ['$previousHashes', [{ hash: presentedHash, rotatedAt: '$$NOW' }]],
                },
                -PREVIOUS_HASHES_LIMIT,
              ],
            },
          },
        },
      ],
      { updatePipeline: true, returnDocument: 'after' }, // per-op only — never global
    ),
  );

  if (rotated === null) {
    await classifyRejected(parsed, presentedHash, alive); // always throws
    throw invalidCredentials(); // unreachable — satisfies control flow
  }

  // Post-commit live-user check (plan §5.4): a rotation that committed
  // for a deleted/missing user triggers compensating family revocation.
  // rotation already committed if dbCall throws — uncertain-outcome contract
  const user = await dbCall(User.findById(rotated.userId).lean());
  if (!user || user.deletedAt !== null) {
    await compensateRevoke(rotated._id, alive);
    throw invalidCredentials();
  }

  const accessToken = await signAccessToken(
    config.JWT_SECRET,
    user._id.toString(),
    rotated._id.toString(),
  );
  return { tokens: { accessToken, refreshToken: `${rotated._id.toString()}.${newSecret}` } };
}

/**
 * Atomic logout: a guarded CAS that only lands while `tokenHash` still
 * equals the presented secret's hash and the family is unrevoked.
 * A miss routes through the same classifier as a rejected refresh
 * (plan §7 → §5.3). NOT idempotent — a second logout with the same
 * token classifies `revoked` → 401.
 */
export async function logoutFamily(
  refreshTokenRaw: string,
  alive: RequestLiveness = ALWAYS_ALIVE,
): Promise<void> {
  const parsed = parseRefreshToken(refreshTokenRaw);
  if (!parsed) throw invalidCredentials();
  const presentedHash = hashRefreshSecret(parsed.secret);
  assertAlive(alive);
  const revoked = await dbCall(
    Session.findOneAndUpdate(
      {
        _id: parsed.sid,
        tokenHash: presentedHash,
        revokedAt: null,
        // expiresAt deliberately absent — revoking an expired family is harmless
      },
      { $currentDate: { revokedAt: true }, $set: { revokedReason: 'logout' } },
    ),
  );
  if (revoked) return;
  await classifyRejected(parsed, presentedHash, alive);
}

/**
 * Classifies a rejected refresh/logout presentation. Every time decision
 * runs on the DATABASE clock — the reuse CAS revalidates the evidence
 * (entry present + displaced ≥30 s + family live + unrevoked) atomically,
 * and the probe is a single aggregation evaluated on `$$NOW`.
 *
 * Bounded: ≤2 CAS attempts, ≤2 probes. On exhaustion with stale evidence
 * still present the outcome is 503 AUTH_UNAVAILABLE — revocation could
 * not be confirmed and no eventual completion is claimed.
 *
 * NEVER revokes by guess: a CAS only lands when the db itself proves the
 * presented hash sits in history past the grace window.
 */
async function classifyRejected(
  parsed: ParsedRefreshToken,
  presentedHash: string,
  alive: RequestLiveness,
): Promise<never> {
  // parsed.sid is a 24-hex STRING; Session._id is a BSON ObjectId. Query
  // filters cast it, but aggregation pipeline inputs are NEVER cast —
  // a raw string here returns [] and misclassifies (audit V3-1). The
  // parser already guarantees the hex shape, so construction cannot throw.
  const sid = new mongoose.Types.ObjectId(parsed.sid);

  for (let attempt = 0; attempt < 2; attempt++) {
    assertAlive(alive);
    // uncertain — revocation may have committed if dbCall throws (§6.3)
    const landed = await dbCall(
      Session.findOneAndUpdate(
        {
          _id: sid,
          revokedAt: null,
          $expr: {
            $and: [
              { $gt: ['$expiresAt', '$$NOW'] },
              { $gt: [{ $add: ['$createdAt', ABSOLUTE_MS] }, '$$NOW'] },
              {
                $anyElementTrue: {
                  $map: {
                    input: '$previousHashes',
                    as: 'e',
                    in: {
                      $and: [
                        { $eq: ['$$e.hash', presentedHash] },
                        { $lte: ['$$e.rotatedAt', { $subtract: ['$$NOW', GRACE_MS] }] },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
        {
          $currentDate: { revokedAt: true },
          $set: { revokedReason: 'reuse_detected' },
        },
      ),
    );
    if (landed) throw invalidCredentials(); // confirmed reuse — family dead

    // pure read — zero mutation; never revoke on failed evidence
    const [probe] = await dbCall(
      Session.aggregate([
        { $match: { _id: sid } },
        {
          $project: {
            revoked: { $ne: ['$revokedAt', null] },
            idleExpired: { $lte: ['$expiresAt', '$$NOW'] },
            absExpired: {
              $lte: [{ $add: ['$createdAt', ABSOLUTE_MS] }, '$$NOW'],
            },
            inHistory: {
              $anyElementTrue: {
                $map: {
                  input: '$previousHashes',
                  as: 'e',
                  in: { $eq: ['$$e.hash', presentedHash] },
                },
              },
            },
            inGrace: {
              $anyElementTrue: {
                $map: {
                  input: '$previousHashes',
                  as: 'e',
                  in: {
                    $and: [
                      { $eq: ['$$e.hash', presentedHash] },
                      { $gt: ['$$e.rotatedAt', { $subtract: ['$$NOW', GRACE_MS] }] },
                    ],
                  },
                },
              },
            },
          },
        },
      ]),
    );

    if (!probe) throw invalidCredentials(); // unknown sid — zero mutation
    if (probe.revoked) throw invalidCredentials();
    if (probe.idleExpired || probe.absExpired) throw invalidCredentials();
    if (!probe.inHistory) throw invalidCredentials(); // unknown / history-exhausted
    if (probe.inGrace) throw tokenRotated();
    // Probe shows stale evidence on a live family but the CAS missed → a
    // concurrent write raced between CAS eval and probe eval → retry once.
  }

  // Bounded fallback: revocation could NOT be confirmed although stale
  // evidence is still present and the family is still live. No revocation
  // is claimed and no eventual completion is guaranteed — 503 tells the
  // caller the attempt may be retried (a 401 might make it drop its
  // credentials while the family stays silently reusable).
  throw authUnavailable();
}

/**
 * Compensating family revocation after a committed rotation for a
 * deleted/missing user (plan §5.4). Gated by liveness like every other
 * write — NO exception (approved decision): the security invariant never
 * depends on it, because requireAuth re-checks `user.deletedAt` live on
 * every request. A skipped compensation may leave the family permanently
 * unmarked — accepted, the marker is bookkeeping.
 */
async function compensateRevoke(
  sid: mongoose.Types.ObjectId,
  alive: RequestLiveness,
): Promise<void> {
  assertAlive(alive);
  try {
    await Session.findOneAndUpdate(
      { _id: sid, revokedAt: null },
      { $currentDate: { revokedAt: true }, $set: { revokedReason: 'user_deleted' } },
    );
  } catch (err) {
    logger.warn({ err: toLogSafeError(err) }, 'compensating session revocation failed');
    rethrowDb(err);
  }
}

/**
 * GET /auth/sessions — live (unrevoked, unexpired by EITHER deadline on
 * the db clock) families of the authenticated user. Projection excludes
 * every hash field; `current` marks the family that issued the JWT.
 */
export async function listSessions(
  userId: string,
  currentSessionId: string,
): Promise<SessionsResponse> {
  const docs = await dbCall(
    Session.find({
      userId: new mongoose.Types.ObjectId(userId),
      revokedAt: null,
      $expr: {
        $and: [
          { $gt: ['$expiresAt', '$$NOW'] },
          { $gt: [{ $add: ['$createdAt', ABSOLUTE_MS] }, '$$NOW'] },
        ],
      },
    })
      .select('deviceInfo createdAt rotatedAt expiresAt')
      .lean(),
  );
  return {
    sessions: docs.map((d) => ({
      id: d._id.toString(),
      ...(d.deviceInfo ? { deviceInfo: d.deviceInfo } : {}),
      createdAt: d.createdAt.toISOString(),
      rotatedAt: d.rotatedAt.toISOString(),
      expiresAt: d.expiresAt.toISOString(),
      current: d._id.toString() === currentSessionId,
    })),
  };
}

/**
 * DELETE /auth/sessions/:sid — ownership lives in the CAS filter: absent
 * and foreign sessions are indistinguishable. A miss runs an
 * owner-filtered reread — only an existing+owned+already-revoked session
 * answers the idempotent 200; everything else is 404 NOT_FOUND.
 */
export async function revokeSession(
  sid: string, // isHexId-validated by the route — safe to convert
  userId: string,
  alive: RequestLiveness,
): Promise<void> {
  const sessionId = new mongoose.Types.ObjectId(sid);
  const ownerId = new mongoose.Types.ObjectId(userId);
  assertAlive(alive);
  const landed = await dbCall(
    Session.findOneAndUpdate(
      { _id: sessionId, userId: ownerId, revokedAt: null },
      { $currentDate: { revokedAt: true }, $set: { revokedReason: 'user_revoked' } },
    ),
  );
  if (landed) return;
  const existing = await dbCall(
    Session.findOne({ _id: sessionId, userId: ownerId }).select('revokedAt').lean(),
  );
  if (existing && existing.revokedAt !== null) return; // already revoked — idempotent
  throw new AppError(404, 'NOT_FOUND', 'Session not found');
}
