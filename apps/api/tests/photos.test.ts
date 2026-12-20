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
import { createRecipe } from '../src/modules/recipes/recipes.service';
import type { PhotoProvider } from '../src/modules/photos/photo-provider';
import type { CreateRecipeRequest } from '@recipe-manager/shared';
import { register } from '../src/modules/auth/auth.service';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 4B — secure photo lifecycle (E4B.1–E4B.23). All ordering is
 * controlled by the tests: the fake provider holds assets/grants in
 * memory, `verify` can be deferred, and "uploads" are direct map
 * writes — no timing luck anywhere.
 *
 * MOCKED vs REAL: provider I/O is a deterministic fake; Cloudinary's
 * signing algorithm itself is unit-verified in photos-providers.test.ts
 * against the documented scheme (no live credentials in this env).
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));
const passThrough: RequestHandler = (_req, _res, next) => next();

/**
 * Deterministic in-memory provider. `assets` = provider-side storage;
 * "uploading" writes `assets` directly. `honorsOverwrite` enforces the
 * provider-side overwrite=false contract the signed params demand.
 */
const fakeProvider = () => {
  const assets = new Map<string, { bytes: number }>();
  const signed: string[] = [];
  const destroyed: string[] = [];
  const provider: PhotoProvider & {
    assets: Map<string, { bytes: number }>;
    signed: string[];
    destroyed: string[];
    /** Simulates a client upload honoring overwrite=false. */
    upload: (publicId: string, bytes?: number) => void;
  } = {
    name: 'local',
    assets,
    signed,
    destroyed,
    upload(publicId, bytes = 2048) {
      if (assets.has(publicId)) throw new Error('provider: asset exists (overwrite=false)');
      assets.set(publicId, { bytes });
    },
    async signUpload({ publicId }) {
      signed.push(publicId);
      return {
        url: `https://provider.example.test/upload`,
        fields: { public_id: publicId, overwrite: 'false', signature: 'fake-sig' },
      };
    },
    async verify({ publicId }) {
      const a = assets.get(publicId);
      return a
        ? { url: `https://cdn.example.test/${publicId}`, width: 800, height: 600, bytes: a.bytes }
        : null;
    },
    async destroy({ publicId }) {
      destroyed.push(publicId);
      assets.delete(publicId);
    },
  };
  return provider;
};

let provider = fakeProvider();
const testApp = () =>
  express()
    .use(express.json())
    .use('/api/v1/recipes', createRecipesRouter(passThrough, provider))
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

const sign = (auth: string, recipeId: string, photoId = 'p1') =>
  request(testApp())
    .post(`/api/v1/recipes/${recipeId}/photos/sign`)
    .set('Authorization', auth)
    .send({ photoId });

const registerPhotoReq = (auth: string, recipeId: string, body: Record<string, unknown>) =>
  request(testApp())
    .post(`/api/v1/recipes/${recipeId}/photos`)
    .set('Authorization', auth)
    .send(body);

const deletePhotoReq = (auth: string, recipeId: string, photoId: string, baseRev: number) =>
  request(testApp())
    .delete(`/api/v1/recipes/${recipeId}/photos/${photoId}`)
    .set('Authorization', auth)
    .send({ baseRev });

/** Full happy path: sign → fake upload → register. */
const signUploadRegister = async (
  auth: string,
  userId: string,
  recipeId: string,
  photoId: string,
  baseRev: number,
) => {
  const s = await sign(auth, recipeId, photoId);
  expect(s.status).toBe(201);
  const publicId = s.body.upload.publicId as string;
  provider.upload(publicId);
  const r = await registerPhotoReq(auth, recipeId, { photoId, publicId, baseRev });
  return { s, r, publicId };
};

beforeAll(async () => {
  await startTestDb();
  await Recipe.createIndexes();
  await RecipeEvent.createIndexes();
});
beforeEach(() => {
  provider = fakeProvider();
});
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(stopTestDb);

describe('E4B.1 sign binding', () => {
  it('sign returns generation-scoped publicId bound to owner/recipe/photo; foreign → 404; no secrets', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();

    const res = await sign(auth, id, 'front');
    expect(res.status).toBe(201);
    const { url, fields, publicId } = res.body.upload;
    expect(publicId).toMatch(new RegExp(`^recipme/${userId}/${id}/front/[0-9a-f-]{36}$`));
    expect(url).toBe('https://provider.example.test/upload');
    expect(fields.public_id).toBe(publicId);
    // The API secret is NEVER emitted — no field may contain one.
    expect(JSON.stringify(fields)).not.toMatch(/secret/i);

    const foreign = await makeUser();
    const other = await sign(foreign.auth, id, 'front');
    expect(other.status).toBe(404);
  });
});

