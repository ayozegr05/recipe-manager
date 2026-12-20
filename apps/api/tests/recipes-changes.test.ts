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
import { createRecipe, updateRecipe } from '../src/modules/recipes/recipes.service';
import type { CreateRecipeRequest } from '@recipe-manager/shared';
import { register } from '../src/modules/auth/auth.service';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 4A — the commit-ordered change feed. Commit ORDER is
 * controlled by the tests (deferred counter allocation / direct
 * service calls), never by timing luck.
 * Matrix: ★E4A.16–E4A.20, E4A.24 + sync-head watermark.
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

const payload = (overrides: Record<string, unknown> = {}) =>
  ({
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
    ...overrides,
  }) as CreateRecipeRequest;

/** PATCH body — clientId/contentHash are create-only (immutable). */
const patchBody = (extra: Record<string, unknown> = {}) => {
  const { clientId: _c, contentHash: _h, ...rest } = payload();
  return { ...rest, ...extra };
};

const pull = (auth: string, since: number, limit = 500) =>
  request(testApp())
    .get(`/api/v1/recipes/changes?since=${since}&limit=${limit}`)
    .set('Authorization', auth);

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

describe('E4A.16 feed completeness', () => {
  it('N commits → all N events, strictly monotone seq per owner', async () => {
    const { auth } = await makeUser();
    for (let n = 0; n < 5; n++) {
      const res = await request(testApp())
        .post('/api/v1/recipes')
        .set('Authorization', auth)
        .send(payload());
      expect(res.status).toBe(201);
    }
    const res = await pull(auth, 0);
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(5);
    const events = await RecipeEvent.find().sort({ seq: 1 }).lean();
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(events.every((e) => e.kind === 'created')).toBe(true);
    expect(res.body.nextSince).toBe(5);
  });
});

describe('E4A.17 late commit is never skipped', () => {
  it('a commit held at seq allocation lands above the already-issued cursor', async () => {
    const { userId, auth } = await makeUser();
    await createRecipe(userId, payload()); // seq 1

    const first = await pull(auth, 0);
    expect(first.body.nextSince).toBe(1);

    // Hold the NEXT counter allocation — the commit cannot complete,
    // so no event exists for it yet.
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realFindOneAndUpdate = RecipeSeqCounter.findOneAndUpdate.bind(RecipeSeqCounter);
    jest.spyOn(RecipeSeqCounter, 'findOneAndUpdate').mockImplementationOnce(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ((...args: any[]) => gate.then(() => realFindOneAndUpdate(...(args as [any])))) as never,
    );

    const pending = createRecipe(userId, payload());
    const midPull = await pull(auth, 1);
    expect(midPull.body).toEqual({ items: [], deleted: [], nextSince: 1 });

    release();
    const created = await pending;
    expect(created.recipe.rev).toBe(1);

    const after = await pull(auth, 1);
    expect(after.body.items).toHaveLength(1);
    expect(after.body.items[0].clientId).toBe(created.recipe.clientId);
    const ev = await RecipeEvent.findOne({ seq: 2 });
    expect(ev).not.toBeNull();
    expect(after.body.nextSince).toBe(2);
  });
});

describe('E4A.18 equal timestamps are irrelevant', () => {
  it('two commits with identical updatedAt get distinct increasing seqs', async () => {
    const { userId, auth } = await makeUser();
    const a = await createRecipe(userId, payload());
    const b = await createRecipe(userId, payload());

    // Force identical updatedAt — the feed must not depend on it.
    const same = new Date('2026-01-01T00:00:00.000Z');
    await Recipe.updateMany(
      { _id: { $in: [a.recipe._id, b.recipe._id] } },
      { $set: { updatedAt: same } },
      { timestamps: false },
    );

    const res = await pull(auth, 0);
    const ids = res.body.items.map((i: { id: string }) => i.id);
    expect(ids).toContain(a.recipe._id.toString());
    expect(ids).toContain(b.recipe._id.toString());
    const seqs = (await RecipeEvent.find().sort({ seq: 1 }).lean()).map((e) => e.seq);
    expect(seqs).toEqual([1, 2]);
  });
});

