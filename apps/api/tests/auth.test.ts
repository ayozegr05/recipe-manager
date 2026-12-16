import request from 'supertest';
import { SignJWT } from 'jose';
import { randomBytes } from 'node:crypto';
import { app } from '../src/app';
import { config } from '../src/core/config';
import { Session } from '../src/modules/auth/session.model';
import { User } from '../src/modules/users/user.model';
import { hashRefreshSecret } from '../src/core/tokens';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

const secret = () => Buffer.from(config.JWT_SECRET!, 'base64url');
let seq = 0;
const nextEmail = () => `user${Date.now()}-${seq++}@example.com`;

// Runtime-generated per run — a hardcoded credential literal (even a
// fictitious one) is flagged by secret scanners; this provably isn't one.
const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;

const register = (email = nextEmail(), password = TEST_PASSWORD, displayName = 'Chef') =>
  request(app).post('/api/v1/auth/register').send({ email, password, displayName });

const login = (email: string, password: string) =>
  request(app).post('/api/v1/auth/login').send({ email, password });

const me = (token: string) =>
  request(app).get('/api/v1/users/me').set('Authorization', `Bearer ${token}`);

/** Signs a custom access token with the suite's own key (jose, HS256). */
const signToken = (claims: Record<string, unknown>, expSeconds = 900) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('recipme-api')
    .setAudience('recipme-client')
    .setIssuedAt()
    .setExpirationTime(`${expSeconds}s`)
    .sign(secret());

beforeAll(async () => {
  await startTestDb();
  await User.createIndexes();
  await Session.createIndexes();
});
afterEach(clearTestDb);
afterAll(stopTestDb);

describe('POST /api/v1/auth/register', () => {
  it('registers, returns public user + token pair, stores only hashes', async () => {
    const res = await register('Chef@Test.COM');
    expect(res.status).toBe(201);
    expect(res.headers['cache-control']).toBe('no-store'); // token-bearing
    expect(res.body.user.email).toBe('chef@test.com'); // normalized
    expect(res.body.user.displayName).toBe('Chef');
    expect(res.body.tokens.accessToken).toBeTruthy();
    expect(res.body.tokens.refreshToken).toMatch(/^[0-9a-f]{24}\.[A-Za-z0-9_-]{20,}$/);
    // No sensitive material in the response.
    const flat = JSON.stringify(res.body);
    for (const forbidden of ['passwordHash', 'tokenHash', 'previousHashes', 'deletedAt', '__v']) {
      expect(flat).not.toContain(forbidden);
    }
    // Password persisted only as an argon2id hash.
    const dbUser = await User.findOne({ email: 'chef@test.com' }).select('+passwordHash');
    expect(dbUser?.passwordHash).toMatch(/^\$argon2id\$/);
    // Refresh token persisted only as a sha256 hash.
    const [sid, tokenSecret] = res.body.tokens.refreshToken.split('.');
    const session = await Session.findById(sid);
    expect(session?.tokenHash).toBe(hashRefreshSecret(tokenSecret));
    expect(JSON.stringify(session?.toJSON())).not.toContain('tokenHash');
  });

  it('rejects a duplicate email with 409 EMAIL_TAKEN', async () => {
    const email = nextEmail();
    expect((await register(email)).status).toBe(201);
    const dup = await register(email.toUpperCase()); // case variant of same email
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('EMAIL_TAKEN');
  });

  it('handles concurrent duplicate registrations via the unique index', async () => {
    const email = nextEmail();
    const [a, b] = await Promise.all([register(email), register(email)]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    expect(await User.countDocuments({ email })).toBe(1);
  });

  it.each([
    [{ email: 'not-an-email' }],
    [{ email: undefined }],
    [{ password: 'short' }],
    [{ password: 'x'.repeat(129) }],
    [{ displayName: '' }],
  ])('rejects invalid input %o with 400 VALIDATION_ERROR', async (bad) => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: nextEmail(), password: TEST_PASSWORD, displayName: 'Chef', ...bad });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.body)).not.toContain(TEST_PASSWORD);
  });
});

