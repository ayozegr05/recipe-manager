import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import express, { type RequestHandler } from 'express';
import { pino } from 'pino';
import request from 'supertest';
import { config } from '../src/core/config';
import { AppError, createErrorHandler } from '../src/core/errors';
import { loggerOptions } from '../src/core/logger';
import { createRecipesRouter } from '../src/modules/recipes/recipes.routes';
import { Recipe } from '../src/modules/recipes/recipe.model';
import { RecipeEvent } from '../src/modules/recipes/recipe-event.model';
import { createRecipe } from '../src/modules/recipes/recipes.service';
import { createLocalPhotoProvider } from '../src/modules/photos/local-provider';
import {
  derivePhotoPublicId,
  getLocalPhotoProvider,
  getPhotoProvider,
  type PhotoProvider,
} from '../src/modules/photos/photo-provider';
import { localUploadReceiver } from '../src/modules/photos/photos.routes';
import { hasEligibleGrant, PHOTO_GRANT_TTL_MS } from '../src/modules/photos/photos.service';
import { crc32, parseMultipartFile } from '../src/modules/photos/multipart';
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
    /** When >0, signUpload rejects and decrements — a provider outage. */
    failSigns: number;
    /** Simulates a client upload honoring overwrite=false. */
    upload: (publicId: string, bytes?: number) => void;
  } = {
    name: 'local',
    assets,
    signed,
    destroyed,
    failSigns: 0,
    upload(publicId, bytes = 2048) {
      if (assets.has(publicId)) throw new Error('provider: asset exists (overwrite=false)');
      assets.set(publicId, { bytes });
    },
    async signUpload({ publicId }) {
      if (provider.failSigns > 0) {
        provider.failSigns -= 1;
        throw new AppError(503, 'PHOTO_PROVIDER_UNAVAILABLE', 'provider down');
      }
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

/**
 * Structurally valid decodable PNG (real CRCs) — optionally with
 * custom dimensions and extra chunks. The 1×1 truecolor default
 * survives real `pngjs` decode; arbitrary dimensions produce valid
 * but possibly undecodable streams (empty IDAT) for negative tests.
 */
/** PNG chunk builder with real CRC32. */
const pngChunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

const buildPng = (
  opts: { width?: number; height?: number; extraChunks?: Buffer[]; idat?: Buffer } = {},
): Buffer => {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(opts.width ?? 1, 0);
  ihdr.writeUInt32BE(opts.height ?? 1, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolor
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    ...(opts.extraChunks ?? []),
    // zlib-deflated scanline `[0x00, 0xff, 0x00, 0x00]` (filter 0 + red px) — decodes 1×1.
    pngChunk(
      'IDAT',
      opts.idat ??
        Buffer.from([0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00, 0x00, 0x03, 0x01, 0x01, 0x00]),
    ),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
};

/** Structurally valid JPEG — SOI, APP0, SOS, entropy bytes (stuffed FF00 + restart FFD0), EOI. */
const buildJpeg = (): Buffer =>
  Buffer.from([
    0xff,
    0xd8, // SOI
    0xff,
    0xe0,
    0x00,
    0x04,
    0xaa,
    0xbb, // APP0 len=4 (+2 data bytes)
    0xff,
    0xda,
    0x00,
    0x08,
    1,
    2,
    3,
    4,
    5,
    6, // SOS len=8 (+6 header bytes)
    0x11,
    0x22,
    0xff,
    0x00,
    0x33,
    0xff,
    0xd0,
    0x44, // entropy: data + stuffed FF + restart
    0xff,
    0xd9, // EOI
  ]);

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
    // Retired grants are RECLAIMED in the same atomic update — only the
    // fresh pending grant remains (P1-01: storage bounded by ACTIVE).
    expect(doc!.pendingUploads).toHaveLength(1);
    expect(doc!.pendingUploads[0]).toMatchObject({
      photoId: 'p1',
      publicId: s2.body.upload.publicId,
      status: 'pending',
    });
    expect(doc!.pendingUploads[0]!.publicId).not.toBe(s1.body.upload.publicId);

    provider.upload(s2.body.upload.publicId);
    const r = await registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s2.body.upload.publicId,
      baseRev: 1,
    });
    expect(r.status).toBe(201);
    doc = await Recipe.findById(id);
    // The consumed grant is pulled — the array is empty afterwards.
    expect(doc!.pendingUploads).toHaveLength(0);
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

describe('★★★E4B.r1 grant exhaustion recovery (P1-01)', () => {
  it('failed signs persist NO grant; provider recovery resumes signing', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();

    provider.failSigns = 8; // provider outage — 8 failed signing attempts
    for (let i = 0; i < 8; i += 1) {
      const s = await sign(auth, id, `p${i}`);
      expect(s.status).toBe(503);
    }
    // Nothing was persisted — a recovered provider signs normally.
    expect((await Recipe.findById(id))!.pendingUploads).toHaveLength(0);
    const s = await sign(auth, id, 'p9');
    expect(s.status).toBe(201);
    expect((await Recipe.findById(id))!.pendingUploads).toHaveLength(1);
  });

  it('abandoned uploads bound at 8 ACTIVE grants; expired grants are reclaimed', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    for (let i = 0; i < 8; i += 1) {
      expect((await sign(auth, id, `p${i}`)).status).toBe(201);
    }
    // 8 active pending → the 9th sign is bounded.
    const blocked = await sign(auth, id, 'p9');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe('PHOTO_PENDING_LIMIT');

    // Expire every grant — the next sign reclaims them in the SAME
    // atomic write that appends the fresh grant.
    await Recipe.updateOne(
      { _id: id },
      { $set: { 'pendingUploads.$[].at': new Date(Date.now() - 2 * 60 * 60 * 1000) } },
      { timestamps: false },
    );
    const s = await sign(auth, id, 'p9');
    expect(s.status).toBe(201);
    const doc = await Recipe.findById(id);
    expect(doc!.pendingUploads).toHaveLength(1);
    expect(doc!.pendingUploads[0]!.photoId).toBe('p9');

    // An EXPIRED grant cannot be registered — treated as retired.
    provider.upload(s.body.upload.publicId);
    await Recipe.updateOne(
      { _id: id },
      { $set: { 'pendingUploads.$[].at': new Date(Date.now() - 2 * 60 * 60 * 1000) } },
      { timestamps: false },
    );
    const r = await registerPhotoReq(auth, id, {
      photoId: 'p9',
      publicId: s.body.upload.publicId,
      baseRev: 1,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PHOTO_GENERATION_RETIRED');
  });

  it('concurrent signs (distinct + same photoId) stay atomically bounded', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const [a, b, c] = await Promise.all([
      sign(auth, id, 'a'),
      sign(auth, id, 'b'),
      sign(auth, id, 'c'),
    ]);
    expect([a.status, b.status, c.status]).toEqual([201, 201, 201]);
    let doc = await Recipe.findById(id);
    expect(doc!.pendingUploads.filter((g) => g.status === 'pending')).toHaveLength(3);

    // Same photoId raced twice → retire+reclaim leaves exactly one.
    const [x, y] = await Promise.all([sign(auth, id, 'a'), sign(auth, id, 'a')]);
    expect([x.status, y.status]).toEqual([201, 201]);
    doc = await Recipe.findById(id);
    const forA = doc!.pendingUploads.filter((g) => g.photoId === 'a');
    expect(forA).toHaveLength(1);
    expect(forA[0]!.status).toBe('pending');
  });
});

