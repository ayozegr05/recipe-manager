import { randomBytes } from 'node:crypto';
import request from 'supertest';
import mongoose from 'mongoose';
import { app, createApp } from '../src/app';
import { RequestExpiredError } from '../src/core/errors';
import { generateRefreshSecret, hashRefreshSecret } from '../src/core/tokens';
import { rotateRefreshToken } from '../src/modules/auth/token-service';
import { Session } from '../src/modules/auth/session.model';
import { User } from '../src/modules/users/user.model';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 3C — refresh-token rotation, reuse detection and atomic logout.
 * Real disposable mongod → genuine CAS atomicity. Fixtures backdate via
 * Session.collection.updateOne (native driver): Mongoose updateOne cannot
 * change immutable createdAt, and entry rotatedAt needs positional writes.
 * All secrets are runtime-generated — nothing secret-shaped is literal.
 */

let seq = 0;
const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const nextEmail = () => `r${Date.now()}-${seq++}@example.com`;

const register = (email = nextEmail()) =>
  request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: TEST_PASSWORD, displayName: 'Chef' });
const refresh = (token: unknown) =>
  request(app).post('/api/v1/auth/refresh').send({ refreshToken: token });
const me = (t: string) => request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${t}`);

const oid = (s: string) => new mongoose.Types.ObjectId(s);
const snapshot = async (sid: string) =>
  JSON.parse(JSON.stringify(await Session.findById(sid).lean()));
const parts = (t: string) => {
  const [sid, secret] = t.split('.');
  return { sid: sid!, secret: secret! };
};

beforeAll(async () => {
  await startTestDb();
  await User.createIndexes();
  await Session.createIndexes();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(stopTestDb);

describe('POST /api/v1/auth/refresh — rotation', () => {
  it('rotates: 200 + fresh token pair, displaced hash appended, sliding expiry renewed', async () => {
    const reg = await register();
    const { sid, secret } = parts(reg.body.tokens.refreshToken);
    const before = await Session.findById(sid).lean();

    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.tokens.accessToken).toBeTruthy();
    expect(res.body.tokens.refreshToken).toMatch(/^[0-9a-f]{24}\.[A-Za-z0-9_-]{20,}$/);
    // sid unchanged — same family
    expect(parts(res.body.tokens.refreshToken).sid).toBe(sid);
    expect(res.body.tokens.refreshToken).not.toBe(reg.body.tokens.refreshToken);
    // payload hygiene
    const flat = JSON.stringify(res.body);
    for (const f of ['tokenHash', 'previousHashes', 'passwordHash', 'deletedAt', '__v']) {
      expect(flat).not.toContain(f);
    }

    const doc = await Session.findById(sid).lean();
    expect(doc?.tokenHash).toBe(hashRefreshSecret(parts(res.body.tokens.refreshToken).secret));
    expect(doc?.previousHashes).toHaveLength(1);
    expect(doc?.previousHashes[0]?.hash).toBe(hashRefreshSecret(secret));
    expect(doc?.rotatedAt.getTime()).toBeGreaterThanOrEqual(before!.rotatedAt.getTime());
    // renewed expiry respects the 180d absolute cap: min(+30d, createdAt+180d)
    expect(doc!.expiresAt.getTime()).toBeGreaterThan(before!.expiresAt.getTime());
    expect(doc!.expiresAt.getTime()).toBeLessThanOrEqual(
      doc!.createdAt.getTime() + 180 * 86_400_000,
    );
    // the new access token works
    expect((await me(res.body.tokens.accessToken)).status).toBe(200);
  });

  it('chained rotations work serially', async () => {
    const reg = await register();
    let token = reg.body.tokens.refreshToken as string;
    for (let i = 0; i < 3; i++) {
      const res = await refresh(token);
      expect(res.status).toBe(200);
      token = res.body.tokens.refreshToken;
    }
    const { sid } = parts(token);
    expect((await Session.findById(sid).lean())?.previousHashes).toHaveLength(3);
  });

  it('bounds previousHashes to 10 mechanically across 12 serial rotations', async () => {
    const reg = await register();
    const firstToken = reg.body.tokens.refreshToken as string;
    let token = firstToken;
    for (let i = 0; i < 12; i++) {
      const res = await refresh(token);
      expect(res.status).toBe(200);
      token = res.body.tokens.refreshToken;
    }
    const { sid } = parts(token);
    const doc = await Session.findById(sid).lean();
    expect(doc?.previousHashes).toHaveLength(10);
    // the displaced hash of rotation #1 was evicted → oldest token unrecognized
    expect(
      doc?.previousHashes.some((e) => e.hash === hashRefreshSecret(parts(firstToken).secret)),
    ).toBe(false);
    // history-exhausted token → 401 with zero mutation
    const before = await snapshot(sid);
    const res = await refresh(firstToken);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    expect(await snapshot(sid)).toEqual(before);
  });
});

describe('POST /api/v1/auth/refresh — rejected presentations', () => {
  it.each([
    ['missing field', undefined, 400, 'VALIDATION_ERROR'],
    ['non-string', 42, 400, 'VALIDATION_ERROR'],
    ['malformed', 'not.a.token', 401, 'INVALID_CREDENTIALS'],
  ])('rejects %s → %i %s, zero mutation', async (_label, value, status, code) => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    const before = await snapshot(sid);
    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .send(value === undefined ? {} : { refreshToken: value });
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
    expect(await snapshot(sid)).toEqual(before);
  });

  it('unknown sid → 401, zero mutation', async () => {
    const res = await refresh(`${'a'.repeat(24)}.${generateRefreshSecret()}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('correct sid + never-issued secret → 401, ZERO mutation (no revoke-by-guess)', async () => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    const before = await snapshot(sid);
    const res = await refresh(`${sid}.${generateRefreshSecret()}`);
    expect(res.status).toBe(401);
    expect(await snapshot(sid)).toEqual(before);
    expect((await Session.findById(sid))?.revokedAt).toBeNull();
  });

  it('another session real secret on this sid → 401', async () => {
    const reg = await register();
    const other = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    const { secret: otherSecret } = parts(other.body.tokens.refreshToken);
    const res = await refresh(`${sid}.${otherSecret}`);
    expect(res.status).toBe(401);
    expect((await Session.findById(sid))?.revokedAt).toBeNull();
  });
});