describe('POST /api/v1/auth/login', () => {
  it('logs in and returns fresh tokens', async () => {
    const email = nextEmail();
    await register(email);
    const res = await login(email.toUpperCase(), TEST_PASSWORD);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.user.email).toBe(email);
    expect(res.body.tokens.refreshToken).toMatch(/\./);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
  });

  it('returns identical INVALID_CREDENTIALS for unknown user and wrong password', async () => {
    const email = nextEmail();
    await register(email);
    const unknown = await login(nextEmail(), TEST_PASSWORD);
    const wrong = await login(email, 'wrong-password-1');
    expect(unknown.status).toBe(401);
    expect(wrong.status).toBe(401);
    expect(unknown.body.error).toEqual(wrong.body.error);
  });

  it('rejects a soft-deleted user with the same generic error', async () => {
    const email = nextEmail();
    await register(email);
    await User.updateOne({ email }, { $set: { deletedAt: new Date() } });
    const res = await login(email, TEST_PASSWORD);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });
});

describe('POST /api/v1/auth/logout', () => {
  it('revokes exactly that session family', async () => {
    const reg = await register();
    const { accessToken, refreshToken } = reg.body.tokens;
    const res = await request(app).post('/api/v1/auth/logout').send({ refreshToken });
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const [sid] = refreshToken.split('.');
    const session = await Session.findById(sid);
    expect(session?.revokedAt).not.toBeNull();
    expect(session?.revokedReason).toBe('logout');
    // Access token can no longer be used.
    expect((await me(accessToken)).status).toBe(401);
  });

  it.each([
    ['malformed', 'not.a.token'],
    ['unknown sid', `${'0'.repeat(24)}.${'x'.repeat(43)}`],
    ['wrong secret', undefined],
  ])('rejects %s refresh token with 401 and no mutation', async (_label, token) => {
    const reg = await register();
    const [sid] = reg.body.tokens.refreshToken.split('.');
    const presented = token ?? `${sid}.${'z'.repeat(43)}`;
    const res = await request(app).post('/api/v1/auth/logout').send({ refreshToken: presented });
    expect(res.status).toBe(401);
    const session = await Session.findById(sid);
    expect(session?.revokedAt).toBeNull();
  });
});

