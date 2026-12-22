// Deterministic uuids for the migration journal (the shared setup
// leaves randomUUID unbacked) + real SHA-256 content hashes — the same
// per-suite convention as migration-journal-test.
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
import { ApiError, ApiTimeoutError } from '@/lib/api-client';
import { FakeRecipesBackend, memoryStorage, ownerSeam } from '@/test-utils/fake-recipes-backend';
import { createMigrationJournal, migrationJournalKey } from '../../sync/migration-journal';
import type { LocalRecipe, SyncedRecipe } from '../data/local-recipe';
import type { MigrationDispatchBinding } from '../lib/local-recipe-store';
import { draftToRecipe, emptyDraft } from '../lib/recipe-draft';
import {
  createRemoteRecipeStore,
  RemoteRecipeStoreError,
  remoteCacheKey,
  type RemoteOwner,
} from '../lib/remote-recipe-store';
import type { RecipesApi } from '../lib/sync-client';
import { mutableWireFields, recipeContentHash } from '../lib/sync-client';

/**
 * Phase 4D.3 — durable CREATE intents, migration binding, dispatch-
 * position authorization and the persisted settlement vocabulary
 * (design §5, §10, §11; E4D.27–28 ext, 35–40, 56–58, 67, 74).
 */

const OWNER: RemoteOwner = { gen: 1, sid: 'sidA', userId: 'aaaaaaaaaaaaaaaaaaaaaaaa' };
const KEY = remoteCacheKey(OWNER.userId);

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

type Storage = ReturnType<typeof memoryStorage>;
type AuthedRequest = <T>(run: (bearer: string) => Promise<T>) => Promise<T>;

function makeStore(
  backend: FakeRecipesBackend,
  storage: Storage,
  opts?: { api?: RecipesApi; authedRequest?: AuthedRequest },
) {
  const seam = ownerSeam(OWNER);
  const store = createRemoteRecipeStore({
    api: opts?.api ?? backend,
    authedRequest: opts?.authedRequest ?? ((run) => seam.authedRequest(run)),
    isOwner: seam.isOwner,
    owner: OWNER,
    storage,
  });
  return { store, seam };
}

interface PersistedCreate {
  kind: 'create';
  clientId: string;
  fields: Record<string, unknown>;
  contentHash: string;
  markedAt: number;
  migration?: { runId: string; entrySeq: number };
  settlement?: string;
}

const fileOf = (storage: Storage) => JSON.parse(storage.map.get(KEY)!);
const createIntentsOf = (storage: Storage): PersistedCreate[] =>
  (fileOf(storage).pendingIntents ?? []).filter((p: { kind: string }) => p.kind === 'create');
const pendingOf = (storage: Storage) =>
  (fileOf(storage).pendingIntents ?? []).find((p: { kind: string }) => p.kind !== 'create');

const reasonOf = (p: Promise<unknown>) =>
  p.then(
    () => 'RESOLVED',
    (e) => (e instanceof RemoteRecipeStoreError ? e.reason : `other:${(e as Error).name}`),
  );

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
};

/** Records every create body that reached the transport. */
function recordingApi(
  backend: FakeRecipesBackend,
  mode: { create: 'ok' | 'timeout' | 'land-then-timeout' },
  sent: CreateRecipeRequest[],
  over: Partial<RecipesApi> = {},
): RecipesApi {
  return backend.asApi({
    create: async (b, body) => {
      sent.push(body);
      if (mode.create === 'timeout') throw new ApiTimeoutError(5_000);
      const res = await backend.create(b, body);
      if (mode.create === 'land-then-timeout') throw new ApiTimeoutError(5_000);
      return res;
    },
    ...over,
  });
}

/**
 * A live journal run with entry 0 `dispatched`, and the engine-shaped
 * `authorize` predicate re-validated at EVERY handoff (§10 P2-01): live
 * in-memory authorization of THIS instance, run id, entry state.
 */
async function liveRun(storage: Storage, localId: string) {
  const journal = createMigrationJournal(storage, OWNER.userId);
  await journal.hydrate();
  const run = await journal.startRun([localId]);
  await journal.authorizeRun(run.id);
  await journal.updateEntry(run.id, 0, { status: 'dispatched' }, { requireAuthz: true });
  return { journal, run, binding: bindingFor(journal, run.id) };
}