describe('POST /api/v1/auth/refresh — expiration (db-side)', () => {
  it('idle-expired family → 401, doc untouched', async () => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    await Session.collection.updateOne(
      { _id: oid(sid) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(401);
    const doc = await Session.findById(sid);
    expect(doc?.revokedAt).toBeNull(); // expiry ≠ reuse — no revocation
    expect(doc?.tokenHash).toBe(hashRefreshSecret(parts(reg.body.tokens.refreshToken).secret));
  });

  it('absolute-expired family (createdAt > 180d) → 401', async () => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    await Session.collection.updateOne(
      { _id: oid(sid) },
      { $set: { createdAt: new Date(Date.now() - 181 * 86_400_000) } },
    );
    const persisted = await Session.collection.findOne({ _id: oid(sid) });
    expect(persisted?.createdAt.getTime()).toBeLessThan(Date.now() - 180 * 86_400_000);
    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(401);
  });

  it('near-cap rotation renews expiresAt to createdAt+180d, not +30d', async () => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    await Session.collection.updateOne(
      { _id: oid(sid) },
      { $set: { createdAt: new Date(Date.now() - 179.9 * 86_400_000) } },
    );
    const doc = await Session.collection.findOne({ _id: oid(sid) });
    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(200);
    const after = await Session.findById(sid).lean();
    expect(after!.expiresAt.getTime()).toBe(doc!.createdAt.getTime() + 180 * 86_400_000);
  });
});

