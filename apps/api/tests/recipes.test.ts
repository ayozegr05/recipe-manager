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
import { register } from '../src/modules/auth/auth.service';
import { User } from '../src/modules/users/user.model';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 4A — /api/v1/recipes core: ownership, validation, clientId
 * idempotency (non-resurrecting), rev fencing, restore, liveness.
 * Matrix: E4A.1–E4A.7, E4A.9–E4A.11, E4A.14–E4A.15, E4A.21–E4A.22.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;

const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));
const passThrough: RequestHandler = (_req, _res, next) => next();

const testApp = (writeLimiter: RequestHandler = passThrough) =>
  express()
    .use(express.json())
    .use('/api/v1/recipes', createRecipesRouter(writeLimiter))
    .use(createErrorHandler(silentLogger()));

const expiredApp = () =>
  express()
    .use((_req, res, next) => {
      res.locals.responseTimedOut = true;
      next();
    })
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

const payload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  clientId: `mr-${randomBytes(8).toString('hex')}`,
  contentHash: randomBytes(32).toString('hex'),
  title: 'Tortilla de patatas',
  categoryId: 'mains',
  prepMinutes: 10,
  cookMinutes: 20,
  minutes: 30,
  difficulty: 'easy',
  servings: 4,
  ingredients: [{ id: 'i1', customName: 'huevos', quantity: 6, unit: 'unit' }],
  steps: [{ id: 's1', text: 'Batir los huevos y freír' }],
  ...overrides,
});

/** PATCH body — clientId/contentHash are create-only (immutable). */
const patchBody = (extra: Record<string, unknown> = {}) => {
  const { clientId: _c, contentHash: _h, ...rest } = payload();
  return { ...rest, ...extra };
};

const createAs = async (auth: string, body = payload()) =>
  request(testApp()).post('/api/v1/recipes').set('Authorization', auth).send(body);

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

describe('E4A.1 auth gate', () => {
  it('missing/invalid bearer → 401 on all routes', async () => {
    for (const res of [
      await request(testApp()).get('/api/v1/recipes'),
      await request(testApp()).post('/api/v1/recipes').send(payload()),
      await request(testApp()).get('/api/v1/recipes/sync-head'),
      await request(testApp()).get('/api/v1/recipes/changes?since=0'),
      await request(testApp()).get('/api/v1/recipes').set('Authorization', 'Bearer garbage'),
    ]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    }
  });
});

describe('E4A.2 owner isolation', () => {
  it('foreign-owner GET/PATCH/DELETE → 404 (no existence leak)', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const created = await createAs(a.auth);
    expect(created.status).toBe(201);
    const id = created.body.recipe.id;

    for (const res of [
      await request(testApp()).get(`/api/v1/recipes/${id}`).set('Authorization', b.auth),
      await request(testApp())
        .patch(`/api/v1/recipes/${id}`)
        .set('Authorization', b.auth)
        .send({ ...patchBody(), baseRev: 1 }),
      await request(testApp())
        .delete(`/api/v1/recipes/${id}`)
        .set('Authorization', b.auth)
        .send({ baseRev: 1 }),
      await request(testApp())
        .post(`/api/v1/recipes/${id}/restore`)
        .set('Authorization', b.auth)
        .send({ baseRev: 1 }),
    ]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RECIPE_NOT_FOUND');
    }
    // B's listings never surface A's doc or feed.
    const list = await request(testApp()).get('/api/v1/recipes').set('Authorization', b.auth);
    expect(list.body.items).toEqual([]);
    const changes = await request(testApp())
      .get('/api/v1/recipes/changes?since=0')
      .set('Authorization', b.auth);
    expect(changes.body).toEqual({ items: [], deleted: [], nextSince: 0 });
  });
});

