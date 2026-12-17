import { randomBytes } from 'node:crypto';
import request from 'supertest';
import mongoose from 'mongoose';
import { app, createApp } from '../src/app';
import { Session } from '../src/modules/auth/session.model';
import { User } from '../src/modules/users/user.model';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 3C — backend session management (plan §9): GET /auth/sessions
 * and DELETE /auth/sessions/:sid. Ownership lives in the db filters —
 * foreign and absent sessions are indistinguishable 404s. Malformed ids
 * are rejected BEFORE any Mongoose call (query casting → CastError → 500).
 */

let seq = 0;
const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const nextEmail = () => `s${Date.now()}-${seq++}@example.com`;
const oid = (s: string) => new mongoose.Types.ObjectId(s);

const register = (email = nextEmail()) =>
  request(app)
    .post('/api/v1/auth/register')
    .send({ email, password: TEST_PASSWORD, displayName: 'Chef' });
const login = (email: string) =>
  request(app).post('/api/v1/auth/login').send({ email, password: TEST_PASSWORD });
const list = (t: string) =>
  request(app).get('/api/v1/auth/sessions').set('Authorization', `Bearer ${t}`);
const del = (t: string, sid: string) =>
  request(app).delete(`/api/v1/auth/sessions/${sid}`).set('Authorization', `Bearer ${t}`);
const parts = (t: string) => {
  const [sid] = t.split('.');
  return { sid: sid! };
};
const snapshot = async (sid: string) =>
  JSON.parse(JSON.stringify(await Session.findById(sid).lean()));

beforeAll(async () => {
  await startTestDb();
  await User.createIndexes();
  await Session.createIndexes();
});
afterEach(clearTestDb);
afterAll(stopTestDb);

describe('GET /api/v1/auth/sessions', () => {
  it('lists live families — registration + 3 logins = 4, current flagged, no hashes', async () => {
    const email = nextEmail();
    await register(email);
    await login(email);
    await login(email);
    const third = await login(email);
    const res = await list(third.body.tokens.accessToken);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.sessions).toHaveLength(4); // registration family counts
    const currents = res.body.sessions.filter((s: { current: boolean }) => s.current);
    expect(currents).toHaveLength(1);
    expect(currents[0].id).toBe(parts(third.body.tokens.refreshToken).sid);
    for (const s of res.body.sessions) {
      expect(s.id).toMatch(/^[0-9a-f]{24}$/);
      expect(s.createdAt).toBeTruthy();
      expect(s.rotatedAt).toBeTruthy();
      expect(s.expiresAt).toBeTruthy();
    }
    const flat = JSON.stringify(res.body);
    for (const f of ['tokenHash', 'previousHashes', 'passwordHash', 'revokedReason']) {
      expect(flat).not.toContain(f);
    }
  });

  it('excludes revoked, idle-expired and absolute-expired families', async () => {
    const email = nextEmail();
    const reg = await register(email);
    const l2 = await login(email);
    const l3 = await login(email);
    const l4 = await login(email);
    // revoke l2
    await Session.updateOne(
      { _id: parts(l2.body.tokens.refreshToken).sid },
      { $set: { revokedAt: new Date(), revokedReason: 'logout' } },
    );
    // idle-expire l3
    await Session.collection.updateOne(
      { _id: oid(parts(l3.body.tokens.refreshToken).sid) },
      { $set: { expiresAt: new Date(Date.now() - 1000) } },
    );
    // absolute-expire l4
    await Session.collection.updateOne(
      { _id: oid(parts(l4.body.tokens.refreshToken).sid) },
      { $set: { createdAt: new Date(Date.now() - 181 * 86_400_000) } },
    );
    const res = await list(reg.body.tokens.accessToken);
    expect(res.status).toBe(200);
    expect(res.body.sessions).toHaveLength(1);
    expect(res.body.sessions[0].id).toBe(parts(reg.body.tokens.refreshToken).sid);
  });

  it('requires authentication → 401', async () => {
    await register(); // a live user exists — still rejected without a token
    expect((await list('')).status).toBe(401);
    const res = await request(app)
      .get('/api/v1/auth/sessions')
      .set('Authorization', 'Bearer forged');
    expect(res.status).toBe(401);
  });
});