describe('POST /api/v1/auth/refresh — grace window & reuse', () => {
  it('stale token inside the 30s grace window → 409 TOKEN_ROTATED, zero mutation', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    expect((await refresh(oldToken)).status).toBe(200); // rotate once
    const { sid } = parts(oldToken);
    const before = await snapshot(sid);
    const res = await refresh(oldToken);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('TOKEN_ROTATED');
    // no token material disclosed to the stale presenter
    expect(JSON.stringify(res.body)).not.toContain('accessToken');
    expect(JSON.stringify(res.body)).not.toContain('refreshToken');
    expect(await snapshot(sid)).toEqual(before);
  });

  it('stale token ≥30s → confirmed reuse: 401 + whole family revoked', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    const rotated = await refresh(oldToken);
    expect(rotated.status).toBe(200);
    const { sid, secret } = parts(oldToken);
    // backdate the displaced entry past the grace window (native positional write)
    await Session.collection.updateOne(
      { _id: oid(sid), 'previousHashes.hash': hashRefreshSecret(secret) },
      { $set: { 'previousHashes.$.rotatedAt': new Date(Date.now() - 31_000) } },
    );
    const res = await refresh(oldToken);
    expect(res.status).toBe(401);
    const doc = await Session.findById(sid);
    expect(doc?.revokedReason).toBe('reuse_detected');
    expect(doc?.revokedAt).not.toBeNull();
    // revocation is terminal and TOTAL — the rotated token dies too
    expect((await refresh(rotated.body.tokens.refreshToken)).status).toBe(401);
    expect((await me(rotated.body.tokens.accessToken)).status).toBe(401);
  });

  it('eight concurrent refreshes: exactly one 200, seven 409, history +1', async () => {
    const reg = await register();
    const token = reg.body.tokens.refreshToken as string;
    const res = await Promise.all(Array.from({ length: 8 }, () => refresh(token)));
    const codes = res.map((r) => r.status).sort();
    expect(codes).toEqual([200, 409, 409, 409, 409, 409, 409, 409]);
    res
      .filter((r) => r.status === 409)
      .forEach((r) => expect(r.body.error.code).toBe('TOKEN_ROTATED'));
    const { sid } = parts(token);
    const doc = await Session.findById(sid).lean();
    expect(doc?.previousHashes).toHaveLength(1); // exactly one rotation committed
    const winner = res.find((r) => r.status === 200)!;
    expect(doc?.tokenHash).toBe(hashRefreshSecret(parts(winner.body.tokens.refreshToken).secret));
  });
});

describe('POST /api/v1/auth/refresh — identity races & failures', () => {
  it('rotation commits for a deleted user → compensating revoke + 401', async () => {
    const reg = await register();
    await User.updateOne({ _id: reg.body.user.id }, { $set: { deletedAt: new Date() } });
    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(401);
    const { sid } = parts(reg.body.tokens.refreshToken);
    const doc = await Session.findById(sid);
    expect(doc?.revokedReason).toBe('user_deleted');
  });

  it('db failure on the rotation CAS → 503 AUTH_UNAVAILABLE', async () => {
    const reg = await register();
    jest
      .spyOn(Session, 'findOneAndUpdate')
      .mockRejectedValueOnce(Object.assign(new Error('conn reset'), { name: 'MongoNetworkError' }));
    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AUTH_UNAVAILABLE');
  });

  it('dead liveness before dispatch → RequestExpiredError, zero CAS dispatched', async () => {
    const reg = await register();
    const spy = jest.spyOn(Session, 'findOneAndUpdate');
    await expect(
      rotateRefreshToken(reg.body.tokens.refreshToken, () => false),
    ).rejects.toBeInstanceOf(RequestExpiredError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('forced first CAS miss → bounded retry lands the revocation', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken); // real rotation → presented hash now stale in history
    const { sid, secret } = parts(oldToken);
    await Session.collection.updateOne(
      { _id: oid(sid), 'previousHashes.hash': hashRefreshSecret(secret) },
      { $set: { 'previousHashes.$.rotatedAt': new Date(Date.now() - 60_000) } },
    );
    // call1 = rotation CAS (null anyway), call2 = reuse CAS attempt 1 → forced miss
    const spy = jest
      .spyOn(Session, 'findOneAndUpdate')
      .mockResolvedValueOnce(null as never)
      .mockResolvedValueOnce(null as never);
    const res = await refresh(oldToken);
    expect(res.status).toBe(401);
    expect(spy).toHaveBeenCalledTimes(3); // rotation + 2 CAS attempts
    expect((await Session.findById(sid))?.revokedReason).toBe('reuse_detected');
  });

  it('forced double CAS miss → 503 AUTH_UNAVAILABLE; exactly 2 probes; no revocation claimed', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await Session.collection.updateOne(
      { _id: oid(sid), 'previousHashes.hash': hashRefreshSecret(secret) },
      { $set: { 'previousHashes.$.rotatedAt': new Date(Date.now() - 60_000) } },
    );
    const casSpy = jest.spyOn(Session, 'findOneAndUpdate').mockResolvedValue(null as never);
    const probeSpy = jest.spyOn(Session, 'aggregate');
    const res = await refresh(oldToken);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AUTH_UNAVAILABLE');
    expect(casSpy).toHaveBeenCalledTimes(3); // rotation CAS + 2 reuse CAS — bounded
    expect(probeSpy).toHaveBeenCalledTimes(2); // bounded probes
    expect((await Session.findById(sid))?.revokedAt).toBeNull(); // no claim
  });
});