describe('★★★E4B.r2 local provider gating + capability (P1-02)', () => {
  let dir: string;
  let local: ReturnType<typeof createLocalPhotoProvider>;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'recipme-upl-'));
    local = createLocalPhotoProvider({
      dir,
      baseUrl: 'http://local.test',
      secret: 'receiver-test-secret',
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const receiverApp = () =>
    express()
      .use(
        '/dev-photo-uploads',
        express.raw({ type: () => true, limit: '15mb' }),
        localUploadReceiver(local, hasEligibleGrant),
      )
      .use(express.json())
      .use('/api/v1/recipes', createRecipesRouter(passThrough, local))
      .use(createErrorHandler(silentLogger()));

  const png = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0xaa, 0xbb,
  ]);

  it('production config hard-refuses the local provider', async () => {
    const env = config.NODE_ENV;
    const prov = config.PHOTO_PROVIDER;
    const dirBak = config.UPLOADS_DIR;
    const url = config.PHOTO_LOCAL_BASE_URL;
    const sec = config.PHOTO_LOCAL_SECRET;
    config.PHOTO_PROVIDER = 'local';
    config.UPLOADS_DIR = dir;
    config.PHOTO_LOCAL_BASE_URL = 'http://local.test';
    config.PHOTO_LOCAL_SECRET = 'receiver-test-secret';
    config.NODE_ENV = 'production';
    try {
      expect(getLocalPhotoProvider()).toBeNull();
      await expect(
        getPhotoProvider().signUpload({ publicId: 'recipme/o/r/p/g' }),
      ).rejects.toMatchObject({ statusCode: 503, code: 'PHOTO_PROVIDER_UNAVAILABLE' });
    } finally {
      config.NODE_ENV = env;
      config.PHOTO_PROVIDER = prov;
      config.UPLOADS_DIR = dirBak;
      config.PHOTO_LOCAL_BASE_URL = url;
      config.PHOTO_LOCAL_SECRET = sec;
    }
  });

  it('unauthorized uploads: missing/forged cap → 403, valid cap without grant → 409', async () => {
    const { userId } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const app = receiverApp();

    const pid = derivePhotoPublicId(userId, id, 'p1', 'gen-no-grant');
    const target = await local.signUpload({ publicId: pid });
    const u = new URL(target.url);
    const rel = `${u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${u.search}`;
    const badCap = `${u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}?cap=upload.forged`;

    // No capability → 403 (multipart parse never even runs).
    const noCap = await request(app)
      .post(u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads'))
      .attach('file', png, { filename: 'p.png', contentType: 'image/png' });
    expect(noCap.status).toBe(403);

    // Forged capability → 403.
    const forged = await request(app)
      .post(badCap)
      .attach('file', png, { filename: 'p.png', contentType: 'image/png' });
    expect(forged.status).toBe(403);

    // Valid capability but NO server-side grant for that generation → 409.
    const noGrant = await request(app)
      .post(rel)
      .attach('file', png, { filename: 'p.png', contentType: 'image/png' });
    expect(noGrant.status).toBe(409);
    expect(noGrant.body.error.code).toBe('PHOTO_GENERATION_RETIRED');
    expect(await local.readAsset(pid)).toBeNull();
  });
});