describe('E4B.2 sign bounds', () => {
  it('4th photo sign → 422; malformed photoId → 422', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    let rev = 1;
    for (const pid of ['a', 'b', 'c']) {
      const { r } = await signUploadRegister(auth, userId, id, pid, rev);
      expect(r.status).toBe(201);
      rev = r.body.recipe.rev;
    }
    const fourth = await sign(auth, id, 'd');
    expect(fourth.status).toBe(422);
    expect(fourth.body.error.code).toBe('PHOTO_LIMIT_REACHED');

    const bad = await request(testApp())
      .post(`/api/v1/recipes/${id}/photos/sign`)
      .set('Authorization', auth)
      .send({ photoId: 'bad id!' });
    expect(bad.status).toBe(422);
    expect(bad.body.error.code).toBe('RECIPE_VALIDATION_FAILED');
  });
});

describe('E4B.3 unverifiable register', () => {
  it('provider.verify → null → PHOTO_UPLOAD_INVALID, document untouched', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s = await sign(auth, id, 'p1');
    const publicId = s.body.upload.publicId; // signed but NEVER uploaded

    const r = await registerPhotoReq(auth, id, { photoId: 'p1', publicId, baseRev: 1 });
    expect(r.status).toBe(422);
    expect(r.body.error.code).toBe('PHOTO_UPLOAD_INVALID');
    const doc = await Recipe.findById(id);
    expect(doc!.photos).toHaveLength(0);
    expect(doc!.rev).toBe(1);
    expect(doc!.changeSeq).toBe(1); // from the create commit — untouched by the rejected register
  });
});

describe('E4B.4 provider-derived metadata', () => {
  it('url/dims come from verify() — client-sent photo metadata is rejected by strict schema', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const { r, publicId } = await signUploadRegister(auth, userId, id, 'p1', 1);
    expect(r.status).toBe(201);
    const photo = r.body.recipe.photos[0];
    expect(photo).toMatchObject({
      id: 'p1',
      url: `https://cdn.example.test/${publicId}`,
      publicId,
      provider: 'local',
      width: 800,
      height: 600,
      bytes: 2048,
    });

    // Tampered register carrying client-supplied url → strict reject.
    const tampered = await registerPhotoReq(auth, id, {
      photoId: 'p2',
      publicId: `recipme/${userId}/${id}/p2/gen`,
      baseRev: 2,
      url: 'https://evil.example/x',
    });
    expect(tampered.status).toBe(422);
    expect(tampered.body.error.code).toBe('RECIPE_VALIDATION_FAILED');
  });
});

describe('E4B.5 delete + best-effort destroy', () => {
  it('subdoc removed in the commit tx; destroy fires AFTER with the exact publicId; provider failure ≠ write failure', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const { publicId } = await signUploadRegister(auth, userId, id, 'p1', 1);

    jest.spyOn(provider, 'destroy').mockRejectedValueOnce(new Error('provider down'));
    const del = await deletePhotoReq(auth, id, 'p1', 2);
    expect(del.status).toBe(204); // commit succeeded despite provider failure
    const doc = await Recipe.findById(id);
    expect(doc!.photos).toHaveLength(0);
    expect(doc!.rev).toBe(3);
    expect(provider.destroy).toHaveBeenCalledWith({ publicId });
    const ev = await RecipeEvent.findOne({ recipeId: id }).sort({ seq: -1 });
    expect(ev!.kind).toBe('updated');

    const again = await deletePhotoReq(auth, id, 'p1', 3);
    expect(again.status).toBe(404);
    expect(again.body.error.code).toBe('PHOTO_NOT_FOUND');
  });
});

describe('E4B.6 local provider gating', () => {
  it('getPhotoProvider without credentials → every call fails 503 PHOTO_PROVIDER_UNAVAILABLE', async () => {
    const { getPhotoProvider } = await import('../src/modules/photos/photo-provider');
    const p = getPhotoProvider(); // test env has no CLOUDINARY_*/local config
    await expect(p.signUpload({ publicId: 'recipme/a/b/c/d' })).rejects.toMatchObject({
      statusCode: 503,
      code: 'PHOTO_PROVIDER_UNAVAILABLE',
    });
  });
});