describe('GET /api/v1/users/me', () => {
  it('returns the public profile for a valid token', async () => {
    const reg = await register();
    const res = await me(reg.body.tokens.accessToken);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store'); // sensitive profile
    expect(res.body.user.email).toBe(reg.body.user.email);
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
  });

  it('PATCH updates allowed fields only', async () => {
    const reg = await register();
    const res = await request(app)
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${reg.body.tokens.accessToken}`)
      .send({ displayName: 'New Name', locale: 'en' });
    expect(res.status).toBe(200);
    expect(res.body.user.displayName).toBe('New Name');
    expect(res.body.user.locale).toBe('en');
    expect(res.body.user.email).toBe(reg.body.user.email); // unchanged
  });

  it.each([
    ['no header', () => request(app).get('/api/v1/users/me')],
    [
      'wrong scheme',
      (t: string) => request(app).get('/api/v1/users/me').set('Authorization', `Basic ${t}`),
    ],
  ])('rejects %s', async (_l, call) => {
    const reg = await register();
    expect((await call(reg.body.tokens.accessToken)).status).toBe(401);
  });
});

describe('requireAuth — token and claim validation', () => {
  const sessionAndUser = async () => {
    const reg = await register();
    const [sid] = reg.body.tokens.refreshToken.split('.');
    return { reg, sid, userId: reg.body.user.id };
  };

  it('rejects a tampered signature', async () => {
    const { reg } = await sessionAndUser();
    const bad = `${reg.body.tokens.accessToken.slice(0, -4)}AAAA`;
    expect((await me(bad)).status).toBe(401);
  });

  it('rejects a token signed by a different secret', async () => {
    const { userId, sid } = await sessionAndUser();
    const token = await new SignJWT({ sid, typ: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer('recipme-api')
      .setAudience('recipme-client')
      .setIssuedAt()
      .setExpirationTime('900s')
      .sign(randomBytes(48));
    expect((await me(token)).status).toBe(401);
  });

  it('rejects an alg:none token', async () => {
    const { userId, sid } = await sessionAndUser();
    const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(
      JSON.stringify({
        sub: userId,
        sid,
        typ: 'access',
        iss: 'recipme-api',
        aud: 'recipme-client',
        exp: Math.floor(Date.now() / 1000) + 600,
      }),
    ).toString('base64url');
    expect((await me(`${header}.${body}.`)).status).toBe(401);
  });

  it.each([
    ['missing sid', (c: Record<string, unknown>) => delete c.sid],
    ['missing sub', (c: Record<string, unknown>) => delete c.sub],
    ['missing typ', (c: Record<string, unknown>) => delete c.typ],
    ['wrong typ', (c: Record<string, unknown>) => void (c.typ = 'refresh')],
    ['malformed sid shape', (c: Record<string, unknown>) => void (c.sid = 'not-hex')],
    ['malformed sub shape', (c: Record<string, unknown>) => void (c.sub = 'not-hex')],
  ])('rejects %s', async (_l, mutate) => {
    const { userId, sid } = await sessionAndUser();
    const claims: Record<string, unknown> = { sub: userId, sid, typ: 'access' };
    mutate(claims);
    const token = await signToken(claims);
    expect((await me(token)).status).toBe(401);
  });

  it.each([
    ['wrong issuer', 'evil-api', undefined],
    ['wrong audience', undefined, 'other-app'],
  ])('rejects %s', async (_l, iss, aud) => {
    const { userId, sid } = await sessionAndUser();
    const token = await new SignJWT({ sid, typ: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(iss ?? 'recipme-api')
      .setAudience(aud ?? 'recipme-client')
      .setIssuedAt()
      .setExpirationTime('900s')
      .sign(secret());
    expect((await me(token)).status).toBe(401);
  });

  it('rejects an expired access token', async () => {
    const { userId, sid } = await sessionAndUser();
    const token = await new SignJWT({ sid, typ: 'access' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer('recipme-api')
      .setAudience('recipme-client')
      .setIssuedAt(Math.floor(Date.now() / 1000) - 3600)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 1800)
      .sign(secret());
    expect((await me(token)).status).toBe(401);
  });
});

describe('requireAuth — live session/user checks', () => {
  const authFor = async () => {
    const reg = await register();
    const [sid] = reg.body.tokens.refreshToken.split('.');
    return { token: reg.body.tokens.accessToken, sid, userId: reg.body.user.id };
  };

  it('rejects a revoked session', async () => {
    const { token, sid } = await authFor();
    await Session.updateOne(
      { _id: sid },
      { $set: { revokedAt: new Date(), revokedReason: 'logout' } },
    );
    expect((await me(token)).status).toBe(401);
  });

  it('rejects an idle-expired session (expiresAt in the past)', async () => {
    const { token, sid } = await authFor();
    await Session.updateOne({ _id: sid }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await me(token)).status).toBe(401);
  });

  it('rejects a session past the 180-day absolute cap', async () => {
    const { token, sid } = await authFor();
    const { Types } = await import('mongoose');
    await Session.collection.updateOne(
      { _id: new Types.ObjectId(sid) },
      { $set: { createdAt: new Date(Date.now() - 181 * 24 * 3600 * 1000) } },
    );
    expect((await me(token)).status).toBe(401);
  });

  it('rejects when session.userId does not match the token subject', async () => {
    const a = await register();
    const b = await register();
    const [sidB] = b.body.tokens.refreshToken.split('.');
    // Token for user A but bound to user B's session:
    const token = await signToken({ sub: a.body.user.id, sid: sidB, typ: 'access' });
    expect((await me(token)).status).toBe(401);
  });

  it('rejects a deleted user even with a valid session', async () => {
    const { token, userId } = await authFor();
    await User.updateOne({ _id: userId }, { $set: { deletedAt: new Date() } });
    expect((await me(token)).status).toBe(401);
  });

  it('fails closed with 503 AUTH_UNAVAILABLE when the DB is down', async () => {
    const { token } = await authFor();
    // The query fails at execution time (like a real outage), so the
    // rejection surfaces on .lean() — not on findById() itself.
    const spy = jest
      .spyOn(Session, 'findById')
      .mockReturnValue({ lean: () => Promise.reject(new Error('connection lost')) } as never);
    try {
      const res = await me(token);
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('AUTH_UNAVAILABLE');
    } finally {
      spy.mockRestore();
    }
  });
});

describe('HTTP security', () => {
  it('rejects an oversized JSON body with 413', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .set('Content-Type', 'application/json')
      .send(
        JSON.stringify({
          email: nextEmail(),
          password: TEST_PASSWORD,
          displayName: `Chef ${'x'.repeat(1_100_000)}`,
        }),
      );
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('sets API security headers', async () => {
    const res = await request(app).get('/api/v1/health');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBeDefined();
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('sends no CORS headers for unlisted origins', async () => {
    const res = await request(app).get('/api/v1/health').set('Origin', 'https://evil.example.com');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });
});
