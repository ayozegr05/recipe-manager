import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import express, { type RequestHandler } from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { createErrorHandler } from '../src/core/errors';
import { loggerOptions } from '../src/core/logger';
import { createCategoriesRouter } from '../src/modules/categories/categories.routes';
import { Category } from '../src/modules/categories/category.model';
import { normalizeCategoryName } from '../src/modules/categories/seed';
import { createRecipesRouter } from '../src/modules/recipes/recipes.routes';
import { Recipe } from '../src/modules/recipes/recipe.model';
import { RecipeEvent } from '../src/modules/recipes/recipe-event.model';
import { RecipeSeqCounter } from '../src/modules/recipes/counter.model';
import { register } from '../src/modules/auth/auth.service';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 5.1a — /api/v1/categories + recipe reference validation.
 * Matrix: E5A.1–E5A.11, E5A.13–E5A.17b, E5A.21–E5A.24 (non-concurrent
 * halves), plus the §3.3a client-version gate rows.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;

const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));
const passThrough: RequestHandler = (_req, _res, next) => next();

const testApp = () =>
  express()
    .use(express.json())
    .use('/api/v1/categories', createCategoriesRouter(passThrough))
    .use('/api/v1/recipes', createRecipesRouter(passThrough))
    .use(createErrorHandler(silentLogger()));

const CLIENT = 'recipme/1.1.0';

const makeUser = async () => {
  const { user, tokens } = await register({
    email: `u-${randomBytes(6).toString('hex')}@example.com`,
    password: TEST_PASSWORD,
    displayName: 'T',
  });
  return { userId: user.id, auth: `Bearer ${tokens.accessToken}` };
};

const createCategoryAs = async (
  auth: string,
  name: string,
  headers: Record<string, string> = { 'X-RecipMe-Client': CLIENT },
) => {
  let req = request(testApp()).post('/api/v1/categories').set('Authorization', auth);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req.send({ name });
};

const recipePayload = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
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
  steps: [{ id: 's1', text: 'Batir y freír' }],
  ...overrides,
});

/** PATCH body — clientId/contentHash are create-only (immutable). */
const patchPayload = (extra: Record<string, unknown> = {}): Record<string, unknown> => {
  const { clientId: _c, contentHash: _h, ...rest } = recipePayload(extra);
  return rest;
};

const createRecipeAs = async (
  auth: string,
  body = recipePayload(),
  headers: Record<string, string> = { 'X-RecipMe-Client': CLIENT },
) => {
  let req = request(testApp()).post('/api/v1/recipes').set('Authorization', auth);
  for (const [k, v] of Object.entries(headers)) req = req.set(k, v);
  return req.send(body);
};

beforeAll(async () => {
  await startTestDb();
  await Category.createIndexes();
  await Recipe.createIndexes();
  await RecipeEvent.createIndexes();
});
afterEach(async () => {
  await clearTestDb();
});
afterAll(async () => {
  await stopTestDb();
});

// ─── E5A.1/2 — seeds + CRUD shape ───────────────────────────────────

describe('E5A.1/2 — seeds exist and CRUD shapes are correct', () => {
  it('the four seeds exist globally with their legacy stableIds', async () => {
    const seeds = await Category.find({ ownerId: null }).lean();
    expect(seeds.map((s) => s.stableId).sort()).toEqual([
      'desserts',
      'mains',
      'soups-salads',
      'tapas',
    ]);
    expect(seeds.every((s) => s.writeEpoch === 0 && s.deletedAt == null)).toBe(true);
  });

  it('GET /categories lists seeds + own customs only', async () => {
    const a = await makeUser();
    const b = await makeUser();
    await createCategoryAs(a.auth, 'Cena rápida');
    await createCategoryAs(b.auth, 'Batch cooking');
    const res = await request(testApp()).get('/api/v1/categories').set('Authorization', a.auth);
    expect(res.status).toBe(200);
    const names = res.body.items.map((c: { name: string }) => c.name);
    expect(names).toContain('Cena rápida');
    expect(names).not.toContain('Batch cooking');
    expect(names).toContain('Mains');
    expect(res.body.items).toHaveLength(5);
    // Public shape — no writeEpoch/nameNormalized leak.
    const custom = res.body.items.find((c: { name: string }) => c.name === 'Cena rápida');
    expect(Object.keys(custom).sort()).toEqual([
      'createdAt',
      'name',
      'ownerId',
      'stableId',
      'updatedAt',
    ]);
  });

  it('POST /categories → 201 with stableId and owner scoping', async () => {
    const { auth, userId } = await makeUser();
    const res = await createCategoryAs(auth, 'Picoteo');
    expect(res.status).toBe(201);
    expect(res.body.category.name).toBe('Picoteo');
    expect(res.body.category.ownerId).toBe(userId);
    expect(typeof res.body.category.stableId).toBe('string');
  });
});