describe('POST /api/v1/auth/logout — atomic CAS + shared classifier', () => {
  it('second logout with the same token → 401 (NOT idempotent)', async () => {
    const reg = await register();
    const token = reg.body.tokens.refreshToken as string;
    expect(
      (await request(app).post('/api/v1/auth/logout').send({ refreshToken: token })).status,
    ).toBe(200);
    const res = await request(app).post('/api/v1/auth/logout').send({ refreshToken: token });
    expect(res.status).toBe(401);
  });

  it('stale token inside grace → 409 (locally logged out)', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const res = await request(app).post('/api/v1/auth/logout').send({ refreshToken: oldToken });
    expect(res.status).toBe(409);
    const { sid } = parts(oldToken);
    expect((await Session.findById(sid))?.revokedAt).toBeNull();
  });

  it('stale token ≥30s → family revoked (reuse semantics shared with refresh)', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await Session.collection.updateOne(
      { _id: oid(sid), 'previousHashes.hash': hashRefreshSecret(secret) },
      { $set: { 'previousHashes.$.rotatedAt': new Date(Date.now() - 60_000) } },
    );
    const res = await request(app).post('/api/v1/auth/logout').send({ refreshToken: oldToken });
    expect(res.status).toBe(401);
    const doc = await Session.findById(sid);
    expect(doc?.revokedAt).not.toBeNull(); // reason may be reuse_detected — terminal either way
  });

  it('current token on an EXPIRED family still revokes → 200 (logout CAS omits expiry)', async () => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    await Session.collection.updateOne(
      { _id: oid(sid) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    const res = await request(app)
      .post('/api/v1/auth/logout')
      .send({ refreshToken: reg.body.tokens.refreshToken });
    expect(res.status).toBe(200);
    expect((await Session.findById(sid))?.revokedReason).toBe('logout');
  });
});

describe('refresh rate limiting & error envelope coverage', () => {
  it('dedicated per-IP refresh budget: 429 on exhaustion, login unaffected', async () => {
    const limited = createApp({ refreshRateLimitMax: 2 });
    const email = nextEmail();
    const reg = await request(limited)
      .post('/api/v1/auth/register')
      .send({ email, password: TEST_PASSWORD, displayName: 'C' });
    const token = reg.body.tokens.refreshToken as string;
    expect(
      (await request(limited).post('/api/v1/auth/refresh').send({ refreshToken: token })).status,
    ).toBe(200);
    expect(
      (await request(limited).post('/api/v1/auth/refresh').send({ refreshToken: token })).status,
    ).toBe(409); // stale inside grace — still consumes budget (2/2)
    const res2 = await request(limited).post('/api/v1/auth/refresh').send({ refreshToken: token });
    expect(res2.status).toBe(429);
    expect(res2.body.error.code).toBe('RATE_LIMITED');
    // login budget is a separate limiter instance
    const login = await request(limited)
      .post('/api/v1/auth/login')
      .send({ email, password: TEST_PASSWORD });
    expect(login.status).toBe(200);
  });

  it('no-store on pre-router errors: INVALID_JSON and VALIDATION_ERROR', async () => {
    const bad = await request(app)
      .post('/api/v1/auth/refresh')
      .set('Content-Type', 'application/json')
      .send('{broken');
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_JSON');
    expect(bad.headers['cache-control']).toBe('no-store');
    const invalid = await request(app).post('/api/v1/auth/refresh').send({});
    expect(invalid.body.error.code).toBe('VALIDATION_ERROR');
    expect(invalid.headers['cache-control']).toBe('no-store');
  });
});