function bindingFor(
  journal: ReturnType<typeof createMigrationJournal>,
  runId: string,
  entrySeq = 0,
): MigrationDispatchBinding {
  return {
    runId,
    entrySeq,
    authorize: () => {
      const s = journal.snapshot();
      return (
        s.decision === 'live' &&
        s.liveAuthorization &&
        s.doc?.run?.id === runId &&
        s.doc.run.entries[entrySeq]?.status === 'dispatched'
      );
    },
  };
}

/** Bound create whose transport times out — the intent stays held. */
async function heldBoundIntent() {
  const storage = memoryStorage();
  const backend = new FakeRecipesBackend();
  const draft = makeLocalRecipe('migrated');
  const { journal, run, binding } = await liveRun(storage, draft.id);
  const sent: CreateRecipeRequest[] = [];
  const s1 = makeStore(backend, storage, {
    api: recordingApi(backend, { create: 'timeout' }, sent),
  });
  await s1.store.hydrate();
  await expect(reasonOf(s1.store.save(draft, { migration: binding }))).resolves.toBe(
    'write-uncertain',
  );
  expect(sent).toHaveLength(1);
  return { storage, backend, draft, journal, run, binding, sent };
}

beforeEach(() => {
  n = 0;
});

describe('E4D.38 — durable create intent', () => {
  it('the frozen intent is persisted BEFORE the first dispatch; the echo consumes it', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    let atDispatch: PersistedCreate[] | null = null;
    const api = backend.asApi({
      create: async (b, body) => {
        atDispatch = createIntentsOf(storage);
        return backend.create(b, body);
      },
    });
    const { store } = makeStore(backend, storage, { api });
    await store.hydrate();
    const draft = makeLocalRecipe('durable');
    const saved = (await store.save(draft)) as SyncedRecipe;

    expect(atDispatch).toHaveLength(1);
    expect(atDispatch![0]).toMatchObject({ kind: 'create', clientId: draft.id });
    expect(atDispatch![0].contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(atDispatch![0].migration).toBeUndefined();
    expect(saved.clientId).toBe(draft.id);
    expect(createIntentsOf(storage)).toHaveLength(0);
    expect(store.settlementOf(draft.id)).toBe('operation-confirmed');
  });

  it('process death mid-flight → restart replays the frozen bytes verbatim; 201 consumes', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const sent: CreateRecipeRequest[] = [];
    const s1 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'timeout' }, sent),
    });
    await s1.store.hydrate();
    const draft = makeLocalRecipe('offline');
    await expect(reasonOf(s1.store.save(draft))).resolves.toBe('write-uncertain');
    // A complete probe with no hit — a late commit is still possible.
    expect(createIntentsOf(storage)[0]!.settlement).toBe('not-landed-observed');

    const s2 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    const res = await s2.store.hydrate();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]); // clientId + contentHash + fields identical
    expect(res.recipes.map((r) => r.title)).toEqual(['offline']);
    expect(createIntentsOf(storage)).toHaveLength(0);
    expect(s2.store.settlementOf(draft.id)).toBe('operation-confirmed');
  });

  it('landed before the crash → the replay answers `replayed`; never a duplicate', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const sent: CreateRecipeRequest[] = [];
    const probe = { fail: false };
    const s1 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'land-then-timeout' }, sent, {
        changes: async (b, since, o) => {
          if (probe.fail) throw new ApiTimeoutError(5_000);
          return backend.changes(b, since, o);
        },
      }),
    });
    await s1.store.hydrate();
    probe.fail = true; // the reconcile probe cannot observe the landing
    const draft = makeLocalRecipe('landed');
    await expect(reasonOf(s1.store.save(draft))).resolves.toBe('write-uncertain');
    expect(createIntentsOf(storage)[0]!.settlement).toBe('operation-unresolved');

    const s2 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    const res = await s2.store.hydrate();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(backend.docs.size).toBe(1);
    expect((res.recipes as SyncedRecipe[]).filter((r) => r.clientId === draft.id)).toHaveLength(1);
    expect(createIntentsOf(storage)).toHaveLength(0);
  });
});

