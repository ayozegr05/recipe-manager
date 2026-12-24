// Deterministic uuids + real SHA-256 content hashes — the per-suite
// convention shared with migration-journal/create-intents tests.
let mockUuid = 0;
jest.mock('expo-crypto', () => {
  const actual = jest.requireActual('expo-crypto');
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- jest.mock factories cannot use imports
  const { createHash, randomFillSync } = require('crypto');
  const fill = (n: number) => {
    const b = new Uint8Array(n);
    randomFillSync(b);
    return b;
  };
  return {
    ...actual,
    randomUUID: () => `uuid-${++mockUuid}`,
    getRandomBytes: (n: number) => fill(n),
    getRandomBytesAsync: async (n: number) => fill(n),
    digestStringAsync: async (_algorithm: string, data: string) =>
      createHash('sha256').update(data).digest('hex'),
  };
});

import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import { createMigrationJournal, migrationJournalKey } from '../migration-journal';
import type { MigrationEngine, MigrationPhotoDeps } from '../migration-engine';
import { createMigrationEngine } from '../migration-engine';
import type { LocalRecipe } from '../../recipes/data/local-recipe';
import {
  createLocalRecipeStore,
  LOCAL_RECIPES_STORAGE_KEY,
  type RecipeStore,
} from '../../recipes/lib/local-recipe-store';
import {
  createRemoteRecipeStore,
  type RemoteOwner,
  type RemoteRecipeStore,
} from '../../recipes/lib/remote-recipe-store';
import { createFavoritesStore } from '../../recipes/lib/favorites-store';
import type { CallOptions, RecipesApi } from '../../recipes/lib/sync-client';

/**
 * Phase 4D.6 — photo transfer for the migration engine (design §6).
 * Deterministic coverage of the sign→upload→register lifecycle with
 * per-step authorization, attempt binding, late-register reconcile,
 * byte provenance end-to-end, dev transcode compatibility, abort
 * interleavings and restart recovery — promise gates/barriers only,
 * never real timers.
 */

const OWNER: RemoteOwner = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };

import {
  bytesOf,
  fakeTransfer,
  makePhotoRecipe,
  memoryStaging,
  sha256Hex,
  type FakeTransfer,
  type MemoryStaging,
} from '@/test-utils/photo-transfer-test-utils';

interface Harness {
  storage: ReturnType<typeof memoryStorage>;
  backend: FakeRecipesBackend;
  seam: ReturnType<typeof ownerSeam>;
  journal: ReturnType<typeof createMigrationJournal>;
  localStore: RecipeStore;
  remoteStore: RemoteRecipeStore;
  favorites: ReturnType<typeof createFavoritesStore>;
  engine: MigrationEngine;
  ft: FakeTransfer;
  ms: MemoryStaging;
}

async function setup(opts?: {
  transcode?: ((input: { snapshotRef: string }) => Promise<Uint8Array>) | null;
  now?: () => number;
}): Promise<Harness> {
  const storage = memoryStorage();
  const backend = new FakeRecipesBackend();
  const seam = ownerSeam(OWNER);
  const api: RecipesApi = {
    list: (b, o) => backend.list(b, o),
    syncHead: (b, o) => backend.syncHead(b, o),
    changes: (b, s, o) => backend.changes(b, s, o),
    get: (b, id, o) => backend.get(b, id, o),
    create: (b, body, o) => backend.create(b, body, o as CallOptions),
    update: (b, id, body, o) => backend.update(b, id, body, o),
    remove: (b, id, o) => backend.remove(b, id, o),
  };
  const journal = createMigrationJournal(storage, OWNER.userId);
  const localStore = createLocalRecipeStore(storage);
  const remoteStore = createRemoteRecipeStore({
    api,
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
  });
  const favorites = createFavoritesStore(storage);
  const ms = memoryStaging();
  const ft = fakeTransfer(backend, ms);
  const photosDeps: MigrationPhotoDeps = {
    transfer: ft.transfer,
    staging: ms.staging,
    sha256: async (bytes) => sha256Hex(bytes),
    ...(opts?.transcode ? { transcodeToPng: opts.transcode } : {}),
    ...(opts?.now ? { now: opts.now } : {}),
  };
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage,
    isOwner: seam.isOwner,
    photos: photosDeps,
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return { storage, backend, seam, journal, localStore, remoteStore, favorites, engine, ft, ms };
}

/** Process-death simulation — same storage/backend, fresh instances. */
async function restart(h: Harness): Promise<Harness> {
  const backend = h.backend;
  const seam = ownerSeam(OWNER);
  const api: RecipesApi = {
    list: (b, o) => backend.list(b, o),
    syncHead: (b, o) => backend.syncHead(b, o),
    changes: (b, s, o) => backend.changes(b, s, o),
    get: (b, id, o) => backend.get(b, id, o),
    create: (b, body, o) => backend.create(b, body, o as CallOptions),
    update: (b, id, body, o) => backend.update(b, id, body, o),
    remove: (b, id, o) => backend.remove(b, id, o),
  };
  const journal = createMigrationJournal(h.storage, OWNER.userId);
  const localStore = createLocalRecipeStore(h.storage);
  const remoteStore = createRemoteRecipeStore({
    api,
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner: OWNER,
    storage: h.storage,
  });
  const favorites = createFavoritesStore(h.storage);
  const ms = h.ms; // the filesystem survives process death
  const ft = fakeTransfer(backend, ms);
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage: h.storage,
    isOwner: seam.isOwner,
    photos: {
      transfer: ft.transfer,
      staging: ms.staging,
      sha256: async (bytes) => sha256Hex(bytes),
    },
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return { ...h, seam, journal, localStore, remoteStore, favorites, engine, ft };
}

async function seed(
  h: Harness,
  entries: { recipe: LocalRecipe; files: { fileName: string; bytes: Uint8Array }[] }[],
): Promise<void> {
  for (const e of entries) {
    await h.localStore.save(e.recipe);
    for (const f of e.files) h.ms.originals.set(f.fileName, f.bytes);
  }
}

const journalDoc = (h: Harness) => h.journal.snapshot().doc!;
const entryOf = (h: Harness, seq: number) => journalDoc(h).run!.entries.find((e) => e.seq === seq)!;
const photoOf = (h: Harness, seq: number, photoId: string) =>
  entryOf(h, seq).photos!.find((p) => p.photoId === photoId)!;
const localFileOf = (h: Harness) => JSON.parse(h.storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);

async function waitFor(cond: () => boolean, ticks = 200): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('waitFor timed out');
}

beforeEach(() => {
  mockUuid = 0;
});

// ─── Happy path + provenance (E4D.11-photos, §6 step 1–4) ───────────

describe('photo transfer happy path + provenance binding', () => {
  it('sign→upload→register completes: entry done, proof durable with exact byte binding', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    await h.engine.startMigration();

    const entry = entryOf(h, 0);
    expect(entry.status).toBe('done');
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('registered');

    // The provider received EXACTLY the original bytes (no transcode).
    const [serverDoc] = [...h.backend.docs.values()];
    const subdoc = serverDoc.photos.find((p) => p.id === `${a.recipe.id}-p1`)!;
    const assetBytes = h.backend.providerAssets.get(subdoc.publicId)!;
    expect(Buffer.from(assetBytes).equals(Buffer.from(a.files[0]!.bytes))).toBe(true);

    // The durable proof binds original-hash == upload-hash (no transform).
    const proofs = localFileOf(h).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(1);
    const proof = proofs[0];
    expect(proof.fileName).toBe(a.files[0]!.fileName);
    expect(proof.localContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(proof.uploadContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(proof.ownerId).toBe(OWNER.userId);
    expect(proof.localId).toBe(a.recipe.id);
    expect(proof.recipeId).toBe(serverDoc.id);
    expect(proof.remotePhotoId).toBe(`${a.recipe.id}-p1`);
    expect(proof.publicId).toBe(subdoc.publicId);
    expect(proof.runId).toBe(journalDoc(h).run!.id);
    expect(proof.entrySeq).toBe(0);

    // The local record is released only AFTER the register confirmed.
    expect(localFileOf(h).recipes).toHaveLength(0);
    // The original file bytes are untouched on disk.
    expect(h.ms.originals.get(a.files[0]!.fileName)).toBe(a.files[0]!.bytes);
    // Staging blobs discarded once the attempt resolved.
    expect(h.ms.blobs.size).toBe(0);
  });

  it('E4D.11: multi-photo — baseRev advances off each echo, registers fence on the new rev', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 2);
    await seed(h, [a]);
    await h.engine.startMigration();

    expect(entryOf(h, 0).status).toBe('done');
    expect(h.ft.calls.register).toHaveLength(2);
    const [first, second] = h.ft.calls.register;
    // The first register fences on the create echo rev; the second on
    // the first register's echo rev — strictly advancing (§6).
    expect(second!.baseRev).toBeGreaterThan(first!.baseRev);
    const proofs = localFileOf(h).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(2);
  });

  it('E4D.72: production path (no transcode dep) sends the original JPEG bytes verbatim', async () => {
    const h = await setup(); // no transcode — the production configuration
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    const upload = h.ft.calls.upload[0]!;
    expect(Buffer.from(upload.bytes).equals(Buffer.from(a.files[0]!.bytes))).toBe(true);
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    const attempt = photo.attempts!.find((x) => x.publicId === photo.publicId)!;
    expect(attempt.uploadContentHash).toBe(attempt.localContentHash);
  });
});

// ─── Format compatibility (E4D.71, E4D.72) ───────────────────────────