describe('E4A.3 request validation → 422', () => {
  it.each([
    ['bad clientId', { clientId: 'no-prefix' }],
    ['minutes mismatch', { minutes: 31 }],
    [
      'ingredient: ref+name',
      {
        ingredients: [
          { id: 'i1', ingredientId: 'tomato', customName: 'x', quantity: 1, unit: 'unit' },
        ],
      },
    ],
    ['ingredient: neither', { ingredients: [{ id: 'i1', quantity: 1, unit: 'unit' }] }],
    [
      'ingredient: toTaste+quantity',
      { ingredients: [{ id: 'i1', customName: 'sal', toTaste: true, quantity: 1 }] },
    ],
    ['ingredient: qty no unit', { ingredients: [{ id: 'i1', customName: 'sal', quantity: 1 }] }],
    ['empty title', { title: '  ' }],
    ['servings 13', { servings: 13 }],
    [
      'dup ingredient ids',
      {
        ingredients: [
          { id: 'i1', customName: 'a', quantity: 1, unit: 'unit' },
          { id: 'i1', customName: 'b', quantity: 2, unit: 'unit' },
        ],
      },
    ],
    ['empty steps', { steps: [] }],
  ])('%s → 422 RECIPE_VALIDATION_FAILED', async (_label, overrides) => {
    const { auth } = await makeUser();
    const res = await request(testApp())
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload(overrides));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RECIPE_VALIDATION_FAILED');
    expect(await Recipe.countDocuments()).toBe(0);
  });

  // Phase 5.1a — a non-seed categoryId is a valid-FORMAT custom
  // reference; the client-version gate fires first without the header,
  // reference validation second with it (design §3.3a/§3.1).
  it('non-seed category without client-version header → 422 UPGRADE_REQUIRED', async () => {
    const { auth } = await makeUser();
    const res = await request(testApp())
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload({ categoryId: 'drinks' }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UPGRADE_REQUIRED');
    expect(await Recipe.countDocuments()).toBe(0);
  });

  it('nonexistent custom category with version header → 422 RECIPE_CATEGORY_UNKNOWN', async () => {
    const { auth } = await makeUser();
    const res = await request(testApp())
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .set('X-RecipMe-Client', 'recipme/5.1.0')
      .send(payload({ categoryId: 'drinks' }));
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RECIPE_CATEGORY_UNKNOWN');
    expect(await Recipe.countDocuments()).toBe(0);
  });
});

describe('E4A.4 clientId idempotency', () => {
  it('identical replay → 200 {replayed}, same id, count=1; different payload → 409', async () => {
    const { auth } = await makeUser();
    const body = payload({ clientId: `mr-${randomBytes(8).toString('hex')}` });
    const first = await createAs(auth, body);
    expect(first.status).toBe(201);
    expect(first.body.recipe.rev).toBe(1);
    expect(first.body.meta).toBeUndefined();

    const replay = await createAs(auth, body);
    expect(replay.status).toBe(200);
    expect(replay.body.meta).toEqual({ replayed: true });
    expect(replay.body.recipe.id).toBe(first.body.recipe.id);
    expect(await Recipe.countDocuments()).toBe(1);

    const other = await createAs(auth, {
      ...body,
      title: 'Different',
      contentHash: randomBytes(32).toString('hex'),
    });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('RECIPE_CLIENTID_CONFLICT');
    expect(await Recipe.countDocuments()).toBe(1);
  });
});

describe('E4A.5 rev fencing', () => {
  it('stale baseRev → 409 carrying the current record; missing → 422', async () => {
    const { auth } = await makeUser();
    const { body } = await createAs(auth);
    const id = body.recipe.id;

    const ok = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchBody(), baseRev: 1, title: 'V2' });
    expect(ok.status).toBe(200);
    expect(ok.body.recipe.rev).toBe(2);
    expect(ok.body.recipe.title).toBe('V2');

    const stale = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchBody(), baseRev: 1, title: 'LOSER' });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('RECIPE_VERSION_CONFLICT');
    expect(stale.body.error.details.recipe.rev).toBe(2);
    expect(stale.body.error.details.recipe.title).toBe('V2');

    const missing = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send(payload());
    expect(missing.status).toBe(422);
  });
});