describe('E4D.39 — create intent conflict', () => {
  it('replay → RECIPE_CLIENTID_CONFLICT → consumed, surfaced via pendingCreates, never replayed again', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const sent: CreateRecipeRequest[] = [];
    const s1 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'timeout' }, sent),
    });
    await s1.store.hydrate();
    const draft = makeLocalRecipe('mine');
    await expect(reasonOf(s1.store.save(draft))).resolves.toBe('write-uncertain');
    const frozen = sent[0]!;
    // A foreign claim under the SAME key with different content.
    backend.serverCreate({ ...frozen, title: 'foreign', contentHash: 'other-hash' });

    const s2 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await s2.store.hydrate();
    expect(sent).toHaveLength(2);
    expect(s2.store.pendingCreates()).toEqual([
      expect.objectContaining({ clientId: draft.id, conflicted: true, held: false }),
    ]);
    expect(createIntentsOf(storage)[0]!.settlement).toBe('conflicted');
    // The foreign record is never overwritten.
    expect([...backend.docs.values()][0]!.title).toBe('foreign');

    // Consumed: the next hydrate does NOT replay it.
    const s3 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await s3.store.hydrate();
    expect(sent).toHaveLength(2);
    // Explicit local resolution.
    await s3.store.discardPendingCreate(draft.id);
    expect(s3.store.pendingCreates()).toEqual([]);
    expect(createIntentsOf(storage)).toHaveLength(0);
  });
});

describe('E4D.40 — malformed create intents fail closed', () => {
  const base = (pendingIntents: unknown[]) =>
    JSON.stringify({
      version: 1,
      ownerId: OWNER.userId,
      sinceSeq: 0,
      pendingWatermark: null,
      recipes: [],
      pendingIntents,
    });
  const good = {
    kind: 'create',
    clientId: 'local-abc',
    fields: { title: 'x' },
    contentHash: 'a'.repeat(64), // format-valid hex — parse-level shape only
    markedAt: 1,
    migration: { runId: 'mr-run-abc', entrySeq: 0 },
  };

  it.each([
    ['fields non-record', { ...good, fields: [] }],
    ['fields null', { ...good, fields: null }],
    ['bad clientId', { ...good, clientId: 'bad id!' }],
    ['missing hash', { ...good, contentHash: undefined }],
    ['empty hash', { ...good, contentHash: '' }],
    ['single-char hash', { ...good, contentHash: 'x' }],
    ['non-hex 64-char hash', { ...good, contentHash: 'h'.repeat(64) }],
    ['uppercase hex hash', { ...good, contentHash: 'A'.repeat(64) }],
    ['63-char hex hash', { ...good, contentHash: 'a'.repeat(63) }],
    ['65-char hex hash', { ...good, contentHash: 'a'.repeat(65) }],
    ['bad binding runId', { ...good, migration: { runId: 'x', entrySeq: 0 } }],
    ['negative entrySeq', { ...good, migration: { runId: 'mr-run-abc', entrySeq: -1 } }],
    ['unknown settlement', { ...good, settlement: 'saved' }],
    ['create carrying serverId', { ...good, serverId: 'abc' }],
    ['markedAt not a number', { ...good, markedAt: 'yesterday' }],
  ])('%s → corrupt, writes refused, zero traffic', async (_label, intent) => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    storage.map.set(KEY, base([intent]));
    const { store } = makeStore(backend, storage);
    expect((await store.hydrate()).status).toBe('corrupt');
    await expect(reasonOf(store.save(makeLocalRecipe('x')))).resolves.toBe('write-failed');
    expect(backend.calls.create).toBe(0);
  });

  it('duplicate clientIds → corrupt; a well-formed bound intent → ready + held', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    storage.map.set(KEY, base([good, { ...good, markedAt: 2 }]));
    expect((await makeStore(backend, storage).store.hydrate()).status).toBe('corrupt');

    // A GENUINELY well-formed intent — real frozen wire fields whose
    // canonical hash agrees — passes both validation AND the integrity scan.
    const ok = memoryStorage();
    ok.map.set(KEY, base([await frozenIntent(makeLocalRecipe('frozen'), { bound: true })]));
    const { store } = makeStore(backend, ok);
    expect((await store.hydrate()).status).toBe('empty');
    expect(store.pendingCreates()).toEqual([
      expect.objectContaining({ held: true, corrupt: false }),
    ]);
    expect(backend.calls.create).toBe(0); // bound → never auto-replayed
  });
});

/**
 * Builds a genuinely well-formed frozen create intent: real mutable
 * wire fields whose recomputed canonical hash AGREES (or not, with
 * `corruptHash`) — the only way to exercise hash/fields agreement.
 */