describe('dev transcode compatibility (E4D.71/E4D.72)', () => {
  it('E4D.71: transcode active — PNG payload uploaded, JPEG original untouched, hashes diverge honestly', async () => {
    let harness: Harness | null = null;
    harness = await setup({
      transcode: async ({ snapshotRef }) => {
        const staged = await harness!.ms.staging.readStaged(snapshotRef);
        return bytesOf(`PNG:${Buffer.from(staged!).toString('utf8')}`);
      },
    });
    const h = harness;
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    const upload = h.ft.calls.upload[0]!;
    const uploadedText = Buffer.from(upload.bytes).toString('utf8');
    expect(uploadedText.startsWith('PNG:')).toBe(true);
    // The original file is byte-identical — never modified.
    expect(Buffer.from(h.ms.originals.get(a.files[0]!.fileName)!).toString('utf8')).toBe(
      `jpeg-bytes-of-${a.recipe.id}-photo-0`,
    );
    const proofs = localFileOf(h).migrationPhotoProofs ?? [];
    expect(proofs[0].localContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(proofs[0].uploadContentHash).not.toBe(proofs[0].localContentHash);
    expect(proofs[0].uploadContentHash).toBe(sha256Hex(upload.bytes));
  });

  it('E4D.71: transcode failure — photo pending + unsupported-format, recipe migrates, file intact', async () => {
    const h = await setup({
      transcode: async () => {
        throw new Error('manipulator unavailable');
      },
    });
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    await h.engine.startMigration();
    // The recipe create is NOT rolled back — entry holds in photos.
    expect([...h.backend.docs.values()]).toHaveLength(1);
    expect(entryOf(h, 0).status).toBe('photos');
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('pending');
    expect(photo.lastError?.code).toBe('unsupported-format');
    // Zero upload/register traffic for these bytes.
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    // The local record + file are fully intact.
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    // "Finalizar sin fotos" proceeds normally (E4D.72).
    await h.engine.finishWithoutPhotos(0);
    expect(entryOf(h, 0).status).toBe('done');
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
  });
});

// ─── Upload/register failure + uncertainty (E4D.43, E4D.44) ─────────

describe('failure honesty (E4D.43/E4D.44)', () => {
  it('E4D.43: upload transport failure — photo pending, entry photos, create NOT rolled back', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.uploadFailTimes = 1;
    await h.engine.startMigration();
    expect([...h.backend.docs.values()]).toHaveLength(1); // recipe stays
    expect(entryOf(h, 0).status).toBe('photos');
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('pending');
    expect(photo.lastError?.code).toBe('upload-uncertain');
    expect(h.ft.calls.register).toHaveLength(0);
    // Local record + file intact; no proof minted.
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
  });

  it('E4D.43: a later drive recovers after the transient failure', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.uploadFailTimes = 1;
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('pending');
    await h.engine.drive();
    expect(entryOf(h, 0).status).toBe('done');
    expect(localFileOf(h).migrationPhotoProofs).toHaveLength(1);
  });

  it('E4D.44: register response lost — probe finds the subdoc → registered, zero extra register', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerUncertainTimes = 1;
    await h.engine.startMigration();
    // The commit landed server-side; the journal holds register-dispatched.
    expect(entryOf(h, 0).status).toBe('photos');
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('register-dispatched');
    expect(h.ft.calls.register).toHaveLength(1);
    const [serverDoc] = [...h.backend.docs.values()];
    expect(serverDoc.photos).toHaveLength(1);

    await h.engine.drive();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).status).toBe('done');
    // Exactly ONE register ever dispatched — the probe attributed the landing.
    expect(h.ft.calls.register).toHaveLength(1);
    expect(localFileOf(h).migrationPhotoProofs).toHaveLength(1);
  });

  it('E4D.44: probe absent — re-sign fresh generation and complete normally', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // The register NEVER lands server-side (network failure before commit).
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('register-dispatched');
    expect([...h.backend.docs.values()][0]!.photos).toHaveLength(0);

    h.ft.gates.registerFailWith = null;
    await h.engine.drive();
    expect(entryOf(h, 0).status).toBe('done');
    // Two signs (original + re-sign), two registers total.
    expect(h.ft.calls.sign.length).toBeGreaterThanOrEqual(2);
    expect(h.ft.calls.register).toHaveLength(2);
    // The second register carries a DIFFERENT generation.
    expect(h.ft.calls.register[0]!.publicId).not.toBe(h.ft.calls.register[1]!.publicId);
  });
});

// ─── Late registration + orphan assets (E4D.60, E4D.47) ─────────────

describe('late registration reconcile (E4D.60/E4D.47)', () => {
  it('E4D.60: re-GET sees the original late commit — registered at ORIGINAL generation, zero extra dispatch', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Response lost — but the commit lands LATE (after the first probe).
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const originalPublicId = h.ft.calls.register[0]!.publicId;
    h.ft.gates.registerFailWith = null;

    // The original register commits LATE — server-side, behind the
    // client's back — but only after the first probe will miss it.
    // Simulate: commit manually via the backend before the re-sign's
    // re-GET (the second probe). We interleave by hooking the FIRST
    // getRecipe to still show absent, then land the commit.
    const originalGet = h.ft.transfer.getRecipe;
    let gets = 0;
    h.ft.transfer.getRecipe = async (input) => {
      gets += 1;
      if (gets === 2) {
        // The late commit lands between the first probe and the re-GET.
        const [doc] = [...h.backend.docs.values()];
        const grants = h.backend.photoGrants.get(doc.id) ?? [];
        const grant = grants.find((g) => g.publicId === originalPublicId);
        if (grant) grant.status = 'pending'; // never retired in this interleaving-free world
        h.backend.providerAssets.set(originalPublicId, bytesOf('x'));
        // Force-register server-side as the original generation.
        doc.photos.push({
          id: `${a.recipe.id}-p1`,
          url: 'https://provider.test/assets/x',
          publicId: originalPublicId,
          provider: 'local',
        });
        doc.rev += 1;
      }
      return originalGet(input);
    };

    await h.engine.drive();
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('registered');
    expect(photo.registeredGeneration).toBe(originalPublicId.split('/').pop());
    // Zero register dispatches beyond the original one.
    expect(h.ft.calls.register).toHaveLength(1);
    expect(entryOf(h, 0).status).toBe('done');
  });

  it('E4D.60b: foreign publicId on the subdoc — entry review, never overwritten', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    h.ft.gates.registerFailWith = null;
    // A FOREIGN generation owns the photoId server-side.
    const [doc] = [...h.backend.docs.values()];
    doc.photos.push({
      id: `${a.recipe.id}-p1`,
      url: 'https://provider.test/assets/foreign',
      publicId: `recipme/aaaaaaaaaaaaaaaaaaaaaaaa/${doc.id}/${a.recipe.id}-p1/gen-foreign`,
      provider: 'local',
    });
    await h.engine.drive();
    expect(entryOf(h, 0).status).toBe('review');
    expect(entryOf(h, 0).lastError?.code).toBe('foreign-photo-subdoc');
    // The foreign subdoc is untouched; the local record survives.
    expect(doc.photos[0]!.publicId).toContain('gen-foreign');
    expect(localFileOf(h).recipes).toHaveLength(1);
  });

  it('E4D.47: signed-uploaded-never-registered orphan stays unreferenced; re-sign retires the grant', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Upload lands, register never dispatches (abort-free failure).
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    const firstPublicId = h.ft.calls.register[0]!.publicId;
    expect(h.backend.providerAssets.has(firstPublicId)).toBe(true);
    h.ft.gates.registerFailWith = null;
    await h.engine.drive();
    expect(entryOf(h, 0).status).toBe('done');
    // The first generation's grant was retired by the re-sign — it can
    // never re-register: a direct replay hits PHOTO_GENERATION_RETIRED.
    const [doc] = [...h.backend.docs.values()];
    const grants = h.backend.photoGrants.get(doc.id) ?? [];
    const first = grants.find((g) => g.publicId === firstPublicId);
    expect(first == null || first.status !== 'pending').toBe(true);
    expect(() =>
      h.backend.registerPhoto(doc.id, {
        photoId: `${a.recipe.id}-p1`,
        publicId: firstPublicId,
        baseRev: doc.rev,
      }),
    ).toThrow();
  });

  it('E4D.61: repeated PHOTO_GENERATION_RETIRED — attempt cap reached, no infinite re-sign', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Force every register to hit RETIRED by pre-retiring grants.
    const realSign = h.ft.transfer.sign;
    h.ft.transfer.sign = async (input) => {
      const grant = await realSign(input);
      const grants = h.backend.photoGrants.get(input.recipeId) ?? [];
      for (const g of grants) if (g.publicId === grant.publicId) g.status = 'retired';
      return grant;
    };
    await h.engine.startMigration();
    // Never a hot retry loop: each drive produces exactly ONE sign —
    // the attempt cap is reached across drives, never in a spin.
    expect(h.ft.calls.sign).toHaveLength(1);
    await h.engine.drive();
    expect(h.ft.calls.sign).toHaveLength(2);
    await h.engine.drive();
    expect(h.ft.calls.sign).toHaveLength(3);
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('pending');
    expect(photo.lastError?.code).toBe('attempts-exhausted');
    expect(entryOf(h, 0).status).toBe('photos');
    // A further drive does not sign again — the loop is bounded.
    await h.engine.drive();
    expect(h.ft.calls.sign).toHaveLength(3);
  });
});

// ─── Authorization interleavings (E4D.75, E4D.76) ───────────────────