describe('★★★E4B.r3 local multipart round-trip (P2-01)', () => {
  let dir: string;
  let local: ReturnType<typeof createLocalPhotoProvider>;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'recipme-upl-'));
    local = createLocalPhotoProvider({
      dir,
      baseUrl: 'http://local.test',
      secret: 'receiver-test-secret',
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const receiverApp = () =>
    express()
      .use(
        '/dev-photo-uploads',
        express.raw({ type: () => true, limit: '15mb' }),
        localUploadReceiver(local, hasEligibleGrant),
      )
      .use(express.json())
      .use('/api/v1/recipes', createRecipesRouter(passThrough, local))
      .use(createErrorHandler(silentLogger()));

  const png = buildPng();

  it('sign → multipart POST → register → GET returns the exact image bytes', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const app = receiverApp();

    const s = await request(app)
      .post(`/api/v1/recipes/${id}/photos/sign`)
      .set('Authorization', auth)
      .send({ photoId: 'p1' });
    expect(s.status).toBe(201);
    const u = new URL(s.body.upload.url);
    const rel = `${u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${u.search}`;

    const up = await request(app)
      .post(rel)
      .attach('file', png, { filename: 'p.png', contentType: 'image/png' });
    expect(up.status).toBe(201);

    const publicId = decodeURIComponent(u.pathname.replace(/^.*\/dev-photo-uploads\//, ''));
    const reg = await request(app)
      .post(`/api/v1/recipes/${id}/photos`)
      .set('Authorization', auth)
      .send({ photoId: 'p1', publicId, baseRev: 1 });
    expect(reg.status).toBe(201);
    const photoUrl = new URL(reg.body.recipe.photos[0].url as string);
    const photoRel = `${photoUrl.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${photoUrl.search}`;

    // The stored URL carries a read capability — exact bytes back.
    const got = await request(app)
      .get(photoRel)
      .buffer(true)
      .parse((_res, cb) => {
        const chunks: Buffer[] = [];
        _res.on('data', (d: Buffer) => chunks.push(d));
        _res.on('end', () => cb(null, Buffer.concat(chunks)));
      });
    expect(got.status).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.body).toEqual(png);

    // Without the read capability the same asset is forbidden.
    const denied = await request(app).get(
      photoUrl.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads'),
    );
    expect(denied.status).toBe(403);
  });

  it('non-image bytes, wrong field and raw bodies are rejected at 422', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const app = receiverApp();

    const s = await request(app)
      .post(`/api/v1/recipes/${id}/photos/sign`)
      .set('Authorization', auth)
      .send({ photoId: 'p1' });
    const u = new URL(s.body.upload.url);
    const rel = `${u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${u.search}`;

    const notImage = await request(app)
      .post(rel)
      .attach('file', Buffer.from('this is not an image'), {
        filename: 'x.txt',
        contentType: 'text/plain',
      });
    expect(notImage.status).toBe(422);

    const wrongField = await request(app)
      .post(rel)
      .attach('other', png, { filename: 'p.png', contentType: 'image/png' });
    expect(wrongField.status).toBe(422);

    const raw = await request(app)
      .post(rel)
      .set('content-type', 'application/octet-stream')
      .send(png);
    expect(raw.status).toBe(422);
    expect(await local.readAsset(decodeURIComponent(u.pathname.split('/').pop()!))).toBeNull();
  });
});

