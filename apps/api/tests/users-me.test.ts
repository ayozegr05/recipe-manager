import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import express from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { createErrorHandler } from '../src/core/errors';
import { loggerOptions } from '../src/core/logger';
import { usersRouter } from '../src/modules/users/users.routes';
import { register } from '../src/modules/auth/auth.service';
import { User } from '../src/modules/users/user.model';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 3E backend hygiene — `/users/me` liveness gates (3B final-audit
 * follow-up). Deterministic: `res.locals.responseTimedOut` is injected by
 * middleware, never raced. A dead request must get REQUEST_EXPIRED and
 * must not consume a reply or a write.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const reg = (email = `u-${randomBytes(6).toString('hex')}@example.com`) => ({
  email,
  password: TEST_PASSWORD,
  displayName: 'T',
});

const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));

/** Real users router behind a middleware that marks every request as timed out. */
const expiredApp = () =>
  express()
    .use((_req, res, next) => {
      res.locals.responseTimedOut = true;
      next();
    })
    .use(express.json())
    .use('/api/v1/users', usersRouter)
    .use(createErrorHandler(silentLogger()));

const liveApp = () =>
  express()
    .use(express.json())
    .use('/api/v1/users', usersRouter)
    .use(createErrorHandler(silentLogger()));

beforeAll(startTestDb);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(stopTestDb);

describe('GET /api/v1/users/me liveness', () => {
  it('dead request → REQUEST_EXPIRED, no reply consumed', async () => {
    const { tokens } = await register(reg());
    const res = await request(expiredApp())
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_EXPIRED');
    expect(res.body.user).toBeUndefined();
  });

  it('live request → 200 with the public profile (gate does not break the happy path)', async () => {
    const { user, tokens } = await register(reg());
    const res = await request(liveApp())
      .get('/api/v1/users/me')
      .set('Authorization', `Bearer ${tokens.accessToken}`);
    expect(res.status).toBe(200);
    expect(res.body.user.id).toBe(user.id);
    expect(res.body.user.email).toBe(user.email);
  });
});

describe('PATCH /api/v1/users/me liveness', () => {
  it('dead request → REQUEST_EXPIRED and the mutation is skipped', async () => {
    const { user, tokens } = await register(reg());
    const saveSpy = jest.spyOn(User.prototype, 'save');
    const res = await request(expiredApp())
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .send({ displayName: 'CHANGED' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_EXPIRED');
    expect(saveSpy).not.toHaveBeenCalled();
    expect((await User.findById(user.id))!.displayName).not.toBe('CHANGED');
  });

  it('live request → 200 and the updated profile', async () => {
    const { user, tokens } = await register(reg());
    const res = await request(liveApp())
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .send({ displayName: 'Renamed' });
    expect(res.status).toBe(200);
    expect(res.body.user.displayName).toBe('Renamed');
    expect(res.body.user.id).toBe(user.id);
  });
});