describe('per-step authorization + abort (E4D.75/E4D.76)', () => {
  it('E4D.75: abort between sign and upload — zero upload/register, photo stays journaled', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Hold the upload so the abort lands while it is in-flight-waiting.
    h.ft.gates.holdUploads = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.ft.heldUploads.length === 1);
    // Abort BEFORE the upload completes — the signal detaches the waiter.
    await h.engine.abortMigration();
    await waitFor(() => entryOf(h, 0).status === 'photos');
    // Release the underlying operation — the bytes land server-side.
    h.ft.heldUploads[0]!.finish('ok');
    await started.catch(() => {});
    await waitFor(() => journalDoc(h).run!.abortedAt != null);
    // ZERO register dispatches for the revoked run.
    expect(h.ft.calls.register).toHaveLength(0);
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('pending');
    // Local record + file intact; entry NEVER auto-cleans for an aborted run.
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(entryOf(h, 0).status).toBe('photos');
  });

  it('E4D.76: abort mid-upload — bytes still land; reconcile records evidence, never cleanup', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.holdUploads = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.ft.heldUploads.length === 1);
    const uploadPublicId = h.ft.heldUploads[0]!.input.fields.public_id!;
    await h.engine.abortMigration();
    // The detached upload completes server-side AFTER the abort.
    h.ft.heldUploads[0]!.finish('ok');
    await started.catch(() => {});
    await waitFor(() => journalDoc(h).run!.abortedAt != null);
    // The bytes landed but zero register went out — the asset is an
    // unreferenced orphan; the entry stays photos, record+files intact.
    expect(h.backend.providerAssets.has(uploadPublicId)).toBe(true);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    // The post-abort hold is total for THIS run — resume is refused;
    // recovery is a NEW explicit run (4D.5 doctrine), which completes.
    await expect(h.engine.resumeMigration()).rejects.toMatchObject({
      name: 'MigrationJournalError',
    });
    expect(entryOf(h, 0).status).toBe('photos');
    h.ft.gates.holdUploads = false; // the new run's transfers flow freely
    const again = await h.engine.startMigration();
    expect(again.status).toBe('started');
    expect(journalDoc(h).run!.entries.some((e) => e.status === 'done')).toBe(true);
  });

  it('E4D.76b: post-abort reconcile records the late landing as evidence — entry never advances', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Register response lost — the commit lands server-side; the photo
    // holds register-dispatched, then the user aborts.
    h.ft.gates.registerUncertainTimes = 1;
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    await h.engine.abortMigration();
    // A post-abort drive may probe (read-only) — the landing is
    // journaled as TRUTH but the entry never leaves photos and no
    // cleanup ever runs for the aborted run.
    await h.engine.drive();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(1);
    expect(h.ft.calls.register).toHaveLength(1); // zero re-dispatch
  });

  it('E4D.75c: veto on the reconcile re-sign — zero sign traffic for a revoked run', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const signsBefore = h.ft.calls.sign.length;
    await h.engine.abortMigration();
    h.ft.gates.registerFailWith = null;
    await h.engine.drive();
    // The probe is read-only and allowed, but the re-sign is a WRITE —
    // vetoed absolutely for the revoked run.
    expect(h.ft.calls.sign).toHaveLength(signsBefore);
    expect(h.ft.calls.upload).toHaveLength(1); // only the original
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
  });

  it('E4D.75b: abort between upload and register — zero register dispatches', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Interleave: abort exactly after the upload completes, before the
    // register authorize gate — use a hook on the upload transport.
    const realUpload = h.ft.transfer.upload;
    h.ft.transfer.upload = async (input) => {
      await realUpload(input);
      await h.engine.abortMigration();
    };
    await h.engine.startMigration();
    expect(h.ft.calls.register).toHaveLength(0);
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('pending');
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).recipes).toHaveLength(1);
  });
});

// ─── Byte substitution (§6 provenance) ───────────────────────────────

describe('byte provenance under substitution', () => {
  it('source-byte substitution after staging — migration binds the SNAPSHOT bytes, not the mutated file', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Substitute the original bytes mid-flight: the snapshot was staged
    // from the ORIGINAL content, so the upload/proof must bind that.
    const realSign = h.ft.transfer.sign;
    h.ft.transfer.sign = async (input) => {
      const grant = await realSign(input);
      // The user re-imports/replaces the photo file bytes NOW.
      h.ms.originals.set(a.files[0]!.fileName, bytesOf('substituted-bytes'));
      return grant;
    };
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    const upload = h.ft.calls.upload[0]!;
    // The uploaded bytes are the ORIGINAL ones, not the substitution.
    expect(Buffer.from(upload.bytes).toString('utf8')).toBe(`jpeg-bytes-of-${a.recipe.id}-photo-0`);
    const proof = localFileOf(h).migrationPhotoProofs[0];
    expect(proof.localContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(proof.localContentHash).not.toBe(sha256Hex(bytesOf('substituted-bytes')));
  });

  it('upload-payload tampering before the handoff — provenance break, no proof, file retained', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Tamper the staged payload BEFORE the drive reaches the upload.
    const realSign = h.ft.transfer.sign;
    h.ft.transfer.sign = async (input) => {
      const grant = await realSign(input);
      for (const key of [...h.ms.blobs.keys()]) {
        if (key.startsWith('mgu') || key.startsWith('mgs')) {
          h.ms.blobs.set(key, bytesOf('evil-payload'));
        }
      }
      return grant;
    };
    await h.engine.startMigration();
    // Zero upload traffic — the pre-handoff re-hash caught the break.
    expect(h.ft.calls.upload).toHaveLength(0);
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.lastError?.code).toBe('provenance-undemonstrable');
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
    expect(localFileOf(h).recipes).toHaveLength(1);
  });

  it('upload-payload tampering mid-read — the post-upload re-hash refuses provenance', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.tamperPayloadAfterRead = true;
    await h.engine.startMigration();
    // The transport read happened, but the end-state differs — the
    // association cannot be demonstrated: no proof, photo retained.
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.lastError?.code).toBe('provenance-undemonstrable');
    expect(h.ft.calls.register).toHaveLength(0);
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).recipes).toHaveLength(1);
  });
});

// ─── Proof ordering + restart recovery (§6, E4D.44) ─────────────────

describe('proof persistence ordering + restart recovery', () => {
  it('proof write failure — the photo NEVER marks registered and the entry never advances', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const realAppend = h.localStore.appendMigrationPhotoProof;
    let failOnce = true;
    h.localStore.appendMigrationPhotoProof = (proof) => {
      if (failOnce) {
        failOnce = false;
        return Promise.reject(new Error('partition write failed'));
      }
      return realAppend.call(h.localStore, proof);
    };
    await h.engine.startMigration();
    // The register landed server-side but no proof is durable — the
    // entry must NOT reach cleanup/done.
    expect(entryOf(h, 0).status).toBe('photos');
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
    expect(localFileOf(h).recipes).toHaveLength(1);
    // Recovery: the reconcile redrives — proof lands, then registered.
    await h.engine.drive();
    expect(entryOf(h, 0).status).toBe('done');
    expect(localFileOf(h).migrationPhotoProofs).toHaveLength(1);
    // Exactly one register — the reconcile never re-dispatched.
    expect(h.ft.calls.register).toHaveLength(1);
  });

  it('the proof is durable BEFORE the entry may reach cleanup', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Observe the ordering: at the moment the entry first leaves
    // `photos` the partition file must already carry the proof.
    let proofPresentAtCleanup = false;
    const realUpdate = h.journal.updateEntry;
    h.journal.updateEntry = (runId, seq, patch, opts) => {
      if (patch.status === 'cleanup') {
        const file = localFileOf(h);
        proofPresentAtCleanup = (file.migrationPhotoProofs ?? []).length === 1;
      }
      return realUpdate.call(h.journal, runId, seq, patch, opts);
    };
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    expect(proofPresentAtCleanup).toBe(true);
  });

  it('restart with register-dispatched — recovery reconciles by exact attempt identity', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerUncertainTimes = 1;
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');

    // Process death — fresh instances over the same storage; staging survives.
    const h2 = await restart(h);
    // Zero automatic traffic before the explicit resume.
    expect(h2.ft.calls.register).toHaveLength(0);
    await h2.engine.resumeMigration();
    expect(entryOf(h2, 0).status).toBe('done');
    expect(localFileOf(h2).migrationPhotoProofs).toHaveLength(1);
    // Zero NEW registers across the restart — the probe attributed.
    expect(h.ft.calls.register.length + h2.ft.calls.register.length).toBe(1);
  });

  it('restart after proof write but before registered marking — dedupe, no duplicate proof', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Crash injection: block the journal write that marks registered.
    const realUpdate = h.journal.updateEntry;
    let blockOnce = true;
    h.journal.updateEntry = (runId, seq, patch, opts) => {
      const photosPatch = patch.photos as { state?: string }[] | undefined;
      if (blockOnce && photosPatch?.some((p) => p.state === 'registered')) {
        blockOnce = false;
        throw Object.assign(new Error('process death'), { name: 'CrashError' });
      }
      return realUpdate.call(h.journal, runId, seq, patch, opts);
    };
    await h.engine.startMigration().catch(() => {});
    // The proof landed; the journal still shows register-dispatched.
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(1);
    const h2 = await restart(h);
    await h2.engine.resumeMigration();
    expect(entryOf(h2, 0).status).toBe('done');
    // Still exactly ONE proof — identity dedupe, never duplicated.
    expect(localFileOf(h2).migrationPhotoProofs).toHaveLength(1);
  });
});

// ─── Protected missing file (§13 risk table) ─────────────────────────

describe('protected file missing at the photo stage', () => {
  it('entry → review, never silently sin fotos, nothing deleted', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ms.originals.delete(a.files[0]!.fileName); // foreign/manual deletion
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('review');
    expect(entryOf(h, 0).lastError?.code).toBe('protected-photo-missing');
    expect(h.ft.calls.sign).toHaveLength(0);
    expect(localFileOf(h).recipes).toHaveLength(1);
  });
});

// ─── Audit remediation regressions (P1/P2) ───────────────────────────
// P1: revalidation at the REAL handoff — abort landing in the async
// window between the first authorization check and the transport call
// must veto a not-yet-dispatched sign/upload/register.
// P2: no byte crosses the wire without its durable attempt binding;
// staging blobs are retained exactly while a register-dispatched
// reconcile may need them and discarded once they can back nothing.