describe('E4A.6 / E4A.14 server-managed fields + rev discipline', () => {
  it.each([
    ['rev', { rev: 99 }],
    ['updatedAt', { updatedAt: '2020-01-01T00:00:00.000Z' }],
    ['createdAt', { createdAt: '2020-01-01T00:00:00.000Z' }],
    ['ownerId', { ownerId: '507f1f77bcf86cd799439011' }],
    ['_id', { _id: '507f1f77bcf86cd799439011' }],
    ['deletedAt', { deletedAt: null }],
    ['changeSeq', { changeSeq: 7 }],
    ['photos', { photos: [] }],
    ['coverPhotoId', { coverPhotoId: 'x' }],
  ])('injected %s → rejected, never stored', async (_f, override) => {
    const { auth } = await makeUser();
    const res = await createAs(auth, payload(override));
    expect(res.status).toBe(422);
    expect(await Recipe.countDocuments()).toBe(0);
  });

  it('rev increments exactly once per committed write', async () => {
    const { auth } = await makeUser();
    const created = await createAs(auth);
    const id = created.body.recipe.id;
    for (let rev = 1; rev <= 3; rev++) {
      const res = await request(testApp())
        .patch(`/api/v1/recipes/${id}`)
        .set('Authorization', auth)
        .send({ ...patchBody(), baseRev: rev, title: `v${rev + 1}` });
      expect(res.status).toBe(200);
      expect(res.body.recipe.rev).toBe(rev + 1);
    }
    const doc = await Recipe.findById(id);
    expect(doc!.rev).toBe(4);
  });
});

describe('E4A.7 tombstone', () => {
  it('DELETE{baseRev} → 204; GET → 410; PATCH → 410; DELETE again → 410', async () => {
    const { auth } = await makeUser();
    const created = await createAs(auth);
    const id = created.body.recipe.id;

    const del = await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: 1 });
    expect(del.status).toBe(204);

    const get = await request(testApp()).get(`/api/v1/recipes/${id}`).set('Authorization', auth);
    expect(get.status).toBe(410);
    const patch = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchBody(), baseRev: 2 });
    expect(patch.status).toBe(410);
    const del2 = await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: 2 });
    expect(del2.status).toBe(410);
  });
});

describe('E4A.r1 optional-field removal on PATCH (audit P2)', () => {
  it('omitted optionals are REMOVED — description/cookMinutes unset, source resets to manual', async () => {
    const { auth } = await makeUser();
    const created = await createAs(
      auth,
      payload({
        description: 'La de la abuela',
        cookMinutes: 20,
        minutes: 30,
        source: { type: 'instagram', url: 'https://instagram.com/p/abc' },
      }),
    );
    expect(created.status).toBe(201);
    const id = created.body.recipe.id;
    expect(created.body.recipe.cookMinutes).toBe(20);
    expect(created.body.recipe.source.url).toBeDefined();

    // Full-update WITHOUT the optionals — they must not linger.
    const { cookMinutes: _ck, description: _d, ...rest } = patchBody();
    const patched = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...rest, minutes: 10, baseRev: 1 }); // minutes = prep only
    expect(patched.status).toBe(200);
    expect(patched.body.recipe.description).toBeUndefined();
    expect(patched.body.recipe.cookMinutes).toBeUndefined();
    expect(patched.body.recipe.minutes).toBe(10);
    expect(patched.body.recipe.source).toEqual({ type: 'manual' });

    const doc = await Recipe.findById(id);
    expect(doc!.description).toBeUndefined();
    expect(doc!.cookMinutes).toBeUndefined();
    expect(doc!.source.type).toBe('manual');
  });
});

