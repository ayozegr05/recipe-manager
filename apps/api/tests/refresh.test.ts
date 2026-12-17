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
    ['missing field', undefined],
    ['non-string', 42],
    ['malformed', 'not.a.token'],
  ])('rejects %s → 400/401, zero mutation', async (_label, value) => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    const before = await snapshot(sid);
    const res = await request(app)
      .post('/api/v1/auth/refresh')
      .send(value === undefined ? {} : { refreshToken: value });
    expect([400, 401]).toContain(res.status);
    if (value === undefined || typeof value !== 'string') {
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    } else {
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    }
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