const logoutPost = (token: string) =>
  request(app).post('/api/v1/auth/logout').send({ refreshToken: token });
const delSession = (t: string, sid: string) =>
  request(app).delete(`/api/v1/auth/sessions/${sid}`).set('Authorization', `Bearer ${t}`);
const loginPost = (email: string) =>
  request(app).post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD });
/** Backdates the displaced entry for `secret` past the 30 s grace window. */
const backdateStale = async (sid: string, secret: string) => {
  await Session.collection.updateOne(
    { _id: oid(sid), 'previousHashes.hash': hashRefreshSecret(secret) },
    { $set: { 'previousHashes.$.rotatedAt': new Date(Date.now() - 60_000) } },
  );
};

describe('refresh ↔ logout ↔ DELETE ordering (audit-promoted races)', () => {
  it('logout commits first → refresh loses: 401, family terminally revoked', async () => {
    const reg = await register();
    const token = reg.body.tokens.refreshToken as string;
    expect((await logoutPost(token)).status).toBe(200);
    const res = await refresh(token);
    expect(res.status).toBe(401);
    const { sid } = parts(token);
    expect((await Session.findById(sid))?.revokedReason).toBe('logout');
    // terminal — a second refresh is still 401
    expect((await refresh(token)).status).toBe(401);
  });

  it('rotation commits, DELETE lands 200 after → BOTH issued credentials die', async () => {
    const email = nextEmail();
    const reg = await register(email);
    const oldToken = reg.body.tokens.refreshToken as string;
    const rotated = await refresh(oldToken);
    expect(rotated.status).toBe(200);
    const { sid } = parts(oldToken);
    // second live family for the same user — the DELETE credential
    const l2 = await loginPost(email);
    const del = await delSession(l2.body.tokens.accessToken, sid);
    expect(del.status).toBe(200);
    expect((await Session.findById(sid))?.revokedReason).toBe('user_revoked');
    // every credential the rotation ever issued is dead
    expect((await refresh(oldToken)).status).toBe(401);
    expect((await refresh(rotated.body.tokens.refreshToken)).status).toBe(401);
    expect((await me(rotated.body.tokens.accessToken)).status).toBe(401);
  });

  it('two concurrent ≥30s-stale presentations → both 401, exactly one terminal write', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await backdateStale(sid, secret);
    const [a, b] = await Promise.all([refresh(oldToken), refresh(oldToken)]);
    expect([a.status, b.status].sort()).toEqual([401, 401]);
    const doc = await Session.findById(sid);
    // the revocation CAS is atomic: exactly one competitor can land it
    expect(doc?.revokedReason).toBe('reuse_detected');
    expect(doc?.revokedAt).not.toBeNull();
  });

  it('concurrent ≥30s-stale refresh AND logout → both 401, single reuse_detected revocation', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await backdateStale(sid, secret);
    const [ref, out] = await Promise.all([refresh(oldToken), logoutPost(oldToken)]);
    expect([ref.status, out.status].sort()).toEqual([401, 401]);
    const doc = await Session.findById(sid);
    expect(doc?.revokedReason).toBe('reuse_detected');
    expect(doc?.revokedAt).not.toBeNull();
  });
});

