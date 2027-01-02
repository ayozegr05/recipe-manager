// Deterministic uuids + real SHA-256 content hashes — the create-intent
// content validation and the settlement content comparison require them
// (same per-suite convention as recipes-provider-sync-test).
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

/**
 * E5F — Phase 5.2 favorites hardening (design §3.6). Every scenario
 * drives the REAL remote store's hydrate() end-to-end — never a
 * simulated store state. Barriers are deterministic deferreds; there
 * are no synchronization sleeps anywhere in this file.
 */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Text, View } from 'react-native';
import { ApiNetworkError, ApiError } from '@/lib/api-client';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import { isSyncedRecipe, type LocalRecipe, type SyncedRecipe } from '../data/local-recipe';
import {
  createRemoteRecipeStore,
  remoteCacheKey,
  RemoteRecipeStoreError,
  type RemoteOwner,
} from '../lib/remote-recipe-store';
import type { RecipesApi } from '../lib/sync-client';
import { FavoritesProvider, useFavorites } from '../lib/FavoritesProvider';
import { RecipesProvider, useRecipes } from '../lib/RecipesProvider';
import { I18nProvider } from '@/i18n';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import { withPartitionLock } from '../../sync/storage-partitions';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { en as enCatalog } from '@/i18n/locales/en';
import {
  mkStack,
  entryOf,
  refreshBody,
  apiFail,
  ENTRY_KEY,
  PERMIT_KEY,
  SID_A,
  type Stack as AuthStack,
} from '@/test-utils/auth-harness';
import { AuthController } from '@/features/auth/auth-controller';
import { ApiTimeoutError } from '@/lib/api-client';
import { es as esCatalog } from '@/i18n/locales/es';
import * as syncClient from '../lib/sync-client';

const OWNER_A: RemoteOwner = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };

let n = 0;
function makeLocalRecipe(title: string): LocalRecipe {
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
  return {
    ...body,
    id: `local-${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function wireOf(r: LocalRecipe): Parameters<FakeRecipesBackend['serverCreate']>[0] {
  return {
    clientId: r.id,
    contentHash: 'test-hash',
    title: r.title,
    categoryId: r.categoryId,
    prepMinutes: r.prepMinutes,
    minutes: r.minutes,
    difficulty: r.difficulty,
    servings: r.servings,
    ingredients: r.ingredients.map((i) => ({ ...i })) as never,
    steps: r.steps,
    favorite: false,
    tags: [],
  };
}

/** Network gate — positive ApiNetworkError simulation of connectivity loss. */
interface NetGate {
  offline: boolean;
}

function gatedApi(backend: FakeRecipesBackend, gate: NetGate): RecipesApi {
  const base = backend.asApi();
  const guard =
    <A extends unknown[], R>(fn: (...a: A) => Promise<R>) =>
    async (...a: A): Promise<R> => {
      if (gate.offline) throw new ApiNetworkError();
      return fn(...a);
    };
  return {
    list: guard(base.list),
    syncHead: guard(base.syncHead),
    changes: guard(base.changes),
    create: guard(base.create),
    get: guard(base.get),
    update: guard(base.update),
    remove: guard(base.remove),
  };
}

function makeStore(
  backend: FakeRecipesBackend,
  storage: ReturnType<typeof memoryStorage>,
  owner: RemoteOwner,
  opts?: { api?: RecipesApi },
) {
  const seam = ownerSeam(owner);
  const store = createRemoteRecipeStore({
    api: opts?.api ?? backend.asApi(),
    authedRequest: (run) => seam.authedRequest(run),
    isOwner: seam.isOwner,
    owner,
    storage,
  });
  return { store, seam };
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (v: T | PromiseLike<T>) => void;
  reject: (e: unknown) => void;
} {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Flush the microtask queue — deterministic, never a wall-clock sleep. */
const flush = async (rounds = 30): Promise<void> => {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
};

/** Seed: one recipe on the server, unfavorited, and a hydrated store. */
async function seededStore(
  backend: FakeRecipesBackend,
  storage: ReturnType<typeof memoryStorage>,
  opts?: { api?: RecipesApi },
) {
  const doc = backend.serverCreate(wireOf(makeLocalRecipe('Fav target')));
  const ms = makeStore(backend, storage, OWNER_A, opts);
  const boot = await ms.store.hydrate();
  expect(boot.status).toBe('ready');
  const synced = boot.recipes.find((r) => r.id === doc.id) as SyncedRecipe;
  expect(synced).toBeTruthy();
  expect(synced.favorite).toBe(false);
  return { ...ms, doc, synced };
}

/** Durable cache file bytes of the owner partition. */
function durableBytes(storage: ReturnType<typeof memoryStorage>): string {
  return storage.map.get(remoteCacheKey(OWNER_A.userId)) ?? '';
}

beforeEach(() => {
  n = 0;
});

describe('E5F.1 — toggle online confirmed: PATCH on the wire, rev increment', () => {
  it('favorite toggle dispatches a fenced PATCH and confirms with rev+1', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const { store, synced, doc } = await seededStore(backend, storage);

    const updatesBefore = backend.calls.update;
    const saved = (await store.save({ ...synced, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
    expect(saved.rev).toBe(synced.rev + 1);
    expect(backend.calls.update).toBe(updatesBefore + 1);
    expect(backend.docs.get(doc.id)!.favorite).toBe(true);
    // Confirmed — zero pending evidence anywhere.
    expect(saved.pendingSync).not.toBe(true);
    expect(store.hasPendingWrite(doc.id)).toBe(false);
    expect(store.settlementOf(doc.id)).not.toBe('operation-unresolved');
  });
});

describe('E5F.2/2e — toggle offline AFTER a successful hydration: durable intent, zero effect, explicit-only resolution', () => {
  it('PATCH never lands, pendingSync durable byte-verified, reconnect alone dispatches nothing, explicit retry executes exactly once', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    const { store, synced, doc } = await seededStore(backend, storage, { api });

    // Connectivity drops AFTER the successful hydration — the store's
    // behavior is conserved verbatim (E5F.2e pins conservation).
    gate.offline = true;
    const updatesBefore = backend.calls.update;
    await expect(store.save({ ...synced, favorite: true })).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    // The wire never carried effect — the server record is untouched.
    expect(backend.docs.get(doc.id)!.favorite).toBe(false);

    // The intent is DURABLE — byte-proof in the partition file: the
    // persisted payload carries both the intent and the pendingSync flag.
    const bytes = durableBytes(storage);
    expect(bytes).toContain(doc.id);
    const parsed = JSON.parse(bytes);
    expect(parsed.pendingIntents.some((p: { serverId: string }) => p.serverId === doc.id)).toBe(
      true,
    );
    expect(
      parsed.recipes.some(
        (r: { id: string; pendingSync?: boolean }) => r.id === doc.id && r.pendingSync === true,
      ),
    ).toBe(true);
    expect(store.hasPendingWrite(doc.id)).toBe(true);

    // Reconnect — NO auto-flush: zero dispatch without the explicit
    // gesture. The gate intercepts before the transport, so the counter
    // moves ONLY when a request genuinely hits the wire.
    gate.offline = false;
    await flush();
    expect(backend.calls.update).toBe(updatesBefore);
    expect(backend.docs.get(doc.id)!.favorite).toBe(false); // unchanged server-side

    // Explicit retry — the ONLY sanctioned resolution — fences with the
    // ORIGINAL baseRev and executes exactly once.
    const beforeRetry = backend.calls.update;
    const resolved = (await store.retryPendingWrite(doc.id)) as SyncedRecipe;
    expect(resolved.favorite).toBe(true);
    expect(backend.calls.update).toBe(beforeRetry + 1);
    expect(backend.docs.get(doc.id)!.favorite).toBe(true);
    expect(store.hasPendingWrite(doc.id)).toBe(false);
    // A second retry is a no-op — the intent is consumed.
    const afterFirst = backend.calls.update;
    await store.retryPendingWrite(doc.id).catch(() => {});
    expect(backend.calls.update).toBe(afterFirst);
  });
});

describe('E5F.2b — restart between offline toggle and resolution: intent rehydrated verbatim, zero phantom dispatch', () => {
  it('a fresh store instance rehydrates the durable intent; reconnect dispatches nothing until the explicit retry', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    const gen1 = await seededStore(backend, storage, { api });

    gate.offline = true;
    await expect(gen1.store.save({ ...gen1.synced, favorite: true })).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    const baseRevAtToggle = JSON.parse(durableBytes(storage)).pendingIntents.find(
      (p: { serverId: string }) => p.serverId === gen1.doc.id,
    ).baseRev;

    // RESTART: a brand-new store instance over the same durable state.
    gate.offline = false;
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const updatesBefore = backend.calls.update;
    const boot2 = await gen2.store.hydrate();
    expect(boot2.status).toBe('ready');
    // The pull reconciles nothing — the server never moved — so the
    // intent survives verbatim with its ORIGINAL baseRev fence.
    expect(gen2.store.hasPendingWrite(gen1.doc.id)).toBe(true);
    const intentBytes = JSON.parse(durableBytes(storage)).pendingIntents.find(
      (p: { serverId: string }) => p.serverId === gen1.doc.id,
    );
    expect(intentBytes).toBeTruthy();
    expect(intentBytes.baseRev).toBe(baseRevAtToggle);
    // The record carries pendingSync — the heart's honest pending source.
    const rec = boot2.recipes.find((r) => r.id === gen1.doc.id) as SyncedRecipe;
    expect(rec.pendingSync).toBe(true);
    // Zero phantom dispatch across the whole restart+reconnect.
    expect(backend.calls.update).toBe(updatesBefore);

    // The established explicit surface resolves it — exactly once.
    const resolved = (await gen2.store.retryPendingWrite(gen1.doc.id)) as SyncedRecipe;
    expect(resolved.favorite).toBe(true);
    expect(backend.calls.update).toBe(updatesBefore + 1);
  });
});

describe('E5F.2c — external modification before retry: honest conflict through the original baseRev fence', () => {
  it('another device moves the record; the replay conflicts instead of overwriting; favorite follows the winning rev', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    const gen1 = await seededStore(backend, storage, { api });

    gate.offline = true;
    await expect(gen1.store.save({ ...gen1.synced, favorite: true })).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    gate.offline = false;

    // Another device moves the record (text edit) BEFORE the retry.
    const foreignEdit = await backend.update('bearer', gen1.doc.id, {
      baseRev: gen1.synced.rev,
      title: 'Edited elsewhere',
    } as never);
    expect(foreignEdit.recipe.rev).toBe(gen1.synced.rev + 1);

    // The replay fences with the ORIGINAL baseRev — the server rejects it.
    await expect(gen1.store.retryPendingWrite(gen1.doc.id)).rejects.toMatchObject({
      reason: 'conflict',
    });
    // The foreign write WON — the favorite toggle never overwrote it.
    expect(backend.docs.get(gen1.doc.id)!.title).toBe('Edited elsewhere');
    expect(backend.docs.get(gen1.doc.id)!.favorite).toBe(false);
    // The honest conflict surface: applied server state carries the
    // winning revision — the favorite follows it (D5 granularity).
    const applied = gen1.store.snapshotRecipes().find((r) => r.id === gen1.doc.id);
    expect(applied).toBeTruthy();
    expect((applied as SyncedRecipe).rev).toBe(foreignEdit.recipe.rev);
  });
});

describe('E5F.2d — REAL offline boot + valid cache + failed pull: explicit refusal, zero intent, zero pending', () => {
  it('hydrate executes genuinely with the API unreachable; the toggle is refused before any persistence — durable byte-proof', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);

    // Phase 1 — healthy generation: valid cache + cursor durable.
    const gen1 = await seededStore(backend, storage, { api });
    expect(durableBytes(storage)).toContain(gen1.doc.id);
    const bytesBeforeBoot = durableBytes(storage);

    // Phase 2 — REAL offline boot: a fresh store instance reads the
    // valid cache, the pull genuinely throws (positively typed network
    // failure) and writeAllowed stays false.
    gate.offline = true;
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('sync-remote-failed');
    expect(boot.recipes.length).toBeGreaterThan(0); // valid cache WAS served

    // The favorite toggle is REFUSED by guardWrites before any intent persists.
    const cached = boot.recipes.find((r) => r.id === gen1.doc.id) as SyncedRecipe;
    const writesBefore = storage.setKeys.length;
    await expect(gen2.store.save({ ...cached, favorite: true })).rejects.toMatchObject({
      reason: 'write-failed',
    });
    // ZERO durable intent — the file bytes are EXACTLY what they were
    // before the gesture; the heart must never render pending: a
    // pending heart asserts a durable intent exists and none does.
    expect(durableBytes(storage)).toBe(bytesBeforeBoot);
    expect(storage.setKeys.length).toBe(writesBefore);
    expect(gen2.store.hasPendingWrite(gen1.doc.id)).toBe(false);
    const rec = gen2.store.snapshotRecipes().find((r) => r.id === gen1.doc.id);
    expect(rec?.pendingSync).not.toBe(true);
  });
});

describe('E5F.2f — recovery: write access returns ONLY via a fresh successful remote hydration', () => {
  it('offline boot → refusal → reconnect → real re-hydrate → toggle persists + explicit retry resolves exactly once', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    const gen1 = await seededStore(backend, storage, { api });

    gate.offline = true;
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('error');
    const cached = boot.recipes.find((r) => r.id === gen1.doc.id) as SyncedRecipe;
    await expect(gen2.store.save({ ...cached, favorite: true })).rejects.toMatchObject({
      reason: 'write-failed',
    });

    // Connectivity alone restores NOTHING — writes stay refused until a
    // pull actually completes (positive control: still-offline refresh).
    const stillOffline = await gen2.store.refresh();
    expect(stillOffline.status).toBe('error');
    await expect(gen2.store.save({ ...cached, favorite: true })).rejects.toMatchObject({
      reason: 'write-failed',
    });

    // Reconnect + fresh REAL hydration — write access rehabilitated.
    gate.offline = false;
    const recovered = await gen2.store.refresh();
    expect(recovered.status).toBe('ready');
    const target = recovered.recipes.find((r) => r.id === gen1.doc.id) as SyncedRecipe;

    // The toggle now persists its durable intent and the explicit retry
    // surface resolves it exactly once — end-to-end.
    gate.offline = true; // drop again mid-toggle: intent durable, dispatch uncertain
    await expect(gen2.store.save({ ...target, favorite: true })).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    expect(gen2.store.hasPendingWrite(gen1.doc.id)).toBe(true);
    gate.offline = false;
    const beforeRetry = backend.calls.update;
    const resolved = (await gen2.store.retryPendingWrite(gen1.doc.id)) as SyncedRecipe;
    expect(resolved.favorite).toBe(true);
    expect(backend.calls.update).toBe(beforeRetry + 1);
  });
});

describe('E5F.2g — typed-cause distinction across EVERY failure cause (real hydrate per run)', () => {
  it('(a) corrupt durable file → status corrupt, zero writes anywhere', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    storage.map.set(remoteCacheKey(OWNER_A.userId), '{{{not-json');
    const { store } = makeStore(backend, storage, OWNER_A);
    const boot = await store.hydrate();
    expect(boot.status).toBe('corrupt');
    expect(storage.setKeys.length).toBe(0);
  });

  it('(b) read timeout → status timeout — distinct from corruption and sync failure', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const realGet = storage.getItem;
    storage.getItem = () => new Promise<string | null>(() => {}); // never resolves
    const { store } = makeStore(backend, storage, OWNER_A);
    const boot = await store.hydrate();
    expect(boot.status).toBe('timeout');
    storage.getItem = realGet;
  }, 15000);

  it('(c) storage adapter failure on READ → error + local-storage-error — never a connectivity claim', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const realGet = storage.getItem;
    storage.getItem = async () => {
      throw new Error('adapter broken');
    };
    const { store } = makeStore(backend, storage, OWNER_A);
    const boot = await store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('local-storage-error');
    storage.getItem = realGet;
  });

  it('(d) setItem failure DURING the pull → local-persist-error — distinct from sync failure: the server WAS reachable', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    // Healthy first generation — valid cache with a sync cursor.
    const gen1 = await seededStore(backend, storage);
    expect(gen1.synced).toBeTruthy();

    // Fresh boot: reads fine, but the durable write inside the pull
    // rejects — positively a LOCAL persistence problem.
    const realSet = storage.setItem;
    storage.setItem = async () => {
      throw new Error('disk full');
    };
    const gen2 = makeStore(backend, storage, OWNER_A);
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('local-persist-error');
    storage.setItem = realSet;
  });

  it('(e) offline pull with valid cache → sync-remote-failed — positively typed, never any-exception', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    await seededStore(backend, storage, { api });
    gate.offline = true;
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const boot = await gen2.store.hydrate();
    expect(boot.status === 'error' && boot.cause).toBe('sync-remote-failed');
  });

  it('(e-control) an UNTYPED exception in the pull classifies unknown — never mislabeled as a network problem', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seededStore(backend, storage);
    const weird = backend.asApi({
      changes: async () => {
        throw new Error('something entirely unexpected');
      },
    });
    const gen2 = makeStore(backend, storage, OWNER_A, { api: weird });
    const boot = await gen2.store.hydrate();
    expect(boot.status === 'error' && boot.cause).toBe('unknown');
  });

  it('(f) genuine owner rotation mid-pull → stale-owner — and NEVER superseded (control of the conjunct order)', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seededStore(backend, storage);

    // Hold the pull mid-flight, rotate the owner, then release.
    const gate = deferred<void>();
    let holdOn = true;
    const held = backend.asApi({
      changes: async (b, s, o) => {
        if (holdOn) await gate.promise;
        return backend.changes(b, s, o);
      },
    });
    const gen2 = makeStore(backend, storage, OWNER_A, { api: held });
    const bootPromise = gen2.store.hydrate();
    await flush();
    gen2.seam.flip(); // the session genuinely rotates under the hydration
    holdOn = false;
    gate.resolve();
    const boot = await bootPromise;
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('stale-owner');
    expect(boot.status).not.toBe('superseded');
  });
});

/**
 * E5F.2h — concurrent same-owner hydrations: the superseded generation
 * never mutates live state. Every rig uses call-count-gated api methods:
 * the FIRST invocation belongs to hydration A, later ones to B.
 */
describe('E5F.2h — supersession discipline across concurrent hydrations', () => {
  /** Gate the first invocation of `changes` behind a test deferred; pass the rest. */
  function firstCallGatedApi(
    backend: FakeRecipesBackend,
    method: 'changes' | 'list' | 'syncHead',
    gate: { armed: boolean; barrier: ReturnType<typeof deferred<void>> },
  ): RecipesApi {
    let seen = 0;
    const base = backend.asApi();
    return {
      ...base,
      [method]: async (...args: never[]) => {
        seen += 1;
        if (seen === 1 && gate.armed) await gate.barrier.promise;
        return (base[method] as (...a: never[]) => Promise<never>)(...args);
      },
    } as RecipesApi;
  }

  /** Seed durable cache (sinceSeq present) so boots take the delta path. */
  async function seedDeltaCache(
    backend: FakeRecipesBackend,
    storage: ReturnType<typeof memoryStorage>,
    api?: RecipesApi,
  ) {
    const gen0 = await seededStore(backend, storage, api ? { api } : {});
    expect(durableBytes(storage)).toContain(gen0.doc.id);
    return gen0;
  }

  it('part 1 — overlap displacement: the older hydration classifies superseded; the newer owns the outcome', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seedDeltaCache(backend, storage);

    const gate = { armed: true, barrier: deferred<void>() };
    const api = firstCallGatedApi(backend, 'changes', gate);
    const { store } = makeStore(backend, storage, OWNER_A, { api });

    const pA = store.hydrate();
    await flush();
    const pB = store.hydrate(); // same instance — displaces A
    const resB = await pB;
    expect(resB.status).toBe('ready');
    // Release A — it completes without error yet classifies superseded.
    gate.armed = false;
    gate.barrier.resolve();
    const resA = await pA;
    expect(resA.status).toBe('superseded');
    // The surviving hydration governs write state — a toggle works.
    const target = resB.recipes[0] as SyncedRecipe;
    const saved = (await store.save({ ...target, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
  });

  it('part 2 — late rejection: writeAllowed stays true, bytes byte-identical, zero notices; positive control non-vacuous', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seedDeltaCache(backend, storage);

    // A hangs in its first changes page; B displaces and completes; A
    // then fails with a LATE network rejection.
    const gate = { armed: true, barrier: deferred<void>() };
    const failFirstAfterRelease = true;
    let seen = 0;
    const baseApi = backend.asApi();
    const api: RecipesApi = {
      ...baseApi,
      changes: async (b, s, o) => {
        seen += 1;
        const first = seen === 1;
        if (first && gate.armed) await gate.barrier.promise;
        if (first && failFirstAfterRelease) throw new ApiNetworkError();
        return baseApi.changes(b, s, o);
      },
    };
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    const pA = store.hydrate();
    await flush();
    const resB = await store.hydrate();
    expect(resB.status).toBe('ready');
    const bytesAfterB = durableBytes(storage);
    // A's late rejection lands in a dead generation.
    gate.armed = false;
    gate.barrier.resolve();
    const resA = await pA;
    expect(resA.status).toBe('superseded');
    // Zero mutation attributable to A — durable bytes byte-identical.
    expect(durableBytes(storage)).toBe(bytesAfterB);
    // writeAllowed STAYS true — an immediate favorite toggle works.
    const target = resB.recipes[0] as SyncedRecipe;
    const saved = (await store.save({ ...target, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
    void failFirstAfterRelease;

    // POSITIVE CONTROL — same rig, but A is the CURRENT hydration: its
    // genuine failure assigns writeAllowed=false and surfaces the typed
    // rejection (the negative assertions above are non-vacuous).
    const backend2 = new FakeRecipesBackend();
    const storage2 = memoryStorage();
    await seedDeltaCache(backend2, storage2);
    const solo = backend2.asApi({
      changes: async () => {
        throw new ApiNetworkError();
      },
    });
    const genSolo = makeStore(backend2, storage2, OWNER_A, { api: solo });
    const boot = await genSolo.store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('sync-remote-failed');
    const cached = boot.recipes[0] as SyncedRecipe;
    await expect(genSolo.store.save({ ...cached, favorite: true })).rejects.toMatchObject({
      reason: 'write-failed',
    });
  });

  it('part 3 — recipeContentHash barrier: zero post-displacement settlements; the living hydration settles correctly', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const netApi = gatedApi(backend, gate);
    const gen0 = await seedDeltaCache(backend, storage, netApi);

    // Offline toggle → durable uncertain intent WITH contentHash.
    gate.offline = true;
    await expect(gen0.store.save({ ...gen0.synced, favorite: true })).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    gate.offline = false;
    // The intent's frozen contentHash — captured NOW: a correct living
    // hydration CONSUMES the intent, so it is unreadable afterwards.
    const frozenIntentHash = JSON.parse(durableBytes(storage)).pendingIntents.find(
      (x: { serverId: string }) => x.serverId === gen0.doc.id,
    ).contentHash;
    expect(typeof frozenIntentHash).toBe('string');

    // Another device moves the record — the pull will observe a strictly
    // newer doc and run the settlement hash comparison.
    await backend.update('bearer', gen0.doc.id, {
      baseRev: gen0.synced.rev,
      title: 'Moved externally',
    } as never);

    // Hydration A blocks inside the recipeContentHash await of
    // notePulledResolution — test-controlled barrier through the hash seam.
    const { recipeContentHash } = jest.requireActual(
      '../lib/sync-client',
    ) as typeof import('../lib/sync-client');
    const hashBarrier = deferred<string>();
    let hashCalls = 0;
    const hashSpy = jest
      .spyOn(syncClient, 'recipeContentHash')
      .mockImplementation(async (content: unknown) => {
        hashCalls += 1;
        if (hashCalls === 1) return hashBarrier.promise; // A's call — held
        return (recipeContentHash as (c: unknown) => Promise<string>)(content);
      });

    try {
      const gen1 = makeStore(backend, storage, OWNER_A);
      const pA = gen1.store.hydrate();
      // Wait until A is genuinely inside the hash await.
      await waitFor(() => expect(hashCalls).toBe(1));

      // B displaces and completes FULLY — its settlement write is the
      // positive path: conflicted, because the foreign content differs
      // from the frozen intent.
      const resB = await gen1.store.hydrate();
      expect(resB.status).toBe('ready');
      expect(gen1.store.settlementOf(gen0.doc.id)).toBe('conflicted');
      const bytesAfterB = durableBytes(storage);

      // Release A's barrier — its hash resolves to the intent's OWN
      // frozen contentHash, so an unprotected continuation WOULD write
      // 'desired-state-satisfied' over B's honest 'conflicted'. The
      // discrimination is exact: protection means B's value survives.
      hashBarrier.resolve(frozenIntentHash);
      const resA = await pA;
      expect(resA.status).toBe('superseded');
      // ZERO post-displacement writes: the settlement stays B's honest
      // value, durable bytes are byte-identical, nothing else mutates.
      expect(gen1.store.settlementOf(gen0.doc.id)).toBe('conflicted');
      expect(durableBytes(storage)).toBe(bytesAfterB);
    } finally {
      hashSpy.mockRestore();
    }
  });

  it('part 5 — SYNC_WINDOW_EXPIRED late arrival: zero cursor mutation, zero syncHead traffic; positive control recovers', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seedDeltaCache(backend, storage);

    // A's first changes page hangs, then fails LATE with the expiry
    // signal — after B already displaced A and completed.
    const gate = { armed: true, barrier: deferred<void>() };
    let seen = 0;
    const baseApi = backend.asApi();
    const api: RecipesApi = {
      ...baseApi,
      changes: async (b, s, o) => {
        seen += 1;
        const first = seen === 1;
        if (first && gate.armed) await gate.barrier.promise;
        if (first) throw new ApiError(409, 'SYNC_WINDOW_EXPIRED', undefined, {});
        return baseApi.changes(b, s, o);
      },
    };
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    const pA = store.hydrate();
    await flush();
    const resB = await store.hydrate();
    expect(resB.status).toBe('ready');
    const bytesAfterB = durableBytes(storage);
    const syncHeadAfterB = backend.calls.syncHead;
    const sinceSeqAfterB = JSON.parse(bytesAfterB).sinceSeq;

    gate.armed = false;
    gate.barrier.resolve();
    const resA = await pA;
    expect(resA.status).toBe('superseded');
    // Zero cursor mutation, zero bytes drift — and crucially ZERO
    // additional syncHead traffic: the expired superseded hydration
    // never restarted the protocol.
    expect(durableBytes(storage)).toBe(bytesAfterB);
    expect(JSON.parse(durableBytes(storage)).sinceSeq).toBe(sinceSeqAfterB);
    expect(backend.calls.syncHead).toBe(syncHeadAfterB);
    // A favorite toggle immediately after works — the surviving
    // hydration governs write state.
    const target = resB.recipes[0] as SyncedRecipe;
    const saved = (await store.save({ ...target, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);

    // POSITIVE CONTROL — the CURRENT hydration receiving the expiry
    // signal executes the normal fullSync recovery: syncHead traffic
    // dispatches, the cursor resets and re-establishes, hydration ready.
    const backend2 = new FakeRecipesBackend();
    const storage2 = memoryStorage();
    await seedDeltaCache(backend2, storage2);
    // Advance the feed past the cached cursor, then expire the whole
    // retained window — the delta genuinely cannot be served.
    backend2.serverCreate(wireOf(makeLocalRecipe('window mover')));
    backend2.pruneBefore = backend2.seq + 1;
    const headsBefore = backend2.calls.syncHead;
    const genSolo = makeStore(backend2, storage2, OWNER_A);
    const boot = await genSolo.store.hydrate();
    expect(boot.status).toBe('ready');
    expect(backend2.calls.syncHead).toBe(headsBefore + 1);
    expect(JSON.parse(durableBytes(storage2)).sinceSeq).not.toBeNull();
  });
});

describe('E5F.2h part 4 — post-replay caller-continuation window + persist in-lock displacement', () => {
  /**
   * Deterministic window injection: A's replay reads exactly one empty
   * final page (the cursor is already at head), whose `nextSince` sits
   * behind a one-shot GETTER. The read happens INSIDE replay's loop —
   * after the last internal live() check, synchronously before the
   * return — so starting B there lands the invalidation EXACTLY in the
   * microtask window that only the caller-continuation re-check (and
   * the persist in-lock re-evaluation) can cover, with zero timing
   * sensitivity. Byte discrimination: exactly ONE durable write is
   * legitimate after seeding — B's final persist; any write committed
   * by A's dead continuation is count-detectable.
   */
  it('displacement in the exact caller window — superseded continuation commits zero bytes, zero restarts; result superseded', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seededStore(backend, storage);
    // Delta-path preconditions: valid cache with a cursor at the feed head.
    expect(JSON.parse(durableBytes(storage)).sinceSeq).not.toBeNull();

    const baseApi = backend.asApi();
    let seen = 0;
    let instrumentedStore: ReturnType<typeof makeStore>['store'] | null = null;
    const bHolder: { promise: Promise<unknown> | null } = { promise: null };
    const api: RecipesApi = {
      ...baseApi,
      changes: async (b, s, o) => {
        seen += 1;
        const res = await baseApi.changes(b, s, o);
        if (seen !== 1) return res;
        const realNext = res.nextSince;
        let fired = false;
        const wrapped = { ...res };
        Object.defineProperty(wrapped, 'nextSince', {
          configurable: true,
          get() {
            if (!fired) {
              fired = true;
              // B starts — pullSeq advances SYNCHRONOUSLY at call time,
              // inside replay's post-check synchronous run: the exact
              // caller-continuation window.
              bHolder.promise = instrumentedStore!.hydrate();
            }
            return realNext;
          },
        });
        return wrapped as typeof res;
      },
    };
    const instrumented = makeStore(backend, storage, OWNER_A, { api });
    instrumentedStore = instrumented.store;

    // Count durable writes from here — the only legitimate one left is
    // B's final persist (both hydrations take the delta path: zero
    // watermark writes).
    storage.setKeys.length = 0;
    const syncHeadBaseline = backend.calls.syncHead;

    const pA = instrumented.store.hydrate();
    const resA = await pA;
    expect(resA.status).toBe('superseded');

    // B — started synchronously inside the getter — completes fully and
    // owns the outcome (positive path: the living hydration commits).
    expect(bHolder.promise).not.toBeNull();
    const resB = (await bHolder.promise) as Awaited<ReturnType<typeof instrumented.store.hydrate>>;
    expect(resB.status).toBe('ready');

    // Exactly ONE durable write happened since seeding — B's own. A's
    // dead continuation committed zero bytes: the caller re-check
    // abandoned every post-await mutation and the persist in-lock
    // generation re-evaluation skipped the write itself.
    expect(storage.setKeys.length).toBe(1);
    // Zero protocol restarts — no syncHead traffic beyond the baseline.
    expect(backend.calls.syncHead).toBe(syncHeadBaseline);
    // The surviving hydration governs — an immediate favorite toggle works.
    const snap = instrumented.store.snapshotRecipes();
    const saved = (await instrumented.store.save({
      ...snap[0]!,
      favorite: true,
    })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
  });

  it('positive path — the LIVING hydration assigns its cursor and commits byte-verifiably after its re-checks pass', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seededStore(backend, storage);
    const { store } = makeStore(backend, storage, OWNER_A);
    const boot = await store.hydrate();
    expect(boot.status).toBe('ready');
    storage.setKeys.length = 0;
    const again = await store.refresh();
    expect(again.status).toBe('ready');
    // The live pull's terminal persist committed — exactly one write.
    expect(storage.setKeys.length).toBe(1);
    expect(JSON.parse(durableBytes(storage)).sinceSeq).not.toBeNull();
  });
});

describe('E5F.2h part 4b — persist lock-wait displacement window (sabotage-discriminating)', () => {
  /**
   * The one window ONLY the in-lock re-evaluation covers: live() was
   * still true when persist() queued, and the generation dies WHILE it
   * waits for the partition lock. Deterministic construction, zero
   * timing sensitivity:
   *   1. A's changes response is held by a test barrier — A parks in
   *      its replay await, long past loadCache;
   *   2. the test acquires the partition lock directly (the same global
   *      keyed registry the store uses) — guaranteed after loadCache;
   *   3. the response releases: replay completes, the caller check
   *      passes (still live), persistPull hits the busy lock — A is
   *      QUEUED, with no alternative path (fixed microtask distance);
   *   4. B starts — pullSeq advances while A waits in the lock queue;
   *   5. the lock frees; A's persist acquires — the in-lock
   *      re-evaluation is its only remaining guard.
   * Byte discrimination: exactly ONE durable write is legitimate after
   * arming — B's final persist; a dead-generation commit is a second.
   */
  it('displacement during the lock wait — zero bytes committed by the dead generation', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    await seededStore(backend, storage);

    const baseApi = backend.asApi();
    let armed = false;
    let seen = 0;
    const changesGate = deferred<unknown>();
    const api: RecipesApi = {
      ...baseApi,
      changes: async (b, s, o) => {
        seen += 1;
        const res = await baseApi.changes(b, s, o);
        if (armed && seen === 1) await changesGate.promise;
        return res;
      },
    };
    const { store } = makeStore(backend, storage, OWNER_A, { api });
    const boot = await store.hydrate();
    expect(boot.status).toBe('ready');

    // Count durable writes from here — the only legitimate one left is
    // B's final persist (delta path: zero watermark writes).
    storage.setKeys.length = 0;
    const partKey = remoteCacheKey(OWNER_A.userId);

    // 1. A starts hydrating; its changes response is held mid-replay.
    armed = true;
    seen = 0;
    const pA = store.hydrate();
    await flush(30);
    expect(backend.calls.changes).toBeGreaterThan(0);

    // 2. The test acquires the partition lock — A is past loadCache,
    //    parked in the network await, so the acquisition is uncontended.
    let releaseLock!: () => void;
    const lockBody = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const held = withPartitionLock(partKey, () => lockBody);
    await flush(10);

    // 3. Release the feed response — replay completes, the caller check
    //    passes (live — B not started), persistPull queues on the lock.
    changesGate.resolve(undefined);
    await flush(30);

    // 4. B starts — invalidation lands while A waits in the lock queue.
    const pB = store.hydrate();
    await flush(5);

    // 5. The lock frees — A's queued persist acquires it first (FIFO).
    releaseLock();
    await held;
    const resA = await pA;
    expect(resA.status).toBe('superseded');
    const resB = await pB;
    expect(resB.status).toBe('ready');

    // Exactly ONE durable write since arming — B's own. A's dead
    // persist committed zero bytes (the in-lock re-evaluation skipped
    // it); a sabotaged in-lock check yields a second write — the
    // discrimination this regression verifies.
    expect(storage.setKeys.length).toBe(1);
  });
});

describe('E5F.3 — concurrent toggle vs text edit across devices: conflict doctrine, favorite follows the winning rev', () => {
  /**
   * Device B is wire-level (backend.update direct): on a single device
   * two live store instances for the SAME owner cannot coexist — the
   * partition claim is a single global slot per owner key, by design.
   * What matters to the doctrine is genuinely simultaneous WIRE
   * effects: A's PATCH is in flight (barrier-held before reaching the
   * backend) while B's edit lands server-side. Both orderings pinned.
   */
  it('toggle in flight while the foreign edit lands — conflict surface honest, favorite follows the winning rev', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const baseApi = backend.asApi();
    const updateGate = deferred<unknown>();
    let held = true;
    const api: RecipesApi = {
      ...baseApi,
      update: async (...a: Parameters<RecipesApi['update']>) => {
        if (held) await updateGate.promise;
        return baseApi.update(...a);
      },
    };
    const gen = await seededStore(backend, storage, { api });

    // A's toggle dispatches — the PATCH is genuinely in flight.
    const saveP = gen.store.save({ ...gen.synced, favorite: true }).then(
      (r) => ({ outcome: 'ok' as const, recipe: r }),
      (e) => ({ outcome: 'error' as const, error: e }),
    );
    await flush(40);

    // Device B's text edit lands on the server WHILE A's write is in flight.
    const foreign = await backend.update('bearer', gen.doc.id, {
      baseRev: gen.synced.rev,
      title: 'Edited on B',
    } as never);
    expect(foreign.recipe.rev).toBe(gen.synced.rev + 1);

    // A's PATCH arrives with the original baseRev — fenced, conflicted.
    held = false;
    updateGate.resolve(undefined);
    const res = await saveP;
    expect(res.outcome).toBe('error');
    if (res.outcome === 'error') {
      expect((res.error as { reason: string }).reason).toBe('conflict');
    }

    // Zero silent merge: the favorite never rode the winning revision.
    const serverDoc = backend.docs.get(gen.doc.id)!;
    expect(serverDoc.title).toBe('Edited on B');
    expect(serverDoc.favorite).toBe(false);

    // The honest surface converges: A refreshes to the server truth —
    // the favorite follows the winning rev (here: NOT favorited).
    const refresh = await gen.store.refresh();
    expect(refresh.status).toBe('ready');
    const applied = gen.store.snapshotRecipes().find((r) => r.id === gen.doc.id) as SyncedRecipe;
    expect(applied.rev).toBe(serverDoc.rev);
    expect(applied.favorite).toBe(false);
  });

  it('reverse ordering — the toggle lands first and wins: the favorite persists, the foreign edit is the one fenced', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gen = await seededStore(backend, storage);

    // A's toggle lands cleanly — the winning revision is favorited.
    const saved = (await gen.store.save({ ...gen.synced, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
    expect(backend.docs.get(gen.doc.id)!.favorite).toBe(true);

    // Device B's edit — dispatched from the pre-toggle baseRev — is the
    // one the fence rejects; the favorite survives on the winning rev.
    await expect(
      backend.update('bearer', gen.doc.id, {
        baseRev: gen.synced.rev,
        title: 'Edited on B',
      } as never),
    ).rejects.toMatchObject({ status: 409 });
    const serverDoc = backend.docs.get(gen.doc.id)!;
    expect(serverDoc.favorite).toBe(true);
    expect(serverDoc.title).not.toBe('Edited on B');

    // Convergence keeps the favorite — it followed the winning rev.
    const refresh = await gen.store.refresh();
    expect(refresh.status).toBe('ready');
    const applied = gen.store.snapshotRecipes().find((r) => r.id === gen.doc.id) as SyncedRecipe;
    expect(applied.favorite).toBe(true);
  });
});

describe('E5F.4 — account switch with an in-flight toggle: fencing kills it, zero effect on the wrong account', () => {
  it('rotation lands while the PATCH is in flight — the response never applies to cache or durable bytes', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gen = await seededStore(backend, storage);
    const baseApi = backend.asApi();
    const updateGate = deferred<unknown>();
    let updateCalls = 0;
    const api: RecipesApi = {
      ...baseApi,
      update: async (...a: Parameters<RecipesApi['update']>) => {
        updateCalls += 1;
        const res = await baseApi.update(...a);
        await updateGate.promise;
        return res;
      },
    };
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('ready');
    const rec = boot.recipes.find((r) => r.id === gen.doc.id) as SyncedRecipe;

    const saveP = gen2.store.save({ ...rec, favorite: true }).then(
      (r) => ({ outcome: 'ok' as const, recipe: r }),
      (e) => ({ outcome: 'error' as const, error: e }),
    );
    await flush(40);
    expect(updateCalls).toBe(1); // the PATCH is genuinely in flight

    // Rotation lands mid-flight — the session is dead before the response.
    gen2.seam.flip();
    updateGate.resolve(undefined);
    const res = await saveP;
    // Fenced: the mutation never resolves as a success of the dead session.
    expect(res.outcome).toBe('error');
    if (res.outcome === 'error') {
      expect(['stale-owner', 'write-uncertain']).toContain(
        (res.error as { reason: string }).reason,
      );
    }
    // Zero effect of the dead session anywhere the NEW session could
    // observe: the in-memory snapshot never carries the dead write as
    // confirmed truth — whatever the server did with the wire write, a
    // dead session never APPLIES it locally. (The durable intent may
    // legitimately survive: it is uncertainty EVIDENCE — the PATCH was
    // genuinely dispatched and its outcome is unknown — recoverable only
    // through the established replay surface on a legitimate re-login,
    // never applicable silently as confirmed state.)
    const snap = gen2.store.snapshotRecipes().find((r) => r.id === gen.doc.id) as SyncedRecipe;
    expect(snap).toBeTruthy();
    expect(snap.favorite).not.toBe(true);
  });

  it('rotation lands BEFORE the dispatch position — the wire never carries the toggle', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gen = await seededStore(backend, storage);
    const baseApi = backend.asApi();
    let updateCalls = 0;
    const api: RecipesApi = {
      ...baseApi,
      update: async (...a: Parameters<RecipesApi['update']>) => {
        updateCalls += 1;
        return baseApi.update(...a);
      },
    };
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('ready');
    const rec = boot.recipes.find((r) => r.id === gen.doc.id) as SyncedRecipe;
    const updatesBefore = updateCalls;

    // Rotate FIRST, then gesture: fencing at enqueue/dispatch position
    // vetoes before any traffic — zero wire effect on the account.
    gen2.seam.flip();
    await expect(gen2.store.save({ ...rec, favorite: true })).rejects.toMatchObject({
      reason: 'stale-owner',
    });
    expect(updateCalls).toBe(updatesBefore);
    expect(backend.docs.get(gen.doc.id)!.favorite).toBe(false);
  });
});

describe('E5F.5 — demo favorites isolation: synced ids NEVER enter the local set; demo lane global by design', () => {
  function IsoProbe() {
    const { isReady, isFavorite, toggleFavorite, rejection } = useFavorites();
    return (
      <View>
        <Text testID="ready">{String(isReady)}</Text>
        <Text testID="demo-fav">{String(isFavorite('demo-local-1'))}</Text>
        <Text testID="synced-fav">{String(isFavorite('synced-1'))}</Text>
        <Text testID="rejection">{rejection ? rejection.kind : 'none'}</Text>
        <Text testID="toggle-demo" onPress={() => toggleFavorite('demo-local-1')}>
          toggle-demo
        </Text>
        <Text testID="toggle-synced" onPress={() => toggleFavorite('synced-1')}>
          toggle-synced
        </Text>
      </View>
    );
  }

  const syncedRecord = {
    id: 'synced-1',
    rev: 3,
    clientId: 'client-1',
    favorite: false,
    title: 'Synced',
  } as never;

  it('a synced toggle routes through the recipes lane — the demo key NEVER gains the synced id', async () => {
    await AsyncStorage.clear();
    const saveSpy = jest.fn().mockResolvedValue(syncedRecord);
    const seam = {
      getRecipe: (id: string | undefined) => (id === 'synced-1' ? syncedRecord : undefined),
      saveLocalRecipe: saveSpy,
      status: 'ready' as const,
      hydrationCause: null,
    };
    await render(
      <FavoritesProvider recipes={seam}>
        <IsoProbe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));

    await fireEvent.press(screen.getByTestId('toggle-synced'));
    await waitFor(() => expect(saveSpy).toHaveBeenCalled());
    // The synced favorite NEVER enters the local demo set — zero
    // cross-lane leakage, regardless of which account is active.
    const stored = await AsyncStorage.getItem('@recipme/demo-favorites');
    expect(stored == null || !JSON.parse(stored).includes('synced-1')).toBe(true);
  });

  it('demo favorites are global across accounts by design — visible without any account context', async () => {
    await AsyncStorage.clear();
    await render(
      <FavoritesProvider recipes={null}>
        <IsoProbe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));
    await fireEvent.press(screen.getByTestId('toggle-demo'));
    await waitFor(() => expect(screen.getByTestId('demo-fav').props.children).toBe('true'));
    // Persisted under the clearly-namespaced DEMO key — device-local,
    // account-independent by design (demo lane is read-only sample data).
    const stored = await AsyncStorage.getItem('@recipme/demo-favorites');
    expect(JSON.parse(stored!)).toContain('demo-local-1');
  });
});

describe('E5F.6 — demo favorite toggle with persistence failure: fail-closed, state unchanged, honest surface', () => {
  it('a failing durable write applies nothing and surfaces device-save-failed', async () => {
    await AsyncStorage.clear();

    function FailProbe() {
      const { isReady, isFavorite, toggleFavorite, rejection } = useFavorites();
      return (
        <View>
          <Text testID="ready">{String(isReady)}</Text>
          <Text testID="fav">{String(isFavorite('demo-x'))}</Text>
          <Text testID="rejection">{rejection ? rejection.kind : 'none'}</Text>
          <Text testID="toggle" onPress={() => toggleFavorite('demo-x')}>
            toggle
          </Text>
        </View>
      );
    }

    // Injected storage seam whose writes genuinely fail.
    const failingStore = {
      readFavorites: async () => ({ status: 'ok' as const, set: new Set<string>() }),
      toggleFavorite: async () => {
        throw new Error('disk full');
      },
      releaseFavorite: async () => 'held' as const,
    };
    await render(
      <FavoritesProvider recipes={null} favorites={failingStore as never}>
        <FailProbe />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('ready').props.children).toBe('true'));
    await fireEvent.press(screen.getByTestId('toggle'));

    // Fail-closed: the heart never applied, and the honest surface
    // names the real cause — a device durable-write failure.
    await waitFor(() =>
      expect(screen.getByTestId('rejection').props.children).toBe('device-save-failed'),
    );
    expect(screen.getByTestId('fav').props.children).toBe('false');
    const stored = await AsyncStorage.getItem('@recipme/demo-favorites');
    expect(stored == null || !JSON.parse(stored).includes('demo-x')).toBe(true);
  });
});

describe('E5F.8 — server rejection: zero phantom heart, the favorite surface follows only the confirmed record', () => {
  it('a conflicted toggle leaves isFavorite at the server truth — the gesture never lies', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gen = await seededStore(backend, storage);

    // The record moves externally before the replay of an offline toggle.
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    const gen2 = makeStore(backend, storage, OWNER_A, { api });
    const boot = await gen2.store.hydrate();
    expect(boot.status).toBe('ready');
    const rec = boot.recipes.find((r) => r.id === gen.doc.id) as SyncedRecipe;

    gate.offline = true;
    await expect(gen2.store.save({ ...rec, favorite: true })).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    gate.offline = false;
    await backend.update('bearer', gen.doc.id, {
      baseRev: rec.rev,
      title: 'Moved',
    } as never);
    await expect(gen2.store.retryPendingWrite(gen.doc.id)).rejects.toMatchObject({
      reason: 'conflict',
    });

    // The provider surface derives ONLY from the record — post-conflict
    // the record carries the server truth: unfavorited, zero phantom.
    const applied = gen2.store.snapshotRecipes().find((r) => r.id === gen.doc.id) as SyncedRecipe;
    expect(applied.favorite).toBe(false);
    expect(applied.pendingSync).not.toBe(true);
    const seam = {
      getRecipe: (id: string | undefined) => (id === gen.doc.id ? applied : undefined),
      saveLocalRecipe: jest.fn(),
      status: 'ready' as const,
      hydrationCause: null,
    };
    function HeartProbe() {
      const { isFavorite } = useFavorites();
      return <Text testID="fav">{String(isFavorite(gen.doc.id))}</Text>;
    }
    await render(
      <FavoritesProvider recipes={seam as never}>
        <HeartProbe />
      </FavoritesProvider>,
    );
    // The heart renders the confirmed truth — never the rejected gesture.
    expect(screen.getByTestId('fav').props.children).toBe('false');
  });
});

describe('EN/ES parity — every typed rejection copy exists in both locales, pairwise distinct per cause', () => {
  it('the favorites.rejected catalog is complete and pairwise distinguishable in EN and ES', async () => {
    const en = enCatalog;
    const es = esCatalog;
    const pick = (mod: Record<string, unknown>, prefix: string) => {
      const out: Record<string, string> = {};
      const walk = (obj: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'string' && k.startsWith(prefix)) out[k] = v;
          else if (v != null && typeof v === 'object') walk(v as Record<string, unknown>);
        }
      };
      walk(mod);
      return out;
    };
    const causes = [
      'sync-remote-failed',
      'local-storage-error',
      'local-persist-error',
      'corrupt',
      'timeout',
      'stale-owner',
      'unknown',
      'device-save-failed',
    ];
    for (const [name, mod] of [
      ['en', en],
      ['es', es],
    ] as const) {
      const table = pick(mod, 'favorites.rejected.');
      for (const cause of causes) {
        expect(
          typeof table[`favorites.rejected.${cause}`] === 'string' &&
            table[`favorites.rejected.${cause}`].length > 0,
        ).toBe(true);
      }
      expect(typeof table['favorites.rejected.dismiss']).toBe('string');
      // Pairwise copy distinction: no two causes share a copy — none
      // can be mistaken for another's cause (§3.6 typed-cause doctrine).
      const copies = causes.map((c) => table[`favorites.rejected.${c}`]);
      expect(new Set(copies).size).toBe(causes.length);
      void name;
    }
    // Parity: identical key sets across locales.
    const keysOf = (mod: Record<string, unknown>) =>
      Object.keys(pick(mod, 'favorites.rejected.')).sort();
    expect(keysOf(en)).toEqual(keysOf(es));
  });
});

describe('P2 — intent persist failure: honestly classified local-persistence rejection, zero traffic, zero silent loss', () => {
  /**
   * Audit P2 (PR#58): a raw storage-adapter exception escaping
   * persistIntent() propagated untyped — the favorites surface only
   * presented RemoteRecipeStoreError write-failed/not-hydrated, so the
   * gesture was silently lost: no save, no notice. The correction types
   * the failure 'persist-failed' at the store boundary and the surface
   * maps it to the device-local copy (never connectivity).
   */

  /** Storage whose NEXT write after arming genuinely fails. */
  function failingStorage(base: ReturnType<typeof memoryStorage>) {
    const fail = { armed: false };
    return {
      fail,
      storage: {
        ...base,
        setKeys: base.setKeys,
        getKeys: base.getKeys,
        map: base.map,
        setItem: async (key: string, value: string) => {
          if (fail.armed) throw new Error('ENOSPC: no space left on device');
          return base.setItem(key, value);
        },
      } as typeof base,
    };
  }

  it('setItem failing at the intent persist — typed persist-failed, zero PATCH, zero durable intent, record unchanged', async () => {
    const backend = new FakeRecipesBackend();
    const base = memoryStorage();
    const { fail, storage } = failingStorage(base);
    const gen = await seededStore(backend, storage);
    const updatesBefore = backend.calls.update;
    const bytesBefore = durableBytes(storage);

    fail.armed = true;
    let caught: unknown = null;
    try {
      await gen.store.save({ ...gen.synced, favorite: true });
    } catch (e) {
      caught = e;
    }
    fail.armed = false;

    // Honestly classified — typed at the store boundary, never a raw
    // adapter exception escaping untyped.
    expect(caught).toBeInstanceOf(RemoteRecipeStoreError);
    expect((caught as RemoteRecipeStoreError).reason).toBe('persist-failed');
    // ZERO traffic — the abort happens BEFORE any dispatch.
    expect(backend.calls.update).toBe(updatesBefore);
    // ZERO durable intent — rollback is complete: the file bytes are
    // exactly what they were before the gesture, so no heart may ever
    // render pending for it.
    expect(durableBytes(storage)).toBe(bytesBefore);
    expect(gen.store.hasPendingWrite(gen.doc.id)).toBe(false);
    // The record is unchanged — no phantom favorite.
    const rec = gen.store.snapshotRecipes().find((r) => r.id === gen.doc.id) as SyncedRecipe;
    expect(rec.favorite).toBe(false);
    expect(rec.pendingSync).not.toBe(true);
    // Positive control — healthy storage persists the intent and the
    // PATCH dispatches normally.
    const saved = (await gen.store.save({ ...gen.synced, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
    expect(backend.calls.update).toBe(updatesBefore + 1);
  });

  it('provider surface — the rejection is visible and names the device-local cause, never connectivity', async () => {
    const backend = new FakeRecipesBackend();
    const base = memoryStorage();
    const { fail, storage } = failingStorage(base);
    const gen = await seededStore(backend, storage);

    // Real-store-backed seam — the gesture drives the genuine save path.
    const seam = {
      getRecipe: (id: string | undefined) =>
        gen.store.snapshotRecipes().find((r) => r.id === id) as never,
      saveLocalRecipe: (recipe: never) => gen.store.save(recipe) as never,
      status: 'ready' as const,
      hydrationCause: null,
    };

    function P2Probe() {
      const { isFavorite, toggleFavorite, rejection } = useFavorites();
      return (
        <View>
          <Text testID="fav">{String(isFavorite(gen.doc.id))}</Text>
          <Text testID="rejection">{rejection ? rejection.kind : 'none'}</Text>
          <Text testID="toggle" onPress={() => toggleFavorite(gen.doc.id)}>
            toggle
          </Text>
        </View>
      );
    }
    await render(
      <FavoritesProvider recipes={seam as never}>
        <P2Probe />
      </FavoritesProvider>,
    );
    expect(screen.getByTestId('rejection').props.children).toBe('none');

    fail.armed = true;
    await fireEvent.press(screen.getByTestId('toggle'));
    fail.armed = false;

    // The visible notice names the device-local failure — the copy
    // ('device-save-failed') never attributes it to connectivity.
    await waitFor(() =>
      expect(screen.getByTestId('rejection').props.children).toBe('device-save-failed'),
    );
    // Heart unchanged — zero phantom pending.
    expect(screen.getByTestId('fav').props.children).toBe('false');
    expect(backend.calls.update).toBe(0);
  });
});

describe('P2 isolation — a dead session never publishes a rejection into the new session', () => {
  /**
   * Audit P2 (PR#58, isolation): the async catch of the toggle seam
   * published its rejection without revalidating that the session which
   * started the gesture is still live. Interleaving: A toggles with
   * setItem held; rotation to B and B hydrates; A's setItem rejects;
   * A's catch would publish a notice into B's session. The correction
   * binds the gesture to its originating session key and revalidates
   * the live oracle before publishing anything.
   */

  function IsoProbe2({ id }: { id: string }) {
    const { isFavorite, toggleFavorite, rejection } = useFavorites();
    return (
      <View>
        <Text testID="fav">{String(isFavorite(id))}</Text>
        <Text testID="rejection">{rejection ? rejection.kind : 'none'}</Text>
        <Text testID="toggle" onPress={() => toggleFavorite(id)}>
          toggle
        </Text>
      </View>
    );
  }

  /** Real store + storage whose next write is HELD then rejected. */
  async function rig() {
    const backend = new FakeRecipesBackend();
    const base = memoryStorage();
    const gate = deferred();
    const hold = { armed: false, failOnRelease: true };
    const storage = {
      ...base,
      setKeys: base.setKeys,
      getKeys: base.getKeys,
      map: base.map,
      setItem: async (key: string, value: string) => {
        if (hold.armed) {
          await gate.promise;
          if (hold.failOnRelease) throw new Error('ENOSPC: no space left on device');
        }
        return base.setItem(key, value);
      },
    } as typeof base;
    const gen = await seededStore(backend, storage);
    return { backend, storage, gen, gate, hold };
  }

  function seamFor(
    gen: Awaited<ReturnType<typeof rig>>['gen'],
    session: { key: string; liveKey: () => string },
    settled?: { done: boolean },
  ) {
    return {
      getRecipe: (id: string | undefined) =>
        gen.store.snapshotRecipes().find((r) => r.id === id) as never,
      saveLocalRecipe: (recipe: never) => {
        const p = gen.store.save(recipe) as Promise<unknown>;
        // Settlement spy — the provider's catch chains AFTER this, so
        // observing settlement + a drained microtask queue PROVES the
        // catch had its chance to publish (non-vacuous negatives).
        void p.catch(() => {
          if (settled) settled.done = true;
        });
        return p as never;
      },
      status: 'ready' as const,
      hydrationCause: null,
      ownerKey: session.key,
      isOwnerSessionLive: (k: string) => k === session.liveKey(),
    };
  }

  /** Drain the microtask queue inside act so React state publishes. */
  async function drainReact() {
    await act(async () => {
      await flush(30);
    });
  }

  it('rotation to a DIFFERENT user mid-toggle — zero notice, zero state mutation in B', async () => {
    const { backend, gen, gate, hold } = await rig();
    let liveKey = '1|sidA|user-a';
    const settled = { done: false };
    const seam = seamFor(gen, { key: '1|sidA|user-a', liveKey: () => liveKey }, settled);
    await render(
      <FavoritesProvider recipes={seam as never}>
        <IsoProbe2 id={gen.doc.id} />
      </FavoritesProvider>,
    );
    expect(screen.getByTestId('rejection').props.children).toBe('none');

    // 1. A toggles — the intent persist is genuinely HELD inside setItem.
    hold.armed = true;
    await fireEvent.press(screen.getByTestId('toggle'));
    await flush(30);

    // 2. Rotation to B — B's session is now the live one (B hydrates
    //    successfully: the live binding IS B's healthy session).
    liveKey = '1|sidB|user-b';

    // 3. A's retained setItem rejects — the dead session's catch fires.
    gate.resolve();
    // NON-VACUOUS negative: wait until the rejection chain observably
    // settled at the seam, then drain React — the catch had its full
    // chance to publish before the assertion reads the surface.
    await waitFor(() => expect(settled.done).toBe(true));
    await drainReact();

    // ZERO notice in B's session — the rejection belonged to dead A.
    expect(screen.getByTestId('rejection').props.children).toBe('none');
    // Zero mutation of B's state anywhere: no heart change, no traffic.
    expect(screen.getByTestId('fav').props.children).toBe('false');
    expect(backend.calls.update).toBe(0);
  });

  it('rotation to the SAME user with a new session generation — still fenced', async () => {
    const { gen, gate, hold } = await rig();
    let liveKey = '1|sidA|user-a';
    const settled = { done: false };
    const seam = seamFor(gen, { key: '1|sidA|user-a', liveKey: () => liveKey }, settled);
    await render(
      <FavoritesProvider recipes={seam as never}>
        <IsoProbe2 id={gen.doc.id} />
      </FavoritesProvider>,
    );
    hold.armed = true;
    await fireEvent.press(screen.getByTestId('toggle'));
    await flush(30);
    // Same userId, NEW generation — a re-login is a different session.
    liveKey = '2|sidA2|user-a';
    gate.resolve();
    await waitFor(() => expect(settled.done).toBe(true));
    await drainReact();
    expect(screen.getByTestId('rejection').props.children).toBe('none');
  });

  it('positive control — the SAME session still live: the honest local-failure notice appears', async () => {
    const { gen, gate, hold } = await rig();
    const liveKey = '1|sidA|user-a';
    const seam = seamFor(gen, { key: liveKey, liveKey: () => liveKey });
    await render(
      <FavoritesProvider recipes={seam as never}>
        <IsoProbe2 id={gen.doc.id} />
      </FavoritesProvider>,
    );
    hold.armed = true;
    await fireEvent.press(screen.getByTestId('toggle'));
    await flush(30);
    // No rotation — the originating session is still the live one.
    gate.resolve();
    await waitFor(() =>
      expect(screen.getByTestId('rejection').props.children).toBe('device-save-failed'),
    );
  });

  it('a notice visible in session A is cleared when the session changes', async () => {
    const { gen, gate, hold } = await rig();
    const liveKey = '1|sidA|user-a';
    const seamA = seamFor(gen, { key: liveKey, liveKey: () => liveKey });
    const { rerender } = await render(
      <FavoritesProvider recipes={seamA as never}>
        <IsoProbe2 id={gen.doc.id} />
      </FavoritesProvider>,
    );
    hold.armed = true;
    await fireEvent.press(screen.getByTestId('toggle'));
    await flush(30);
    gate.resolve();
    await waitFor(() =>
      expect(screen.getByTestId('rejection').props.children).toBe('device-save-failed'),
    );

    // Session rotation — the provider re-renders bound to B: the
    // previous session's notice never carries over.
    const seamB = { ...seamA, ownerKey: '1|sidB|user-b' };
    rerender(
      <FavoritesProvider recipes={seamB as never}>
        <IsoProbe2 id={gen.doc.id} />
      </FavoritesProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('rejection').props.children).toBe('none'));
  });
});

describe('P2 oracle — the live oracle consults the auth controller, not the render-ref', () => {
  /**
   * Audit P2 (PR#58, oracle): the production isOwnerSessionLive compared
   * ownerKeyRef.current — a ref updated only DURING RENDER. If the auth
   * controller has already rotated but RecipesProvider has not
   * re-rendered yet, the stale ref answers true for a dead session and
   * a late rejection publishes into the new session. The corrected
   * oracle reads the auth controller at invocation time.
   *
   * Composition: REAL RecipesProvider (its own store factory, real
   * createRemoteRecipeStore) + REAL FavoritesProvider consuming the real
   * context — zero seam simulation of the oracle itself.
   */

  const OWNER_B: RemoteOwner = { gen: 1, sid: 'sidB', userId: 'bbbbbbbbbbbbbbbbbbbbbbbb' };

  function mutableAuth(cell: { owner: RemoteOwner | null }) {
    return {
      status: 'authenticated' as const,
      user: { id: cell.owner?.userId ?? 'none' },
      ownerContext: () =>
        cell.owner != null
          ? { gen: cell.owner.gen, sid: cell.owner.sid, userId: cell.owner.userId, opSeq: 1 }
          : null,
      authedRequest: <T,>(run: (bearer: string) => Promise<T>): Promise<T> => run('test-bearer'),
    };
  }

  let captured: {
    recipes: ReturnType<typeof useRecipes> | null;
    favs: ReturnType<typeof useFavorites> | null;
  };
  let rejectionHistory: string[];
  function OracleProbe() {
    captured.recipes = useRecipes();
    captured.favs = useFavorites();
    // Render-time record: a TRANSIENT publication counts — a rejection
    // cleared by an incidental later render must still fail the test.
    rejectionHistory.push(captured.favs?.rejection?.kind ?? 'none');
    return (
      <View>
        <Text testID="status">{captured.recipes?.status ?? 'unset'}</Text>
        <Text testID="rejection">{captured.favs?.rejection?.kind ?? 'none'}</Text>
        <Text testID="toggle-target" onPress={() => captured.favs!.toggleFavorite(liveDocId.id)}>
          toggle
        </Text>
      </View>
    );
  }

  let liveDocId: { id: string } = { id: 'unset' };

  async function oracleRig() {
    const backend = new FakeRecipesBackend();
    const doc = backend.serverCreate(wireOf(makeLocalRecipe('Oracle target')));
    const base = memoryStorage();
    const gate = deferred();
    const hold = { armed: false, entered: false };
    // Intercept ONLY the remote cache partition — migration journal and
    // other lanes write different keys and must not consume the gate.
    const cacheKey = remoteCacheKey(OWNER_A.userId);
    const storage = {
      ...base,
      setKeys: base.setKeys,
      getKeys: base.getKeys,
      map: base.map,
      setItem: async (key: string, value: string) => {
        if (hold.armed && key === cacheKey) {
          hold.entered = true;
          await gate.promise;
          throw new Error('ENOSPC: no space left on device');
        }
        return base.setItem(key, value);
      },
    } as typeof base;
    const cell: { owner: RemoteOwner | null } = { owner: OWNER_A };
    const auth = mutableAuth(cell);
    captured = { recipes: null, favs: null };
    rejectionHistory = [];
    await render(
      <ThemeProvider>
        <I18nProvider>
          <RecipesProvider auth={auth as never} api={backend.asApi()} storage={storage}>
            <FavoritesProvider>
              <OracleProbe />
            </FavoritesProvider>
          </RecipesProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(captured.recipes?.status).toBe('ready'), { timeout: 3000 });
    liveDocId = { id: doc.id };
    return { backend, doc, gate, hold, cell, storage };
  }

  /**
   * Shared post-rejection drain — IDENTICAL in both tests. The positive
   * control proves this exact drain is sufficient for a legitimate
   * rejection to reach the surface, making the rotation negative
   * non-vacuous: same rig, same gesture path, same drain.
   */
  async function drainOracleReact() {
    for (let round = 0; round < 15; round += 1) {
      await act(async () => {
        await flush(30);
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  it('rotation WITHOUT re-render — the late rejection publishes zero notice, zero PATCH, zero new intent', async () => {
    const { backend, gate, hold, cell, storage } = await oracleRig();
    const bytesBefore = durableBytes(storage);
    const updatesBefore = backend.calls.update;

    // A toggles — the intent persist is genuinely HELD inside setItem.
    hold.armed = true;
    await fireEvent.press(screen.getByTestId('toggle-target'));
    await waitFor(() => expect(hold.entered).toBe(true));

    // The auth controller rotates to B — NO re-render of the provider
    // happens (nothing notifies React): the render-ref still holds A's
    // key, but the controller truth is already B.
    cell.owner = OWNER_B;

    // A's retained setItem rejects — the catch chain fires now.
    gate.resolve();
    await drainOracleReact();

    // ZERO notice — the oracle must have consulted the LIVE controller:
    // the session that minted the gesture is dead regardless of what
    // the render-ref still says. (Non-vacuous: the positive control
    // below proves this same drain is sufficient for publication.)
    // ZERO notice — the oracle must have consulted the LIVE controller.
    // History-based: even a TRANSIENT publication into the dead
    // session's surface fails the test (an incidental later render
    // clearing it cannot mask the violation).
    expect(screen.getByTestId('rejection').props.children).toBe('none');
    expect(rejectionHistory.filter((k) => k !== 'none')).toEqual([]);
    expect(backend.calls.update).toBe(updatesBefore);
    expect(durableBytes(storage)).toBe(bytesBefore);
  });

  it('positive control — same rig without rotation: the honest notice publishes within the same drain', async () => {
    const { backend, gate, hold } = await oracleRig();
    hold.armed = true;
    await fireEvent.press(screen.getByTestId('toggle-target'));
    await waitFor(() => expect(hold.entered).toBe(true));
    // NO rotation — the session stays live.
    gate.resolve();
    await drainOracleReact();
    expect(screen.getByTestId('rejection').props.children).toBe('device-save-failed');
    expect(backend.calls.update).toBe(0);
  });
});

/* ------------------------------------------------------------------ *
 * E5F.2i — DEFECT-1 (PR#58 physical F5.C): the REAL cold-boot chain — *
 * vault-restored session with a memory-only access token absent, an   *
 * offline refresh, and the recipe pull never even dispatched. The     *
 * failure is a session-VERIFICATION failure genuinely attributable    *
 * to remote unreachability — it must classify sync-remote-failed,     *
 * never the generic unknown. Anti-overreach controls: server-error    *
 * and local/unknown refresh failures must NOT wear a connectivity     *
 * cause they do not own.                                              *
 * ------------------------------------------------------------------ */
describe('E5F.2i — DEFECT-1: real cold-boot chain, refresh-first failure classification', () => {
  const seedValidAuth = (m: AuthStack, uid: string) => {
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'secA', uid)));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
  };

  /** Production-exact wiring (RecipesProvider): the store consumes the REAL AuthController. */
  function realChainStore(
    controller: AuthController,
    api: RecipesApi,
    storage: ReturnType<typeof memoryStorage>,
  ) {
    const origin = controller.ownerContext();
    expect(origin).not.toBeNull();
    const o = origin!;
    return createRemoteRecipeStore({
      api,
      authedRequest: (run) => controller.authedRequest(run),
      isOwner: () => {
        const cur = controller.ownerContext();
        return cur != null && cur.gen === o.gen && cur.sid === o.sid && cur.userId === o.userId;
      },
      owner: { gen: o.gen, sid: o.sid, userId: o.userId },
      storage,
    });
  }

  /**
   * Real cold boot: valid vault entry, fresh controller — the access
   * token is memory-only and therefore ABSENT after restoration, so the
   * first protected call MUST refresh. The recipes API stays REACHABLE
   * here on purpose: the refresh is the ONLY failure in the chain, so
   * the classification is attributable to it and nothing else (the pull
   * never dispatches — proven by zero backend traffic).
   */
  async function coldBootRig(refreshHandler?: () => Promise<never> | never) {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gen1 = await seededStore(backend, storage);
    const m = mkStack();
    seedValidAuth(m, OWNER_A.userId);
    if (refreshHandler) m.api.on('refresh', refreshHandler);
    await m.controller.hydrate();
    expect(m.controller.getSnapshot().status).toBe('degraded');
    const store = realChainStore(m.controller, backend.asApi(), storage);
    return { backend, storage, gen1, m, store };
  }

  it('offline refresh (network) at cold boot → sync-remote-failed — never the generic unknown', async () => {
    const { backend, storage, gen1, m, store } = await coldBootRig(); // absent handler → network failure
    const pullsBefore = backend.calls.syncHead + backend.calls.changes + backend.calls.list;
    const boot = await store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('sync-remote-failed');
    // Attribution proof: the refresh WAS attempted and the recipe pull
    // NEVER dispatched — the failure is the session verification, not
    // the pull. Valid cache was still served.
    expect(m.api.count('refresh')).toBeGreaterThan(0);
    expect(backend.calls.syncHead + backend.calls.changes + backend.calls.list).toBe(pullsBefore);
    expect(boot.recipes.length).toBeGreaterThan(0);

    // The toggle is refused BEFORE any persistence — zero intent, zero
    // PATCH — and the durable bytes are exactly what they were.
    const bytesBefore = durableBytes(storage);
    const cached = boot.recipes.find((r) => r.id === gen1.doc.id) as SyncedRecipe;
    await expect(store.save({ ...cached, favorite: true })).rejects.toMatchObject({
      reason: 'write-failed',
    });
    expect(durableBytes(storage)).toBe(bytesBefore);
    expect(backend.calls.update).toBe(0);
    expect(store.hasPendingWrite(gen1.doc.id)).toBe(false);
  });

  it('offline refresh (timeout) at cold boot → sync-remote-failed — timeouts are connectivity', async () => {
    const { m, store } = await coldBootRig(() => {
      throw new ApiTimeoutError(30_000);
    });
    const boot = await store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('sync-remote-failed');
    expect(m.api.count('refresh')).toBeGreaterThan(0);
  });

  it('positive control — successful refresh at cold boot: hydration is ready and the toggle dispatches', async () => {
    const backend = new FakeRecipesBackend();
    const storage = memoryStorage();
    const gen1 = await seededStore(backend, storage);
    const m = mkStack();
    seedValidAuth(m, OWNER_A.userId);
    m.api.on('refresh', () => refreshBody(SID_A, 'secA2', 'atA2'));
    await m.controller.hydrate();
    expect(m.controller.getSnapshot().status).toBe('authenticated');
    const store = realChainStore(m.controller, backend.asApi(), storage);
    const boot = await store.hydrate();
    expect(boot.status).toBe('ready');
    const target = boot.recipes.find((r) => r.id === gen1.doc.id) as SyncedRecipe;
    const saved = (await store.save({ ...target, favorite: true })) as SyncedRecipe;
    expect(saved.favorite).toBe(true);
    expect(backend.calls.update).toBe(1);
  });

  it('anti-overreach — a 5xx refresh failure never wears the connectivity cause', async () => {
    const { store } = await coldBootRig(() => {
      throw apiFail(500, 'SERVER_ERROR');
    });
    const boot = await store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('unknown');
    expect(boot.status === 'error' && boot.cause).not.toBe('sync-remote-failed');
  });

  it('anti-overreach — a 429 refresh failure never wears the connectivity cause', async () => {
    const { store } = await coldBootRig(() => {
      throw apiFail(429, 'RATE_LIMITED');
    });
    const boot = await store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('unknown');
  });

  it('anti-overreach — an unexpected local exception inside the refresh never wears the connectivity cause', async () => {
    const { store } = await coldBootRig(() => {
      throw new Error('vault driver exploded');
    });
    const boot = await store.hydrate();
    expect(boot.status).toBe('error');
    expect(boot.status === 'error' && boot.cause).toBe('unknown');
  });
});

/* ------------------------------------------------------------------ *
 * E5F.2j — OBS-1 (PR#58 physical F5.B): the pending surface must      *
 * propagate LIVE — an offline toggle whose write settles uncertain    *
 * flags the record pendingSync in memory, and the provider must fold  *
 * it into the visible collection WITHOUT any restart. Mirrors the     *
 * detail screen logic exactly: pending = synced record carrying       *
 * pendingSync; retryable = pending && hasPendingWrite.                *
 * ------------------------------------------------------------------ */
describe('E5F.2j — OBS-1: live propagation of the pending surface, zero restart', () => {
  let liveCell: { id: string | null };
  function PendingProbe() {
    const recipes = useRecipes();
    const favs = useFavorites();
    const r = liveCell.id != null ? recipes.getRecipe(liveCell.id) : undefined;
    const pending = r != null && isSyncedRecipe(r) && (r as SyncedRecipe).pendingSync === true;
    return (
      <View>
        <Text testID="p-status">{recipes.status}</Text>
        <Text testID="p-pending">{pending ? 'pending' : 'clear'}</Text>
        <Text testID="p-retryable">
          {pending && r != null && recipes.hasPendingWrite(r.id) ? 'retryable' : 'no'}
        </Text>
        <Text testID="p-fav">{r != null && favs.isFavorite(r.id) ? 'fav' : 'not-fav'}</Text>
        {liveCell.id != null ? (
          <Text testID="toggle-target" onPress={() => favs.toggleFavorite(liveCell.id!)}>
            toggle
          </Text>
        ) : null}
      </View>
    );
  }

  async function liveRig() {
    const backend = new FakeRecipesBackend();
    const doc = backend.serverCreate(wireOf(makeLocalRecipe('Pending target')));
    const storage = memoryStorage();
    const gate: NetGate = { offline: false };
    const api = gatedApi(backend, gate);
    const cell: { owner: RemoteOwner | null } = { owner: OWNER_A };
    const auth = {
      status: 'authenticated' as const,
      user: { id: OWNER_A.userId },
      ownerContext: () =>
        cell.owner != null
          ? { gen: cell.owner.gen, sid: cell.owner.sid, userId: cell.owner.userId, opSeq: 1 }
          : null,
      authedRequest: <T,>(run: (bearer: string) => Promise<T>): Promise<T> => run('test-bearer'),
    };
    liveCell = { id: doc.id };
    await render(
      <ThemeProvider>
        <I18nProvider>
          <RecipesProvider auth={auth as never} api={api} storage={storage}>
            <FavoritesProvider>
              <PendingProbe />
            </FavoritesProvider>
          </RecipesProvider>
        </I18nProvider>
      </ThemeProvider>,
    );
    await waitFor(() => expect(screen.getByTestId('p-status').props.children).toBe('ready'), {
      timeout: 3000,
    });
    return { backend, doc, gate, storage };
  }

  async function drainLive() {
    for (let round = 0; round < 15; round += 1) {
      await act(async () => {
        await flush(30);
        await new Promise((r) => setTimeout(r, 0));
      });
    }
  }

  it('offline toggle settles uncertain → the pending surface is visible in the SAME live session', async () => {
    const { backend, gate } = await liveRig();
    // Connectivity drops AFTER a healthy hydration — the F5.B sequence.
    gate.offline = true;
    await fireEvent.press(screen.getByTestId('toggle-target'));
    await drainLive();
    // The gesture must have been observed: write-uncertain is not a
    // user-facing rejection — the durable evidence surfaces through the
    // pending surface instead. In the SAME session, zero restart:
    // record flagged, intent retryable, heart honestly unfilled.
    expect(screen.getByTestId('p-pending').props.children).toBe('pending');
    expect(screen.getByTestId('p-retryable').props.children).toBe('retryable');
    expect(screen.getByTestId('p-fav').props.children).toBe('not-fav');
    // The PATCH never reached the server (the gate intercepted it) —
    // zero landing, zero confirmation, server state untouched.
    expect(backend.calls.update).toBe(0);
    expect(backend.docs.get(liveCell.id as string)!.favorite).toBe(false);
  });
});