async function frozenIntent(
  recipe: LocalRecipe,
  opts?: { corruptHash?: boolean; bound?: boolean },
): Promise<Record<string, unknown>> {
  const fields = mutableWireFields(recipe) as Record<string, unknown>;
  let hash = await recipeContentHash(mutableWireFields(recipe));
  if (opts?.corruptHash) hash = (hash.startsWith('a') ? 'b' : 'a') + hash.slice(1);
  return {
    kind: 'create',
    clientId: recipe.id,
    fields,
    contentHash: hash,
    markedAt: 1,
    ...(opts?.bound ? { migration: { runId: 'mr-run-abc', entrySeq: 0 } } : {}),
  };
}

function cacheFileWith(pendingIntents: unknown[]): string {
  return JSON.stringify({
    version: 1,
    ownerId: OWNER.userId,
    sinceSeq: 0,
    pendingWatermark: null,
    recipes: [],
    pendingIntents,
  });
}

describe('E4D.40 ext — hash/fields agreement (remediation)', () => {
  it('contentHash "x" → partition corrupt at parse: zero CREATE, file untouched, no 422 deletion', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const intent = {
      kind: 'create',
      clientId: 'local-abc',
      fields: { title: 'x' },
      contentHash: 'x',
      markedAt: 1,
    };
    const raw = cacheFileWith([intent]);
    storage.map.set(KEY, raw);
    const sent: CreateRecipeRequest[] = [];
    const { store } = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    expect((await store.hydrate()).status).toBe('corrupt');
    expect(sent).toHaveLength(0);
    expect(backend.calls.create).toBe(0);
    // Conservado — the file is byte-identical, nothing dropped by a 422
    // (there was never any traffic at all).
    expect(storage.map.get(KEY)).toBe(raw);
    await expect(reasonOf(store.save(makeLocalRecipe('y')))).resolves.toBe('write-failed');
  });

  it('valid-format hash discordant with fields, ordinary → held: zero replay, intent conserved, partition usable', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const recipe = makeLocalRecipe('tampered');
    storage.map.set(KEY, cacheFileWith([await frozenIntent(recipe, { corruptHash: true })]));
    const sent: CreateRecipeRequest[] = [];
    const { store } = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    // The partition itself is fine — intents are self-certifying.
    expect((await store.hydrate()).status).toBe('empty');
    expect(sent).toHaveLength(0); // ZERO ordinary replay
    expect(backend.calls.create).toBe(0);
    expect(store.pendingCreates()).toEqual([
      expect.objectContaining({ clientId: recipe.id, corrupt: true, held: false }),
    ]);
    // Conservado — still persisted after hydrate, never dropped.
    expect(createIntentsOf(storage)).toHaveLength(1);
    // A second hydrate (newer generation — it claims the partition)
    // changes nothing: deterministic hold, still zero traffic.
    const again = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await again.store.hydrate();
    expect(sent).toHaveLength(0);
    // The partition stays usable — the corrupt intent does not condemn it.
    const other = makeLocalRecipe('healthy');
    await again.store.save(other);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.clientId).toBe(other.id);
    // Explicit resolution path: discard removes the held intent.
    await again.store.discardPendingCreate(recipe.id);
    expect(createIntentsOf(storage)).toHaveLength(0);
    expect(again.store.pendingCreates()).toEqual([]);
  });

  it('valid-format hash discordant with fields, migration-bound → engine replay rejected: zero CREATE, intent conserved', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const recipe = makeLocalRecipe('tampered-bound');
    const { journal, run } = await liveRun(storage, recipe.id);
    const intent = await frozenIntent(recipe, { corruptHash: true });
    intent.migration = { runId: run.id, entrySeq: 0 };
    storage.map.set(KEY, cacheFileWith([intent]));
    const sent: CreateRecipeRequest[] = [];
    const { store } = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await store.hydrate();
    expect(sent).toHaveLength(0);
    // The exact live binding authorizes — but integrity vetoes replay.
    const binding = bindingFor(journal, run.id);
    await expect(reasonOf(store.replayMigrationCreate(recipe.id, binding))).resolves.toBe(
      'invalid',
    );
    expect(sent).toHaveLength(0);
    expect(backend.calls.create).toBe(0);
    expect(createIntentsOf(storage)).toHaveLength(1);
    expect(store.pendingCreates()).toEqual([
      expect.objectContaining({ clientId: recipe.id, corrupt: true, held: true }),
    ]);
  });

  it('correct hash → frozen replay proceeds normally after restart', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const recipe = makeLocalRecipe('genuine');
    const intent = await frozenIntent(recipe);
    storage.map.set(KEY, cacheFileWith([intent]));
    const sent: CreateRecipeRequest[] = [];
    const { store } = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    const res = await store.hydrate();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.clientId).toBe(recipe.id);
    expect(sent[0]!.contentHash).toBe(intent.contentHash);
    expect(res.recipes).toHaveLength(1);
    expect(createIntentsOf(storage)).toHaveLength(0);
    expect(store.settlementOf(recipe.id)).toBe('operation-confirmed');
  });
});