// ─── E5A.3 — normalization ──────────────────────────────────────────

describe('E5A.3 — normalized-name uniqueness (design §3.1)', () => {
  it('normalization strips diacritics, collapses whitespace, lowercases', () => {
    expect(normalizeCategoryName('  Café  con  Té  ')).toEqual({
      name: 'Café con Té',
      nameNormalized: 'cafe con te',
    });
  });

  it.each([
    ['exact dupe', 'Picoteo', 'Picoteo'],
    ['case dupe', 'Picoteo', 'picoteo'],
    ['diacritic dupe', 'Café con Té', 'cafe con te'],
    ['whitespace dupe', 'Cena  rápida', 'cena rápida'],
  ])('%s → 409 CATEGORY_NAME_DUPLICATE', async (_l, first, second) => {
    const { auth } = await makeUser();
    expect((await createCategoryAs(auth, first)).status).toBe(201);
    const res = await createCategoryAs(auth, second);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CATEGORY_NAME_DUPLICATE');
  });

  it.each([
    ['seed english', 'Mains'],
    ['seed english case-insensitive', 'mains'],
    ['seed spanish', 'Principales'],
    ['seed spanish diacritic-free', 'postres'],
    ['seed ampersand locale variant', 'Tapas y dips'],
  ])('custom duplicating seed name (%s) → 409', async (_l, name) => {
    const { auth } = await makeUser();
    const res = await createCategoryAs(auth, name);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CATEGORY_NAME_DUPLICATE');
  });

  it('same name in DIFFERENT owners does not collide', async () => {
    const a = await makeUser();
    const b = await makeUser();
    expect((await createCategoryAs(a.auth, 'Picoteo')).status).toBe(201);
    expect((await createCategoryAs(b.auth, 'Picoteo')).status).toBe(201);
  });
});

// ─── E5A.4/5 — rename ───────────────────────────────────────────────

describe('E5A.4/5 — rename', () => {
  it('rename updates the label, stableId immutable, recipes unaffected', async () => {
    const { auth } = await makeUser();
    const created = await createCategoryAs(auth, 'Old name');
    const stableId = created.body.category.stableId;
    const res = await request(testApp())
      .patch(`/api/v1/categories/${stableId}`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT)
      .send({ name: 'New name' });
    expect(res.status).toBe(200);
    expect(res.body.category.name).toBe('New name');
    expect(res.body.category.stableId).toBe(stableId);
  });

  it('rename to a duplicate → 409', async () => {
    const { auth } = await makeUser();
    await createCategoryAs(auth, 'Taken');
    const other = await createCategoryAs(auth, 'Free');
    const res = await request(testApp())
      .patch(`/api/v1/categories/${other.body.category.stableId}`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT)
      .send({ name: 'taken' });
    expect(res.status).toBe(409);
  });

  it('rename of a foreign or seed category → 404 (no existence leak)', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const foreign = await createCategoryAs(b.auth, 'Foreign');
    for (const stableId of [foreign.body.category.stableId, 'mains']) {
      const res = await request(testApp())
        .patch(`/api/v1/categories/${stableId}`)
        .set('Authorization', a.auth)
        .set('X-RecipMe-Client', CLIENT)
        .send({ name: 'X' });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('CATEGORY_NOT_FOUND');
    }
  });
});