describe('E4A.r2 create replay after edits (audit P2)', () => {
  it('replay of the ORIGINAL create after a PATCH → 200 replayed, current record, edits preserved', async () => {
    const { auth } = await makeUser();
    const original = payload({ clientId: `mr-${randomBytes(8).toString('hex')}` });
    const created = await createAs(auth, original);
    const id = created.body.recipe.id;

    const edited = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchBody(), baseRev: 1, title: 'Edited after create' });
    expect(edited.status).toBe(200);
    expect(edited.body.recipe.rev).toBe(2);

    // Replay the ORIGINAL dispatched create — same clientId + original
    // content. It must recognize the same operation (not 409) and
    // return the CURRENT record without overwriting the edit.
    const replay = await createAs(auth, original);
    expect(replay.status).toBe(200);
    expect(replay.body.meta).toEqual({ replayed: true });
    expect(replay.body.recipe.id).toBe(id);
    expect(replay.body.recipe.title).toBe('Edited after create');
    expect(replay.body.recipe.rev).toBe(2);
    expect(await Recipe.countDocuments()).toBe(1);

    // A DIFFERENT original intent with the same clientId still conflicts.
    const other = await createAs(auth, {
      ...original,
      title: 'A different original intent',
      contentHash: randomBytes(32).toString('hex'),
    });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('RECIPE_CLIENTID_CONFLICT');
  });

  it('create → delete → replay original → still 410 (tombstone never resurrected)', async () => {
    const { auth } = await makeUser();
    const original = payload({ clientId: `mr-${randomBytes(8).toString('hex')}` });
    const created = await createAs(auth, original);
    await request(testApp())
      .delete(`/api/v1/recipes/${created.body.recipe.id}`)
      .set('Authorization', auth)
      .send({ baseRev: 1 });
    const replay = await createAs(auth, original);
    expect(replay.status).toBe(410);
  });
});

describe('E4A.r4 canonical empty description (audit P2)', () => {
  it('"" and whitespace-only normalize to ABSENT — hashing, persistence, serialization agree', async () => {
    const { auth } = await makeUser();
    for (const desc of ['', '   ']) {
      const res = await createAs(auth, payload({ description: desc }));
      expect(res.status).toBe(201);
      expect(res.body.recipe.description).toBeUndefined();
      const doc = await Recipe.findById(res.body.recipe.id);
      expect(doc!.description).toBeUndefined();
    }
  });

  it('create omitted, replay with "" → SAME canonical intent → replayed, not 409', async () => {
    const { auth } = await makeUser();
    const clientId = `mr-${randomBytes(8).toString('hex')}`;
    const created = await createAs(auth, payload({ clientId }));
    expect(created.status).toBe(201);

    // Same clientId; "" canonicalizes to absent → identical create
    // intent → the server-recomputed hashes match → replayed.
    const replay = await createAs(auth, payload({ clientId, description: '' }));
    expect(replay.status).toBe(200);
    expect(replay.body.meta).toEqual({ replayed: true });
    expect(replay.body.recipe.id).toBe(created.body.recipe.id);
    expect(await Recipe.countDocuments()).toBe(1);
  });

  it('PATCH with description:"" removes a stored description (canonical removal)', async () => {
    const { auth } = await makeUser();
    const created = await createAs(auth, payload({ description: 'present' }));
    const id = created.body.recipe.id;
    expect(created.body.recipe.description).toBe('present');

    const patched = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchBody({ description: '' }), baseRev: 1 });
    expect(patched.status).toBe(200);
    expect(patched.body.recipe.description).toBeUndefined();
    expect((await Recipe.findById(id))!.description).toBeUndefined();
  });
});

describe('E4A.9 filters', () => {
  it('?favorite= ?category= ?q= are owner-scoped', async () => {
    const { auth } = await makeUser();
    await createAs(
      auth,
      payload({ title: 'Paella valenciana', categoryId: 'mains', favorite: true }),
    );
    await createAs(auth, payload({ title: 'Gazpacho', categoryId: 'soups-salads' }));
    await createAs(auth, payload({ title: 'Flan', categoryId: 'desserts' }));

    const fav = await request(testApp())
      .get('/api/v1/recipes?favorite=true')
      .set('Authorization', auth);
    expect(fav.body.items).toHaveLength(1);
    expect(fav.body.items[0].title).toBe('Paella valenciana');

    const cat = await request(testApp())
      .get('/api/v1/recipes?category=soups-salads')
      .set('Authorization', auth);
    expect(cat.body.items).toHaveLength(1);
    expect(cat.body.items[0].title).toBe('Gazpacho');

    const q = await request(testApp()).get('/api/v1/recipes?q=flan').set('Authorization', auth);
    expect(q.body.items).toHaveLength(1);
    expect(q.body.items[0].title).toBe('Flan');
  });
});