describe('E4D.56 — migration-bound intent requires authorization', () => {
  it('survives restart; hydrate never replays it; only the exact live binding replays the frozen bytes', async () => {
    const { storage, backend, draft, run, sent } = await heldBoundIntent();
    expect(createIntentsOf(storage)[0]!.migration).toEqual({ runId: run.id, entrySeq: 0 });

    // Restart: the store hydrates — zero replay of the bound intent.
    const s2 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await s2.store.hydrate();
    expect(sent).toHaveLength(1);
    expect(s2.store.pendingCreates()).toEqual([
      expect.objectContaining({ clientId: draft.id, held: true, conflicted: false }),
    ]);

    // Restarted journal: durable consent is evidence, not authorization.
    const j2 = createMigrationJournal(storage, OWNER.userId);
    await j2.hydrate();
    const b2 = bindingFor(j2, run.id);
    await expect(reasonOf(s2.store.replayMigrationCreate(draft.id, b2))).resolves.toBe(
      'no-pending',
    );
    // A mismatched binding never reauthorizes — even with authorize=true.
    await expect(
      reasonOf(
        s2.store.replayMigrationCreate(draft.id, {
          runId: run.id,
          entrySeq: 1,
          authorize: () => true,
        }),
      ),
    ).resolves.toBe('no-pending');
    await expect(
      reasonOf(
        s2.store.replayMigrationCreate(draft.id, {
          runId: 'mr-run-other',
          entrySeq: 0,
          authorize: () => true,
        }),
      ),
    ).resolves.toBe('no-pending');
    // A re-save under the same clientId can never replace the frozen payload.
    await expect(
      reasonOf(s2.store.save({ ...draft, title: 'edited later' }, { migration: b2 })),
    ).resolves.toBe('writes-blocked');
    expect(sent).toHaveLength(1);
    expect(createIntentsOf(storage)).toHaveLength(1);

    // Explicit fresh act in THIS runtime → the exact binding replays.
    await j2.authorizeRun(run.id);
    const synced = await s2.store.replayMigrationCreate(draft.id, b2);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]); // frozen: never the edited record
    expect(synced.title).toBe('migrated');
    expect(createIntentsOf(storage)).toHaveLength(0);
    expect(s2.store.settlementOf(draft.id)).toBe('operation-confirmed');
  });
});

describe('E4D.57 — revoked/corrupt authorization holds the bound intent', () => {
  it('aborted run, corrupt journal, owner change → zero dispatch; intent stays held', async () => {
    const { storage, backend, draft, journal, run, binding, sent } = await heldBoundIntent();
    const s2 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await s2.store.hydrate();

    // Aborted run.
    await journal.abortRun(run.id);
    await expect(reasonOf(s2.store.replayMigrationCreate(draft.id, binding))).resolves.toBe(
      'no-pending',
    );

    // Corrupt journal — a fresh reader derives nothing.
    storage.map.set(migrationJournalKey(OWNER.userId), '{corrupt');
    const j3 = createMigrationJournal(storage, OWNER.userId);
    expect((await j3.hydrate()).status).toBe('corrupt');
    await expect(
      reasonOf(s2.store.replayMigrationCreate(draft.id, bindingFor(j3, run.id))),
    ).resolves.toBe('no-pending');

    // Owner change.
    s2.seam.flip();
    await expect(
      reasonOf(s2.store.replayMigrationCreate(draft.id, { ...binding, authorize: () => true })),
    ).resolves.toBe('stale-owner');

    expect(sent).toHaveLength(1);
    expect(createIntentsOf(storage)).toEqual([
      expect.objectContaining({ clientId: draft.id, migration: { runId: run.id, entrySeq: 0 } }),
    ]);
  });
});