// ─── E5A.6 — the 24-limit with transactional counter ───────────────

describe('E5A.6 — custom category limit of 24', () => {
  it('24 customs succeed, the 25th → 403 CATEGORY_LIMIT, counter rolls back', async () => {
    const { auth, userId } = await makeUser();
    for (let i = 1; i <= 24; i += 1) {
      expect((await createCategoryAs(auth, `Cat ${i}`)).status).toBe(201);
    }
    const res = await createCategoryAs(auth, 'Cat 25');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('CATEGORY_LIMIT');
    // The rejected increment rolled back — deleting one frees exactly one slot.
    expect(await Category.countDocuments({ ownerId: userId })).toBe(24);
  });

  it('deleting a custom frees its slot (counter decrements in the same tx)', async () => {
    const { auth } = await makeUser();
    for (let i = 1; i <= 24; i += 1) {
      await createCategoryAs(auth, `Cat ${i}`);
    }
    const victim = (await createCategoryAs(await makeUser().then((u) => u.auth), 'other')).body;
    void victim;
    const list = await request(testApp()).get('/api/v1/categories').set('Authorization', auth);
    const custom = list.body.items.find((c: { ownerId: string | null }) => c.ownerId != null);
    const del = await request(testApp())
      .delete(`/api/v1/categories/${custom.stableId}?reassignTo=mains`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);
    expect(del.status).toBe(200);
    expect((await createCategoryAs(auth, 'Replacement')).status).toBe(201);
  });
});

// ─── E5A.7–11 — delete validation ──────────────────────────────────

describe('E5A.7–11 — delete validation', () => {
  it('delete without reassignTo → 400 CATEGORY_REASSIGN_INVALID', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'V');
    const res = await request(testApp())
      .delete(`/api/v1/categories/${c.body.category.stableId}`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('CATEGORY_REASSIGN_INVALID');
  });

  it('reassignTo === victim → 400', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'V');
    const res = await request(testApp())
      .delete(
        `/api/v1/categories/${c.body.category.stableId}?reassignTo=${c.body.category.stableId}`,
      )
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);
    expect(res.status).toBe(400);
  });

  it('nonexistent destination → 409 CATEGORY_REASSIGN_TARGET_GONE', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'V');
    const res = await request(testApp())
      .delete(`/api/v1/categories/${c.body.category.stableId}?reassignTo=nonexistent-id`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CATEGORY_REASSIGN_TARGET_GONE');
    // Victim survives untouched.
    expect(await Category.countDocuments({ stableId: c.body.category.stableId })).toBe(1);
  });

  it('foreign victim → 404; seed victim → 404 (seeds are undeletable)', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const foreign = await createCategoryAs(b.auth, 'Foreign');
    for (const stableId of [foreign.body.category.stableId, 'mains']) {
      const res = await request(testApp())
        .delete(`/api/v1/categories/${stableId}?reassignTo=tapas`)
        .set('Authorization', a.auth)
        .set('X-RecipMe-Client', CLIENT);
      expect(res.status).toBe(404);
    }
  });
});

// ─── E5A.16/17b/22 — atomic reassignment fan-out ───────────────────