describe('★E4B.8 atomic count + uniqueness', () => {
  it('two concurrent registers into a 2-photo recipe → exactly one commits', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    let rev = 1;
    for (const pid of ['a', 'b']) {
      const { r } = await signUploadRegister(auth, userId, id, pid, rev);
      rev = r.body.recipe.rev;
    }
    // Both grants pending; two registers race for the LAST slot.
    const s1 = await sign(auth, id, 'c1');
    const s2 = await sign(auth, id, 'c2');
    provider.upload(s1.body.upload.publicId);
    provider.upload(s2.body.upload.publicId);
    const [r1, r2] = await Promise.all([
      registerPhotoReq(auth, id, {
        photoId: 'c1',
        publicId: s1.body.upload.publicId,
        baseRev: rev,
      }),
      registerPhotoReq(auth, id, {
        photoId: 'c2',
        publicId: s2.body.upload.publicId,
        baseRev: rev,
      }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    // Winner commits; loser is classified PHOTO_LIMIT_REACHED on re-read.
    expect(statuses).toEqual([201, 422]);
    expect((await Recipe.findById(id))!.photos).toHaveLength(3);
  });

  it('concurrent registers with the SAME photoId → one commits, the other conflicts', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s1 = await sign(auth, id, 'p1');
    const s2 = await sign(auth, id, 'p1'); // retires s1's grant
    provider.upload(s1.body.upload.publicId);
    provider.upload(s2.body.upload.publicId);
    const [r1, r2] = await Promise.all([
      registerPhotoReq(auth, id, { photoId: 'p1', publicId: s2.body.upload.publicId, baseRev: 1 }),
      registerPhotoReq(auth, id, { photoId: 'p1', publicId: s1.body.upload.publicId, baseRev: 1 }),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses[0]).toBe(201);
    expect([409]).toContain(statuses[1]); // retired or version conflict — never two subdocs
    expect((await Recipe.findById(id))!.photos).toHaveLength(1);
  });
});

describe('★E4B.9 tampered binding', () => {
  it('publicId outside the derived owner/recipe/photo path → rejected even with a real asset', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    // Asset exists but belongs to a different recipe path.
    const foreignId = `recipme/${userId}/${'a'.repeat(24)}/p1/gen1`;
    provider.assets.set(foreignId, { bytes: 1 });
    const r = await registerPhotoReq(auth, id, { photoId: 'p1', publicId: foreignId, baseRev: 1 });
    expect([409, 422]).toContain(r.status);
    expect((await Recipe.findById(id))!.photos).toHaveLength(0);
  });
});

describe('★E4B.10 replayed register', () => {
  it('same {photoId, publicId} registered twice → replayed, single subdoc', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s = await sign(auth, id, 'p1');
    const publicId = s.body.upload.publicId;
    provider.upload(publicId);

    const r1 = await registerPhotoReq(auth, id, { photoId: 'p1', publicId, baseRev: 1 });
    expect(r1.status).toBe(201);
    const r2 = await registerPhotoReq(auth, id, { photoId: 'p1', publicId, baseRev: 1 });
    expect(r2.status).toBe(200);
    expect(r2.body.meta).toEqual({ replayed: true });
    expect(r2.body.recipe.rev).toBe(2);
    const doc = await Recipe.findById(id);
    expect(doc!.photos).toHaveLength(1);
    expect(doc!.rev).toBe(2); // no double-commit
  });
});

describe('★E4B.11 photoId collision', () => {
  it('same photoId + different publicId → fenced 409', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const { publicId } = await signUploadRegister(auth, userId, id, 'p1', 1);
    const s2 = await sign(auth, id, 'p1');
    const other = s2.body.upload.publicId;
    expect(other).not.toBe(publicId);
    provider.upload(other);
    const r = await registerPhotoReq(auth, id, { photoId: 'p1', publicId: other, baseRev: 2 });
    expect(r.status).toBe(409);
    expect((await Recipe.findById(id))!.photos).toHaveLength(1);
  });
});

describe('★E4B.12 re-register after delete', () => {
  it('delete → fresh sign+upload at NEW generation → register; subdoc holds new publicId', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const first = await signUploadRegister(auth, userId, id, 'p1', 1);
    expect(await deletePhotoReq(auth, id, 'p1', 2)).toMatchObject({ status: 204 });
    expect(provider.destroyed).toEqual([first.publicId]);

    const second = await signUploadRegister(auth, userId, id, 'p1', 3);
    expect(second.r.status).toBe(201);
    expect(second.publicId).not.toBe(first.publicId);
    const doc = await Recipe.findById(id);
    expect(doc!.photos[0]!.publicId).toBe(second.publicId);
  });
});