describe('E4D.58 — ordinary create independence', () => {
  it('an unbound intent replays on hydrate regardless of journal state', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const sent: CreateRecipeRequest[] = [];
    const s1 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'timeout' }, sent),
    });
    await s1.store.hydrate();
    const draft = makeLocalRecipe('ordinary');
    await expect(reasonOf(s1.store.save(draft))).resolves.toBe('write-uncertain');
    // Journal machinery is broken — irrelevant to an ordinary create.
    storage.map.set(migrationJournalKey(OWNER.userId), '{corrupt');

    const s2 = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    const res = await s2.store.hydrate();
    expect(sent).toHaveLength(2);
    expect((res.recipes as SyncedRecipe[]).map((r) => r.clientId)).toEqual([draft.id]);
    expect(createIntentsOf(storage)).toHaveLength(0);
  });
});

describe('E4D.67 — dispatch-position gate (queued)', () => {
  it('run aborted after enqueue, before the queued position dispatches → no-pending, zero requests, intent held', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const draft = makeLocalRecipe('bound');
    const { journal, run, binding } = await liveRun(storage, draft.id);
    const blocker = makeLocalRecipe('ahead in queue');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const sent: CreateRecipeRequest[] = [];
    const api = backend.asApi({
      create: async (b, body) => {
        sent.push(body);
        if (body.clientId === blocker.id) await gate;
        return backend.create(b, body);
      },
    });
    const { store } = makeStore(backend, storage, { api });
    await store.hydrate();

    const first = store.save(blocker);
    const bound = store.save(draft, { migration: binding });
    await flush();
    await journal.abortRun(run.id); // lands while `bound` waits in the queue
    release();
    await first;
    await expect(reasonOf(bound)).resolves.toBe('no-pending');
    expect(sent.map((b) => b.clientId)).toEqual([blocker.id]);
    expect(createIntentsOf(storage)).toEqual([
      expect.objectContaining({ clientId: draft.id, migration: { runId: run.id, entrySeq: 0 } }),
    ]);
    expect(store.pendingCreates()[0]).toMatchObject({ held: true });
  });
});

describe('E4D.74 — authorization inside `run` (401 → refresh → retry)', () => {
  function authed401(onRefresh: () => Promise<void>): AuthedRequest {
    return async (run) => {
      try {
        return await run('bearer-1');
      } catch (e) {
        if (!(e instanceof ApiError && e.status === 401)) throw e;
        await onRefresh();
        return run('bearer-2');
      }
    };
  }

  function api401(backend: FakeRecipesBackend, sent: CreateRecipeRequest[]): RecipesApi {
    return backend.asApi({
      create: async (b, body) => {
        sent.push(body);
        if (sent.length === 1) throw new ApiError(401, 'UNAUTHORIZED', undefined, {});
        return backend.create(b, body);
      },
    });
  }

  it('run aborted during the refresh → the retry is vetoed at the handoff: exactly one request', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const draft = makeLocalRecipe('bound');
    const { journal, run, binding } = await liveRun(storage, draft.id);
    const sent: CreateRecipeRequest[] = [];
    let refreshes = 0;
    const { store } = makeStore(backend, storage, {
      api: api401(backend, sent),
      authedRequest: authed401(async () => {
        refreshes += 1;
        await journal.abortRun(run.id);
      }),
    });
    await store.hydrate();
    await expect(reasonOf(store.save(draft, { migration: binding }))).resolves.toBe('no-pending');
    expect(sent).toHaveLength(1);
    expect(refreshes).toBe(1); // the veto exits without another refresh
    expect(createIntentsOf(storage)).toHaveLength(1);
  });

  it('no abort → the 401 retry passes the gate and the create lands', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const draft = makeLocalRecipe('bound');
    const { binding } = await liveRun(storage, draft.id);
    const sent: CreateRecipeRequest[] = [];
    const { store } = makeStore(backend, storage, {
      api: api401(backend, sent),
      authedRequest: authed401(async () => undefined),
    });
    await store.hydrate();
    const synced = (await store.save(draft, { migration: binding })) as SyncedRecipe;
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(synced.clientId).toBe(draft.id);
    expect(createIntentsOf(storage)).toHaveLength(0);
  });
});