describe('P1 — handoff revalidation under abort interleavings', () => {
  it('abort during the pre-upload provenance proof → zero upload, entry never advances', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Hold every staged-read of the provenance demonstration — the
    // abort lands inside that async window, AFTER the first authorize.
    const realRead = h.ms.staging.readStaged;
    const resolvers: Array<() => void> = [];
    let gating = true;
    h.ms.staging.readStaged = ((key: string) => {
      if (gating) {
        return new Promise((resolve) => {
          resolvers.push(() => resolve(realRead(key)));
        });
      }
      return realRead(key);
    }) as typeof realRead;
    const started = h.engine.startMigration();
    await waitFor(() => resolvers.length > 0);
    expect(h.ft.calls.sign).toHaveLength(1); // sign already dispatched
    await h.engine.abortMigration();
    gating = false;
    resolvers.forEach((r) => r());
    h.ms.staging.readStaged = realRead;
    await started.catch(() => {});
    await waitFor(() => journalDoc(h).run!.abortedAt != null);
    // The upload was NOT yet dispatched when the abort landed — vetoed.
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
  });

  it('abort while register-dispatched persists → zero register, entry never advances', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // The register-dispatched journal write passes its guards with the
    // run still alive, then parks INSIDE the storage write — the abort
    // lands while the persist is in flight; the write commits after.
    const realSetItem = h.storage.setItem;
    const realUpdate = h.journal.updateEntry;
    const resolvers: Array<() => void> = [];
    let armStorage = false;
    h.storage.setItem = (async (key: string, value: string) => {
      if (armStorage) {
        armStorage = false;
        await new Promise<void>((r) => resolvers.push(r));
      }
      return realSetItem(key, value);
    }) as typeof realSetItem;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { state?: string }[] };
      if (
        Array.isArray(patch.photos) &&
        patch.photos.some((p) => p.state === 'register-dispatched')
      ) {
        armStorage = true;
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    const started = h.engine.startMigration();
    await waitFor(() => resolvers.length > 0);
    // The persist is mid-flight — the abort lands NOW. The controller
    // fires synchronously (the veto), but the abortRun journal write
    // queues behind the in-flight persist — fire without awaiting,
    // release the persist, then await.
    const aborting = h.engine.abortMigration();
    resolvers.forEach((r) => r());
    await aborting;
    h.storage.setItem = realSetItem;
    h.journal.updateEntry = realUpdate;
    await started.catch(() => {});
    await waitFor(() => journalDoc(h).run!.abortedAt != null);
    // The write committed (it was in flight) but the register was NOT
    // yet dispatched — revalidation at the handoff vetoes it.
    expect(h.ft.calls.upload).toHaveLength(1); // upload already landed
    expect(h.ft.calls.register).toHaveLength(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
  });

  it('abort during prepareAttempt on the reconcile re-sign path → zero new sign', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerFailWith = 'network'; // nothing commits — subdoc absent
    await h.engine.startMigration();
    h.ft.gates.registerFailWith = null;
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const signsBefore = h.ft.calls.sign.length;
    // Hold the original-bytes read of the re-sign preparation.
    const realRead = h.ms.staging.readOriginalBytes;
    const resolvers: Array<() => void> = [];
    let gating = true;
    h.ms.staging.readOriginalBytes = ((fileName: string) => {
      if (gating) {
        return new Promise((resolve) => {
          resolvers.push(() => resolve(realRead(fileName)));
        });
      }
      return realRead(fileName);
    }) as typeof realRead;
    const driving = h.engine.drive();
    await waitFor(() => resolvers.length > 0);
    await h.engine.abortMigration();
    gating = false;
    resolvers.forEach((r) => r());
    h.ms.staging.readOriginalBytes = realRead;
    await driving.catch(() => {});
    // The preparation completed post-abort but the re-sign was NOT yet
    // dispatched — vetoed at the revalidated handoff.
    expect(h.ft.calls.sign).toHaveLength(signsBefore);
    expect(h.ft.calls.upload).toHaveLength(1); // only the original
    expect(entryOf(h, 0).status).toBe('photos');
    // The vetoed preparation was unlinked — its blobs are discarded;
    // exactly the original attempt's blobs survive for the reconcile.
    expect(h.ms.blobs.size).toBe(1);
    expect(localFileOf(h).recipes).toHaveLength(1);
  });
});

describe('P2 — durable attempt binding + staging lifecycle', () => {
  it('attempt journal failure → zero upload/register, no proof, recipe and files intact; later drive recovers', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Fail exactly the first journal write that carries attempt binding.
    const realUpdate = h.journal.updateEntry;
    let failed = false;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { attempts?: unknown[] }[] };
      if (
        !failed &&
        Array.isArray(patch.photos) &&
        patch.photos.some((p) => (p.attempts?.length ?? 0) > 0)
      ) {
        failed = true;
        throw new Error('storage-write-failed');
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    await h.engine.startMigration();
    h.journal.updateEntry = realUpdate;
    // The sign dispatched but its attempt is NOT durable — nothing may
    // continue as if the association were available.
    expect(h.ft.calls.sign).toHaveLength(1);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('pending');
    expect(entryOf(h, 0).status).toBe('photos');
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(0);
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    // The failure is not poison — a later drive re-signs and completes.
    await h.engine.drive();
    await h.engine.drive();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).status).toBe('done');
    expect(localFileOf(h).migrationPhotoProofs).toHaveLength(1);
    // The confirmed-absent resolution discarded the failed attempt's
    // blobs and the confirmed registration discarded the rest — the
    // staging is empty, zero orphans.
    expect(h.ms.blobs.size).toBe(0);
  });

  it('repeated sign failures across drives — staging stays bounded, zero accumulation', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.signFailTimes = 10;
    await h.engine.startMigration();
    await h.engine.drive();
    await h.engine.drive();
    // Sign failures never consume the attempt bound — each drive
    // re-prepares; without the lifecycle each one would leak blobs.
    expect(h.ft.calls.sign.length).toBeGreaterThanOrEqual(3);
    expect(h.ms.blobs.size).toBe(0);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('pending');
    expect(localFileOf(h).recipes).toHaveLength(1);
  });

  it('register-dispatched blobs survive a failed reconcile probe; finishWithoutPhotos discards them', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerUncertainTimes = 1;
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const blobsWhilePending = h.ms.blobs.size;
    expect(blobsWhilePending).toBeGreaterThan(0);
    // A reconcile whose probe fails keeps everything — the blobs may
    // still back the late landing's proof.
    h.ft.gates.getFailTimes = 1;
    await h.engine.drive();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    expect(h.ms.blobs.size).toBe(blobsWhilePending);
    // The explicit sin-fotos act CANNOT claim a false outcome here:
    // the uncertain register COMMITTED server-side (only the response
    // was lost). The finish probes the actual landing, recognizes our
    // exact attempt identity, mints the proof through the normal path
    // and journals the TRUTH — finished-WITH-photos, never a false
    // abandonment. Only then are the blobs discarded (their references
    // inoperative). The original recipe file is NEVER touched.
    await h.engine.finishWithoutPhotos(0);
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    await waitFor(() => entryOf(h, 0).status === 'done');
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-with-photos');
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(1);
  });
});

describe('P2 — uncertain append resolution by exact identity', () => {
  it('ambiguous write that DID land → exact-identity recognition, blobs kept until proof, zero orphans at the end', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // The append write COMMITS inside the journal but the caller sees a
    // throw — the ambiguous-settle interleaving.
    const realUpdate = h.journal.updateEntry;
    let armed = true;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { attempts?: unknown[] }[] };
      const isAppend =
        armed &&
        Array.isArray(patch.photos) &&
        patch.photos.some((p) => (p.attempts?.length ?? 0) > 0);
      const out = await realUpdate(...args);
      if (isAppend) {
        armed = false;
        throw new Error('write-outcome-lost'); // the write DID land
      }
      return out;
    }) as typeof realUpdate;
    await h.engine.startMigration();
    h.journal.updateEntry = realUpdate;
    // The uncertain continuation dispatched NO upload/register — but
    // the exact-identity resolution recognized the durable attempt and
    // KEPT its blobs (they are tracked by the journaled attempt).
    expect(h.ft.calls.sign).toHaveLength(1);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).attempts).toHaveLength(1);
    expect(h.ms.blobs.size).toBeGreaterThan(0);
    expect(localFileOf(h).recipes).toHaveLength(1);
    // Recovery: a fresh drive re-signs (the retired first grant can
    // never register), completes — and the confirmed registration
    // discards every journaled attempt's blobs, orphans included.
    await h.engine.drive();
    await h.engine.drive();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).status).toBe('done');
    expect(localFileOf(h).migrationPhotoProofs).toHaveLength(1);
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('journal unreadable during resolution → photo holds, zero repeated attempts, uncertain blobs never discarded', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // The append write never persists (throw before the real write)…
    const realUpdate = h.journal.updateEntry;
    let failed = false;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { attempts?: unknown[] }[] };
      if (
        !failed &&
        Array.isArray(patch.photos) &&
        patch.photos.some((p) => (p.attempts?.length ?? 0) > 0)
      ) {
        failed = true;
        throw new Error('storage-write-failed');
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    // …AND the journal becomes unreadable exactly when the append
    // failure lands — the uncertainty cannot be resolved either way.
    const realSnapshot = h.journal.snapshot;
    h.journal.snapshot = (() => {
      const snap = realSnapshot.call(h.journal);
      return failed ? { ...snap, quarantined: true } : snap;
    }) as typeof realSnapshot;
    await h.engine.startMigration();
    h.journal.updateEntry = realUpdate;
    const blobsWhileUncertain = h.ms.blobs.size;
    expect(blobsWhileUncertain).toBeGreaterThan(0);
    const signsAfterFirst = h.ft.calls.sign.length;
    // Repeated drives while unreadable: the photo HOLDS — zero new
    // sign/upload/register, and the uncertain blobs are never discarded.
    await h.engine.drive();
    await h.engine.drive();
    expect(h.ft.calls.sign).toHaveLength(signsAfterFirst);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ms.blobs.size).toBe(blobsWhileUncertain);
    expect(entryOf(h, 0).status).toBe('photos');
    // The journal becomes readable again — the resolution confirms the
    // attempt is ABSENT (the write never landed): exactly its blobs are
    // discarded and a fresh attempt may proceed.
    h.journal.snapshot = realSnapshot;
    await h.engine.drive(); // resolves the binding
    await h.engine.drive(); // drives the photo cleanly
    await h.engine.drive();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).status).toBe('done');
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
});