describe('E4A.19 feed pagination', () => {
  it('M=250 events walked in pages of 100 → each exactly once, nextSince monotone', async () => {
    const { userId, auth } = await makeUser();
    for (let n = 0; n < 250; n++) await createRecipe(userId, payload());

    const seen = new Set<string>();
    let since = 0;
    const seqs: number[] = [];
    for (let page = 0; page < 3; page++) {
      const res = await pull(auth, since, 100);
      expect(res.status).toBe(200);
      for (const item of res.body.items) {
        expect(seen.has(item.id)).toBe(false);
        seen.add(item.id);
      }
      seqs.push(res.body.nextSince);
      since = res.body.nextSince;
    }
    expect(seen.size).toBe(250);
    expect(seqs).toEqual([100, 200, 250]);
  });
});

describe('E4A.20 tombstones are first-class feed entries', () => {
  it("delete emits kind:'deleted' + id in deleted[]; post-delete GET → 410", async () => {
    const { auth } = await makeUser();
    const created = await request(testApp())
      .post('/api/v1/recipes')
      .set('Authorization', auth)
      .send(payload());
    const id = created.body.recipe.id;

    await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: 1 });

    const res = await pull(auth, 0);
    expect(res.body.deleted).toEqual([id]);
    expect(res.body.items).toEqual([]);
    const ev = await RecipeEvent.findOne({ recipeId: id, kind: 'deleted' });
    expect(ev).not.toBeNull();
    expect(ev!.rev).toBe(2);

    const get = await request(testApp()).get(`/api/v1/recipes/${id}`).set('Authorization', auth);
    expect(get.status).toBe(410);
  });
});

describe('E4A.24 failed write aborts the tx cleanly', () => {
  it('a missed conditional write burns no seq and emits no event; next commit is consecutive', async () => {
    const { userId, auth } = await makeUser();
    const created = await createRecipe(userId, payload()); // seq 1

    // Failing conditional write (stale baseRev) → 409, nothing committed.
    const res = await request(testApp())
      .patch(`/api/v1/recipes/${created.recipe._id}`)
      .set('Authorization', auth)
      .send({ ...patchBody(), baseRev: 99 });
    expect(res.status).toBe(409);

    expect((await RecipeSeqCounter.findById(userId))!.seq).toBe(1);
    expect(await RecipeEvent.countDocuments()).toBe(1);

    // The next successful write gets the consecutive seq — no gap.
    await updateRecipe(userId, created.recipe._id.toString(), { ...patchBody(), baseRev: 1 });
    const seqs = (await RecipeEvent.find().sort({ seq: 1 }).lean()).map((e) => e.seq);
    expect(seqs).toEqual([1, 2]);
  });
});

describe('E4A.r3 retention-race continuity (audit P1)', () => {
  it('a mid-window hole → SYNC_WINDOW_EXPIRED, never a silently skipped page', async () => {
    const { userId, auth } = await makeUser();
    for (let n = 0; n < 3; n++) await createRecipe(userId, payload()); // seqs 1,2,3

    // Retention removes an event in the middle of the retained window
    // (models the TTL firing between two independent reads).
    await RecipeEvent.deleteOne({ ownerId: userId, seq: 2 });

    // Pull spanning the hole: the page must NOT silently deliver [1,3].
    const res = await pull(auth, 0);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SYNC_WINDOW_EXPIRED');

    // Pull anchored inside the hole is also caught.
    const inside = await pull(auth, 1);
    expect(inside.status).toBe(409);

    // Pull anchored AFTER the hole still works — contiguous from there.
    const after = await pull(auth, 2);
    expect(after.status).toBe(200);
    expect(after.body.items).toHaveLength(1);
    expect(after.body.nextSince).toBe(3);
  });

  it('fully-expired window with a live counter → SYNC_WINDOW_EXPIRED', async () => {
    const { userId, auth } = await makeUser();
    await createRecipe(userId, payload());
    await RecipeEvent.deleteMany({ ownerId: userId });
    const res = await pull(auth, 0);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('SYNC_WINDOW_EXPIRED');
  });
});

describe('sync-head watermark', () => {
  it('captures the committed seq before a scan; uncommitted work never inflates it', async () => {
    const { userId, auth } = await makeUser();
    const empty = await request(testApp())
      .get('/api/v1/recipes/sync-head')
      .set('Authorization', auth);
    expect(empty.body).toEqual({ seq: 0 });

    await createRecipe(userId, payload());
    await createRecipe(userId, payload());
    const head = await request(testApp())
      .get('/api/v1/recipes/sync-head')
      .set('Authorization', auth);
    expect(head.body).toEqual({ seq: 2 });
  });
});