describe('★★★E4B.r4 grant expiry evaluated at commit time (P1)', () => {
  it('grant expiring while verify() is in flight → 409 RETIRED, recipe untouched', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const s1 = await sign(auth, id, 'p1');
    provider.upload(s1.body.upload.publicId);
    const rev = (await Recipe.findById(id))!.rev;

    // Age the grant to just inside the window — the early check passes.
    await Recipe.updateOne(
      { _id: id },
      { $set: { 'pendingUploads.0.at': new Date(Date.now() - PHOTO_GRANT_TTL_MS + 60_000) } },
      { timestamps: false },
    );

    // Hold verify() in flight…
    let releaseVerify!: (v: unknown) => void;
    const gate = new Promise((r) => {
      releaseVerify = r;
    });
    jest.spyOn(provider, 'verify').mockImplementationOnce(() => gate as never);
    const pendingRegister = registerPhotoReq(auth, id, {
      photoId: 'p1',
      publicId: s1.body.upload.publicId,
      baseRev: rev,
    });
    await new Promise((r) => setImmediate(r));
    // …and push the grant PAST expiry before the commit runs. The
    // atomic write evaluates $$NOW — the expired grant cannot match.
    await Recipe.updateOne(
      { _id: id },
      { $set: { 'pendingUploads.0.at': new Date(Date.now() - PHOTO_GRANT_TTL_MS - 1) } },
      { timestamps: false },
    );
    releaseVerify({ url: `https://cdn.example.test/x`, bytes: 1 });

    const r = await pendingRegister;
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe('PHOTO_GENERATION_RETIRED');
    const doc = await Recipe.findById(id);
    expect(doc!.photos).toHaveLength(0);
    expect(doc!.rev).toBe(rev); // no commit touched the recipe
  });
});