describe('E5A.16/17b/22 — delete reassignment: fan-out integrity', () => {
  const setupFixture = async () => {
    const { auth, userId } = await makeUser();
    const custom = await createCategoryAs(auth, 'Víctimas');
    const stableId = custom.body.category.stableId as string;
    // Two live recipes + one tombstone referencing the victim.
    const ids: string[] = [];
    const revs: number[] = [];
    for (let i = 0; i < 2; i += 1) {
      const r = await createRecipeAs(auth, recipePayload({ categoryId: stableId, title: `R${i}` }));
      expect(r.status).toBe(201);
      ids.push(r.body.recipe.id);
      revs.push(r.body.recipe.rev);
    }
    const doomed = await createRecipeAs(
      auth,
      recipePayload({ categoryId: stableId, title: 'Doomed' }),
    );
    const doomedId = doomed.body.recipe.id as string;
    const doomedRev = doomed.body.recipe.rev as number;
    const del = await request(testApp())
      .delete(`/api/v1/recipes/${doomedId}`)
      .set('Authorization', auth)
      .send({ baseRev: doomedRev });
    expect(del.status).toBe(204);
    return { auth, userId, stableId, ids, revs, doomedId };
  };

  it('live recipes AND tombstones reassign atomically — zero resurrection', async () => {
    const { auth, stableId, ids, revs, doomedId } = await setupFixture();
    const before = await Recipe.findOne({ _id: doomedId }).lean();
    expect(before!.deletedAt).not.toBeNull();
    const beforeDeletedAt = before!.deletedAt!;

    const res = await request(testApp())
      .delete(`/api/v1/categories/${stableId}?reassignTo=mains`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);
    expect(res.status).toBe(200);
    expect(res.body.reassigned).toBe(3);

    // Live recipes moved with rev+1 each.
    for (let i = 0; i < ids.length; i += 1) {
      const after = await Recipe.findOne({ _id: ids[i] }).lean();
      expect(after!.categoryId).toBe('mains');
      expect(after!.rev).toBe(revs[i]! + 1);
      expect(after!.deletedAt).toBeNull();
    }
    // E5A.22 — the tombstone moved, deletedAt preserved VERBATIM, no resurrection.
    const tombstone = await Recipe.findOne({ _id: doomedId }).lean();
    expect(tombstone!.categoryId).toBe('mains');
    expect(tombstone!.deletedAt).not.toBeNull();
    expect(new Date(tombstone!.deletedAt!).getTime()).toBe(new Date(beforeDeletedAt).getTime());
    // Category gone.
    expect(await Category.countDocuments({ stableId })).toBe(0);
  });

  it('E5A.17b — per-recipe seq strictly monotone, one event each, no gaps from the fan-out', async () => {
    const { auth, userId, stableId } = await setupFixture();
    await request(testApp())
      .delete(`/api/v1/categories/${stableId}?reassignTo=mains`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);
    const events = await RecipeEvent.find({ ownerId: userId }).sort({ seq: 1 }).lean();
    const seqs = events.map((e) => e.seq);
    // Contiguous from 1 — aborted work never burns the feed.
    expect(seqs).toEqual(seqs.map((_, i) => i + 1));
    // The final three events are the reassignment 'updated' events.
    const reassignments = events.slice(-3);
    expect(reassignments.every((e) => e.kind === 'updated')).toBe(true);
    // Every reassigned recipe's changeSeq matches its event seq.
    for (const e of reassignments) {
      const recipe = await Recipe.findOne({ _id: e.recipeId }).lean();
      expect(recipe!.changeSeq).toBe(e.seq);
      expect(recipe!.rev).toBe(e.rev);
    }
    // The seq counter agrees with the last event.
    const counter = await RecipeSeqCounter.findOne({ _id: userId }).lean();
    expect(counter!.seq).toBe(seqs[seqs.length - 1]);
  });
});

// ─── E5A.13–15 — recipe reference validation ───────────────────────

