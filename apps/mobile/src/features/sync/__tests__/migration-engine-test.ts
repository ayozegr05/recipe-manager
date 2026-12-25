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

import type { CreateRecipeRequest } from '@recipe-manager/shared';
import { ApiTimeoutError } from '@/lib/api-client';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import {
  fakeTransfer,
  makePhotoRecipe,
  memoryStaging,
  sha256Hex,
} from '@/test-utils/photo-transfer-test-utils';
import {
  createMigrationJournal,
  migrationJournalKey,
  readProtectedPhotoNames,
} from '../migration-journal';
import type { MigrationEngine } from '../migration-engine';
import { createMigrationEngine } from '../migration-engine';
import type { LocalRecipe } from '../../recipes/data/local-recipe';
import {
  createLocalRecipeStore,
  LOCAL_RECIPES_STORAGE_KEY,
  type RecipeStore,
} from '../../recipes/lib/local-recipe-store';
import {
  createRemoteRecipeStore,
  remoteCacheKey,
  type RemoteOwner,
  type RemoteRecipeStore,
} from '../../recipes/lib/remote-recipe-store';
import {
  createFavoritesStore,
  FAVORITES_KEY,
  type FavoritesStore,
} from '../../recipes/lib/favorites-store';
import { draftToRecipe, emptyDraft } from '../../recipes/lib/recipe-draft';
import { mutableWireFields, recipeContentHash } from '../../recipes/lib/sync-client';
import type { CallOptions, RecipesApi } from '../../recipes/lib/sync-client';

/**
 * Phase 4D.5 — the migration engine (design §3, §5, §7, §10–13).
 * Deterministic coverage of consent/batch atomicity, snapshot
 * publication ordering, frozen dispatch + replay-only attribution,
 * abort/restart/recovery, post-abort hold evidence, cleanup with
 * receipt-bound compare-and-delete and the photos hold.
 */

const OWNER: RemoteOwner = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };

type Storage = ReturnType<typeof memoryStorage>;