describe('★★★E4B.r5 image structural validation (P2)', () => {
  let dir: string;
  let local: ReturnType<typeof createLocalPhotoProvider>;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'recipme-upl-'));
    local = createLocalPhotoProvider({
      dir,
      baseUrl: 'http://local.test',
      secret: 'receiver-test-secret',
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const receiverApp = () =>
    express()
      .use(
        '/dev-photo-uploads',
        express.raw({ type: () => true, limit: '15mb' }),
        localUploadReceiver(local, hasEligibleGrant),
      )
      .use(express.json())
      .use('/api/v1/recipes', createRecipesRouter(passThrough, local))
      .use(createErrorHandler(silentLogger()));

  const signAndRel = async (app: express.Express, auth: string, id: string) => {
    const s = await request(app)
      .post(`/api/v1/recipes/${id}/photos/sign`)
      .set('Authorization', auth)
      .send({ photoId: 'p1' });
    expect(s.status).toBe(201);
    const u = new URL(s.body.upload.url);
    return `${u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${u.search}`;
  };

  it('truncated JPEG/PNG and CRC-corrupt PNG are rejected; valid PNG round-trips', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const app = receiverApp();
    const png = buildPng();
    const jpeg = buildJpeg();

    // Truncated JPEG — no EOI.
    let rel = await signAndRel(app, auth, id);
    let res = await request(app)
      .post(rel)
      .attach('file', jpeg.subarray(0, jpeg.length - 4), {
        filename: 't.jpg',
        contentType: 'image/jpeg',
      });
    expect(res.status).toBe(422);

    // Truncated PNG — missing IEND + trailing bytes.
    rel = await signAndRel(app, auth, id);
    res = await request(app)
      .post(rel)
      .attach('file', png.subarray(0, png.length - 10), {
        filename: 't.png',
        contentType: 'image/png',
      });
    expect(res.status).toBe(422);

    // Corrupt PNG — flipped byte inside IDAT data breaks the CRC.
    rel = await signAndRel(app, auth, id);
    const corrupt = Buffer.from(png);
    corrupt[8 + 12 + 8 + 4] = corrupt[8 + 12 + 8 + 4]! ^ 0xff; // inside IDAT data region
    res = await request(app)
      .post(rel)
      .attach('file', corrupt, { filename: 'c.png', contentType: 'image/png' });
    expect(res.status).toBe(422);

    // Valid PNG stores the exact bytes.
    rel = await signAndRel(app, auth, id);
    res = await request(app)
      .post(rel)
      .attach('file', png, { filename: 'ok.png', contentType: 'image/png' });
    expect(res.status).toBe(201);
    const publicId = decodeURIComponent(rel.split('/dev-photo-uploads/')[1]!.split('?')[0]!);
    await expect(local.readAsset(publicId)).resolves.toEqual(png);
  });

  it('structurally-plausible but undecodable/unsupported fixtures are all rejected', async () => {
    const { userId, auth } = await makeUser();
    const recipe = await createRecipe(userId, payload());
    const id = recipe.recipe._id.toString();
    const app = receiverApp();
    const rel = await signAndRel(app, auth, id);
    const publicId = decodeURIComponent(rel.split('/dev-photo-uploads/')[1]!.split('?')[0]!);

    const ihdrOnlyPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk(
        'IHDR',
        (() => {
          const h = Buffer.alloc(13);
          h.writeUInt32BE(1, 0);
          h.writeUInt32BE(1, 4);
          h[8] = 8;
          h[9] = 2;
          return h;
        })(),
      ),
      pngChunk('IEND', Buffer.alloc(0)), // NO IDAT — undecodable
    ]);
    // RIFF<size=12>WEBP + VP8X chunk with len 0 → empty image data.
    const webpVp8xOnly = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.from([12, 0, 0, 0]),
      Buffer.from('WEBP'),
      Buffer.from('VP8X'),
      Buffer.from([0, 0, 0, 0]),
    ]);
    // ISO-BMFF with ONLY a valid ftyp box (16B: size+type+major+minor).
    const heicFtypOnly = Buffer.concat([
      Buffer.from([0, 0, 0, 16]),
      Buffer.from('ftyp'),
      Buffer.from('heic'),
      Buffer.from([0, 0, 0, 0]),
    ]);

    // Duplicate IHDR — pngjs 3.4.0 decodes the LAST IHDR it sees, so a
    // benign first IHDR (1×1) + hostile second (9000×9000) would bypass
    // the dimension bounds if duplicates were admitted. Confirmed
    // empirically: pngjs decoded this at 9000×9000 / 324 MB.
    const dupIhdrPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      pngChunk(
        'IHDR',
        (() => {
          const h = Buffer.alloc(13);
          h.writeUInt32BE(1, 0);
          h.writeUInt32BE(1, 4);
          h[8] = 8;
          h[9] = 2;
          return h;
        })(),
      ),
      pngChunk(
        'IHDR',
        (() => {
          const h = Buffer.alloc(13);
          h.writeUInt32BE(9000, 0);
          h.writeUInt32BE(9000, 4);
          h[8] = 8;
          h[9] = 2;
          return h;
        })(),
      ),
      pngChunk(
        'IDAT',
        Buffer.from([0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0, 0, 0x03, 0x01, 0x01, 0]),
      ),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);

    const fixtures: Array<[string, Buffer]> = [
      ['jpeg-soi-eoi-only', Buffer.from([0xff, 0xd8, 0xff, 0xd9])],
      ['jpeg-decodable-but-unsupported', buildJpeg()], // PNG-only seam
      ['png-ihdr-iend-no-idat', ihdrOnlyPng],
      ['png-duplicate-ihdr', dupIhdrPng],
      ['gif-header-trailer-only', Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00\x3b', 'latin1')],
      ['webp-empty-vp8x', webpVp8xOnly],
      ['heic-ftyp-only', heicFtypOnly],
      ['png-oversized-dims', buildPng({ width: 9000, height: 9000 })], // decode bounds
    ];
    for (const [name, bytes] of fixtures) {
      const res = await request(app)
        .post(rel)
        .attach('file', bytes, { filename: name, contentType: 'application/octet-stream' });
      expect({ name, status: res.status }).toEqual({ name, status: 422 });
    }
    // Nothing was ever written — register cannot attach absent bytes.
    await expect(local.readAsset(publicId)).resolves.toBeNull();
    const reg = await request(app)
      .post(`/api/v1/recipes/${id}/photos`)
      .set('Authorization', auth)
      .send({ photoId: 'p1', publicId, baseRev: 1 });
    expect(reg.status).toBe(422);
    expect(reg.body.error.code).toBe('PHOTO_UPLOAD_INVALID');
  });
});