describe('E4A.10 liveness gate', () => {
  it('dead request → REQUEST_EXPIRED; mutation skipped entirely', async () => {
    const { auth } = await makeUser();
    const res = await request(expiredApp())
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_EXPIRED');
    expect(await Recipe.countDocuments()).toBe(0);
    expect(await RecipeEvent.countDocuments()).toBe(0);

    const list = await request(expiredApp()).get('/api/v1/recipes').set('Authorization', auth);
    expect(list.status).toBe(503);
  });
});

describe('E4A.11 soft-deleted user', () => {
  it('deleted user → 401 on recipe routes', async () => {
    const { userId, auth } = await makeUser();
    await User.findByIdAndUpdate(userId, { deletedAt: new Date() });
    const res = await request(testApp()).get('/api/v1/recipes').set('Authorization', auth);
    expect(res.status).toBe(401);
  });
});

describe('E4A.15 concurrent conditional writes', () => {
  it('two PATCHes with the same baseRev → exactly one 2xx + one 409; loser never lands', async () => {
    const { auth } = await makeUser();
    const created = await createAs(auth);
    const id = created.body.recipe.id;

    const [r1, r2] = await Promise.all([
      request(testApp())
        .patch(`/api/v1/recipes/${id}`)
        .set('Authorization', auth)
        .send({ ...patchBody(), baseRev: 1, title: 'A-WINS' }),
      request(testApp())
        .patch(`/api/v1/recipes/${id}`)
        .set('Authorization', auth)
        .send({ ...patchBody(), baseRev: 1, title: 'B-LOSES' }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const doc = await Recipe.findById(id);
    expect(doc!.rev).toBe(2);
    expect(['A-WINS', 'B-LOSES']).toContain(doc!.title);
    expect(doc!.title).not.toBe('Tortilla de patatas');
  });
});

describe('E4A.21 create replay never resurrects', () => {
  it('create → delete → replay same clientId → 410, doc stays tombstoned', async () => {
    const { auth } = await makeUser();
    const body = payload({ clientId: `mr-${randomBytes(8).toString('hex')}` });
    const created = await createAs(auth, body);
    const id = created.body.recipe.id;

    await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: 1 });

    const replay = await createAs(auth, body);
    expect(replay.status).toBe(410);
    expect(replay.body.error.code).toBe('RECIPE_GONE');
    const doc = await Recipe.findById(id);
    expect(doc!.deletedAt).not.toBeNull();
    expect(await Recipe.countDocuments()).toBe(1);
  });
});

describe('E4A.22 explicit fenced restore', () => {
  it('restore on tombstone → revived + restored event + rev+1; wrong baseRev → 409; active doc → 409', async () => {
    const { auth } = await makeUser();
    const created = await createAs(auth);
    const id = created.body.recipe.id;

    // Restore on ACTIVE doc → 409.
    const onActive = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: 1 });
    expect(onActive.status).toBe(409);

    await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: 1 });

    // Wrong baseRev on tombstone → 409 (not 410).
    const wrongRev = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: 99 });
    expect(wrongRev.status).toBe(409);

    const ok = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: 2 });
    expect(ok.status).toBe(200);
    expect(ok.body.recipe.rev).toBe(3);
    expect(ok.body.recipe.id).toBe(id);

    const event = await RecipeEvent.findOne({ recipeId: id, kind: 'restored' });
    expect(event).not.toBeNull();

    const get = await request(testApp()).get(`/api/v1/recipes/${id}`).set('Authorization', auth);
    expect(get.status).toBe(200);
  });
});