describe('DELETE /api/v1/auth/sessions/:sid', () => {
  it('revokes an owned session → 200; its refresh token and JWT die', async () => {
    const email = nextEmail();
    const reg = await register(email);
    const l = await login(email);
    const { sid } = parts(l.body.tokens.refreshToken);
    const res = await del(reg.body.tokens.accessToken, sid);
    expect(res.status).toBe(200);
    const doc = await Session.findById(sid);
    expect(doc?.revokedReason).toBe('user_revoked');
    expect(doc?.revokedAt).not.toBeNull();
    expect(
      (
        await request(app)
          .post('/api/v1/auth/refresh')
          .send({ refreshToken: l.body.tokens.refreshToken })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .get('/api/v1/users/me')
          .set('Authorization', `Bearer ${l.body.tokens.accessToken}`)
      ).status,
    ).toBe(401);
  });

  it('another user session → 404 indistinguishable + zero mutation on the victim', async () => {
    const attacker = await register();
    const victim = await register();
    const { sid } = parts(victim.body.tokens.refreshToken);
    const before = await snapshot(sid);
    const res = await del(attacker.body.tokens.accessToken, sid);
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
    expect(await snapshot(sid)).toEqual(before);
  });

  it('well-formed but nonexistent sid → 404, same shape as foreign', async () => {
    const reg = await register();
    const res = await del(reg.body.tokens.accessToken, 'a'.repeat(24));
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('foreign and nonexistent responses are byte-identical (no ownership oracle)', async () => {
    const attacker = await register();
    const victim = await register();
    const foreign = await del(
      attacker.body.tokens.accessToken,
      parts(victim.body.tokens.refreshToken).sid,
    );
    const missing = await del(attacker.body.tokens.accessToken, 'b'.repeat(24));
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(missing.body).toEqual(foreign.body);
  });

  it.each(['not-hex', '0'.repeat(23), 'z'.repeat(24)])(
    'malformed sid %s → 404, never a CastError/500',
    async (bad) => {
      const reg = await register();
      const res = await del(reg.body.tokens.accessToken, bad);
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('NOT_FOUND');
    },
  );

  it('already-revoked own session → 200 idempotent (via a second session)', async () => {
    const email = nextEmail();
    await register(email);
    const l1 = await login(email);
    const l2 = await login(email);
    const { sid } = parts(l1.body.tokens.refreshToken);
    // first delete revokes l1's family
    expect((await del(l2.body.tokens.accessToken, sid)).status).toBe(200);
    // second delete → idempotent 200
    const res = await del(l2.body.tokens.accessToken, sid);
    expect(res.status).toBe(200);
  });

  it('deleting the current session logs it out → next request 401', async () => {
    const reg = await register();
    const { sid } = parts(reg.body.tokens.refreshToken);
    expect((await del(reg.body.tokens.accessToken, sid)).status).toBe(200);
    expect(
      (
        await request(app)
          .get('/api/v1/auth/sessions')
          .set('Authorization', `Bearer ${reg.body.tokens.accessToken}`)
      ).status,
    ).toBe(401);
  });

  it('requires authentication → 401', async () => {
    const res = await request(app).delete(`/api/v1/auth/sessions/${'a'.repeat(24)}`);
    expect(res.status).toBe(401);
  });
});

describe('sessions rate limiting — per-user key', () => {
  it('61st-style exhaustion → 429 for user A while user B unaffected', async () => {
    const limited = createApp({ sessionsRateLimitMax: 2 });
    const eA = nextEmail();
    const eB = nextEmail();
    const regA = await request(limited)
      .post('/api/v1/auth/register')
      .send({ email: eA, password: TEST_PASSWORD, displayName: 'A' });
    const regB = await request(limited)
      .post('/api/v1/auth/register')
      .send({ email: eB, password: TEST_PASSWORD, displayName: 'B' });
    const h = (t: string) => ({ Authorization: `Bearer ${t}` });
    expect(
      (await request(limited).get('/api/v1/auth/sessions').set(h(regA.body.tokens.accessToken)))
        .status,
    ).toBe(200);
    expect(
      (await request(limited).get('/api/v1/auth/sessions').set(h(regA.body.tokens.accessToken)))
        .status,
    ).toBe(200);
    const third = await request(limited)
      .get('/api/v1/auth/sessions')
      .set(h(regA.body.tokens.accessToken));
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
    // user B has an independent budget
    expect(
      (await request(limited).get('/api/v1/auth/sessions').set(h(regB.body.tokens.accessToken)))
        .status,
    ).toBe(200);
  });

  it('GET and DELETE share the same per-user budget', async () => {
    const limited = createApp({ sessionsRateLimitMax: 2 });
    const email = nextEmail();
    const reg = await request(limited)
      .post('/api/v1/auth/register')
      .send({ email, password: TEST_PASSWORD, displayName: 'M' });
    const sid = parts(reg.body.tokens.refreshToken).sid;
    // second live family — its access token stays valid after deleting the first
    const live = await request(limited)
      .post('/api/v1/auth/login')
      .send({ email, password: TEST_PASSWORD });
    const h = { Authorization: `Bearer ${live.body.tokens.accessToken}` };
    expect(
      (await request(limited).get('/api/v1/auth/sessions').set(h)).status, // 1/2
    ).toBe(200);
    expect(
      (await request(limited).delete(`/api/v1/auth/sessions/${sid}`).set(h)).status, // 2/2
    ).toBe(200);
    const res = await request(limited).get('/api/v1/auth/sessions').set(h);
    expect(res.status).toBe(429); // mixed verbs — same budget
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});