describe('P2 — restart-safe staging reconciliation after process death', () => {
  /** Shared setup: append fails + journal unreadable in-process, then death. */
  async function setupUncertainAppend(opts: { writeLands: boolean }) {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const realUpdate = h.journal.updateEntry;
    let failed = false;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { attempts?: unknown[] }[] };
      const isAppend =
        !failed &&
        Array.isArray(patch.photos) &&
        patch.photos.some((p) => (p.attempts?.length ?? 0) > 0);
      if (!isAppend) return realUpdate(...args);
      failed = true;
      if (opts.writeLands) {
        await realUpdate(...args); // the write COMMITS…
        throw new Error('write-outcome-lost'); // …but the caller never learns
      }
      throw new Error('storage-write-failed'); // never persisted
    }) as typeof realUpdate;
    const realSnapshot = h.journal.snapshot;
    h.journal.snapshot = (() => {
      const snap = realSnapshot.call(h.journal);
      return failed ? { ...snap, quarantined: true } : snap;
    }) as typeof realSnapshot;
    await h.engine.startMigration();
    // In-process hold: blobs present, zero upload, photo pending.
    expect(h.ms.blobs.size).toBeGreaterThan(0);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('pending');
    return { h, a };
  }

  const journalKeyOf = () => migrationJournalKey(OWNER.userId);

  it('process death mid-uncertainty, binding ABSENT: no attempts while unreadable; exact blobs discarded before the next attempt; staging empty at completion', async () => {
    const { h, a } = await setupUncertainAppend({ writeLands: false });
    const rawJournal = h.storage.map.get(journalKeyOf())!;
    expect(h.ms.blobs.size).toBeGreaterThan(0);
    // ── process death: every instance destroyed; the in-memory
    //    uncertainBindings map dies with them. The journal on storage
    //    is first UNREADABLE…
    h.storage.map.set(journalKeyOf(), '{"corrupt":true');
    const h2 = await restart(h);
    expect(h2.journal.snapshot().doc == null || h2.journal.snapshot().quarantined).toBe(true);
    await h2.engine.drive();
    await h2.engine.drive();
    // …while unreadable: zero new attempts, zero uploads, and NOTHING
    // is discarded — integrity unknown never authorizes loss.
    expect(h2.ft.calls.sign).toHaveLength(0);
    expect(h2.ft.calls.upload).toHaveLength(0);
    expect(h2.ms.blobs.size).toBeGreaterThan(0);
    // …then recoverable: the healed journal proves the binding ABSENT
    // (the write never landed) — exactly its blobs are discarded
    // before the next attempt is created.
    h.storage.map.set(journalKeyOf(), rawJournal);
    const h3 = await restart(h2);
    await h3.engine.resumeMigration();
    await h3.engine.drive();
    await waitFor(() => entryOf(h3, 0).status === 'done', 400);
    expect(photoOf(h3, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(h3.ms.blobs.size).toBe(0); // orphans gone, registration discards the rest
    expect(localFileOf(h3).migrationPhotoProofs).toHaveLength(1);
    expect(h3.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('process death mid-uncertainty, binding DURABLE: exact-identity blobs survive the sweep until registration discards them', async () => {
    const { h, a } = await setupUncertainAppend({ writeLands: true });
    const rawJournal = h.storage.map.get(journalKeyOf())!;
    const keysBeforeDeath = [...h.ms.blobs.keys()];
    expect(keysBeforeDeath.length).toBeGreaterThan(0);
    // Death + unreadable journal — nothing moves, nothing is discarded.
    h.storage.map.set(journalKeyOf(), '{"corrupt":true');
    const h2 = await restart(h);
    await h2.engine.drive();
    expect(h2.ft.calls.sign).toHaveLength(0);
    expect(h2.ms.blobs.size).toBe(keysBeforeDeath.length);
    // Healed: the durable attempt IS in the journal — its blobs are
    // referenced and survive the reconciliation sweep verbatim.
    h.storage.map.set(journalKeyOf(), rawJournal);
    const h3 = await restart(h2);
    h3.ft.gates.holdUploads = true;
    const resuming = h3.engine.resumeMigration();
    await waitFor(() => h3.ft.heldUploads.length === 1);
    // Mid-pipeline of the recovery attempt: the original blobs are
    // still there — the sweep never touched them.
    for (const key of keysBeforeDeath) {
      expect(h3.ms.blobs.has(key)).toBe(true);
    }
    h3.ft.heldUploads[0]!.finish('ok');
    await resuming.catch(() => {});
    await h3.engine.drive();
    await waitFor(() => entryOf(h3, 0).status === 'done', 400);
    expect(photoOf(h3, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(h3.ms.blobs.size).toBe(0);
    expect(localFileOf(h3).migrationPhotoProofs).toHaveLength(1);
    expect(h3.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('register-dispatched blobs survive the restart sweep — reconcile needs them until registration', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerFailWith = 'network'; // nothing commits — subdoc absent
    await h.engine.startMigration();
    h.ft.gates.registerFailWith = null;
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const keysBeforeDeath = [...h.ms.blobs.keys()];
    expect(keysBeforeDeath.length).toBeGreaterThan(0);
    // Process death + clean restart — the sweep runs inside the
    // reconcile re-sign path: the pending register-dispatched blobs
    // are journal-referenced and must survive verbatim.
    const h2 = await restart(h);
    h2.ft.gates.holdUploads = true;
    const resuming = h2.engine.resumeMigration();
    await waitFor(() => h2.ft.heldUploads.length === 1);
    for (const key of keysBeforeDeath) {
      expect(h2.ms.blobs.has(key)).toBe(true);
    }
    h2.ft.heldUploads[0]!.finish('ok');
    await resuming.catch(() => {});
    await h2.engine.drive();
    await waitFor(() => entryOf(h2, 0).status === 'done', 400);
    expect(photoOf(h2, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(h2.ms.blobs.size).toBe(0);
    expect(h2.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
});

// ─── Owner isolation + sweep coordination (audit P1/P2) ─────────────

const OWNER_B: RemoteOwner = { gen: 1, sid: 'sidB', userId: 'bbbbbbbbbbbbbbbbbbbbbbbb' };

/** Same device, different owner — shared storage/backend/staging dir. */
async function respawnAs(h: Harness, owner: RemoteOwner): Promise<Harness> {
  const backend = h.backend;
  const seam = ownerSeam(owner);
  const api: RecipesApi = {
    list: (b, o) => backend.list(b, o),
    syncHead: (b, o) => backend.syncHead(b, o),
    changes: (b, s, o) => backend.changes(b, s, o),
    get: (b, id, o) => backend.get(b, id, o),
    create: (b, body, o) => backend.create(b, body, o as CallOptions),
    update: (b, id, body, o) => backend.update(b, id, body, o),
    remove: (b, id, o) => backend.remove(b, id, o),
  };
  const journal = createMigrationJournal(h.storage, owner.userId);
  const localStore = createLocalRecipeStore(h.storage);
  const remoteStore = createRemoteRecipeStore({
    api,
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner,
    storage: h.storage,
  });
  const favorites = createFavoritesStore(h.storage);
  const ms = h.ms; // the filesystem survives — shared device-wide directory
  const ft = fakeTransfer(backend, ms);
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage: h.storage,
    isOwner: seam.isOwner,
    photos: {
      transfer: ft.transfer,
      staging: ms.staging,
      sha256: async (bytes) => sha256Hex(bytes),
    },
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return { ...h, seam, journal, localStore, remoteStore, favorites, engine, ft };
}

const ownerTagOf = (userId: string) => sha256Hex(bytesOf(userId)).slice(0, 32);

describe('staging sweep — owner isolation, coordination and confirmed discard', () => {
  it('cross-owner: A register-dispatched blobs survive B\u2019s sweep; A later reconciles to proof', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerUncertainTimes = 1; // commits server-side, response lost
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const aKeys = [...h.ms.blobs.keys()];
    expect(aKeys.length).toBeGreaterThan(0);

    // Owner B on the SAME device — same storage, same shared staging
    // directory. B's sweep enumerates A's blobs but must never discard
    // them: the keys carry A's durable owner tag.
    const hb = await respawnAs(h, OWNER_B);
    await hb.engine.startMigration();
    for (const key of aKeys) {
      expect(h.ms.blobs.has(key)).toBe(true);
    }
    // Positive control: B's sweep DID run — drivePhotoPending only
    // signs after the reconciliation passes. (B's register outcome is
    // irrelevant here: the fake backend dedupes clientId device-wide,
    // so B's create replays A's doc — the audit scope is the sweep.)
    expect(hb.ft.calls.sign.length).toBeGreaterThan(0);

    // Back as owner A (process restart): the register-dispatched
    // reconcile finds the late landing, mints the proof and completes —
    // exactly because the blobs B spared were still there.
    const ha = await respawnAs(hb, OWNER);
    await ha.engine.resumeMigration();
    expect(photoOf(ha, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(ha, 0).status).toBe('done');
    const proofs = localFileOf(ha).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.ownerId).toBe(OWNER.userId);
    // A's blobs are all gone once A's registration resolved. (B's own
    // interrupted migration may legitimately retain its own blobs —
    // they are journal-referenced in B's unresolved entry.)
    for (const key of aKeys) {
      expect(ha.ms.blobs.has(key)).toBe(false);
    }
    expect(ha.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('coordination: an attempt published DURING listStaged() protects its enumerated blob', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const orphanKey = `mgs${ownerTagOf(OWNER.userId)}orphanpublish`;
    h.ms.blobs.set(orphanKey, bytesOf('orphan-bytes'));
    h.ft.gates.holdUploads = true;
    const realList = h.ms.staging.listStaged;
    let published = false;
    h.ms.staging.listStaged = async () => {
      const keys = await realList();
      if (!published) {
        published = true;
        // A concurrent continuation durably publishes an attempt for
        // this enumerated blob MID-enumeration — the sweep's per-key
        // re-confirmation must see it and spare the blob.
        const runId = journalDoc(h).run!.id;
        const entry = entryOf(h, 0);
        const photos = (entry.photos ?? []).map((p) =>
          p.photoId === `${a.recipe.id}-p1`
            ? {
                ...p,
                attempts: [
                  ...(p.attempts ?? []),
                  {
                    generation: 'gX',
                    publicId: 'pubX',
                    snapshotRef: orphanKey,
                    uploadRef: orphanKey,
                    localContentHash: 'lx',
                    uploadContentHash: 'ux',
                    at: 0,
                  },
                ],
              }
            : p,
        );
        await h.journal.updateEntry(runId, 0, { photos }, {});
      }
      return keys;
    };
    const starting = h.engine.startMigration();
    await waitFor(() => h.ft.heldUploads.length === 1);
    expect(published).toBe(true);
    expect(h.ms.blobs.has(orphanKey)).toBe(true);
    h.ft.heldUploads[0]!.finish('ok');
    await starting;
    expect(entryOf(h, 0).status).toBe('done');
  });

  it('listStaged() failure: zero discards, zero new attempts, frozen across drives until healed', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const orphanKey = `mgs${ownerTagOf(OWNER.userId)}orphanenum`;
    h.ms.blobs.set(orphanKey, bytesOf('orphan-bytes'));
    const realList = h.ms.staging.listStaged;
    let failEnumeration = true;
    h.ms.staging.listStaged = async () => {
      if (failEnumeration) throw new Error('enumeration broken');
      return realList();
    };
    let discardCalls = 0;
    const realDiscard = h.ms.staging.discard;
    h.ms.staging.discard = async (k) => {
      discardCalls += 1;
      return realDiscard(k);
    };
    await h.engine.startMigration();
    expect(h.ft.calls.sign).toHaveLength(0);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(discardCalls).toBe(0);
    expect(h.ms.blobs.has(orphanKey)).toBe(true);
    // Repeated drives — still frozen, zero accumulation, zero transport.
    await h.engine.drive();
    await h.engine.drive();
    expect(h.ft.calls.sign).toHaveLength(0);
    expect(h.ms.blobs.size).toBe(1);
    // Healed — the sweep discards the orphan and the migration completes.
    failEnumeration = false;
    await h.engine.drive();
    await waitFor(() => entryOf(h, 0).status === 'done');
    expect(h.ms.blobs.size).toBe(0);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(1);
  });

  it('unconfirmed discard: no new attempts while unresolved — no accumulation, no transport', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const orphanKey = `mgs${ownerTagOf(OWNER.userId)}orphandiscard`;
    h.ms.blobs.set(orphanKey, bytesOf('orphan-bytes'));
    const realDiscard = h.ms.staging.discard;
    let failDiscards = true;
    h.ms.staging.discard = async (k) => {
      if (failDiscards) return false; // outcome uncertain — blob may persist
      return realDiscard(k);
    };
    await h.engine.startMigration();
    expect(h.ft.calls.sign).toHaveLength(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(h.ms.blobs.size).toBe(1); // the orphan — nothing new staged
    await h.engine.drive();
    await h.engine.drive();
    expect(h.ft.calls.sign).toHaveLength(0);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(h.ms.blobs.size).toBe(1); // no accumulation while unresolved
    expect(localFileOf(h).recipes).toHaveLength(1); // recipe intact
    // Healed — orphan confirmed gone, migration completes, staging empty.
    failDiscards = false;
    await h.engine.drive();
    await waitFor(() => entryOf(h, 0).status === 'done');
    expect(h.ms.blobs.size).toBe(0);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(1);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
  it('in-flight publication: a setItem held mid-flight publishing the attempt protects its blob from the sweep', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.holdUploads = true;
    // Hold the journal write that publishes the photo attempt — the
    // first payload carrying a staging key — with its setItem already
    // dispatched but unsettled inside the write lane.
    let writeIsHeld = false;
    let releaseWrite: (() => void) | null = null;
    const realSetItem = h.storage.setItem;
    h.storage.setItem = (key: string, value: string) => {
      if (key === migrationJournalKey(OWNER.userId) && value.includes('mgs') && !writeIsHeld) {
        writeIsHeld = true;
        return new Promise<void>((resolve) => {
          releaseWrite = () => {
            realSetItem(key, value).then(resolve, resolve);
          };
        });
      }
      return realSetItem(key, value);
    };
    const starting = h.engine.startMigration();
    await waitFor(() => writeIsHeld);
    // Exactly one staged blob exists — the attempt's snapshot (no
    // transcode in this configuration, uploadRef === snapshotRef).
    const x1 = [...h.ms.blobs.keys()][0]!;
    expect(x1).toBeDefined();
    // A second concurrent drive reaches the sweep while the publication
    // is still in flight. The lane coordination must serialize the
    // check+discard BEHIND the unsettled write — never ahead of it.
    h.ft.gates.signFailTimes = 1; // drive 1 already signed — keeps the second pass noiseless
    const driving2 = h.engine.drive();
    for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
    // Release the publication — the append lands durable, then the
    // sweep's serialized review sees the reference.
    releaseWrite!();
    await waitFor(() => h.ft.heldUploads.length === 1);
    // The blob survived the sweep — it backs the durable attempt whose
    // upload is now in flight.
    expect(h.ms.blobs.has(x1)).toBe(true);
    h.ft.heldUploads[0]!.finish('ok');
    await starting;
    await driving2.catch(() => {});
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // The published attempt completed its register+proof — exactly
    // because its blob was still there when provenance was demonstrated.
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    const proofs = localFileOf(h).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.localContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
  it('two instances, same owner: a stale instance’s sweep never discards a blob the live instance published', async () => {
    // Instance A drives its first pass to completion — the photo
    // stays pending after a clean sign refusal — and never acts again
    // until the sweep under test. Its snapshot goes stale from there.
    const hA = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(hA, [a]);
    hA.ft.gates.signFailTimes = 1;
    await hA.engine.startMigration();
    expect(entryOf(hA, 0).status).toBe('photos');
    const photoId = `${a.recipe.id}-p1`;

    // An orphan blob appears — unreferenced in every snapshot A holds.
    // Its bytes ARE the photo bytes so a legitimate proof can later
    // demonstrate provenance from it.
    const orphanKey = `mgs${ownerTagOf(OWNER.userId)}orphanstale`;
    hA.ms.blobs.set(orphanKey, a.files[0]!.bytes);

    // Instance B of the SAME owner on the same device (the restart
    // that never fully died): hydrating claims the journal partition —
    // A is now the stale generation, but does not know it.
    const hB = await respawnAs(hA, OWNER);
    const entryB = entryOf(hB, 0);
    const serverId = entryB.serverId!;

    // The landing the published attempt represents: a real grant, the
    // bytes at the provider, the subdoc committed server-side.
    const grant = hB.backend.signPhotoGrant(serverId, photoId);
    hB.backend.providerAssets.set(grant.publicId, a.files[0]!.bytes);
    const serverDoc = hB.backend.docs.get(serverId)!;
    hB.backend.registerPhoto(serverId, {
      photoId,
      publicId: grant.publicId,
      baseRev: serverDoc.rev,
    });

    // B durably publishes the attempt binding the orphan blob — photo
    // register-dispatched — through its own journal write path.
    const injected = {
      generation: grant.generation,
      publicId: grant.publicId,
      snapshotRef: orphanKey,
      uploadRef: orphanKey,
      localContentHash: sha256Hex(a.files[0]!.bytes),
      uploadContentHash: sha256Hex(a.files[0]!.bytes),
      at: 0,
    };
    const photosB = (entryB.photos ?? []).map((p) =>
      p.photoId === photoId
        ? {
            ...p,
            state: 'register-dispatched' as const,
            attempts: [...(p.attempts ?? []), injected],
          }
        : p,
    );
    await hB.journal.updateEntry(journalDoc(hB).run!.id, 0, { photos: photosB }, {});

    // NOW the stale instance A runs a sweep: its in-memory snapshot
    // predates B's publication. The lane coordination must validate
    // the claim / fresh doc — never trust the stale memory.
    await hA.engine.drive();
    expect(hA.ms.blobs.has(orphanKey)).toBe(true);

    // B completes: the reconcile finds the late landing, provenance is
    // demonstrable exactly because the blob survived, proof is minted,
    // cleanup proceeds.
    await hB.engine.resumeMigration();
    await waitFor(() => entryOf(hB, 0).status === 'done', 400);
    expect(photoOf(hB, 0, photoId).state).toBe('registered');
    const proofs = localFileOf(hB).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.publicId).toBe(grant.publicId);
    expect(hB.ms.blobs.size).toBe(0);
    expect(hB.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
  it('drive serialization: a second pass never sweeps nor prepares while the first sits between stage and publication', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.holdUploads = true;
    // Hold the FIRST sign response — the blobs are already staged but
    // the attempt is not yet published: the exact vulnerable window.
    const realSign = h.ft.transfer.sign;
    let signHeld = false;
    let releaseSign: (() => void) | null = null;
    h.ft.transfer.sign = (input) => {
      if (!signHeld) {
        signHeld = true;
        const pending = realSign(input); // dispatched — only the RESPONSE is held
        return new Promise((resolve, reject) => {
          releaseSign = () => {
            pending.then(resolve, reject);
          };
        });
      }
      return realSign(input);
    };
    const starting = h.engine.startMigration();
    await waitFor(() => signHeld);
    const x1 = [...h.ms.blobs.keys()][0]!;
    expect(x1).toBeDefined();
    // Second concurrent pass over the SAME engine/run — it must queue
    // behind the first: no sweeping the unpublished blob, no
    // concurrent preparation.
    const driving2 = h.engine.drive();
    for (let i = 0; i < 30; i += 1) await new Promise((r) => setImmediate(r));
    expect(h.ms.blobs.has(x1)).toBe(true);
    expect(h.ft.calls.sign).toHaveLength(1);
    // Release sign — the first pass publishes the durable attempt and
    // proceeds to completion.
    releaseSign!();
    await waitFor(() => h.ft.heldUploads.length === 1);
    expect(h.ms.blobs.has(x1)).toBe(true);
    h.ft.heldUploads[0]!.finish('ok');
    await starting;
    await driving2.catch(() => {});
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    const proofs = localFileOf(h).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.localContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
  it('finishWithoutPhotos mid-sign: no upload/register after the decision, no dangling durable reference', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Hold the first sign RESPONSE — blobs staged, attempt unpublished.
    const realSign = h.ft.transfer.sign;
    let signHeld = false;
    let releaseSign: (() => void) | null = null;
    h.ft.transfer.sign = (input) => {
      if (!signHeld) {
        signHeld = true;
        const pending = realSign(input); // dispatched — only the RESPONSE is held
        return new Promise((resolve, reject) => {
          releaseSign = () => {
            pending.then(resolve, reject);
          };
        });
      }
      return realSign(input);
    };
    const starting = h.engine.startMigration();
    await waitFor(() => signHeld);
    const x1 = [...h.ms.blobs.keys()][0]!;
    expect(x1).toBeDefined();
    // The explicit sin-fotos act while the pass is still pending.
    const finishing = h.engine.finishWithoutPhotos(0);
    // NOW release sign — the continuation must veto before publishing.
    releaseSign!();
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // Zero transport after the decision.
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    // The correct sin-fotos outcome — entry done, outcome recorded.
    expect(entryOf(h, 0).status).toBe('done');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-without-photos');
    // No durable attempt references the discarded in-preparation blob.
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect((photo.attempts ?? []).some((att) => att.snapshotRef === x1)).toBe(false);
    expect((photo.attempts ?? []).some((att) => (att.uploadRef ?? '') === x1)).toBe(false);
    // Staging fully resolved, original intact, zero proofs.
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
    expect(localFileOf(h).recipes).toHaveLength(0);
  });
});
describe('P2 — sin-fotos veto BEFORE the sign handoff (nothing may leave after the decision)', () => {
  it('first sign: finish invoked mid-preparation → zero sign requests dispatched, staging resolved', async () => {
    // transcodeToPng runs INSIDE prepareAttempt after the snapshot is
    // staged — holding it reproduces "finish invoked while prepare is
    // still pending" deterministically.
    let prepHeld = false;
    let releasePrep: (() => void) | null = null;
    const h = await setup({
      transcode: () => {
        prepHeld = true;
        return new Promise<Uint8Array>((resolve) => {
          releasePrep = () => resolve(bytesOf('png-payload'));
        });
      },
    });
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const starting = h.engine.startMigration();
    await waitFor(() => prepHeld);
    expect(h.ms.blobs.size).toBe(1); // the snapshot blob is staged already
    // The explicit sin-fotos act while the preparation is still pending.
    const finishing = h.engine.finishWithoutPhotos(0);
    releasePrep!(); // the preparation completes AFTER the decision
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // ZERO sign requests — the handoff veto fired before anything left.
    expect(h.ft.calls.sign).toHaveLength(0);
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    // Zero durable attempts reference the vetoed preparation's blobs.
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).attempts ?? []).toHaveLength(0);
    // Correct sin-fotos outcome; staging fully resolved; original intact.
    expect(entryOf(h, 0).status).toBe('done');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-without-photos');
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });

  it('re-sign: finish invoked mid-preparation during reconcile re-sign → zero NEW sign/upload/register', async () => {
    // First flow: register fails with network (nothing commits server-
    // side) — the photo ends register-dispatched and reconcile will
    // re-sign. The transcode is pass-through until armed.
    let armed = false;
    let prepHeld = false;
    let releasePrep: (() => void) | null = null;
    const h = await setup({
      transcode: ({ snapshotRef }) => {
        // Hold exactly once — later preparations (e.g. the hold path's
        // inline drive probing the reconcile again) pass through.
        if (!armed || releasePrep != null) {
          return Promise.resolve(bytesOf(`png-${snapshotRef}`));
        }
        prepHeld = true;
        return new Promise<Uint8Array>((resolve) => {
          releasePrep = () => resolve(bytesOf('png-resign'));
        });
      },
    });
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    h.ft.gates.registerFailWith = null;
    // Freeze the counters — every request after this point is "new".
    const signsBefore = h.ft.calls.sign.length;
    const uploadsBefore = h.ft.calls.upload.length;
    const registersBefore = h.ft.calls.register.length;
    const attemptsBefore = (photoOf(h, 0, `${a.recipe.id}-p1`).attempts ?? []).length;
    expect(signsBefore).toBe(1);
    // The reconcile probe finds the subdoc absent → re-sign path —
    // hold INSIDE its prepareAttempt.
    armed = true;
    const driving = h.engine.drive();
    await waitFor(() => prepHeld);
    // The explicit sin-fotos act while the re-sign preparation is pending.
    const finishing = h.engine.finishWithoutPhotos(0);
    releasePrep!();
    await driving.catch(() => {});
    await finishing;
    // ZERO new sign/upload/register after the decision.
    expect(h.ft.calls.sign).toHaveLength(signsBefore);
    expect(h.ft.calls.upload).toHaveLength(uploadsBefore);
    expect(h.ft.calls.register).toHaveLength(registersBefore);
    // No new durable attempt for the vetoed re-preparation.
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).attempts ?? []).toHaveLength(attemptsBefore);
    // HONEST HOLD: the first register WAS dispatched and its outcome is
    // irreducibly uncertain (probe-absent proves nothing — the server
    // may still be processing). No false finished-without-photos, no
    // release, no discard — the entry waits in photos with durable
    // evidence; the uncertain register's blobs are retained.
    expect(entryOf(h, 0).status).toBe('photos');
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    expect(entryOf(h, 0).lastObservedOutcome ?? null).toBeNull();
    expect(entryOf(h, 0).lastError?.code).toBe('sin-fotos-held-register-uncertain');
    expect(h.ms.blobs.size).toBeGreaterThan(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });
});
describe('P1 — sin-fotos intent during the attempt publication (upload/register handoffs vetoed)', () => {
  const holdAppendWrite = (h: Harness) => {
    const realUpdate = h.journal.updateEntry;
    const ctl = { held: false, release: null as null | (() => void) };
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { attempts?: unknown[] }[] };
      const isAppend =
        ctl.release == null &&
        Array.isArray(patch.photos) &&
        patch.photos.some((ph) => (ph.attempts?.length ?? 0) > 0);
      if (isAppend) {
        ctl.held = true;
        return new Promise((resolve, reject) => {
          ctl.release = () => {
            realUpdate(...args).then(resolve, reject);
          };
        });
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    return ctl;
  };

  it('initial attempt: finish while appendPhotoAttempt is pending → zero upload/register, coherent resolution', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    const ctl = holdAppendWrite(h);
    const starting = h.engine.startMigration();
    await waitFor(() => ctl.held);
    // sign() already responded (the append only follows it); the blob
    // is staged; the append write itself is still pending.
    expect(h.ft.calls.sign).toHaveLength(1);
    const finishing = h.engine.finishWithoutPhotos(0);
    ctl.release!(); // the append lands durable AFTER the decision
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // Zero upload/register after the decision — the continuation
    // revalidated the intent at the upload handoff and vetoed.
    expect(h.ft.calls.upload).toHaveLength(0);
    expect(h.ft.calls.register).toHaveLength(0);
    // The attempt IS durably journaled (the append landed) — but the
    // finish persisted an explicit terminal resolution BEFORE the
    // discard: no live operative reference points at deleted staging.
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.attempts ?? []).toHaveLength(1);
    expect(photo.state).toBe('released');
    expect(photo.lastError?.code).toBe('sin-fotos-abandoned');
    expect(entryOf(h, 0).status).toBe('done');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-without-photos');
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });

  it('re-sign: finish while the re-sign append is pending → zero NEW upload/register, coherent resolution', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerFailWith = 'network';
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    h.ft.gates.registerFailWith = null;
    const signsBefore = h.ft.calls.sign.length;
    const uploadsBefore = h.ft.calls.upload.length;
    const registersBefore = h.ft.calls.register.length;
    // Hold the NEXT attempts-carrying write — the re-sign append.
    const ctl = holdAppendWrite(h);
    const driving = h.engine.drive();
    await waitFor(() => ctl.held);
    // The re-sign itself went out BEFORE the decision — the scenario
    // holds the append after that response, per the audit.
    expect(h.ft.calls.sign.length).toBe(signsBefore + 1);
    const finishing = h.engine.finishWithoutPhotos(0);
    ctl.release!();
    await driving.catch(() => {});
    await finishing;
    // Zero NEW upload/register after the decision.
    expect(h.ft.calls.upload).toHaveLength(uploadsBefore);
    expect(h.ft.calls.register).toHaveLength(registersBefore);
    // The re-sign attempt landed durable — but the FIRST register was
    // dispatched with its outcome irreducibly uncertain: the photo
    // stays register-dispatched in an honest HOLD — no released, no
    // done, no outcome, no discard, durable evidence for the UI.
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect((photo.attempts ?? []).length).toBeGreaterThanOrEqual(2);
    expect(photo.state).toBe('register-dispatched');
    expect(entryOf(h, 0).status).toBe('photos');
    expect(entryOf(h, 0).lastObservedOutcome ?? null).toBeNull();
    expect(entryOf(h, 0).lastError?.code).toBe('sin-fotos-held-register-uncertain');
    expect(h.ms.blobs.size).toBeGreaterThan(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });

  it('register-dispatched write held: finish during it → zero register, journal/staging coherent', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Hold the write that publishes register-dispatched.
    const realUpdate = h.journal.updateEntry;
    let rdHeld = false;
    let releaseRd: (() => void) | null = null;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { state?: string }[] };
      const isRd =
        releaseRd == null &&
        Array.isArray(patch.photos) &&
        patch.photos.some((ph) => ph.state === 'register-dispatched');
      if (isRd) {
        rdHeld = true;
        return new Promise((resolve, reject) => {
          releaseRd = () => {
            realUpdate(...args).then(resolve, reject);
          };
        });
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    const starting = h.engine.startMigration();
    await waitFor(() => rdHeld);
    // The upload already left BEFORE the decision (register-dispatched
    // only follows it) — the audit scenario freezes the register.
    expect(h.ft.calls.upload).toHaveLength(1);
    const finishing = h.engine.finishWithoutPhotos(0);
    releaseRd!(); // register-dispatched lands durable AFTER the decision
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // ZERO register — the continuation revalidated at the register
    // handoff and vetoed.
    expect(h.ft.calls.register).toHaveLength(0);
    // Coherent resolution: the register-dispatched photo is terminally
    // resolved in the journal BEFORE its blobs are discarded.
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('released');
    expect(photo.lastError?.code).toBe('sin-fotos-abandoned');
    expect(entryOf(h, 0).status).toBe('done');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-without-photos');
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });
});
describe('P1 — honest finish for register-dispatched uncertainty (no false sin-fotos outcome)', () => {
  it('register committed server-side, response lost, finish during the request → truth recognized, never false abandonment', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerUncertainTimes = 1; // commits server-side, response lost
    // Hold the register RESPONSE — finish is invoked mid-request.
    const realRegister = h.ft.transfer.register;
    let registerHeld = false;
    let releaseRegister: (() => void) | null = null;
    h.ft.transfer.register = (input) => {
      if (!registerHeld) {
        registerHeld = true;
        const pending = realRegister(input);
        pending.catch(() => {}); // observed — no unhandled rejection while held
        return new Promise((resolve, reject) => {
          releaseRegister = () => pending.then(resolve, reject);
        });
      }
      return realRegister(input);
    };
    const starting = h.engine.startMigration();
    await waitFor(() => registerHeld);
    // The blobs backing the in-flight register are intact — nothing
    // may be discarded before the outcome is known.
    expect(h.ms.blobs.size).toBeGreaterThan(0);
    const finishing = h.engine.finishWithoutPhotos(0);
    releaseRegister!();
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // The register DID dispatch before the decision — and it LANDED.
    expect(h.ft.calls.register).toHaveLength(1);
    // The journal reflects the REAL result: the photo is registered,
    // the outcome is finished-WITH-photos — never the false claim.
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('registered');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-with-photos');
    expect(entryOf(h, 0).lastObservedOutcome).not.toBe('finished-without-photos');
    // The proof was minted through the normal byte-binding path —
    // only possible because the blobs were retained until evidence.
    const proofs = localFileOf(h).migrationPhotoProofs ?? [];
    expect(proofs).toHaveLength(1);
    expect(proofs[0]!.publicId).toBe(photo.publicId);
    // Only after the truthful resolution are the blobs discarded.
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('register outcome unresolvable → entry HELD: no released/done/outcome, blobs intact; resolves once evidence suffices', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    h.ft.gates.registerUncertainTimes = 1;
    await h.engine.startMigration();
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const blobsWhilePending = h.ms.blobs.size;
    expect(blobsWhilePending).toBeGreaterThan(0);
    // Probes fail — the landing can neither be confirmed nor ruled out.
    h.ft.gates.getFailTimes = 10;
    await h.engine.finishWithoutPhotos(0);
    // HELD — honest non-resolution: entry still in photos, photo still
    // register-dispatched, NO released, NO done, NO outcome, blobs intact.
    expect(entryOf(h, 0).status).toBe('photos');
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    expect(entryOf(h, 0).lastObservedOutcome ?? null).toBeNull();
    expect(entryOf(h, 0).lastError?.code).toBe('sin-fotos-held-register-uncertain');
    expect(h.ms.blobs.size).toBe(blobsWhilePending);
    // Uncertainty continues — further probes still fail, still held.
    await h.engine.finishWithoutPhotos(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(h.ms.blobs.size).toBe(blobsWhilePending);
    // Evidence arrives — a repeated act probes successfully, recognizes
    // the landing and resolves truthfully.
    h.ft.gates.getFailTimes = 0;
    await h.engine.finishWithoutPhotos(0);
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('registered');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-with-photos');
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(1);
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('control: intent before the register handoff still vetoes register and finishes without photos honestly', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Hold the register-dispatched write; the intent lands before the
    // register handoff — the register is vetoed, NEVER dispatched.
    const realUpdate = h.journal.updateEntry;
    let rdHeld = false;
    let releaseRd: (() => void) | null = null;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { state?: string }[] };
      const isRd =
        releaseRd == null &&
        Array.isArray(patch.photos) &&
        patch.photos.some((ph) => ph.state === 'register-dispatched');
      if (isRd) {
        rdHeld = true;
        return new Promise((resolve, reject) => {
          releaseRd = () => {
            realUpdate(...args).then(resolve, reject);
          };
        });
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    const starting = h.engine.startMigration();
    await waitFor(() => rdHeld);
    const finishing = h.engine.finishWithoutPhotos(0);
    releaseRd!();
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // Register vetoed — never dispatched. The probes find nothing
    // (truthfully — nothing was ever sent), so abandonment is honest.
    expect(h.ft.calls.register).toHaveLength(0);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('released');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-without-photos');
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });
});
describe('P1 — probe-absent is NOT terminality evidence (irreducible register uncertainty holds)', () => {
  it('server still processing: probes absent, then late commit — never false sin-fotos, never released, blobs kept while uncertain', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // The register request IS dispatched; the client gets a timeout
    // while the fake server is STILL PROCESSING — the commit lands
    // only when the test flushes it.
    h.ft.gates.deferRegisterCommitTimes = 1;
    await h.engine.startMigration();
    expect(h.ft.calls.register).toHaveLength(1);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    const blobsWhileUncertain = h.ms.blobs.size;
    expect(blobsWhileUncertain).toBeGreaterThan(0);
    // The act — probes answer ABSENT (the server has not committed
    // yet). Absence proves NOTHING: the entry must HOLD.
    await h.engine.finishWithoutPhotos(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    expect(entryOf(h, 0).lastObservedOutcome ?? null).toBeNull();
    expect(entryOf(h, 0).lastError?.code).toBe('sin-fotos-held-register-uncertain');
    expect(h.ms.blobs.size).toBe(blobsWhileUncertain);
    // Repeated acts with repeated absent probes — still held, never a
    // false resolution, blobs still intact.
    await h.engine.finishWithoutPhotos(0);
    expect(entryOf(h, 0).status).toBe('photos');
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('register-dispatched');
    expect(entryOf(h, 0).lastObservedOutcome ?? null).toBeNull();
    expect(h.ms.blobs.size).toBe(blobsWhileUncertain);
    // NOW the server commits the register — the late landing the
    // absent probes could not rule out. A repeated act probes, finds
    // OUR exact attempt identity and recognizes the TRUTH.
    for (const commit of h.ft.deferredRegisterCommits.splice(0)) commit();
    await h.engine.finishWithoutPhotos(0);
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    const photo = photoOf(h, 0, `${a.recipe.id}-p1`);
    expect(photo.state).toBe('registered');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-with-photos');
    expect(entryOf(h, 0).lastObservedOutcome).not.toBe('finished-without-photos');
    expect(photo.state).not.toBe('released');
    // The proof binds the exact bytes — possible only because the
    // blobs were retained through the whole uncertain window.
    expect(localFileOf(h).migrationPhotoProofs ?? []).toHaveLength(1);
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('control — proven never-dispatched (veto at the register handoff) DOES finish without photos', async () => {
    const h = await setup();
    const a = makePhotoRecipe('A', 1);
    await seed(h, [a]);
    // Hold the register-dispatched write; the intent lands before the
    // register handoff — the register is vetoed and NEVER dispatched,
    // which the runtime proves at the handoff itself.
    const realUpdate = h.journal.updateEntry;
    let rdHeld = false;
    let releaseRd: (() => void) | null = null;
    h.journal.updateEntry = (async (
      ...args: Parameters<typeof realUpdate>
    ): ReturnType<typeof realUpdate> => {
      const patch = args[2] as { photos?: { state?: string }[] };
      const isRd =
        releaseRd == null &&
        Array.isArray(patch.photos) &&
        patch.photos.some((ph) => ph.state === 'register-dispatched');
      if (isRd) {
        rdHeld = true;
        return new Promise((resolve, reject) => {
          releaseRd = () => {
            realUpdate(...args).then(resolve, reject);
          };
        });
      }
      return realUpdate(...args);
    }) as typeof realUpdate;
    const starting = h.engine.startMigration();
    await waitFor(() => rdHeld);
    const finishing = h.engine.finishWithoutPhotos(0);
    releaseRd!();
    await starting.catch(() => {});
    await finishing;
    await waitFor(() => entryOf(h, 0).status === 'done', 400);
    // The register never left the device — abandoning is the TRUTH.
    expect(h.ft.calls.register).toHaveLength(0);
    expect(photoOf(h, 0, `${a.recipe.id}-p1`).state).toBe('released');
    expect(entryOf(h, 0).status).toBe('done');
    expect(entryOf(h, 0).lastObservedOutcome).toBe('finished-without-photos');
    expect(h.ms.blobs.size).toBe(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
    expect((localFileOf(h).migrationPhotoProofs ?? []).length).toBe(0);
  });
});