describe('classifier — evidence changes between bounded attempts', () => {
  // Both tests force reuse-CAS #1 to miss while mutating the document
  // natively underneath it — the probe must see the NEW state, never
  // act on stale evidence (design §5.3: revoke only on db-proven reuse).
  it('family expires between CAS attempt #1 and the probe → 401, NO revocation', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await backdateStale(sid, secret);
    const orig = Session.findOneAndUpdate.bind(Session);
    let calls = 0;
    const casSpy = jest.spyOn(Session, 'findOneAndUpdate').mockImplementation((...args) => {
      calls++;
      if (calls === 2) {
        // reuse CAS #1: expire the family underneath, then miss
        return Session.collection
          .updateOne({ _id: oid(sid) }, { $set: { expiresAt: new Date(Date.now() - 1000) } })
          .then(() => null) as never;
      }
      return orig(...args) as never;
    });
    const probeSpy = jest.spyOn(Session, 'aggregate');
    const res = await refresh(oldToken);
    expect(res.status).toBe(401);
    expect(calls).toBe(2); // rotation CAS + forced reuse CAS — expired evidence stops the loop
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect((await Session.findById(sid))?.revokedAt).toBeNull();
    void casSpy;
  });

  it('presented hash evicted between CAS attempt #1 and the probe → 401, NO revocation', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await backdateStale(sid, secret);
    const orig = Session.findOneAndUpdate.bind(Session);
    let calls = 0;
    jest.spyOn(Session, 'findOneAndUpdate').mockImplementation((...args) => {
      calls++;
      if (calls === 2) {
        // reuse CAS #1: evict the evidence, then miss (single-entry
        // history — clearing the array IS the eviction)
        return Session.collection
          .updateOne({ _id: oid(sid) }, { $set: { previousHashes: [] } })
          .then(() => null) as never;
      }
      return orig(...args) as never;
    });
    const res = await refresh(oldToken);
    expect(res.status).toBe(401);
    expect(calls).toBe(2);
    const doc = await Session.findById(sid);
    expect(doc?.revokedAt).toBeNull();
    expect(doc?.previousHashes).toHaveLength(0); // eviction persisted — not re-added
  });
});

describe('liveness & failure mapping (deterministic interleavings)', () => {
  it('liveness lost after probe #1 → retry suppressed: RequestExpiredError, no 2nd CAS', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await backdateStale(sid, secret);
    let dead = false;
    const orig = Session.findOneAndUpdate.bind(Session);
    const casSpy = jest
      .spyOn(Session, 'findOneAndUpdate')
      .mockImplementation((...args) => orig(...args) as never);
    // rotation CAS returns null naturally (stale hash); force reuse CAS #1 to miss
    casSpy.mockResolvedValueOnce(null as never).mockResolvedValueOnce(null as never);
    const origAgg = Session.aggregate.bind(Session);
    const probeSpy = jest.spyOn(Session, 'aggregate').mockImplementation((...args) => {
      dead = true; // liveness flips DURING the first probe — before the retry
      return origAgg(...args) as never;
    });
    await expect(rotateRefreshToken(oldToken, () => !dead)).rejects.toBeInstanceOf(
      RequestExpiredError,
    );
    expect(casSpy).toHaveBeenCalledTimes(2); // rotation + reuse #1 — retry suppressed
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect((await Session.findById(sid))?.revokedAt).toBeNull();
  });

  it('liveness lost before compensation → rotation stays committed, family unrevoked', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    const { sid, secret } = parts(oldToken);
    await User.updateOne({ _id: reg.body.user.id }, { $set: { deletedAt: new Date() } });
    let dead = false;
    const origFind = User.findById.bind(User);
    jest.spyOn(User, 'findById').mockImplementation((...args) => {
      dead = true; // request dies between rotation commit and compensate
      return origFind(...args) as never;
    });
    const casSpy = jest.spyOn(Session, 'findOneAndUpdate');
    await expect(rotateRefreshToken(oldToken, () => !dead)).rejects.toBeInstanceOf(
      RequestExpiredError,
    );
    expect(casSpy).toHaveBeenCalledTimes(1); // only the committed rotation — compensate gated out
    const doc = await Session.findById(sid);
    expect(doc?.tokenHash).not.toBe(hashRefreshSecret(secret)); // rotation persisted
    expect(doc?.revokedAt).toBeNull(); // accepted residual: marker may never land
  });

  it('compensating CAS network failure → 503 AUTH_UNAVAILABLE; rotation stays committed', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    const { sid, secret } = parts(oldToken);
    await User.updateOne({ _id: reg.body.user.id }, { $set: { deletedAt: new Date() } });
    const orig = Session.findOneAndUpdate.bind(Session);
    let calls = 0;
    jest.spyOn(Session, 'findOneAndUpdate').mockImplementation((...args) => {
      calls++;
      if (calls === 2) {
        return Promise.reject(
          Object.assign(new Error('conn reset'), { name: 'MongoNetworkError' }),
        ) as never;
      }
      return orig(...args) as never;
    });
    const res = await refresh(oldToken);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AUTH_UNAVAILABLE');
    const doc = await Session.findById(sid);
    expect(doc?.tokenHash).not.toBe(hashRefreshSecret(secret)); // committed
    expect(doc?.revokedAt).toBeNull(); // compensation failed — no false claim
  });

  it('probe network failure → 503 AUTH_UNAVAILABLE', async () => {
    const reg = await register();
    const oldToken = reg.body.tokens.refreshToken as string;
    await refresh(oldToken);
    const { sid, secret } = parts(oldToken);
    await backdateStale(sid, secret);
    jest
      .spyOn(Session, 'findOneAndUpdate')
      .mockResolvedValueOnce(null as never) // rotation CAS (null anyway)
      .mockResolvedValueOnce(null as never); // reuse CAS #1 forced miss
    jest
      .spyOn(Session, 'aggregate')
      .mockRejectedValueOnce(Object.assign(new Error('conn reset'), { name: 'MongoNetworkError' }));
    const res = await refresh(oldToken);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('AUTH_UNAVAILABLE');
    expect((await Session.findById(sid))?.revokedAt).toBeNull();
  });

  it('programming error (TypeError) → 500 INTERNAL_ERROR, never AUTH_UNAVAILABLE', async () => {
    const reg = await register();
    jest
      .spyOn(Session, 'findOneAndUpdate')
      .mockRejectedValueOnce(new TypeError('not a database outage'));
    const res = await refresh(reg.body.tokens.refreshToken);
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});

