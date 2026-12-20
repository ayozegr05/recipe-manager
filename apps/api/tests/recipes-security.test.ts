import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import express, { type RequestHandler } from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { createRateLimiter } from '../src/core/middleware/rateLimit';
import { createErrorHandler } from '../src/core/errors';
import { loggerOptions } from '../src/core/logger';
import { createRecipesRouter } from '../src/modules/recipes/recipes.routes';
import { Recipe } from '../src/modules/recipes/recipe.model';
import { register } from '../src/modules/auth/auth.service';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 4A — recipe write rate limiter + strict error envelope.
 * Matrix: E4A.12, E4A.13.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));
const passThrough: RequestHandler = (_req, _res, next) => next();

const testApp = (writeLimiter: RequestHandler = passThrough) =>
  express()
    .use(express.json())
    .use('/api/v1/recipes', createRecipesRouter(writeLimiter))
    .use(createErrorHandler(silentLogger()));

const makeUser = async () => {
  const { tokens } = await register({
    email: `u-${randomBytes(6).toString('hex')}@example.com`,
    password: TEST_PASSWORD,
    displayName: 'T',
  });
  return `Bearer ${tokens.accessToken}`;
};

const payload = () => ({
  clientId: `mr-${randomBytes(8).toString('hex')}`,
  contentHash: randomBytes(32).toString('hex'),
  title: 'T',
  categoryId: 'mains',
  prepMinutes: 10,
  minutes: 10,
  difficulty: 'easy',
  servings: 2,
  ingredients: [{ id: 'i1', customName: 'sal', quantity: 1, unit: 'pinch' }],
  steps: [{ id: 's1', text: 'paso' }],
});

beforeAll(async () => {
  await startTestDb();
  await Recipe.createIndexes();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(stopTestDb);

describe('E4A.12 recipe write rate limiter', () => {
  it('per-user write budget → 429 + Retry-After; reads unaffected', async () => {
    const auth = await makeUser();
    const limiter = createRateLimiter({
      windowMs: 15 * 60 * 1000,
      limit: 2,
      keyGenerator: (req) => req.auth?.userId ?? 'unauthenticated',
    });
    const app = testApp(limiter);

    const r1 = await request(app)
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload());
    const r2 = await request(app)
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload());
    const r3 = await request(app)
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload());
    expect([r1.status, r2.status]).toEqual([201, 201]);
    expect(r3.status).toBe(429);
    expect(r3.body.error.code).toBe('RATE_LIMITED');
    expect(r3.headers['retry-after'] ?? r3.headers['ratelimit-reset']).toBeDefined();

    // A different user is not throttled by the first user's budget.
    const other = await makeUser();
    const r4 = await request(app)
      .post('/api/v1/recipes')
      .set('Authorization', other)
      .send(payload());
    expect(r4.status).toBe(201);

    // Reads are unaffected by the write limiter.
    const list = await request(app).get('/api/v1/recipes').set('Authorization', auth);
    expect(list.status).toBe(200);
  });
});

describe('E4A.13 strict error envelope', () => {
  it('every error shape is {error:{code,message,details}} with no payload echo', async () => {
    const auth = await makeUser();
    const responses = [
      await request(testApp()).get('/api/v1/recipes'), // 401
      await request(testApp())
        .post('/api/v1/recipes')
        .set('Authorization', auth)
        .send({ bogus: 1 }), // 422
      await request(testApp())
        .get('/api/v1/recipes/507f1f77bcf86cd799439011')
        .set('Authorization', auth), // 404
      await request(testApp()).get('/api/v1/recipes/changes?since=-1').set('Authorization', auth), // 422
      await request(testApp()).get('/api/v1/recipes/not-a-hex-id').set('Authorization', auth), // 404
    ];
    for (const res of responses) {
      expect(res.body).toMatchObject({
        error: { code: expect.any(String), message: expect.any(String) },
      });
      expect(res.body.error.details).toBeDefined();
      expect(JSON.stringify(res.body)).not.toContain('huevos');
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }
  });
});