describe('★E4B.13 lost register response', () => {
  it('retry after a lost response → replayed; orphan signed-only asset stays unreferenced', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s = await sign(auth, id, 'p1');
    const publicId = s.body.upload.publicId;
    provider.upload(publicId);
    const r1 = await registerPhotoReq(auth, id, { photoId: 'p1', publicId, baseRev: 1 });
    expect(r1.status).toBe(201); // response "lost" client-side
    const retry = await registerPhotoReq(auth, id, { photoId: 'p1', publicId, baseRev: 1 });
    expect(retry.status).toBe(200);
    expect(retry.body.meta).toEqual({ replayed: true });

    // Orphan path: signed+uploaded but NEVER registered — unreferenced
    // asset is derivable and destroy-able by a cleanup sweep.
    const s2 = await sign(auth, id, 'p2');
    const orphanId = s2.body.upload.publicId;
    provider.upload(orphanId);
    const doc = await Recipe.findById(id);
    expect(doc!.photos.map((p) => p.publicId)).not.toContain(orphanId);
    expect(provider.assets.has(orphanId)).toBe(true);
    await provider.destroy({ publicId: orphanId }); // sweep
    expect(provider.assets.has(orphanId)).toBe(false);
  });
});

describe('★★E4B.14 delayed destroy never kills the replacement', () => {
  it('delete → re-upload new generation → fire the DELAYED old destroy → new asset intact', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const first = await signUploadRegister(auth, userId, id, 'p1', 1);

    // Capture the destroy target but defer its execution past re-upload.
    jest.spyOn(provider, 'destroy').mockImplementation(async ({ publicId }) => {
      destroyedLater.push(publicId);
    });
    const destroyedLater: string[] = [];
    await deletePhotoReq(auth, id, 'p1', 2);

    const second = await signUploadRegister(auth, userId, id, 'p1', 3);
    expect(second.r.status).toBe(201);

    // The delayed destroy lands NOW — it can only target the OLD
    // generation path; the live asset is untouched.
    jest.restoreAllMocks();
    for (const pid of destroyedLater) await provider.destroy({ publicId: pid });
    expect(destroyedLater).toEqual([first.publicId]);
    expect(provider.assets.has(first.publicId)).toBe(false);
    expect(provider.assets.has(second.publicId)).toBe(true);
    expect(await provider.verify({ publicId: second.publicId })).not.toBeNull();
    const doc = await Recipe.findById(id);
    expect(doc!.photos[0]!.publicId).toBe(second.publicId);
  });
});

describe('★★E4B.15 destroy replay', () => {
  it('destroying the same generation twice is an idempotent no-op', async () => {
    const pid = 'recipme/a/b/c/g';
    provider.upload(pid);
    await provider.destroy({ publicId: pid });
    await expect(provider.destroy({ publicId: pid })).resolves.toBeUndefined();
    expect(provider.destroyed).toEqual([pid, pid]);
  });
});

describe('★★E4B.16 signature reuse cannot replace', () => {
  it('replaying an old signature hits provider overwrite=false; registered asset unchanged', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s = await sign(auth, id, 'p1');
    const { publicId } = s.body.upload;
    expect(s.body.upload.fields.overwrite).toBe('false');
    provider.upload(publicId);
    const r = await registerPhotoReq(auth, id, { photoId: 'p1', publicId, baseRev: 1 });
    expect(r.status).toBe(201);

    // Replayed signature → same generation path → provider rejects.
    expect(() => provider.upload(publicId)).toThrow(/overwrite=false/);
    const doc = await Recipe.findById(id);
    expect(doc!.photos[0]!.publicId).toBe(publicId);
    expect(doc!.photos[0]!.url).toBe(`https://cdn.example.test/${publicId}`);
  });
});

describe('★★E4B.17 signed params contract', () => {
  it('every sign response carries overwrite=false + the generation-scoped public_id', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    for (const pid of ['a', 'b']) {
      const s = await sign(auth, id, pid);
      expect(s.status).toBe(201);
      expect(s.body.upload.fields.overwrite).toBe('false');
      expect(s.body.upload.fields.public_id).toBe(s.body.upload.publicId);
      expect(s.body.upload.fields.public_id).toMatch(
        new RegExp(`^recipme/${userId}/${id}/${pid}/`),
      );
    }
  });
});