describe('4D.3 interleavings — no late dispatch', () => {
  /** Storage whose next partition write can be held open. */
  function gatedStorage() {
    const base = memoryStorage();
    let gate: Promise<void> | null = null;
    let release!: () => void;
    return {
      ...base,
      arm() {
        gate = new Promise<void>((r) => (release = r));
      },
      release: () => release(),
      setItem: async (k: string, v: string) => {
        if (gate && k === KEY) {
          const g = gate;
          gate = null;
          await g;
        }
        return base.setItem(k, v);
      },
    };
  }

  async function pendingIntentWrite() {
    const storage = gatedStorage();
    const backend = new FakeRecipesBackend();
    const draft = makeLocalRecipe('bound');
    const live = await liveRun(storage, draft.id);
    const sent: CreateRecipeRequest[] = [];
    const s = makeStore(backend, storage, {
      api: recordingApi(backend, { create: 'ok' }, sent),
    });
    await s.store.hydrate();
    storage.arm();
    const op = s.store.save(draft, { migration: live.binding });
    await flush(); // the intent write is dispatched but unsettled
    return { storage, backend, draft, sent, op, ...s, ...live };
  }

  it('abort during the pending intent write → zero dispatch, intent held', async () => {
    const t = await pendingIntentWrite();
    await t.journal.abortRun(t.run.id);
    t.storage.release();
    await expect(reasonOf(t.op)).resolves.toBe('no-pending');
    expect(t.sent).toHaveLength(0);
    expect(createIntentsOf(t.storage)).toHaveLength(1);
  });

  it('journal invalidation during the pending intent write → zero dispatch', async () => {
    const t = await pendingIntentWrite();
    t.journal.invalidate();
    t.storage.release();
    await expect(reasonOf(t.op)).resolves.toBe('no-pending');
    expect(t.sent).toHaveLength(0);
  });

  it('journal claim lost during the pending intent write → zero dispatch', async () => {
    const t = await pendingIntentWrite();
    const rival = createMigrationJournal(t.storage, OWNER.userId);
    await rival.hydrate(); // claims the journal partition
    t.storage.release();
    await expect(reasonOf(t.op)).resolves.toBe('no-pending');
    expect(t.sent).toHaveLength(0);
  });

  it('owner change during the pending intent write → stale-owner, zero dispatch', async () => {
    const t = await pendingIntentWrite();
    t.seam.flip();
    t.storage.release();
    await expect(reasonOf(t.op)).resolves.toBe('stale-owner');
    expect(t.sent).toHaveLength(0);
  });

  it('store partition claimed by a newer generation before the handoff → zero dispatch', async () => {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const draft = makeLocalRecipe('bound');
    const { binding } = await liveRun(storage, draft.id);
    const sent: CreateRecipeRequest[] = [];
    let rival: ReturnType<typeof makeStore> | null = null;
    const seam = ownerSeam(OWNER);
    const store = createRemoteRecipeStore({
      api: recordingApi(backend, { create: 'ok' }, sent),
      authedRequest: async (run) => {
        // A same-user re-login hydrates (claims) between the queue gate
        // and the transport handoff.
        if (!rival) {
          rival = makeStore(backend, storage);
          await rival.store.hydrate();
        }
        return run('bearer');
      },
      isOwner: seam.isOwner,
      owner: OWNER,
      storage,
    });
    // Hydrate through a plain transport first (the hook only arms later).
    rival = makeStore(backend, storage); // placeholder so hydrate skips the hook
    await store.hydrate();
    rival = null;
    await expect(reasonOf(store.save(draft, { migration: binding }))).resolves.toBe('stale-owner');
    expect(sent).toHaveLength(0);
    // The intent stayed durable for the rightful generation — held, unreplayed.
    expect(createIntentsOf(storage)).toHaveLength(1);
    expect(rival!.store.pendingCreates()).toEqual([expect.objectContaining({ held: true })]);
  });
});