describe('E5A.13–15 — recipe writes validate the category reference', () => {
  it('create with own custom category → 201, writeEpoch touched', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'Mis cenas');
    const stableId = c.body.category.stableId;
    const res = await createRecipeAs(auth, recipePayload({ categoryId: stableId }));
    expect(res.status).toBe(201);
    const cat = await Category.findOne({ stableId }).lean();
    expect(cat!.writeEpoch).toBe(1);
  });

  it('create referencing ANOTHER owner\u2019s custom → 422 RECIPE_CATEGORY_UNKNOWN', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const foreign = await createCategoryAs(b.auth, 'Ajena');
    const res = await createRecipeAs(
      a.auth,
      recipePayload({ categoryId: foreign.body.category.stableId }),
    );
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RECIPE_CATEGORY_UNKNOWN');
    expect(await Recipe.countDocuments()).toBe(0);
  });

  it('seed create still touches the seed writeEpoch inside the commit', async () => {
    const { auth } = await makeUser();
    expect((await createRecipeAs(auth)).status).toBe(201);
    const seed = await Category.findOne({ stableId: 'mains' }).lean();
    expect(seed!.writeEpoch).toBe(1);
  });

  it('update changing to a valid custom → ok + touch; unchanged-category edit → NO touch (E5A.21 classic path)', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'Nueva');
    const stableId = c.body.category.stableId;
    const created = await createRecipeAs(
      auth,
      recipePayload({ categoryId: stableId, title: 'Original' }),
    );
    const { id, rev } = created.body.recipe;
    const epochAfterCreate = (await Category.findOne({ stableId }).lean())!.writeEpoch;

    // Text-only edit, same category — classic path: no validation, no
    // touch. (The version header is present because ANY write carrying
    // a non-seed reference is gated — a stale client must not rewrite
    // custom-referencing recipes even when it only edits text.)
    const patch1 = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT)
      .send({ ...patchPayload({ categoryId: stableId, title: 'Edited' }), baseRev: rev });
    expect(patch1.status).toBe(200);
    expect((await Category.findOne({ stableId }).lean())!.writeEpoch).toBe(epochAfterCreate);

    // Category-changing edit — touch.
    const patch2 = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT)
      .send({ ...patchPayload({ categoryId: 'tapas', title: 'Edited' }), baseRev: rev + 1 });
    expect(patch2.status).toBe(200);
    expect((await Category.findOne({ stableId: 'tapas' }).lean())!.writeEpoch).toBeGreaterThan(0);
  });

  it('update changing to a nonexistent category → 422 RECIPE_CATEGORY_UNKNOWN, nothing written', async () => {
    const { auth } = await makeUser();
    const created = await createRecipeAs(auth);
    const { id, rev } = created.body.recipe;
    const res = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT)
      .send({ ...patchPayload({ categoryId: 'no-existe' }), baseRev: rev });
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('RECIPE_CATEGORY_UNKNOWN');
    const after = await Recipe.findOne({ _id: id }).lean();
    expect(after!.categoryId).toBe('mains');
    expect(after!.rev).toBe(rev);
  });
});

// ─── E5A.23/24 — restore revalidation ──────────────────────────────

describe('E5A.23/24 — restore revalidates the tombstone\u2019s category reference', () => {
  it('restore after the tombstone was reassigned: stale baseRev → honest conflict, fresh baseRev → success', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'Temporal');
    const stableId = c.body.category.stableId;
    const created = await createRecipeAs(auth, recipePayload({ categoryId: stableId }));
    const { id } = created.body.recipe;
    let rev = created.body.recipe.rev as number;
    await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: rev });
    rev += 1; // tombstone rev
    const staleRev = rev;

    // Delete the category — the tombstone is reassigned (rev+1 again).
    await request(testApp())
      .delete(`/api/v1/categories/${stableId}?reassignTo=mains`)
      .set('Authorization', auth)
      .set('X-RecipMe-Client', CLIENT);

    // Restore with the pre-reassignment rev → 409 honest conflict (never a resurrection of the reference).
    const stale = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: staleRev });
    expect(stale.status).toBe(409);

    // Restore with the post-reassignment rev → 200, lands on mains.
    const fresh = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: staleRev + 1 });
    expect(fresh.status).toBe(200);
    expect(fresh.body.recipe.categoryId).toBe('mains');
    expect(fresh.body.recipe.deletedAt ?? null).toBeNull();
  });

  it('E5A.24 — restore of a tombstone whose reference is still valid revalidates + touches writeEpoch', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'Válida');
    const stableId = c.body.category.stableId;
    const created = await createRecipeAs(auth, recipePayload({ categoryId: stableId }));
    const { id } = created.body.recipe;
    const rev = created.body.recipe.rev as number;
    await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: rev });
    const epochBefore = (await Category.findOne({ stableId }).lean())!.writeEpoch;
    const res = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: rev + 1 });
    expect(res.status).toBe(200);
    expect(res.body.recipe.categoryId).toBe(stableId);
    expect((await Category.findOne({ stableId }).lean())!.writeEpoch).toBe(epochBefore + 1);
  });
});