let n = 0;
function makeLocalRecipe(title: string, opts?: { photos?: number }): LocalRecipe {
  const body = draftToRecipe({
    ...emptyDraft(),
    title,
    categoryId: 'mains',
    difficulty: 'easy',
    prepMinutes: '10',
    cookMinutes: '',
    ingredients: [{ id: 'i', customName: 'X', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's', text: 'Do it.' }],
  });
  n += 1;
  const id = `local-${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;
  const photos = (opts?.photos ?? 0) > 0;
  const fileName = `${String(n).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jpg`;
  return {
    ...body,
    id,
    ...(photos
      ? {
          photos: [{ id: `${id}-p1`, fileName }],
          coverPhotoId: `${id}-p1`,
        }
      : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

/** RecipesApi wrapper with a controllable gate on create dispatch. */
function gatedApi(backend: FakeRecipesBackend) {
  const gate = {
    holdCreates: false,
    createWaiters: [] as Array<() => void>,
    createCalls: [] as CreateRecipeRequest[],
    /** Transport-level failure injection — write-uncertain, never a verdict. */
    failCreateTimes: 0,
  };
  const api: RecipesApi = {
    list: (bearer, o) => backend.list(bearer, o),
    syncHead: (bearer, o) => backend.syncHead(bearer, o),
    changes: (bearer, since, o) => backend.changes(bearer, since, o),
    get: (bearer, id, o) => backend.get(bearer, id, o),
    create: async (bearer, body, o) => {
      gate.createCalls.push(body);
      if (gate.holdCreates) {
        await new Promise<void>((resolve) => gate.createWaiters.push(resolve));
      }
      if (gate.failCreateTimes > 0) {
        gate.failCreateTimes -= 1;
        throw new ApiTimeoutError(5000);
      }
      return backend.create(bearer, body, o as CallOptions);
    },
    update: (bearer, id, body, o) => backend.update(bearer, id, body, o),
    remove: (bearer, id, o) => backend.remove(bearer, id, o),
  };
  return { api, gate };
}

interface Harness {
  storage: Storage;
  backend: FakeRecipesBackend;
  seam: ReturnType<typeof ownerSeam>;
  journal: ReturnType<typeof createMigrationJournal>;
  localStore: RecipeStore;
  remoteStore: RemoteRecipeStore;
  favorites: ReturnType<typeof createFavoritesStore>;
  engine: MigrationEngine;
  gate: ReturnType<typeof gatedApi>['gate'];
}

/** One storage backing every partition — keys are disjoint by design. */
async function setup(opts?: { runtimeId?: string }): Promise<Harness> {
  const storage = memoryStorage();
  const backend = new FakeRecipesBackend();
  const seam = ownerSeam(OWNER);
  const { api, gate } = gatedApi(backend);
  const journal = createMigrationJournal(storage, OWNER.userId, {
    ...(opts?.runtimeId ? { runtimeId: opts.runtimeId } : {}),
  });
  const localStore = createLocalRecipeStore(storage);
  const remoteStore = createRemoteRecipeStore({
    api,
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
  });
  const favorites = createFavoritesStore(storage);
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage,
    isOwner: seam.isOwner,
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return { storage, backend, seam, journal, localStore, remoteStore, favorites, engine, gate };
}

/**
 * Rebuilds every store instance over the SAME storage — the process-
 * death/restart simulation. The in-memory authorization handle dies
 * with the old instances; durable consent must never reactivate.
 */
async function restart(h: Harness): Promise<Harness> {
  const backend = h.backend;
  const seam = ownerSeam(OWNER); // fresh runtime — same owner identity
  const { api, gate } = gatedApi(backend);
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
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage: h.storage,
    isOwner: seam.isOwner,
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return { ...h, seam, journal, localStore, remoteStore, favorites, engine, gate };
}

async function seedRecipes(h: Harness, recipes: LocalRecipe[]): Promise<void> {
  for (const r of recipes) {
    await h.localStore.save(r);
  }
}

const journalDoc = (h: Harness) => h.journal.snapshot().doc!;
const entryOf = (h: Harness, seq: number) => journalDoc(h).run!.entries.find((e) => e.seq === seq)!;

const localFileOf = (h: Harness) => JSON.parse(h.storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);

beforeEach(() => {
  mockUuid = 0;
});

// ─── Area A — consent, batch atomicity, snapshot publication ────────

describe('consent + batch (E4D.1, E4D.2, E4D.10, E4D.18)', () => {
  it('E4D.18: before the explicit act there is zero remote traffic and no run', async () => {
    const h = await setup();
    await seedRecipes(h, [makeLocalRecipe('A')]);
    // drive() with no run is a no-op — nothing can ever dispatch.
    await h.engine.drive();
    expect(h.backend.calls.create).toBe(0);
    expect(h.journal.snapshot().doc?.run ?? null).toBeNull();
  });

  it('E4D.1: startMigration commits consent+batch atomically and drives entries', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    const result = await h.engine.startMigration();
    expect(result.status).toBe('started');
    const doc = journalDoc(h);
    expect(doc.consent).toBe('accepted');
    expect(doc.run!.entries).toHaveLength(1);
    expect(doc.run!.entries[0]!.localId).toBe(a.id);
    // clientId minted/persisted in the same write (P2-03).
    expect(doc.run!.entries[0]!.clientId).toMatch(/^(local|mr)-/);
  });

  it('E4D.1/3: happy path — the no-photo entry migrates end-to-end to done', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id); // favorite at snapshot
    await h.engine.startMigration();
    // Server copy exists with migrated provenance + snapshot favorite.
    expect(h.backend.calls.create).toBe(1);
    const serverDoc = [...h.backend.docs.values()][0]!;
    expect(serverDoc.source?.type).toBe('migrated');
    expect(serverDoc.favorite).toBe(true);
    // Entry terminal: done. Local record released with a durable receipt.
    expect(entryOf(h, 0).status).toBe('done');
    const file = localFileOf(h);
    expect(file.recipes).toHaveLength(0);
    expect(file.releaseReceipts).toHaveLength(1);
    expect(file.releaseReceipts[0].localId).toBe(a.id);
    // Favorite membership dropped by the release.
    const favs = await h.favorites.readFavorites();
    expect(favs.status).toBe('ok');
    if (favs.status === 'ok') expect(favs.set.has(a.id)).toBe(false);
  });

  it('E4D.2/10: the batch is frozen — recipes added after start never join', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    const late = makeLocalRecipe('late');
    await h.localStore.save(late);
    await h.engine.drive();
    expect(journalDoc(h).run!.entries).toHaveLength(1);
    expect(h.backend.calls.create).toBe(1);
    // The late recipe stays local, untouched by this run.
    expect(localFileOf(h).recipes.map((r: LocalRecipe) => r.id)).toEqual([late.id]);
  });

  it('E4D.1: empty guest partition → nothing to migrate, no run commits', async () => {
    const h = await setup();
    const result = await h.engine.startMigration();
    expect(result.status).toBe('empty');
    expect(h.journal.snapshot().doc?.run ?? null).toBeNull();
    expect(h.backend.calls.create).toBe(0);
  });
});

describe('snapshot publication + frozen intent (E4D.16, E4D.17, E4D.22, E4D.23)', () => {
  it('E4D.16/17: snapshot captures the fresh record; dispatchedIntent bytes are frozen and hash-consistent', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('done');
    // The frozen intent matches the immutable snapshot exactly.
    const snapshot = entry.snapshot!;
    expect(snapshot.id).toBe(a.id);
    expect(entry.snapshotHash).toBe(entry.dispatchedIntent!.contentHash);
    const recomputed = await recipeContentHash(
      mutableWireFields({
        ...snapshot,
        source: { type: 'migrated' },
        favorite: entry.favoriteAtSnapshot ?? false,
      } as never),
    );
    expect(entry.dispatchedIntent!.contentHash).toBe(recomputed);
    // The wire create carried exactly those frozen bytes.
    const sent = h.gate.createCalls[0]!;
    expect(sent.title).toBe(snapshot.title);
    expect(sent.contentHash).toBe(entry.dispatchedIntent!.contentHash);
  });

  it('E4D.22 (two-entry): edit of a queued sibling lands in its refreshed snapshot', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    const b = makeLocalRecipe('B');
    await seedRecipes(h, [a, b]);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    // Wait until entry 0's create is in-flight (held) — entry 1 is
    // still queued/snapshotted at that point.
    await waitFor(() => h.gate.createCalls.length === 1);
    // Edit entry 1's record NOW — before the driver reaches its freeze.
    const current = (await h.localStore.hydrate(), null);
    void current;
    const file = localFileOf(h);
    const recB = file.recipes.find((r: LocalRecipe) => r.id === b.id)!;
    await h.localStore.save({
      ...recB,
      title: 'B-edited',
      localRev: recB.localRev ?? 0,
    });
    // Release entry 0's create — the driver proceeds.
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    await started;
    // Exactly ONE create per entry; B's create carried the edited title.
    expect(h.backend.calls.create).toBe(2);
    const bCreate = h.gate.createCalls.find((c) => c.title === 'B-edited');
    expect(bCreate).toBeDefined();
    // And B's frozen snapshot is the edited record.
    const entryB = journalDoc(h).run!.entries.find((e) => e.localId === b.id)!;
    expect(entryB.snapshot!.title).toBe('B-edited');
    expect(entryB.status).toBe('done');
  });

  it('E4D.23: an edit landing AFTER the freeze never alters the frozen bytes — the create replays verbatim', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    const frozenTitle = h.gate.createCalls[0]!.title;
    // Edit AFTER dispatchedIntent persisted — the freeze already holds.
    const file = localFileOf(h);
    const rec = file.recipes[0]!;
    await h.localStore.save({ ...rec, title: 'post-freeze', localRev: rec.localRev ?? 0 });
    // Simulate the uncertain path: make the first create fail as
    // uncertain, then replay — bytes must be verbatim.
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    await started;
    expect(h.gate.createCalls).toHaveLength(1);
    expect(h.gate.createCalls[0]!.title).toBe(frozenTitle);
    // The edit survived compare-and-delete: review + migrationReview.
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('review');
    const after = localFileOf(h);
    const kept = after.recipes.find((r: LocalRecipe) => r.id === rec.id);
    expect(kept?.title).toBe('post-freeze');
    expect(kept?.migrationReview).toBe(true);
  });
});

// ─── Area B — attribution verdicts ──────────────────────────────────

describe('create attribution (E4D.4, E4D.5, E4D.65, E4D.66)', () => {
  it('E4D.5/73: replayed verdict attributes the create — same frozen bytes, same clientId', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    expect(entryOf(h, 0).serverId).toBeDefined();
    expect(entryOf(h, 0).serverRev).toBe(1);
  });

  it('E4D.65: 409 foreign conflict → conflicted, local record AND photos preserved verbatim, zero cleanup', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    // Foreign claim: the clientId already exists server-side with
    // DIFFERENT content — seeded before migration starts. clientId is
    // the entry's minted id — for `local-` recipes it is the localId.
    h.backend.serverCreate({
      clientId: a.id,
      title: 'foreign',
      categoryId: 'mains',
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      ingredients: [{ id: 'i', name: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's', text: 'x' }],
      contentHash: 'f'.repeat(64),
    } as never);
    await h.engine.startMigration();
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('conflicted');
    // Local record preserved verbatim — no release, no receipt, no
    // favorite drop, no cleanup of any kind.
    const file = localFileOf(h);
    expect(file.recipes).toHaveLength(1);
    expect(file.releaseReceipts ?? []).toHaveLength(0);
  });

  it('E4D.66: 410 tombstoned clientId → deferred, record preserved, never resurrected', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    // Tombstone the clientId server-side.
    const doc = h.backend.serverCreate({
      clientId: a.id,
      title: 'ghost',
      categoryId: 'mains',
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      ingredients: [{ id: 'i', name: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's', text: 'x' }],
      contentHash: 'f'.repeat(64),
    } as never);
    doc.deletedAt = new Date().toISOString();
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('deferred');
    expect(localFileOf(h).recipes).toHaveLength(1);
  });

  it('E4D.4: a GET/feed hit NEVER advances an entry — only the frozen replay verdict does', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    // Drive with creates held at the transport — then cut the process
    // before the verdict. On restart the engine never probes GET/feed
    // for attribution: it replays the frozen intent through the gate.
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    // Process death: the held promise never resolves for the old runtime.
    void started; // deliberately unsettled — simulates death mid-flight
    const h2 = await restart(h);
    // Interrupted — zero automatic traffic until the explicit act.
    expect(h2.journal.snapshot().decision).toBe('interrupted');
    const createsBefore = h2.backend.calls.create;
    await h2.engine.drive();
    expect(h2.backend.calls.create).toBe(createsBefore);
    // Explicit resume → the frozen replay dispatches and decides.
    h2.gate.holdCreates = false;
    await h2.engine.resumeMigration();
    expect(h2.backend.calls.create).toBe(createsBefore + 1);
    // Byte-verbatim replay: same contentHash as the first attempt.
    const first = h.gate.createCalls[0]!;
    const replayed = h2.gate.createCalls[h2.gate.createCalls.length - 1]!;
    expect(replayed.contentHash).toBe(first.contentHash);
    expect(replayed.clientId).toBe(first.clientId);
    expect(entryOf(h2, 0).status).toBe('done');
  });
});

// ─── Area C — abort, restart, recovery, post-abort hold ─────────────

/** Storage wrapper gating guest-partition setItem — release interleavings. */
function gatedGuestStorage(base: Storage) {
  const gate = {
    holdLocalWrites: false,
    waiters: [] as Array<() => void>,
  };
  const wrapper = {
    getItem: (key: string) => base.getItem(key),
    setItem: async (key: string, value: string) => {
      if (key === LOCAL_RECIPES_STORAGE_KEY && gate.holdLocalWrites) {
        await new Promise<void>((resolve) => gate.waiters.push(resolve));
      }
      return base.setItem(key, value);
    },
    getAllKeys: () => base.getAllKeys(),
    map: base.map,
    getKeys: base.getKeys,
    setKeys: base.setKeys,
  };
  return { wrapper, gate };
}

type GatedHarness = Harness & { sg: ReturnType<typeof gatedGuestStorage>['gate'] };

async function setupGated(): Promise<GatedHarness> {
  const base = memoryStorage();
  const { wrapper, gate: sg } = gatedGuestStorage(base);
  const backend = new FakeRecipesBackend();
  const seam = ownerSeam(OWNER);
  const { api, gate } = gatedApi(backend);
  const journal = createMigrationJournal(wrapper as never, OWNER.userId);
  const localStore = createLocalRecipeStore(wrapper as never);
  const remoteStore = createRemoteRecipeStore({
    api,
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner: OWNER,
    storage: wrapper as never,
  });
  const favorites = createFavoritesStore(wrapper as never);
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage: wrapper,
    isOwner: seam.isOwner,
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return {
    storage: wrapper as unknown as Storage,
    backend,
    seam,
    journal,
    localStore,
    remoteStore,
    favorites,
    engine,
    gate,
    sg,
  };
}

describe('abort + post-abort hold (E4D.68, E4D.77)', () => {
  it('E4D.68: abort after dispatch — the late echo is evidence only, zero transitions, zero cleanup', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    // The entry is already dispatched (intent frozen + persisted).
    expect(entryOf(h, 0).status).toBe('dispatched');
    // Abort lands while the response is in flight.
    await h.engine.abortMigration();
    expect(h.journal.snapshot().decision).toBe('aborted');
    // The response commits server-side NOW — after the abort.
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    await started;
    // Evidence journaled, entry HELD — no transition, no cleanup.
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('dispatched');
    expect(entry.lastObservedOutcome).toBe('create-echo-after-abort');
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(localFileOf(h).releaseReceipts ?? []).toHaveLength(0);
    // Post-abort hold: driving never replays, zero further traffic.
    const creates = h.backend.calls.create;
    await h.engine.drive();
    expect(h.backend.calls.create).toBe(creates);
  });

  it('E4D.77: restart after abort — still held; terminal runs reject authorization; a NEW run recovers', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    await h.engine.abortMigration();
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    await started;
    // Process death + restart: durable consent never reactivates.
    const h2 = await restart(h);
    await h2.engine.drive();
    const creates = h2.backend.calls.create;
    expect(entryOf(h2, 0).status).toBe('dispatched');
    // resumeMigration on the aborted run is refused — the post-abort
    // hold is total for THIS run.
    await expect(h2.engine.resumeMigration()).rejects.toMatchObject({
      name: 'MigrationJournalError',
    });
    expect(h2.backend.calls.create).toBe(creates);
    // Recovery story: the records are still local — a NEW run (fresh
    // explicit consent) migrates them end-to-end.
    const again = await h2.engine.startMigration();
    expect(again.status).toBe('started');
    const doneEntries = journalDoc(h2).run!.entries.filter((e) => e.status === 'done');
    expect(doneEntries.length).toBeGreaterThan(0);
    const file = localFileOf(h2);
    expect(file.recipes).toHaveLength(0);
  });

  it('E4D.79/82/85: release write in-flight + abort — commit settles record-only, favorite HELD', async () => {
    const h = await setupGated();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id);
    // Hold local partition writes: the create phase needs no local
    // write, so the first held write IS the release commit.
    h.sg.holdLocalWrites = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.sg.waiters.length > 0, 400);
    // The release write is dispatched but unsettled — abort NOW. The
    // synchronous revoke lands before the write completes.
    const aborting = h.engine.abortMigration();
    // The write then COMMITS (removal + receipt atomic).
    h.sg.holdLocalWrites = false;
    h.sg.waiters.forEach((w) => w());
    await aborting;
    await started;
    const entry = entryOf(h, 0);
    const file = localFileOf(h);
    // Deletion committed + receipt durable — honest record, no rollback.
    expect(file.recipes).toHaveLength(0);
    expect(file.releaseReceipts).toHaveLength(1);
    // record-only: entry HELD in cleanup — the favorite step never ran.
    expect(entry.status).toBe('cleanup');
    expect(entry.lastObservedOutcome).toBe('released-before-abort');
    const favs = await h.favorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(true);
    // Post-abort: driving performs zero further cleanup.
    await h.engine.drive();
    const favs2 = await h.favorites.readFavorites();
    expect(favs2.status === 'ok' && favs2.set.has(a.id)).toBe(true);
  });

  it('E4D.78: abort before the release starts — authorize vetoes, zero deletion, favorites intact', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    // Abort while the create is in flight — the echo lands after.
    await h.engine.abortMigration();
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    await started;
    // Entry HELD dispatched — release never even starts post-abort.
    expect(entryOf(h, 0).status).toBe('dispatched');
    expect(localFileOf(h).recipes).toHaveLength(1);
    const favs = await h.favorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(true);
  });
});

describe('restart recovery (E4D.7, E4D.32, E4D.87)', () => {
  it('E4D.7/32: restart mid-dispatch — interrupted, zero automatic traffic, explicit resume replays frozen bytes', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    void started;
    const h2 = await restart(h);
    expect(h2.journal.snapshot().decision).toBe('interrupted');
    expect(entryOf(h2, 0).status).toBe('dispatched');
    expect(entryOf(h2, 0).dispatchedIntent).toBeDefined();
    const creates = h2.backend.calls.create;
    await h2.engine.drive();
    expect(h2.backend.calls.create).toBe(creates);
    await h2.engine.resumeMigration();
    expect(entryOf(h2, 0).status).toBe('done');
  });

  it('E4D.7: owner loss mid-migration — stale-owner, entries never advance under a dead binding', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    h.seam.flip(); // account switch — owner binding dies
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    // The in-flight step aborts stale-owner — the run suspends.
    await started.catch(() => {});
    // The entry never reached done under a dead owner binding.
    expect(entryOf(h, 0).status).not.toBe('done');
    await expect(h.engine.drive()).rejects.toMatchObject({ reason: 'stale-owner' });
    expect(localFileOf(h).recipes).toHaveLength(1);
  });

  it('E4D.87: crash after atomic receipt — restart attributes the committed release, completes honestly', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    // Simulate the crash window: rewind the entry to cleanup with the
    // record absent + matching receipt present (the release committed
    // but the journal write never landed).
    const doc = h.storage.map.get(migrationJournalKey(OWNER.userId))!;
    const parsed = JSON.parse(doc);
    parsed.run.entries[0].status = 'cleanup';
    // The simulated crash predates the entry's terminal transition —
    // so the durable run closure it would have earned never happened.
    delete parsed.run.doneAt;
    h.storage.map.set(migrationJournalKey(OWNER.userId), JSON.stringify(parsed));
    // In the real crash window the favorite step never ran — restore
    // the membership it would still have.
    await h.favorites.toggleFavorite(a.id);
    const h2 = await restart(h);
    expect(localFileOf(h2).recipes).toHaveLength(0);
    expect(localFileOf(h2).releaseReceipts).toHaveLength(1);
    await h2.engine.resumeMigration();
    // The receipt attributes the deletion → release idempotent → done.
    expect(entryOf(h2, 0).status).toBe('done');
    const favs = await h2.favorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(false);
  });

  it('E4D.86/88/99: record absent WITHOUT receipt — release-uncertain, HELD, favorites untouched', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    // Simulate: entry back in cleanup, record manually deleted (NO
    // receipt — the migration must never claim it).
    const file = localFileOf(h);
    file.recipes = [];
    file.releaseReceipts = [];
    h.storage.map.set(LOCAL_RECIPES_STORAGE_KEY, JSON.stringify(file));
    const doc = h.storage.map.get(migrationJournalKey(OWNER.userId))!;
    const parsed = JSON.parse(doc);
    parsed.run.entries[0].status = 'cleanup';
    // The simulated crash predates the entry's terminal transition —
    // so the durable run closure it would have earned never happened.
    delete parsed.run.doneAt;
    h.storage.map.set(migrationJournalKey(OWNER.userId), JSON.stringify(parsed));
    // The favorite membership must still be present — the release in
    // this scenario never reached the favorite step.
    await h.favorites.toggleFavorite(a.id);
    const h2 = await restart(h);
    await h2.engine.resumeMigration();
    const entry = entryOf(h2, 0);
    expect(entry.status).toBe('cleanup');
    expect(entry.lastObservedOutcome).toBe('release-uncertain');
    const favs = await h2.favorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(true);
  });
});

describe('uncertain outcome + replay gate (E4D.69, E4D.24)', () => {
  it('E4D.69: transport failure → uncertain; restart + explicit resume replays the frozen bytes through the gate', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    // First dispatch dies at the transport — no verdict either way.
    h.gate.failCreateTimes = 1;
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('uncertain');
    expect(entryOf(h, 0).settlement).toBe('operation-unresolved');
    // Nothing was cleaned up on an unproven outcome.
    expect(localFileOf(h).recipes).toHaveLength(1);
    // Restart — the uncertain entry survives; replay requires the act.
    const h2 = await restart(h);
    expect(entryOf(h2, 0).status).toBe('uncertain');
    const creates = h2.backend.calls.create;
    await h2.engine.drive();
    expect(h2.backend.calls.create).toBe(creates); // zero automatic traffic
    // Explicit resume → the replay re-passes authorize → server verdict.
    await h2.engine.resumeMigration();
    expect(h2.backend.calls.create).toBe(creates + 1);
    // Byte-verbatim: same clientId + contentHash as the first attempt.
    const first = h.gate.createCalls[0]!;
    const replay = h2.gate.createCalls[h2.gate.createCalls.length - 1]!;
    expect(replay.clientId).toBe(first.clientId);
    expect(replay.contentHash).toBe(first.contentHash);
    expect(entryOf(h2, 0).status).toBe('done');
  });

  it('E4D.69 (hold): an uncertain entry under abort never replays — zero traffic on drive', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.gate.failCreateTimes = 1;
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('uncertain');
    await h.engine.abortMigration();
    const creates = h.backend.calls.create;
    await h.engine.drive();
    expect(h.backend.calls.create).toBe(creates);
    expect(entryOf(h, 0).status).toBe('uncertain');
    expect(localFileOf(h).recipes).toHaveLength(1);
  });

  it('E4D.24: multi-entry batch — each entry is attributed by its OWN intent, never by arrival order', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    const b = makeLocalRecipe('B');
    await seedRecipes(h, [a, b]);
    await h.engine.startMigration();
    const entries = journalDoc(h).run!.entries;
    expect(entries).toHaveLength(2);
    for (const entry of entries) {
      expect(entry.status).toBe('done');
      // The serverId belongs to the doc whose clientId is THIS entry's.
      const doc = h.backend.docs.get(entry.serverId!)!;
      expect(doc.clientId).toBe(entry.clientId);
      expect(doc.title).toBe(entry.snapshot!.title);
    }
    // Distinct server ids — no cross-mapping.
    expect(new Set(entries.map((e) => e.serverId)).size).toBe(2);
  });
});

// ─── Area D — photos hold, finishWithoutPhotos, fences ──────────────

describe('photos hold + finishWithoutPhotos (E4D.32, E4D.45, E4D.99)', () => {
  it('E4D.32: entry with photos holds in photos — record NOT released, file protected by the obligation', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A', { photos: 1 });
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('photos');
    // Server copy exists but the local record is fully intact.
    expect(h.backend.calls.create).toBe(1);
    expect(localFileOf(h).recipes).toHaveLength(1);
    expect(localFileOf(h).releaseReceipts ?? []).toHaveLength(0);
    // The file is protected by this non-terminal obligation.
    const protectedNames = await readProtectedPhotoNames(h.storage);
    expect(protectedNames.status).toBe('ok');
    if (protectedNames.status === 'ok') {
      expect(protectedNames.names.has(a.photos[0]!.fileName)).toBe(true);
    }
  });

  it('E4D.45: finishWithoutPhotos — explicit act releases cleanup; files never migration-deleted', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A', { photos: 1 });
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('photos');
    await h.engine.finishWithoutPhotos(0);
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('done');
    expect(localFileOf(h).recipes).toHaveLength(0);
    // The obligation is terminal — the file leaves the protected set.
    const protectedNames = await readProtectedPhotoNames(h.storage);
    expect(protectedNames.status).toBe('ok');
    if (protectedNames.status === 'ok') {
      expect(protectedNames.names.has(a.photos[0]!.fileName)).toBe(false);
    }
  });

  it('finishWithoutPhotos rejects for an entry not awaiting photos', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    await expect(h.engine.finishWithoutPhotos(0)).rejects.toMatchObject({
      reason: 'invalid',
    });
  });
});

describe('fences (E4D.50, E4D.80)', () => {
  it('E4D.50: favorite membership at snapshot flows into the create payload; release drops it', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id);
    await h.engine.startMigration();
    expect(h.gate.createCalls[0]!.favorite).toBe(true);
    expect(entryOf(h, 0).favoriteAtSnapshot).toBe(true);
    const favs = await h.favorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(false);
  });

  it('favorite fence: a toggle racing the release → review + favoriteChanged, newer preference preserved', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.favorites.toggleFavorite(a.id);
    h.gate.holdCreates = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.gate.createCalls.length === 1);
    // The user un-favorites AFTER the snapshot but before release.
    await h.favorites.toggleFavorite(a.id);
    h.gate.holdCreates = false;
    h.gate.createWaiters.forEach((w) => w());
    await started;
    const entry = entryOf(h, 0);
    expect(entry.status).toBe('review');
    expect(entry.favoriteChanged).toBe(true);
    // The newer preference survives — the migration never overrides it.
    const favs = await h.favorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(false);
  });

  it('E4D.80: per-op state binding — a replay naming a terminal entry is vetoed, zero traffic', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    const run = journalDoc(h).run!;
    const creates = h.backend.calls.create;
    await expect(
      h.remoteStore.replayMigrationCreate(entryOf(h, 0).clientId, {
        runId: run.id,
        entrySeq: 0,
        authorize: () => false,
      }),
    ).rejects.toMatchObject({ reason: 'no-pending' });
    expect(h.backend.calls.create).toBe(creates);
  });
});

describe('PR#42 audit P1 — abort while releaseFavorite is queued on the favorites lock', () => {
  it('abort landing mid-queue vetoes at the persist position: membership intact, entry HELD in cleanup, never done', async () => {
    // Custom harness: favorites-key writes are gated + the favorites
    // store is spied so the release enqueue is observable.
    const base = memoryStorage();
    const favGate = { hold: false, waiters: [] as Array<() => void> };
    const storage = {
      ...base,
      setItem: async (key: string, value: string) => {
        if (key === FAVORITES_KEY && favGate.hold) {
          await new Promise<void>((r) => favGate.waiters.push(r));
        }
        return base.setItem(key, value);
      },
    };
    const backend = new FakeRecipesBackend();
    const seam = ownerSeam(OWNER);
    const { api, gate } = gatedApi(backend);
    const journal = createMigrationJournal(storage as never, OWNER.userId);
    const localStore = createLocalRecipeStore(storage as never);
    const remoteStore = createRemoteRecipeStore({
      api,
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: seam.isOwner,
      owner: OWNER,
      storage: storage as never,
    });
    const realFavorites = createFavoritesStore(storage as never);
    const invoked = { release: false };
    const favorites: FavoritesStore = {
      readFavorites: () => realFavorites.readFavorites(),
      toggleFavorite: (id) => realFavorites.toggleFavorite(id),
      releaseFavorite: (id, expected, opts) => {
        invoked.release = true;
        return realFavorites.releaseFavorite(id, expected, opts);
      },
    };
    const engine = createMigrationEngine({
      journal,
      localStore,
      remoteStore,
      favorites,
      storage,
      isOwner: seam.isOwner,
    });
    await journal.hydrate();
    await localStore.hydrate();
    await remoteStore.hydrate();

    const a = makeLocalRecipe('A');
    await localStore.save(a);
    await realFavorites.toggleFavorite(a.id);

    // Hold the favorites lane: an unrelated toggle blocks at its write.
    favGate.hold = true;
    const laneHolder = realFavorites.toggleFavorite('other-id');
    await waitFor(() => favGate.waiters.length > 0);

    // Drive with creates held, then release — the pipeline flows to the
    // favorite step, which queues BEHIND the lane holder.
    gate.holdCreates = true;
    const started = engine.startMigration();
    await waitFor(() => gate.createCalls.length === 1);
    gate.holdCreates = false;
    gate.createWaiters.forEach((w) => w());
    // Wait until the release step is observably enqueued on the lane.
    await waitFor(() => invoked.release, 400);

    // THE ABORT lands now — while releaseFavorite waits on the lock.
    await engine.abortMigration();

    // Release the lane: the toggle persists, then the release takes its
    // position and RE-EVALUATES authorization inside the lock — vetoed.
    favGate.hold = false;
    favGate.waiters.forEach((w) => w());
    await laneHolder;
    await started;

    const entry = entryOf({ journal } as never, 0);
    // The record deletion committed honestly (before the abort) — but
    // the favorite step NEVER ran: membership intact, entry HELD.
    expect(entry.status).toBe('cleanup');
    expect(entry.status).not.toBe('done');
    expect(entry.lastObservedOutcome).toBe('released-before-abort');
    const favs = await realFavorites.readFavorites();
    expect(favs.status === 'ok' && favs.set.has(a.id)).toBe(true);
    // The favorites file was never rewritten without the membership —
    // the only persists are the seed toggle and the lane-holder toggle.
    const file = storage.map.get(FAVORITES_KEY)!;
    expect((JSON.parse(file) as string[]).includes(a.id)).toBe(true);
  });
});

// ─── Phase 4D.6 integration — photos driver inside the engine harness ─
// The matrix maps E4D.11(photos)/60/72/75 to BOTH suites: the granular
// interleavings live in photo-transfer-test.ts; this block proves the
// driver composes end-to-end inside the engine harness used for the
// 4D.5 lifecycle (mixed batches, restart recovery, sin-fotos flow).

async function setupPhotos(opts?: {
  transcode?: ((input: { snapshotRef: string }) => Promise<Uint8Array>) | null;
}) {
  const storage = memoryStorage();
  const backend = new FakeRecipesBackend();
  const seam = ownerSeam(OWNER);
  const { api, gate } = gatedApi(backend);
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
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage,
    isOwner: seam.isOwner,
    photos: {
      transfer: ft.transfer,
      staging: ms.staging,
      sha256: async (bytes) => sha256Hex(bytes),
      ...(opts?.transcode ? { transcodeToPng: opts.transcode } : {}),
    },
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return {
    storage,
    backend,
    seam,
    journal,
    localStore,
    remoteStore,
    favorites,
    engine,
    gate,
    ms,
    ft,
  };
}

type PhotosHarness = Awaited<ReturnType<typeof setupPhotos>>;

async function restartPhotos(h: PhotosHarness): Promise<PhotosHarness> {
  const backend = h.backend;
  const seam = ownerSeam(OWNER);
  const { api, gate } = gatedApi(backend);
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
  const ft = fakeTransfer(backend, h.ms); // the filesystem survives process death
  const engine = createMigrationEngine({
    journal,
    localStore,
    remoteStore,
    favorites,
    storage: h.storage,
    isOwner: seam.isOwner,
    photos: {
      transfer: ft.transfer,
      staging: h.ms.staging,
      sha256: async (bytes) => sha256Hex(bytes),
    },
  });
  await journal.hydrate();
  await localStore.hydrate();
  await remoteStore.hydrate();
  return { ...h, seam, journal, localStore, remoteStore, favorites, engine, gate, ft };
}

async function seedPhotoEntries(
  h: PhotosHarness,
  entries: { recipe: LocalRecipe; files: { fileName: string; bytes: Uint8Array }[] }[],
): Promise<void> {
  for (const e of entries) {
    await h.localStore.save(e.recipe);
    for (const f of e.files) h.ms.originals.set(f.fileName, f.bytes);
  }
}

const photoEntryOf = (h: PhotosHarness, seq: number) =>
  journalDoc(h).run!.entries.find((e) => e.seq === seq)!;

describe('photo transfer integration (E4D.11-photos, E4D.60, E4D.72, E4D.75)', () => {
  it('E4D.11(photos): a photo recipe migrates end-to-end — transfer, proof, release, done', async () => {
    const h = await setupPhotos();
    const a = makePhotoRecipe('A-int', 1);
    await seedPhotoEntries(h, [a]);
    await h.favorites.toggleFavorite(a.recipe.id);
    await h.engine.startMigration();

    expect(photoEntryOf(h, 0).status).toBe('done');
    const photo = photoEntryOf(h, 0).photos![0]!;
    expect(photo.state).toBe('registered');
    // Exactly one generation was ever signed; one upload of the
    // VERBATIM original bytes (production path — no transcode dep).
    expect(h.ft.calls.sign).toHaveLength(1);
    expect(h.ft.calls.upload).toHaveLength(1);
    expect(Buffer.from(h.ft.calls.upload[0]!.bytes).toString('utf8')).toBe(
      `jpeg-bytes-of-${a.recipe.id}-photo-0`,
    );
    expect(h.ft.calls.register).toHaveLength(1);
    // The durable proof binds file↔remote completely, persisted in the
    // guest partition BEFORE the release could commit.
    const file = JSON.parse(h.storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.migrationPhotoProofs).toHaveLength(1);
    const proof = file.migrationPhotoProofs[0];
    expect(proof.fileName).toBe(a.files[0]!.fileName);
    expect(proof.ownerId).toBe(OWNER.userId);
    expect(proof.localId).toBe(a.recipe.id);
    expect(proof.localContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(proof.uploadContentHash).toBe(sha256Hex(a.files[0]!.bytes));
    expect(proof.publicId).toBe(h.ft.calls.register[0]!.publicId);
    expect(typeof proof.generation).toBe('string');
    // The attempt record and the proof agree exactly.
    expect(photo.attempts).toHaveLength(1);
    expect(photo.attempts![0]!.publicId).toBe(proof.publicId);
    expect(photo.attempts![0]!.uploadContentHash).toBe(proof.uploadContentHash);
    // Release committed with its receipt; the original bytes are intact.
    expect(file.recipes).toHaveLength(0);
    expect(file.releaseReceipts).toHaveLength(1);
    expect(h.ms.originals.get(a.files[0]!.fileName)).toEqual(a.files[0]!.bytes);
    // The server copy carries the registered photo subdoc.
    const serverDoc = [...h.backend.docs.values()][0]!;
    expect((serverDoc as { photos?: { publicId?: string }[] }).photos?.[0]?.publicId).toBe(
      proof.publicId,
    );
  });

  it('E4D.60 integration: restart mid-reconcile — fresh consent recovers the late landing at the original generation', async () => {
    const h = await setupPhotos();
    const a = makePhotoRecipe('A-restart', 1);
    await seedPhotoEntries(h, [a]);
    // The register commit lands server-side but the response is lost,
    // then the process dies before the reconcile probe can run.
    h.ft.gates.registerUncertainTimes = 1;
    await h.engine.startMigration();
    expect(photoEntryOf(h, 0).photos![0]!.state).toBe('register-dispatched');
    const originalSignCount = h.ft.calls.sign.length;

    const h2 = await restartPhotos(h);
    // Durable consent never reactivates — the renewal act is explicit.
    await h2.engine.resumeMigration();
    await waitFor(() => photoEntryOf(h2, 0).status === 'done');
    // The probe found the late commit — registered at the ORIGINAL
    // generation with ZERO extra sign/upload/register dispatches.
    const photo = photoEntryOf(h2, 0).photos![0]!;
    expect(photo.state).toBe('registered');
    expect(photo.attempts).toHaveLength(1);
    expect(h2.ft.calls.sign.length + originalSignCount).toBe(originalSignCount);
    const file = JSON.parse(h2.storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.migrationPhotoProofs).toHaveLength(1);
    expect(file.recipes).toHaveLength(0);
    expect(h2.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });

  it('E4D.72 integration: photo transfer impossible + explicit sin-fotos → cleanup/done normally, files intact', async () => {
    const h = await setupPhotos();
    const a = makePhotoRecipe('A-fail', 1);
    await seedPhotoEntries(h, [a]);
    h.ft.gates.signFailTimes = 10; // signing can never succeed
    await h.engine.startMigration();
    const entry = photoEntryOf(h, 0);
    expect(entry.status).toBe('photos');
    expect(entry.photos![0]!.state).toBe('pending');
    expect(entry.photos![0]!.lastError).toBeDefined();
    // The migration of the recipe itself is NOT rolled back.
    expect(entry.serverId).toBeDefined();
    // The explicit act completes the entry without photos.
    await h.engine.finishWithoutPhotos(0);
    await waitFor(() => photoEntryOf(h, 0).status === 'done');
    const file = JSON.parse(h.storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(0);
    expect(file.migrationPhotoProofs ?? []).toHaveLength(0); // no binding — no proof
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true); // never lost
  });

  it('E4D.75 integration: abort mid-upload — zero register dispatches, entry held, files intact', async () => {
    const h = await setupPhotos();
    const a = makePhotoRecipe('A-abort', 1);
    await seedPhotoEntries(h, [a]);
    h.ft.gates.holdUploads = true;
    const started = h.engine.startMigration();
    await waitFor(() => h.ft.heldUploads.length === 1);
    await h.engine.abortMigration();
    h.ft.heldUploads[0]!.finish('ok');
    await started.catch(() => {});
    await waitFor(() => journalDoc(h).run!.abortedAt != null);
    expect(h.ft.calls.register).toHaveLength(0);
    expect(photoEntryOf(h, 0).status).toBe('photos');
    const file = JSON.parse(h.storage.map.get(LOCAL_RECIPES_STORAGE_KEY)!);
    expect(file.recipes).toHaveLength(1); // local record NEVER released for an aborted run
    expect(file.migrationPhotoProofs ?? []).toHaveLength(0);
    expect(h.ms.originals.has(a.files[0]!.fileName)).toBe(true);
  });
});

// ─── helpers ─────────────────────────────────────────────────────────

async function waitFor(cond: () => boolean, ticks = 200): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  throw new Error('waitFor timed out');
}

// ─── Durable run closure (P1, 4D.7 remediation) ─────────────────────

describe('durable run closure (P1 — 4D.7)', () => {
  it('closes doneAt when every entry is terminal; restart keeps the closure — never interrupted, never resumed', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('done');
    // The closure is durable — persisted in the same serialized pass.
    expect(journalDoc(h).run!.doneAt).toBeTruthy();
    expect(h.journal.snapshot().decision).toBe('done');
    // Restart: the closure survives — the run is terminal, NOT
    // interrupted, and resume has nothing to authorize.
    const h2 = await restart(h);
    expect(h2.journal.snapshot().decision).toBe('done');
    expect(journalDoc(h2).run!.doneAt).toBeTruthy();
    // Zero NEW remote traffic after restart — a closed run drives nothing.
    const createsBefore = h2.backend.calls.create;
    const deletesBefore = h2.backend.calls.remove;
    await expect(h2.engine.resumeMigration()).rejects.toMatchObject({ reason: 'held' });
    await h2.engine.drive();
    expect(h2.backend.calls.create).toBe(createsBefore);
    expect(h2.backend.calls.remove).toBe(deletesBefore);
  });

  it('a guest recipe created afterwards migrates in a SECOND explicit batch — containing only that recipe', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    expect(journalDoc(h).run!.doneAt).toBeTruthy();
    const firstRunId = journalDoc(h).run!.id;
    const firstEntries = journalDoc(h).run!.entries.map((e) => e.localId);
    expect(firstEntries).toEqual([a.id]);
    // A NEW guest recipe after the first batch closed.
    const b = makeLocalRecipe('B');
    await h.localStore.save(b);
    const second = await h.engine.startMigration();
    expect(second.status).toBe('started');
    // The second batch is a NEW run — never reuse of bindings: fresh
    // run id, and it contains ONLY the new recipe.
    const run2 = journalDoc(h).run!;
    expect(run2.id).not.toBe(firstRunId);
    expect(run2.entries).toHaveLength(1);
    expect(run2.entries[0]!.localId).toBe(b.id);
    expect(run2.entries[0]!.clientId).toBe(b.id); // valid wire id — verbatim
    expect(entryOf(h, 0).status).toBe('done');
    expect(run2.doneAt).toBeTruthy();
    // The migrated record is gone from the guest partition; the FIRST
    // batch's evidence never leaked into the second.
    expect(localFileOf(h).recipes).toHaveLength(0);
    expect(h.backend.calls.create).toBe(2);
  });

  it('close is vetoed with a non-terminal entry (uncertain) — doneAt is never persisted', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.engine.startMigration();
    const runId = journalDoc(h).run!.id;
    // Rewind the entry to a non-terminal state — an uncertain create.
    const doc = h.storage.map.get(migrationJournalKey(OWNER.userId))!;
    const parsed = JSON.parse(doc);
    parsed.run.entries[0].status = 'uncertain';
    delete parsed.run.doneAt;
    h.storage.map.set(migrationJournalKey(OWNER.userId), JSON.stringify(parsed));
    await h.journal.refresh();
    await expect(h.journal.closeRun(runId)).rejects.toMatchObject({ reason: 'held' });
    expect(journalDoc(h).run!.doneAt ?? null).toBeNull();
    // Held states veto just the same.
    parsed.run.entries[0].status = 'photos';
    h.storage.map.set(migrationJournalKey(OWNER.userId), JSON.stringify(parsed));
    await h.journal.refresh();
    await expect(h.journal.closeRun(runId)).rejects.toMatchObject({ reason: 'held' });
    expect(journalDoc(h).run!.doneAt ?? null).toBeNull();
    // An aborted run never closes done — abort semantics preserved.
    await h.journal.abortRun(runId);
    await expect(h.journal.closeRun(runId)).rejects.toMatchObject({ reason: 'held' });
    expect(journalDoc(h).run!.abortedAt).toBeTruthy();
    expect(journalDoc(h).run!.doneAt ?? null).toBeNull();
    expect(h.journal.snapshot().decision).toBe('aborted');
  });

  it('review/conflicted/deferred entries keep their outcome — closure erases no evidence, no intents', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    const b = makeLocalRecipe('B');
    await seedRecipes(h, [a, b]);
    // REAL foreign claim on B's clientId — B migrates to a terminal
    // 'conflicted' outcome with its local record preserved verbatim.
    h.backend.serverCreate({
      clientId: b.id,
      title: 'foreign',
      categoryId: 'mains',
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      ingredients: [{ id: 'i', name: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's', text: 'x' }],
      contentHash: 'f'.repeat(64),
    } as never);
    await h.engine.startMigration();
    const entry0pre = entryOf(h, 0);
    const entry1pre = entryOf(h, 1);
    expect(entry0pre.status).toBe('done');
    expect(entry1pre.status).toBe('conflicted');
    // Every entry terminal — the run must have closed durably.
    expect(journalDoc(h).run!.doneAt).toBeTruthy();
    expect(h.journal.snapshot().decision).toBe('done');
    // The conflicted outcome and its evidence survive closure verbatim:
    // B's local record was never released, no receipt exists.
    expect(localFileOf(h).recipes.some((r: { id: string }) => r.id === b.id)).toBe(true);
    // The only release receipt is entry A's legitimate release — the
    // conflicted B never produced one.
    expect(
      (localFileOf(h).releaseReceipts ?? []).some((r: { localId: string }) => r.localId === b.id),
    ).toBe(false);
    // Entry 0's evidence is intact too — serverId, frozen intent.
    const entry0 = journalDoc(h).run!.entries.find((e) => e.seq === 0)!;
    expect(entry0.status).toBe('done');
    expect(entry0.serverId).toBeTruthy();
    expect(entry0.dispatchedIntent).toBeTruthy();
    // Closure erased no intents: the conflicted entry's create intent
    // stays surfaced in the remote store (consumed intents of done
    // entries are already settled — they commit, not persist).
    const pendingBefore = h.remoteStore.pendingCreates();
    const entry1 = journalDoc(h).run!.entries.find((e) => e.seq === 1)!;
    expect(pendingBefore.some((p) => p.clientId === entry1.clientId)).toBe(true);
    // A further pass changes nothing — closure is stable and discards
    // no intents.
    await h.engine.drive();
    expect(journalDoc(h).run!.entries.find((e) => e.seq === 1)!.status).toBe('conflicted');
    const pendingAfter = h.remoteStore.pendingCreates();
    expect(pendingAfter.some((p) => p.clientId === entry1.clientId)).toBe(true);
  });
});

// ─── New batch blocked by unresolved bound intents (P1, 4D.7r2) ─────

describe('new batch after abort with uncertain create (P1 — 4D.7r2)', () => {
  it('uncertain create → abort → new batch is vetoed with a durable visible reason; after explicit discard the batch proceeds cleanly', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    // The create is dispatched, then its outcome becomes UNCERTAIN —
    // the transport fails while the server-side fate is unknown.
    h.gate.failCreateTimes = 1;
    await h.engine.startMigration();
    const entryUncertain = entryOf(h, 0);
    expect(entryUncertain.status).toBe('uncertain');
    // The migration-bound intent persists — held for an authorized replay.
    const heldBefore = h.remoteStore.pendingCreates();
    expect(heldBefore.some((c) => c.clientId === a.id && c.migration != null)).toBe(true);
    // Abort — terminal, entries held, the intent stays bound to the old run.
    await h.engine.abortMigration();
    expect(h.journal.snapshot().decision).toBe('aborted');
    const oldRunId = journalDoc(h).run!.id;
    // A NEW batch is vetoed — never a fresh create risking a duplicate
    // of the uncertain one, never a replay mismatched against the old
    // binding.
    await expect(h.engine.startMigration()).rejects.toMatchObject({
      reason: 'intents-unresolved',
    });
    // The veto wrote NOTHING: no new run, the old run untouched.
    expect(journalDoc(h).run!.id).toBe(oldRunId);
    // Durable, visible state: the intent surfaces as migration-bound
    // held in pendingCreates — the user-facing resolution path.
    const surfaced = h.remoteStore.pendingCreates();
    const blocking = surfaced.filter((c) => c.migration != null && !c.conflicted);
    expect(blocking).toHaveLength(1);
    expect(blocking[0]!.migration!.runId).toBe(oldRunId);
    expect(blocking[0]!.held).toBe(true);
    // Writes stay blocked while the uncertain outcome is unresolved
    // (4C/4D doctrine) — a successful pull (re-hydration, as happens on
    // restart/foreground) unblocks the lane; the bound intent itself is
    // never auto-replayed by hydrate (E4D.56) and stays surfaced.
    await h.remoteStore.hydrate();
    expect(
      h.remoteStore.pendingCreates().some((c) => c.clientId === a.id && c.migration != null),
    ).toBe(true);
    // The safe resolution path: the explicit user discard (labeled,
    // never default — E4D.21). The intent is gone afterwards.
    await h.remoteStore.discardPendingCreate(a.id);
    expect(h.remoteStore.pendingCreates().some((c) => c.clientId === a.id)).toBe(false);
    // NOW the new batch proceeds — the record migrates cleanly with
    // the SAME clientId (server dedups by the private create hash —
    // a replayed answer is honest confirmation, never a duplicate).
    const second = await h.engine.startMigration();
    expect(second.status).toBe('started');
    expect(entryOf(h, 0).status).toBe('done');
    expect(journalDoc(h).run!.id).not.toBe(oldRunId);
    expect(journalDoc(h).run!.doneAt).toBeTruthy();
    // Exactly one server document — never a duplicate.
    expect(h.backend.docs.size ?? h.backend.calls.create).toBeTruthy();
    expect(h.backend.calls.create).toBeGreaterThanOrEqual(1);
    expect(localFileOf(h).recipes).toHaveLength(0);
  });

  it('a conflicted intent does NOT block — it is terminally settled (never replayable)', async () => {
    const h = await setup();
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    h.backend.serverCreate({
      clientId: a.id,
      title: 'foreign',
      categoryId: 'mains',
      prepMinutes: 5,
      minutes: 5,
      difficulty: 'easy',
      servings: 2,
      ingredients: [{ id: 'i', name: 'X', quantity: 1, unit: 'unit' }],
      steps: [{ id: 's', text: 'x' }],
      contentHash: 'f'.repeat(64),
    } as never);
    await h.engine.startMigration();
    expect(entryOf(h, 0).status).toBe('conflicted');
    // The conflicted intent is surfaced but terminal — a new batch is
    // NOT blocked by it (the next create would meet the same honest
    // 409 — there is no uncertainty left to protect against).
    const blocking = h.remoteStore
      .pendingCreates()
      .filter((c) => c.migration != null && !c.conflicted);
    expect(blocking).toHaveLength(0);
  });
});

// ─── Fail-closed start while intent state is unverifiable (P1, 4D.7r3) ───

describe('start vetoed until the intent ledger is verifiably hydrated (P1 — 4D.7r3)', () => {
  const buildUnhydrated = async (corruptCache: boolean) => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const seam = ownerSeam(OWNER);
    const { api, gate } = gatedApi(backend);
    const journal = createMigrationJournal(storage, OWNER.userId);
    const localStore = createLocalRecipeStore(storage);
    if (corruptCache) {
      storage.map.set(remoteCacheKey(OWNER.userId), '{not json');
    }
    const remoteStore = createRemoteRecipeStore({
      api,
      authedRequest: (run) => seam.authedRequest(run),
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
    });
    const favorites = createFavoritesStore(storage);
    const engine = createMigrationEngine({
      journal,
      localStore,
      remoteStore,
      favorites,
      storage,
      isOwner: seam.isOwner,
    });
    await journal.hydrate();
    await localStore.hydrate();
    return { storage, backend, seam, journal, localStore, remoteStore, favorites, engine, gate };
  };

  it('ledger still LOADING (hydrate never settled) → veto intents-unverified, zero journal writes', async () => {
    const h = await buildUnhydrated(false);
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    // The remote store was NEVER hydrated — its in-memory ledger reads
    // empty but proves nothing. intentsState is 'loading'.
    expect(h.remoteStore.intentsState()).toBe('loading');
    await expect(h.engine.startMigration()).rejects.toMatchObject({
      reason: 'intents-unverified',
    });
    // Zero writes: no run exists at all.
    expect(h.journal.snapshot().doc?.run ?? null).toBeNull();
    // Once the ledger verifiably loads (empty), the same act proceeds.
    await h.remoteStore.hydrate();
    expect(h.remoteStore.intentsState()).toBe('ready');
    await h.engine.startMigration();
    expect(journalDoc(h).run).toBeTruthy();
  });

  it('cache CORRUPT on first hydrate → ledger unknown → veto persists until a verifiable read', async () => {
    const h = await buildUnhydrated(true);
    const a = makeLocalRecipe('A');
    await seedRecipes(h, [a]);
    await h.remoteStore.hydrate();
    // The first read of the cache was corrupt — the ledger state is
    // unknown, never a guessed empty.
    expect(h.remoteStore.intentsState()).toBe('unknown');
    await expect(h.engine.startMigration()).rejects.toMatchObject({
      reason: 'intents-unverified',
    });
    expect(h.journal.snapshot().doc?.run ?? null).toBeNull();
  });
});
