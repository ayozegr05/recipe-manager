import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import express, { type RequestHandler } from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { createErrorHandler } from '../src/core/errors';
import { loggerOptions } from '../src/core/logger';
import { createRecipesRouter } from '../src/modules/recipes/recipes.routes';
import { Recipe } from '../src/modules/recipes/recipe.model';
import { RecipeEvent } from '../src/modules/recipes/recipe-event.model';
import { RecipeSeqCounter } from '../src/modules/recipes/counter.model';
import { register } from '../src/modules/auth/auth.service';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 4A — deterministic cursor pagination + sync window expiry.
 * Matrix: E4A.8, E4A.23.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));
const passThrough: RequestHandler = (_req, _res, next) => next();

const testApp = () =>
  express()
    .use(express.json())
    .use('/api/v1/recipes', createRecipesRouter(passThrough))
    .use(createErrorHandler(silentLogger()));

const makeUser = async () => {
  const { user, tokens } = await register({
    email: `u-${randomBytes(6).toString('hex')}@example.com`,
    password: TEST_PASSWORD,
    displayName: 'T',
  });
  return { userId: user.id, auth: `Bearer ${tokens.accessToken}` };
};

const payload = (n: number) => ({
  clientId: `mr-${randomBytes(8).toString('hex')}`,
  contentHash: randomBytes(32).toString('hex'),
  title: `Recipe ${n}`,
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
  await RecipeEvent.createIndexes();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(stopTestDb);

describe('E4A.8 deterministic cursor pagination', () => {
  it('paged walk covers 120 docs exactly once; mid-scroll insert never duplicates a boundary', async () => {
    const { userId, auth } = await makeUser();
    const ownerId = new (await import('mongoose')).Types.ObjectId(userId);
    // Seed 120 docs directly — identical updatedAt exercises the _id tiebreak.
    const docs = Array.from({ length: 120 }, (_, n) => ({
      ownerId,
      clientId: `mr-bulk-${n}`,
      title: `Bulk ${n}`,
      categoryId: 'mains' as const,
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy' as const,
      servings: 1,
      ingredients: [{ id: 'i1', customName: 'sal', quantity: 1, unit: 'pinch' as const }],
      steps: [{ id: 's1', text: 'paso' }],
      contentHash: `h${n}`,
      rev: 1,
    }));
    await Recipe.insertMany(docs);

    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const url = `/api/v1/recipes?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const res = await request(testApp()).get(url).set('Authorization', auth);
      expect(res.status).toBe(200);
      for (const item of res.body.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      // Mid-scroll insert: newest updatedAt → must land ahead of the
      // cursor and never duplicate a boundary item.
      if (pages === 0) {
        await Recipe.create({ ...docs[0]!, clientId: 'mr-midscroll', contentHash: 'h-mid' });
      }
      cursor = res.body.nextCursor;
      pages++;
    } while (cursor);
    expect(seen.size).toBe(120);
    expect(pages).toBe(3);

    // The mid-scroll doc appears on a fresh pull (ahead of everything).
    const fresh = await request(testApp())
      .get('/api/v1/recipes?limit=1')
      .set('Authorization', auth);
    expect(fresh.body.items[0].clientId).toBe('mr-midscroll');
  });
});

describe('E4A.23 SYNC_WINDOW_EXPIRED', () => {
  it('since below retained window → 409; since at head → 200 empty page', async () => {
    const { userId, auth } = await makeUser();
    const res = await request(testApp())
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload(1));
    expect(res.status).toBe(201);
    const id = res.body.recipe.id;
    await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: 1 }); // 409 on active — but burns nothing
    const { clientId: _c, contentHash: _h, ...patchable } = payload(2);
    await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchable, baseRev: 1 }); // seq 2 committed

    const head = (await RecipeSeqCounter.findById(userId))!.seq;
    expect(head).toBe(2);

    // Expire the retained window: drop the oldest event (seq 1) — a
    // client at since=0 can no longer reconstruct faithfully.
    await RecipeEvent.deleteOne({ ownerId: userId, seq: 1 });
    const expired = await request(testApp())
      .get('/api/v1/recipes/changes?since=0')
      .set('Authorization', auth);
    expect(expired.status).toBe(409);
    expect(expired.body.error.code).toBe('SYNC_WINDOW_EXPIRED');

    // A client at the retained boundary or at head still works.
    const atBoundary = await request(testApp())
      .get('/api/v1/recipes/changes?since=1')
      .set('Authorization', auth);
    expect(atBoundary.status).toBe(200);
    expect(atBoundary.body.nextSince).toBe(head);
    const atHead = await request(testApp())
      .get(`/api/v1/recipes/changes?since=${head}`)
      .set('Authorization', auth);
    expect(atHead.body).toEqual({ items: [], deleted: [], nextSince: head });
  });
});