// ─── §3.3a — client-version gate ────────────────────────────────────

describe('E5A/§3.3a — client-version gate on category mutations + custom-assigning recipe writes', () => {
  it.each([
    ['missing header', {}],
    ['malformed header', { 'X-RecipMe-Client': 'hello' }],
    ['older train', { 'X-RecipMe-Client': 'recipme/1.0.9' }],
  ])('category create with %s → 422 UPGRADE_REQUIRED', async (_l, headers) => {
    const { auth } = await makeUser();
    const res = await createCategoryAs(auth, 'Nueva', headers);
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UPGRADE_REQUIRED');
  });

  it('sufficient version passes; semver comparison is numeric not lexical', async () => {
    const { auth } = await makeUser();
    // 1.10.0 > 1.1.0 numerically — a lexical compare would get this wrong.
    expect(
      (await createCategoryAs(auth, 'V1', { 'X-RecipMe-Client': 'recipme/1.10.0' })).status,
    ).toBe(201);
    expect(
      (await createCategoryAs(auth, 'V2', { 'X-RecipMe-Client': 'recipme/2.0.0' })).status,
    ).toBe(201);
  });

  it('seed-assigning recipe writes are NOT gated (pre-5.1 client behavior preserved)', async () => {
    const { auth } = await makeUser();
    const res = await createRecipeAs(auth, recipePayload({ categoryId: 'mains' }), {});
    expect(res.status).toBe(201);
  });

  it('custom-assigning recipe create without the header → 422 UPGRADE_REQUIRED', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'Custom');
    const res = await createRecipeAs(
      auth,
      recipePayload({ categoryId: c.body.category.stableId }),
      {},
    );
    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('UPGRADE_REQUIRED');
  });

  it('custom-assigning recipe PATCH without the header → 422 UPGRADE_REQUIRED; seed patch unaffected', async () => {
    const { auth } = await makeUser();
    const c = await createCategoryAs(auth, 'Custom');
    const created = await createRecipeAs(auth);
    const { id, rev } = created.body.recipe;
    const gated = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchPayload({ categoryId: c.body.category.stableId }), baseRev: rev });
    expect(gated.status).toBe(422);
    expect(gated.body.error.code).toBe('UPGRADE_REQUIRED');
    const seed = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchPayload({ categoryId: 'tapas' }), baseRev: rev });
    expect(seed.status).toBe(200);
  });
});

// ─── E5A.21 — classic path byte-identical ──────────────────────────

describe('E5A.21 — classic recipe semantics preserved', () => {
  it('seed-only create/update/delete/restore cycles behave exactly as pre-5.1a', async () => {
    const { auth } = await makeUser();
    const created = await createRecipeAs(auth, recipePayload(), {});
    expect(created.status).toBe(201);
    const { id, rev } = created.body.recipe;
    const patched = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchPayload({ title: 'Nuevo título' }), baseRev: rev });
    expect(patched.status).toBe(200);
    expect(patched.body.recipe.rev).toBe(rev + 1);
    const conflict = await request(testApp())
      .patch(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ ...patchPayload({ title: 'Otro' }), baseRev: rev });
    expect(conflict.status).toBe(409);
    const del = await request(testApp())
      .delete(`/api/v1/recipes/${id}`)
      .set('Authorization', auth)
      .send({ baseRev: rev + 1 });
    expect(del.status).toBe(204);
    const restored = await request(testApp())
      .post(`/api/v1/recipes/${id}/restore`)
      .set('Authorization', auth)
      .send({ baseRev: rev + 2 });
    expect(restored.status).toBe(200);
  });
});