describe('§11 settlement vocabulary — persisted, never conflated', () => {
  async function syncedRecord() {
    const storage = memoryStorage();
    const backend = new FakeRecipesBackend();
    const { store } = makeStore(backend, storage);
    await store.hydrate();
    const saved = (await store.save(makeLocalRecipe('orig'))) as SyncedRecipe;
    expect(store.settlementOf(saved.id)).toBe('operation-confirmed'); // echo
    return { storage, backend, saved };
  }

  it('E4D.27/35 — another client wrote the SAME content at rev+1 → desired-state-satisfied, not confirmed', async () => {
    const { storage, backend, saved } = await syncedRecord();
    const api = backend.asApi({
      update: async (b, id, body) => {
        await backend.update(b, id, body); // a DIFFERENT writer commits identical content
        throw new ApiTimeoutError(5_000); // our own request outcome is unknown
      },
    });
    const { store } = makeStore(backend, storage, { api });
    await store.hydrate();
    const res = (await store.save({ ...saved, title: 'same' })) as SyncedRecipe;
    expect(res.rev).toBe(saved.rev + 1);
    expect(store.settlementOf(saved.id)).toBe('desired-state-satisfied');
  });

  it('E4D.27 — rev+1 with DIFFERENT content → conflicted', async () => {
    const { storage, backend, saved } = await syncedRecord();
    const api = backend.asApi({
      update: async (b, id, body) => {
        await backend.update(b, id, { ...body, title: 'someone else' });
        throw new ApiTimeoutError(5_000);
      },
    });
    const { store } = makeStore(backend, storage, { api });
    await store.hydrate();
    await expect(reasonOf(store.save({ ...saved, title: 'mine' }))).resolves.toBe('conflict');
    expect(store.settlementOf(saved.id)).toBe('conflicted');
  });

  it('E4D.28 — unchanged rev → not-landed-observed persisted; verbatim retry confirms', async () => {
    const { storage, backend, saved } = await syncedRecord();
    const fail = { on: true };
    const api = backend.asApi({
      update: async (b, id, body) => {
        if (fail.on) throw new ApiTimeoutError(5_000);
        return backend.update(b, id, body);
      },
    });
    const { store } = makeStore(backend, storage, { api });
    await store.hydrate();
    await expect(reasonOf(store.save({ ...saved, title: 'edit' }))).resolves.toBe(
      'write-uncertain',
    );
    expect(pendingOf(storage)).toMatchObject({ kind: 'update', settlement: 'not-landed-observed' });
    expect(store.settlementOf(saved.id)).toBe('not-landed-observed');
    fail.on = false;
    await store.retryPendingWrite(saved.id);
    expect(store.settlementOf(saved.id)).toBe('operation-confirmed');
  });

  it('E4D.36 — late commit after an unchanged-rev read → the pull upgrades to satisfied, never stranded', async () => {
    const { storage, backend, saved } = await syncedRecord();
    let lateBody: Parameters<RecipesApi['update']>[2] | null = null;
    const api = backend.asApi({
      update: async (_b, _id, body) => {
        lateBody = body; // the request is still in flight server-side
        throw new ApiTimeoutError(5_000);
      },
    });
    const s1 = makeStore(backend, storage, { api });
    await s1.store.hydrate();
    await expect(reasonOf(s1.store.save({ ...saved, title: 'late' }))).resolves.toBe(
      'write-uncertain',
    );
    expect(s1.store.settlementOf(saved.id)).toBe('not-landed-observed');
    await backend.update('', saved.id, lateBody!); // the original write lands late

    const s2 = makeStore(backend, storage);
    await s2.store.hydrate();
    expect(s2.store.hasPendingWrite(saved.id)).toBe(false);
    expect(s2.store.settlementOf(saved.id)).toBe('desired-state-satisfied');
  });

  it('E4D.37 — reconcile fetch fails → operation-unresolved persisted; feed evidence never confirms', async () => {
    const { storage, backend, saved } = await syncedRecord();
    const probe = { fail: true };
    const api = backend.asApi({
      update: async () => {
        throw new ApiTimeoutError(5_000);
      },
      get: async (b, id, o) => {
        if (probe.fail) throw new ApiTimeoutError(5_000);
        return backend.get(b, id, o);
      },
    });
    const { store } = makeStore(backend, storage, { api });
    await store.hydrate();
    await expect(reasonOf(store.save({ ...saved, title: 'x' }))).resolves.toBe('write-uncertain');
    expect(pendingOf(storage)).toMatchObject({ settlement: 'operation-unresolved' });

    // A feed observation of the matching content — compared, labeled
    // satisfied; never `operation-confirmed`.
    const persisted = pendingOf(storage);
    await backend.update('', saved.id, { ...persisted.fields, baseRev: saved.rev });
    const s2 = makeStore(backend, storage);
    await s2.store.hydrate();
    expect(s2.store.settlementOf(saved.id)).toBe('desired-state-satisfied');
  });
});