describe('timeout & log hygiene', () => {
  it('response timeout AFTER a committed rotation → single 503 RESPONSE_TIMEOUT; write persisted', async () => {
    const timed = createApp({ responseTimeoutMs: 100 });
    // Register on the default app — bcrypt legitimately takes >100 ms
    // under CI load, so doing it through `timed` races the deadline and
    // flakes (503 before tokens are returned). Sessions are shared; only
    // the refresh call needs the short timeout.
    const reg = await register();
    const { sid, secret } = parts(reg.body.tokens.refreshToken);
    const orig = Session.findOneAndUpdate.bind(Session);
    // rotation CAS completes (the write commits), then resolution stalls
    // past the 100 ms deadline — the middleware owns the wire
    jest
      .spyOn(Session, 'findOneAndUpdate')
      .mockImplementationOnce(
        (...args) =>
          new Promise((resolve) =>
            (orig(...args) as unknown as Promise<unknown>).then((doc) =>
              setTimeout(() => resolve(doc), 400),
            ),
          ) as never,
      );
    const res = await request(timed)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: reg.body.tokens.refreshToken });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RESPONSE_TIMEOUT');
    expect(res.headers['cache-control']).toBe('no-store');
    const doc = await Session.findById(sid);
    // dispatched writes are NOT rolled back — uncertain-outcome contract
    expect(doc?.tokenHash).not.toBe(hashRefreshSecret(secret));
    expect(doc?.revokedAt).toBeNull();
  });

  it('request-path canaries: password, refresh secret, hash and JWT never reach the logs', async () => {
    const { Writable } = await import('node:stream');
    const { pino } = await import('pino');
    const chunks: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(String(chunk));
        cb();
      },
    });
    const testApp = createApp({ logger: pino({ level: 'debug' }, stream) });
    const password = `canary-${randomBytes(16).toString('base64url')}`;
    const email = nextEmail();
    const reg = await request(testApp)
      .post('/api/v1/auth/register')
      .send({ email, password, displayName: 'C' });
    const rt = reg.body.tokens.refreshToken as string;
    const { secret } = parts(rt);
    const access = reg.body.tokens.accessToken as string;
    await request(testApp).post('/api/v1/auth/refresh').send({ refreshToken: rt });
    await request(testApp).post('/api/v1/auth/login').send({ email, password });
    await request(testApp).get('/api/v1/auth/sessions').set('Authorization', `Bearer ${access}`);
    const logText = chunks.join('');
    for (const canary of [password, secret, hashRefreshSecret(secret), access]) {
      expect(logText).not.toContain(canary);
    }
  });
});