describe('★★★E4B.18 grant lifecycle', () => {
  it('sign persists a pending grant + retires older pending grants; register consumes it', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();

    const s1 = await sign(auth, id, 'p1');
    let doc = await Recipe.findById(id);
    expect(doc!.pendingUploads).toHaveLength(1);
    expect(doc!.pendingUploads[0]).toMatchObject({
      photoId: 'p1',
      publicId: s1.body.upload.publicId,
      status: 'pending',
    });

    const s2 = await sign(auth, id, 'p1');
    doc = await Recipe.findById(id);
    expect(doc!.pendingUploads).toHaveLength(2);
    const grants = doc!.pendingUploads.map(
      (g) =>
        `${g.publicId.endsWith(s1.body.upload.publicId.slice(-36)) ? 'old' : 'new'}:${g.status}`,
    );
    expect(grants).toEqual(['old:retired', 'new:pending']);
    expect(doc!.pendingUploads[1]!.publicId).toBe(s2.body.upload.publicId);

    provider.upload(s2.body.upload.publicId);
    const r = await registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s2.body.upload.publicId,
      baseRev: 1,
    });
    expect(r.status).toBe(201);
    doc = await Recipe.findById(id);
    expect(doc!.pendingUploads.filter((g) => g.status === 'pending')).toHaveLength(0);
    expect(doc!.pendingUploads).toHaveLength(1); // retired grant remains as history
    expect(doc!.pendingUploads[0]!.status).toBe('retired');
  });
});

describe('★★★E4B.19 retired generation cannot re-register', () => {
  it('sign→supersede→register old → 409 PHOTO_GENERATION_RETIRED even with a real asset', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s1 = await sign(auth, id, 'p1');
    await sign(auth, id, 'p1'); // retires s1
    provider.upload(s1.body.upload.publicId); // asset EXISTS
    const r = await registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s1.body.upload.publicId,
      baseRev: 1,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PHOTO_GENERATION_RETIRED');
    expect((await Recipe.findById(id))!.photos).toHaveLength(0);
  });
});

describe('★★★E4B.20 destroy vs re-attachment is impossible', () => {
  it('photo delete retires its pending grants; registering that generation → 409', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const { r: reg } = await signUploadRegister(auth, userId, id, 'p1', 1);
    expect(reg.status).toBe(201);

    // A second sign BEFORE the delete leaves a pending grant for p1…
    const s2 = await sign(auth, id, 'p1');
    provider.upload(s2.body.upload.publicId);
    // …which the delete retires by pulling pendingUploads{photoId}.
    await deletePhotoReq(auth, id, 'p1', 2);
    const doc = await Recipe.findById(id);
    expect(doc!.pendingUploads.filter((g) => g.status === 'pending')).toHaveLength(0);

    const r = await registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s2.body.upload.publicId,
      baseRev: 3,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PHOTO_GENERATION_RETIRED');
  });
});

describe('★★★E4B.21 sign is bookkeeping', () => {
  it('sign does NOT move rev/updatedAt/changeSeq and emits ZERO feed events', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const before = await Recipe.findById(id);
    const eventsBefore = await RecipeEvent.countDocuments({ recipeId: id });

    const s = await sign(auth, id, 'p1');
    expect(s.status).toBe(201);

    const after = await Recipe.findById(id);
    expect(after!.rev).toBe(before!.rev);
    expect(after!.updatedAt.getTime()).toBe(before!.updatedAt.getTime());
    expect(after!.changeSeq).toBe(before!.changeSeq);
    expect(await RecipeEvent.countDocuments({ recipeId: id })).toBe(eventsBefore);
  });
});

describe('★★★E4B.22 sign→register with pre-sign baseRev', () => {
  it('grant bookkeeping does not move the fence — pre-sign baseRev registers fine', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const baseRev = recipe.recipe.rev; // captured BEFORE sign
    const s = await sign(auth, id, 'p1');
    provider.upload(s.body.upload.publicId);
    const r = await registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s.body.upload.publicId,
      baseRev,
    });
    expect(r.status).toBe(201);
    expect(r.body.recipe.rev).toBe(baseRev + 1);
  });
});

describe('★★★E4B.23 verify-finish vs retirement race', () => {
  it('verify in flight + second sign retires the grant → commit rejects PHOTO_GENERATION_RETIRED', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s1 = await sign(auth, id, 'p1');
    provider.upload(s1.body.upload.publicId);

    // Hold verify() in flight while a second sign retires the grant.
    let releaseVerify!: (v: unknown) => void;
    const gate = new Promise((r) => {
      releaseVerify = r;
    });
    jest.spyOn(provider, 'verify').mockImplementationOnce(() => gate as never);

    const pendingRegister = registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s1.body.upload.publicId,
      baseRev: 1,
    });
    await sign(auth, id, 'p1'); // retires s1's grant while verify pends
    releaseVerify({
      url: `https://cdn.example.test/${s1.body.upload.publicId}`,
      bytes: 1,
    });
    const r = await pendingRegister;
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PHOTO_GENERATION_RETIRED');
    expect((await Recipe.findById(id))!.photos).toHaveLength(0);
  });
});