describe('★★★E4B.r6 multipart binary preservation (P2)', () => {
  it('boundary-like bytes inside file content are NEVER treated as delimiters', () => {
    const boundary = 'XtestBOUNDARY42';
    const marker = `--${boundary}`;
    const fileBytes = Buffer.from(
      `\x89PNG fake\r\n` +
        `\n${marker}\r\nlf-only-open` + // LF-only line → data (strict CRLF)
        `\n${marker}--\r\nlf-only-close` + // LF-only closing → data
        `\r\n${marker}EXTRA\r\nnot-a-delim` + // boundary + junk suffix → data
        `\r\n${marker}--junk` + // closing form + junk suffix → data (P2-02)
        `\r\n${marker}--\tjunk` + // closing + padding + junk → data
        `mid${marker}line` + // boundary not at line start → data
        `\r\n${marker.slice(0, -2)}` + // near-match (short) → data
        `\r\n--${boundary}`.slice(0, 5) + // partial `--` prefix → data
        'tail-bytes',
      'latin1',
    );
    const body = Buffer.concat([
      Buffer.from(
        `${marker}\r\ncontent-disposition: form-data; name="file"; filename="a.bin"\r\ncontent-type: application/octet-stream\r\n\r\n`,
        'latin1',
      ),
      fileBytes,
      Buffer.from(`\r\n${marker}--\r\n`, 'latin1'),
    ]);
    const part = parseMultipartFile(body, `multipart/form-data; boundary=${boundary}`);
    expect(part).not.toBeNull();
    expect(part!.data).toEqual(fileBytes); // byte-exact
    expect(part!.filename).toBe('a.bin');
  });

  it('missing file part → null; wrong field and non-multipart bodies rejected', () => {
    const body = Buffer.from(
      `--b1\r\ncontent-disposition: form-data; name="other"\r\n\r\nx\r\n--b1--\r\n`,
      'latin1',
    );
    expect(parseMultipartFile(body, 'multipart/form-data; boundary=b1')).toBeNull();
    expect(parseMultipartFile(Buffer.from('raw'), 'application/octet-stream')).toBeNull();
    expect(parseMultipartFile(Buffer.from('x'), 'multipart/form-data')).toBeNull();
  });

  it('HTTP: valid decodable PNG with a fake closing delimiter inside round-trips byte-identical', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'recipme-upl-'));
    const local = createLocalPhotoProvider({
      dir,
      baseUrl: 'http://local.test',
      secret: 'receiver-test-secret',
    });
    try {
      const app = express()
        .use(
          '/dev-photo-uploads',
          express.raw({ type: () => true, limit: '15mb' }),
          localUploadReceiver(local, hasEligibleGrant),
        )
        .use(express.json())
        .use('/api/v1/recipes', createRecipesRouter(passThrough, local))
        .use(createErrorHandler(silentLogger()));

      const { userId, auth } = await makeUser();
      const recipe = await createRecipe(userId, payload());
      const id = recipe.recipe._id.toString();
      const boundary = 'AuditBoundary';

      // Decodable PNG whose tEXt chunk carries the exact collisions:
      // `\r\n--AuditBoundary--junk` (invalid closing line) and LF-only
      // `\n--AuditBoundary\r\n` / `\n--AuditBoundary--\r\n` sequences —
      // ALL must be preserved as data under strict CRLF framing.
      const text = Buffer.from(
        `comment\x00payload \r\n--${boundary}--junk ` +
          `\n--${boundary}\r\nlf-only \n--${boundary}--\r\n` +
          `\r\n--${boundary} trailing`,
        'latin1',
      );
      const png = buildPng({ extraChunks: [pngChunk('tEXt', text)] });

      const s = await request(app)
        .post(`/api/v1/recipes/${id}/photos/sign`)
        .set('Authorization', auth)
        .send({ photoId: 'p1' });
      const u = new URL(s.body.upload.url);
      const rel = `${u.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${u.search}`;
      const publicId = decodeURIComponent(u.pathname.replace(/^.*\/dev-photo-uploads\//, ''));

      // Manually-built envelope — the boundary is fully controlled.
      const envelope = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="p.png"\r\ncontent-type: image/png\r\n\r\n`,
          'latin1',
        ),
        png,
        Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
      ]);
      const up = await request(app)
        .post(rel)
        .set('content-type', `multipart/form-data; boundary=${boundary}`)
        .send(envelope);
      expect(up.status).toBe(201);
      await expect(local.readAsset(publicId)).resolves.toEqual(png);

      const reg = await request(app)
        .post(`/api/v1/recipes/${id}/photos`)
        .set('Authorization', auth)
        .send({ photoId: 'p1', publicId, baseRev: 1 });
      expect(reg.status).toBe(201);
      const photoUrl = new URL(reg.body.recipe.photos[0].url as string);
      const got = await request(app)
        .get(
          `${photoUrl.pathname.replace(/^.*\/dev-photo-uploads/, '/dev-photo-uploads')}${photoUrl.search}`,
        )
        .buffer(true)
        .parse((_res, cb) => {
          const chunks: Buffer[] = [];
          _res.on('data', (d: Buffer) => chunks.push(d));
          _res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(got.status).toBe(200);
      expect(got.body).toEqual(png); // byte-identical upload → register → GET
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
