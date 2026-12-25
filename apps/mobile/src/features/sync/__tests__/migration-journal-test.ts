// Deterministic uuid minting — shared setup leaves randomUUID unbacked
// (same convention as recipe-photos-test).
let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({ randomUUID: () => `uuid-${++mockUuidCounter}` }));

import {
  canFinishEntryWithoutPhotos,
  createMigrationJournal,
  entryHasPhotoFailureEvidence,
  migrationJournalKey,
  readProtectedPhotoNames,
  MIGRATION_JOURNAL_VERSION,
  type MigrationEntry,
  type MigrationJournalFile,
  type MigrationPhoto,
} from '../migration-journal';
import type { LocalRecipe } from '../../recipes/data/local-recipe';
import { memoryStorage } from '@/test-utils/fake-recipes-backend';

/** In-memory storage adapter — exercises real journal semantics. */
function fakeStorage() {
  const map = new Map<string, string>();
  return {
    map,
    getItem: jest.fn(async (key: string) => map.get(key) ?? null),
    setItem: jest.fn(async (key: string, value: string) => {
      map.set(key, value);
    }),
  };
}

const OWNER = 'user-a';
const OTHER_OWNER = 'user-b';
const KEY = migrationJournalKey(OWNER);

function validRecipe(id = 'local-aaa'): LocalRecipe {
  return {
    id,
    title: 'Mi receta',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    photos: [],
    ingredients: [{ id: 'i1', customName: 'Tamarindo', quantity: 2, unit: 'unit' }],
    steps: [{ id: 's1', text: 'Mezclar todo.' }],
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function storedDoc(doc: Partial<MigrationJournalFile>): string {
  return JSON.stringify({
    version: MIGRATION_JOURNAL_VERSION,
    ownerId: OWNER,
    runtimeId: 'rt-old',
    writeSeq: 1,
    consent: 'pending',
    consentAt: '2026-01-01T00:00:00.000Z',
    run: null,
    ...doc,
  });
}

describe('migration-journal', () => {
  it('hydrates empty → consent pending → prompt decision', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    const result = await journal.hydrate();
    expect(result.status).toBe('empty');
    expect(result.doc?.consent).toBe('pending');
    expect(journal.snapshot().decision).toBe('prompt');
    expect(journal.snapshot().liveAuthorization).toBe(false);
  });

  it('E4D.6 (journal) — later/never persist durably; never is reversible to pending', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();

    await journal.recordConsent('later');
    expect(journal.snapshot().decision).toBe('suppressed');
    expect(JSON.parse(storage.map.get(KEY)!).consent).toBe('later');

    await journal.recordConsent('never');
    expect(journal.snapshot().decision).toBe('suppressed');
    expect(JSON.parse(storage.map.get(KEY)!).consent).toBe('never');

    // 'never' survives a restart — durable suppression.
    const gen2 = createMigrationJournal(storage, OWNER);
    await gen2.hydrate();
    expect(gen2.snapshot().doc?.consent).toBe('never');
    expect(gen2.snapshot().decision).toBe('suppressed');

    // Settings reversal: 'never' → 'pending' re-enables the prompt.
    await gen2.recordConsent('pending');
    expect(gen2.snapshot().decision).toBe('prompt');
    expect(JSON.parse(storage.map.get(KEY)!).consent).toBe('pending');
  });

  it('E4D.54 — consent + batch commit in ONE write; batch is exactly the persisted list', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();

    const run = await journal.startRun(['local-a', 'local-b']);
    // ONE setItem carried consent:'accepted' AND the full run.
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const file = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(file.consent).toBe('accepted');
    expect(file.run?.id).toBe(run.id);
    expect(file.run?.entries.map((e) => e.localId)).toEqual(['local-a', 'local-b']);
    // Entries minted 'queued' with stable clientIds.
    expect(file.run?.entries[0]).toMatchObject({ seq: 0, status: 'queued', clientId: 'local-a' });
    expect(journal.snapshot().decision).toBe('interrupted'); // accepted but no live authz yet

    // A second start while the run is live → vetoed: the batch is
    // NEVER rebuilt or extended.
    await expect(journal.startRun(['local-c'])).rejects.toMatchObject({
      reason: 'run-exists',
    });
    expect(storage.map.get(KEY)).toBe(JSON.stringify(file));
  });

  it('E4D.54 — crash mid-commit leaves no half-written doc (single write)', async () => {
    const storage = fakeStorage();
    storage.setItem.mockRejectedValueOnce(new Error('disk full'));
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    await expect(journal.startRun(['local-a'])).rejects.toMatchObject({
      reason: 'write-failed',
    });
    // The rejection wrote NOTHING — a restart sees no file at all:
    // unconsented, never a consent-without-batch state.
    expect(storage.map.has(KEY)).toBe(false);
    const gen2 = createMigrationJournal(storage, OWNER);
    expect((await gen2.hydrate()).status).toBe('empty');
    expect(gen2.snapshot().decision).toBe('prompt');
  });

  it('E4D.55 — accepted + missing run → unconsented (prompt), never rebuilt', async () => {
    const storage = fakeStorage();
    storage.map.set(KEY, storedDoc({ consent: 'accepted', run: null }));
    const journal = createMigrationJournal(storage, OWNER);
    const result = await journal.hydrate();
    expect(result.status).toBe('ready');
    expect(journal.snapshot().decision).toBe('prompt');
    // No batch exists — a fresh run may be started (fresh consent).
    await journal.startRun(['local-x']);
    expect(journal.snapshot().doc?.run?.entries.map((e) => e.localId)).toEqual(['local-x']);
  });

  it('E4D.55/E4D.8 — malformed run → corrupt + quarantine; mutations held', async () => {
    const storage = fakeStorage();
    storage.map.set(
      KEY,
      storedDoc({
        consent: 'accepted',
        run: { id: 'not-a-run' } as unknown as MigrationJournalFile['run'],
      }),
    );
    const journal = createMigrationJournal(storage, OWNER);
    expect((await journal.hydrate()).status).toBe('corrupt');
    expect(journal.snapshot().quarantined).toBe(true);
    expect(journal.snapshot().decision).toBe('unreadable');
    // Every mutation refuses — nothing is dispatched or deleted.
    await expect(journal.recordConsent('later')).rejects.toMatchObject({
      reason: 'quarantined',
    });
    await expect(journal.startRun(['local-a'])).rejects.toMatchObject({
      reason: 'quarantined',
    });
    // The corrupt file is never clobbered.
    expect(storage.map.get(KEY)).toContain('not-a-run');
  });

  it('E4D.8 — restart replays the persisted batch verbatim, in seq order', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a', 'local-b', 'local-c']);
    await journal.updateEntry(run.id, 1, {
      status: 'snapshotted',
      snapshot: validRecipe('local-b'),
    });

    // Simulated process death: a NEW journal instance over the same
    // storage — the persisted batch is replayed verbatim.
    const gen2 = createMigrationJournal(storage, OWNER, { runtimeId: 'rt-after-restart' });
    const result = await gen2.hydrate();
    expect(result.status).toBe('ready');
    const doc = result.doc!;
    expect(doc.run?.id).toBe(run.id);
    expect(doc.run?.entries.map((e) => e.seq)).toEqual([0, 1, 2]);
    expect(doc.run?.entries.map((e) => e.localId)).toEqual(['local-a', 'local-b', 'local-c']);
    expect(doc.run?.entries[1]).toMatchObject({
      status: 'snapshotted',
      snapshot: { title: 'Mi receta' },
    });
    // Restart: consent evidence only — the run is interrupted until a
    // fresh user act mints authz for THIS runtime.
    expect(gen2.snapshot().decision).toBe('interrupted');
    expect(gen2.snapshot().liveAuthorization).toBe(false);
  });

  it('restart safety — durable consent never auto-authorizes; fresh act mints live authz', async () => {
    const storage = fakeStorage();
    const rt1 = 'rt-first';
    const j1 = createMigrationJournal(storage, OWNER, { runtimeId: rt1 });
    await j1.hydrate();
    const run = await j1.startRun(['local-a']);
    await j1.authorizeRun(run.id);
    expect(j1.snapshot().decision).toBe('live');
    expect(j1.snapshot().liveAuthorization).toBe(true);

    // JS reload: new runtime — the persisted authz belongs to rt-1.
    const j2 = createMigrationJournal(storage, OWNER, { runtimeId: 'rt-second' });
    await j2.hydrate();
    expect(j2.snapshot().liveAuthorization).toBe(false);
    expect(j2.snapshot().decision).toBe('interrupted');

    // A fresh explicit user act in the CURRENT runtime restores it.
    await j2.authorizeRun(run.id);
    expect(j2.snapshot().decision).toBe('live');
    const doc = j2.snapshot().doc!;
    expect(doc.authz).toMatchObject({ runtimeId: 'rt-second', runId: run.id });
  });

  it('writeSeq regression (stale write overwrites newer doc) → quarantine', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER, { runtimeId: 'rt-a' });
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id); // baseline seq now 3
    const baseline = journal.snapshot().doc!.writeSeq;
    expect(baseline).toBeGreaterThanOrEqual(2);

    // A late native write restores an OLDER doc (writeSeq 1) — stale
    // DATA; its stale authz can never authorize.
    storage.map.set(
      KEY,
      storedDoc({
        writeSeq: 1,
        consent: 'accepted',
        authz: { runtimeId: 'rt-a', runId: run.id, at: '2026-01-01T00:00:00.000Z' },
        run: {
          id: run.id,
          runtimeId: 'rt-old',
          startedAt: '2026-01-01T00:00:00.000Z',
          entries: [],
        },
      }),
    );
    await journal.refresh();
    expect(journal.snapshot().quarantined).toBe(true);
    // The quarantined journal derives no usable decision — the stale
    // doc's authz can never become live authorization.
    expect(journal.snapshot().decision).toBe('unreadable');
    await expect(journal.abortRun(run.id)).rejects.toMatchObject({ reason: 'quarantined' });
  });

  it('caller timeout never frees the write — queued abort persists AFTER settle, in order', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    storage.setItem.mockClear();

    // Gate the next setItem — the write stays dispatched but unsettled.
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => (releaseWrite = resolve));
    storage.setItem.mockImplementationOnce((key: string, value: string) =>
      gate.then(() => void map2set(storage.map, key, value)),
    );

    // The caller DETACHES on timeout — the write itself continues.
    const authzOp = journal.authorizeRun(run.id);
    const callerView = Promise.race([
      authzOp.then(() => 'settled'),
      new Promise<'timed-out'>((r) => setTimeout(() => r('timed-out'), 20)),
    ]);
    await expect(callerView).resolves.toBe('timed-out');

    // A queued abort CANNOT persist ahead of the unsettled write.
    const abortOp = journal.abortRun(run.id);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    expect(storage.setItem).toHaveBeenCalledTimes(1); // still only the authz write

    // Settle: journal order is durable order — authz lands first,
    // then the abort; writeSeq strictly increasing.
    releaseWrite();
    await expect(authzOp).resolves.toBeUndefined();
    await expect(abortOp).resolves.toBeUndefined();
    expect(storage.setItem).toHaveBeenCalledTimes(2);
    const file = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(file.authz?.runId).toBe(run.id);
    expect(file.run?.abortedAt).toBeDefined();
    expect(file.writeSeq).toBe(3); // startRun(1) → authz(2) → abort(3)
    expect(journal.snapshot().decision).toBe('aborted');
    // The authz write settling AFTER the abort request restored no
    // live handle — persisted evidence is never a grant.
    expect(journal.snapshot().liveAuthorization).toBe(false);
  });

  it('abort racing a publication — journal order decides; later mutation vetoes', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id);

    // Enqueue abort THEN a publication — both serialize; the mutation
    // re-reads and sees the abort → vetoed.
    const abort = journal.abortRun(run.id);
    const publish = journal.updateEntry(
      run.id,
      0,
      { status: 'snapshotted', snapshot: validRecipe('local-a') },
      { requireLiveRun: true },
    );
    await expect(abort).resolves.toBeUndefined();
    await expect(publish).rejects.toMatchObject({ reason: 'held' });
    // The entry is unchanged — nothing was written by the vetoed op.
    const doc = journal.snapshot().doc!;
    expect(doc.run?.entries[0].status).toBe('queued');
    expect(doc.run?.abortedAt).toBeDefined();
  });

  it('updateEntry guards — authorize === true only; async vetoed; identity immutable', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    storage.setItem.mockClear();

    // authorize false → held, zero writes.
    await expect(
      journal.updateEntry(run.id, 0, { status: 'snapshotted' }, { authorize: () => false }),
    ).rejects.toMatchObject({ reason: 'held' });
    // async callback → never authorized, rejection swallowed.
    await expect(
      journal.updateEntry(
        run.id,
        0,
        { status: 'snapshotted' },
        { authorize: (async () => true) as unknown as () => boolean },
      ),
    ).rejects.toMatchObject({ reason: 'held' });
    // Identity fields are immutable — a JS caller patching clientId vetoes.
    await expect(
      journal.updateEntry(run.id, 0, { clientId: 'mr-forged' } as never),
    ).rejects.toMatchObject({
      reason: 'invalid',
    });
    expect(storage.setItem).not.toHaveBeenCalled();

    // requireAuthz without a live runtime authz → held (interrupted).
    await expect(
      journal.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireAuthz: true }),
    ).rejects.toMatchObject({ reason: 'held' });
    expect(storage.setItem).not.toHaveBeenCalled();

    // Valid path: authorize true + legal patch → applied, persisted.
    const entry = await journal.updateEntry(
      run.id,
      0,
      { status: 'snapshotted', snapshot: validRecipe('local-a') },
      { requireLiveRun: true, authorize: () => true },
    );
    expect(entry.status).toBe('snapshotted');
    expect(entry.clientId).toBe('local-a'); // never re-minted (E4D.9)
    const file = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(file.run?.entries[0].status).toBe('snapshotted');
  });

  it('E4D.33 — settlement vocabulary persisted distinctly; unknown values fail closed', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a', 'local-b', 'local-c', 'local-d', 'local-e']);
    const states = [
      'operation-confirmed',
      'desired-state-satisfied',
      'not-landed-observed',
      'operation-unresolved',
      'conflicted',
    ] as const;
    for (let i = 0; i < states.length; i++) {
      await journal.updateEntry(run.id, i, { settlement: states[i] });
    }
    const file = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(file.run?.entries.map((e) => e.settlement)).toEqual([...states]);
    // An unknown settlement is rejected — never persisted.
    await expect(
      journal.updateEntry(run.id, 0, { settlement: 'saved' } as never),
    ).rejects.toMatchObject({
      reason: 'invalid',
    });
  });

  it('E4D.9 — clientId binding: localId reused when valid; mr- minted + frozen otherwise', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-abc', 'local-ñ space!!']);
    const [a, b] = run.entries;
    expect(a.clientId).toBe('local-abc'); // conforms → reused verbatim
    expect(b.clientId).toMatch(/^mr-[A-Za-z0-9_-]+$/); // minted once
    // Restart: the minted clientId is persisted verbatim — never re-minted.
    const gen2 = createMigrationJournal(storage, OWNER);
    await gen2.hydrate();
    expect(gen2.snapshot().doc?.run?.entries[1].clientId).toBe(b.clientId);
  });

  it('owner isolation — A’s journal never leaks into B’s partition', async () => {
    const storage = fakeStorage();
    const ja = createMigrationJournal(storage, OWNER);
    const jb = createMigrationJournal(storage, OTHER_OWNER);
    await ja.hydrate();
    await jb.hydrate();
    await ja.startRun(['local-a']);
    await ja.authorizeRun(ja.snapshot().doc!.run!.id);
    // B sees nothing of A — independent doc, independent decisions.
    expect(jb.snapshot().doc?.consent).toBe('pending');
    expect(jb.snapshot().doc?.run).toBeNull();
    expect(storage.map.has(migrationJournalKey(OTHER_OWNER))).toBe(false);
    expect(migrationJournalKey(OWNER)).not.toBe(migrationJournalKey(OTHER_OWNER));
  });

  it('superseded generation never writes — stale-owner on the journal partition', async () => {
    const storage = fakeStorage();
    const genA = createMigrationJournal(storage, OWNER);
    await genA.hydrate();
    const genB = createMigrationJournal(storage, OWNER);
    await genB.hydrate(); // claims the partition
    await expect(genA.recordConsent('never')).rejects.toMatchObject({
      reason: 'stale-owner',
    });
    expect(storage.map.has(KEY)).toBe(false);
    await expect(genB.recordConsent('never')).resolves.toBeUndefined();
  });

  it('write-uncertain reconcile — landed write confirms; unknown → quarantine', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();

    // setItem rejects but the bytes landed — reconcile confirms them.
    storage.setItem.mockImplementationOnce(async (key: string, value: string) => {
      storage.map.set(key, value);
      throw new Error('raised after flush');
    });
    await expect(journal.recordConsent('later')).resolves.toBeUndefined();
    expect(JSON.parse(storage.map.get(KEY)!).consent).toBe('later');
    expect(journal.snapshot().quarantined).toBe(false);

    // setItem rejects AND the bytes did NOT land but storage shows
    // neither candidate nor last-confirmed → uncertain → quarantine.
    storage.setItem.mockImplementationOnce(async () => {
      storage.map.set(KEY, JSON.stringify({ garbage: true }));
      throw new Error('io');
    });
    await expect(journal.recordConsent('never')).rejects.toMatchObject({
      reason: 'write-uncertain',
    });
    expect(journal.snapshot().quarantined).toBe(true);
    await expect(journal.abortRun('run-x')).rejects.toMatchObject({ reason: 'quarantined' });
  });

  it('live authz is in-memory only — a sibling instance in the SAME runtime inherits nothing', async () => {
    const storage = fakeStorage();
    const j1 = createMigrationJournal(storage, OWNER); // default runtime
    await j1.hydrate();
    const run = await j1.startRun(['local-a']);
    await j1.authorizeRun(run.id);
    expect(j1.snapshot().liveAuthorization).toBe(true);
    // Persisted evidence names the SAME runtime — still no grant.
    const persisted = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(persisted.authz?.runId).toBe(run.id);

    // A NEW journal instance — same runtime id — reads the doc: the
    // persisted authz marker is evidence only, never a live grant.
    const j2 = createMigrationJournal(storage, OWNER);
    await j2.hydrate();
    expect(j2.snapshot().liveAuthorization).toBe(false);
    expect(j2.snapshot().decision).toBe('interrupted');
    await expect(
      j2.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireAuthz: true }),
    ).rejects.toMatchObject({ reason: 'held' });

    // Only a fresh explicit act on THIS instance mints the handle.
    await j2.authorizeRun(run.id);
    expect(j2.snapshot().liveAuthorization).toBe(true);
    await expect(
      j2.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireAuthz: true }),
    ).resolves.toMatchObject({ status: 'snapshotted' });
  });

  it('abort revokes the in-memory handle even when setItem fails — run stays blocked', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id);
    expect(journal.snapshot().liveAuthorization).toBe(true);

    // The abort write fails — the authorization is revoked ANYWAY.
    storage.setItem.mockRejectedValueOnce(new Error('io'));
    await expect(journal.abortRun(run.id)).rejects.toMatchObject({ reason: 'write-failed' });
    expect(journal.snapshot().liveAuthorization).toBe(false);
    expect(journal.snapshot().abortRequested).toBe(true);
    // The run is NOT durably aborted — the state is honestly uncertain.
    expect(journal.snapshot().decision).toBe('abort-pending');
    // Live ops stay blocked under the pending abort intent.
    await expect(
      journal.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireLiveRun: true }),
    ).rejects.toMatchObject({ reason: 'held' });
    // Only a fresh explicit act recovers — authorizeRun renews it.
    await journal.authorizeRun(run.id);
    expect(journal.snapshot().decision).toBe('live');
    expect(journal.snapshot().abortRequested).toBe(false);
  });

  it('abort during a pending write — no late settle or callback restores authorization', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id);
    expect(journal.snapshot().liveAuthorization).toBe(true);

    // Gate the next write — abort lands while a write is dispatched.
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => (releaseWrite = resolve));
    storage.setItem.mockImplementationOnce((key: string, value: string) =>
      gate.then(() => void map2set(storage.map, key, value)),
    );
    const updateOp = journal.updateEntry(run.id, 0, { status: 'snapshotted' });

    // Abort REQUEST while the write is in flight — handle dies now.
    const abortOp = journal.abortRun(run.id);
    expect(journal.snapshot().liveAuthorization).toBe(false);
    releaseWrite();
    await expect(updateOp).resolves.toMatchObject({ status: 'snapshotted' });
    // The settled write carried no authorization back — handle stays revoked.
    expect(journal.snapshot().liveAuthorization).toBe(false);
    await expect(abortOp).resolves.toBeUndefined();
    expect(journal.snapshot().decision).toBe('aborted');
    expect(journal.snapshot().liveAuthorization).toBe(false);
  });

  it('late ops bound by runId — a superseded run can never touch the current one', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const runA = await journal.startRun(['local-a']);
    await journal.abortRun(runA.id);
    const runB = await journal.startRun(['local-b']); // new run — seq 0 again
    await journal.authorizeRun(runB.id);
    storage.setItem.mockClear();

    // A stale UPDATE for run A (same seq=0) → vetoed, zero writes.
    await expect(journal.updateEntry(runA.id, 0, { status: 'snapshotted' })).rejects.toMatchObject({
      reason: 'held',
    });
    // A stale ABORT for run A → vetoed — run B stays fully intact.
    await expect(journal.abortRun(runA.id)).rejects.toMatchObject({ reason: 'held' });
    expect(storage.setItem).not.toHaveBeenCalled();
    const doc = journal.snapshot().doc!;
    expect(doc.run?.id).toBe(runB.id);
    expect(doc.run?.abortedAt).toBeUndefined();
    expect(doc.run?.entries[0].localId).toBe('local-b');
    expect(journal.snapshot().decision).toBe('live');
  });

  it('startRun freezes the batch — caller mutation of the array cannot extend it', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const ids = ['local-a'];
    const op = journal.startRun(ids);
    ids.push('local-b'); // caller mutates BEFORE the write completes
    const run = await op;
    expect(run.entries.map((e) => e.localId)).toEqual(['local-a']);
    const file = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(file.run?.entries).toHaveLength(1);
  });

  it('startRun rejects invalid and duplicate ids before any write', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    for (const bad of [
      [],
      ['remote-id'],
      [42] as unknown as string[],
      ['local-a', 'local-a'],
      ['local-a', 'not-local'],
    ]) {
      await expect(journal.startRun(bad as string[])).rejects.toMatchObject({
        reason: 'invalid',
      });
    }
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.map.has(KEY)).toBe(false);
  });

  it('a confirmed journal that vanishes → quarantine; never rebuilt or overwritten', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id);
    const durableDoc = storage.map.get(KEY)!;
    expect(durableDoc).toBeDefined();

    // The file disappears — a `null` read after confirmed state is a
    // DISAPPEARANCE, not an empty journal.
    storage.getItem.mockResolvedValueOnce(null);
    const result = await journal.refresh();
    expect(result).toBeNull();
    expect(journal.snapshot().quarantined).toBe(true);
    expect(journal.snapshot().decision).toBe('unreadable');
    // The last confirmed doc is retained — obligations stay derivable.
    expect(journal.snapshot().doc?.run?.id).toBe(run.id);
    // Zero overwrite attempts — a missing file is never recreated.
    storage.setItem.mockClear();
    await expect(journal.recordConsent('later')).rejects.toMatchObject({
      reason: 'quarantined',
    });
    await expect(journal.startRun(['local-b'])).rejects.toMatchObject({
      reason: 'quarantined',
    });
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.map.get(KEY)).toBe(durableDoc);
  });

  it('invalidate() while a mutation waits for the lock → no setItem is dispatched', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    storage.setItem.mockClear();

    // Hold the lock with a gated in-flight write.
    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => (releaseWrite = resolve));
    storage.setItem.mockImplementationOnce((key: string, value: string) =>
      gate.then(() => void map2set(storage.map, key, value)),
    );
    const holder = journal.updateEntry(run.id, 0, { settlement: 'operation-confirmed' });
    await new Promise((r) => setImmediate(r));
    expect(storage.setItem).toHaveBeenCalledTimes(1);

    // Queue a second mutation (passes the entry guard), THEN invalidate.
    const queued = journal.updateEntry(run.id, 0, { status: 'snapshotted' });
    journal.invalidate();
    releaseWrite();
    // The already-dispatched write is reconciled as landed, not cancelled.
    await expect(holder).resolves.toMatchObject({ settlement: 'operation-confirmed' });
    await expect(queued).rejects.toMatchObject({ reason: 'stale-owner' });
    // Only the already-dispatched write ever reached storage.
    expect(storage.setItem).toHaveBeenCalledTimes(1);
    const file = JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile;
    expect(file.run?.entries[0].status).toBe('queued');
  });

  it('invalidate() during a pending authorizeRun write → no grant minted afterwards', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);

    let releaseWrite!: () => void;
    const gate = new Promise<void>((resolve) => (releaseWrite = resolve));
    storage.setItem.mockImplementationOnce((key: string, value: string) =>
      gate.then(() => void map2set(storage.map, key, value)),
    );
    const authzOp = journal.authorizeRun(run.id);
    await new Promise((r) => setImmediate(r));
    journal.invalidate();
    releaseWrite();
    // The dispatched write landed (not assumed cancelled) but nothing
    // is granted to the dead generation.
    await expect(authzOp).rejects.toMatchObject({ reason: 'stale-owner' });
    expect(journal.snapshot().liveAuthorization).toBe(false);
    expect(journal.snapshot().decision).toBe('unreadable');
    expect((JSON.parse(storage.map.get(KEY)!) as MigrationJournalFile).authz?.runId).toBe(run.id);
  });

  it('effective liveAuthorization is false when quarantined, invalidated or terminal', async () => {
    // Quarantined: handle was minted, then the journal becomes unreadable.
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id);
    expect(journal.snapshot().liveAuthorization).toBe(true);
    storage.map.set(KEY, '{corrupt');
    await journal.refresh();
    expect(journal.snapshot().quarantined).toBe(true);
    expect(journal.snapshot().liveAuthorization).toBe(false);
    await expect(
      journal.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireAuthz: true }),
    ).rejects.toMatchObject({ reason: 'quarantined' });

    // Invalidated.
    const s2 = fakeStorage();
    const j2 = createMigrationJournal(s2, OWNER);
    await j2.hydrate();
    const r2 = await j2.startRun(['local-a']);
    await j2.authorizeRun(r2.id);
    j2.invalidate();
    expect(j2.snapshot().liveAuthorization).toBe(false);

    // Terminal (done): a stale handle never reads as live.
    const s3 = fakeStorage();
    const j3 = createMigrationJournal(s3, OWNER);
    await j3.hydrate();
    const r3 = await j3.startRun(['local-a']);
    await j3.authorizeRun(r3.id);
    await j3.abortRun(r3.id);
    expect(j3.snapshot().liveAuthorization).toBe(false);
    expect(j3.snapshot().decision).toBe('aborted');
  });

  it('losing the partition claim revokes live authz immediately — no write needed', async () => {
    const storage = fakeStorage();
    // 1. A hydrates, starts and authorizes a run.
    const a = createMigrationJournal(storage, OWNER);
    await a.hydrate();
    const run = await a.startRun(['local-a']);
    await a.authorizeRun(run.id);
    expect(a.snapshot().liveAuthorization).toBe(true);
    expect(a.snapshot().decision).toBe('live');

    // 2. B hydrates and claims the same partition.
    const b = createMigrationJournal(storage, OWNER);
    await b.hydrate();
    const durable = storage.map.get(KEY);
    storage.setItem.mockClear();

    // 3. A reports no live authorization IMMEDIATELY — before any write.
    expect(a.snapshot().liveAuthorization).toBe(false);
    expect(a.snapshot().decision).not.toBe('live');
    expect(storage.setItem).not.toHaveBeenCalled();

    // 4. An authz-requiring op from A is vetoed and writes nothing.
    await expect(
      a.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireAuthz: true }),
    ).rejects.toMatchObject({ reason: 'stale-owner' });
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.map.get(KEY)).toBe(durable);

    // 5. B stays isolated: inherits nothing, then behaves validly.
    expect(b.snapshot().liveAuthorization).toBe(false);
    expect(b.snapshot().decision).toBe('interrupted');
    await b.authorizeRun(run.id);
    expect(b.snapshot().liveAuthorization).toBe(true);
    await expect(
      b.updateEntry(run.id, 0, { status: 'snapshotted' }, { requireAuthz: true }),
    ).resolves.toMatchObject({ status: 'snapshotted' });
    // A never regains authorization from B's activity.
    expect(a.snapshot().liveAuthorization).toBe(false);
  });

  it('invalidate() kills the generation — handle dies, mutations refuse', async () => {
    const storage = fakeStorage();
    const journal = createMigrationJournal(storage, OWNER);
    await journal.hydrate();
    const run = await journal.startRun(['local-a']);
    await journal.authorizeRun(run.id);
    expect(journal.snapshot().liveAuthorization).toBe(true);
    journal.invalidate();
    expect(journal.snapshot().liveAuthorization).toBe(false);
    await expect(journal.abortRun(run.id)).rejects.toMatchObject({
      reason: 'stale-owner',
    });
    await expect(journal.updateEntry(run.id, 0, { status: 'snapshotted' })).rejects.toMatchObject({
      reason: 'stale-owner',
    });
  });
});

/** Tiny indirection so the gated setItem writes into the map on resolve. */
function map2set(map: Map<string, string>, key: string, value: string) {
  map.set(key, value);
}

describe('readProtectedPhotoNames — obligation protection seam (4D.4: E4D.89–91, 94, 99)', () => {
  function docWithEntries(
    ownerId: string,
    entries: {
      seq: number;
      status: string;
      fileNames: string[];
    }[],
    runExtra: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      version: MIGRATION_JOURNAL_VERSION,
      ownerId,
      runtimeId: 'rt-1',
      writeSeq: 1,
      consent: 'accepted',
      consentAt: '2026-01-01T00:00:00.000Z',
      run: {
        id: 'mr-run-1',
        runtimeId: 'rt-1',
        startedAt: '2026-01-01T00:00:00.000Z',
        entries: entries.map((e) => ({
          seq: e.seq,
          localId: `local-e${e.seq}`,
          clientId: `local-e${e.seq}`,
          status: e.status,
          photos: e.fileNames.map((f, i) => ({
            photoId: `p${e.seq}-${i}`,
            fileName: f,
            state: 'pending',
          })),
        })),
        ...runExtra,
      },
    } satisfies Record<string, unknown>);
  }

  function journalKeyOf(ownerId: string): string {
    return migrationJournalKey(ownerId);
  }

  it('non-terminal entry photos are protected; terminal entries are not', async () => {
    const storage = memoryStorage();
    storage.map.set(
      journalKeyOf(OWNER),
      docWithEntries(OWNER, [
        { seq: 0, status: 'snapshotted', fileNames: ['a.jpg'] },
        { seq: 1, status: 'dispatched', fileNames: ['b.jpg'] },
        { seq: 2, status: 'uncertain', fileNames: ['c.jpg'] },
        { seq: 3, status: 'photos', fileNames: ['d.jpg'] },
        { seq: 4, status: 'cleanup', fileNames: ['e.jpg'] },
        { seq: 5, status: 'created', fileNames: ['f.jpg'] },
        { seq: 6, status: 'done', fileNames: ['gone-terminal.jpg'] },
        { seq: 7, status: 'review', fileNames: ['review-terminal.jpg'] },
        { seq: 8, status: 'conflicted', fileNames: ['conflicted-terminal.jpg'] },
        { seq: 9, status: 'deferred', fileNames: ['deferred-terminal.jpg'] },
      ]),
    );
    const result = await readProtectedPhotoNames(storage);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // Every non-terminal obligation contributes its photos.
    for (const kept of ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg', 'e.jpg', 'f.jpg']) {
      expect(result.names.has(kept)).toBe(true);
    }
    // Terminal statuses resolve the obligation — the files are covered
    // by the record's own references instead, never by the journal.
    for (const free of [
      'gone-terminal.jpg',
      'review-terminal.jpg',
      'conflicted-terminal.jpg',
      'deferred-terminal.jpg',
    ]) {
      expect(result.names.has(free)).toBe(false);
    }
  });

  it('E4D.89 — an aborted run keeps protecting non-terminal entry photos', async () => {
    const storage = memoryStorage();
    storage.map.set(
      journalKeyOf(OWNER),
      docWithEntries(OWNER, [{ seq: 0, status: 'cleanup', fileNames: ['held.jpg'] }], {
        abortedAt: '2026-01-02T00:00:00.000Z',
      }),
    );
    const result = await readProtectedPhotoNames(storage);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // A committed deletion authorizes nothing further — the obligation
    // holds across restart until explicitly resolved.
    expect(result.names.has('held.jpg')).toBe(true);
  });

  it('E4D.94/99 — obligations across owners union; one terminal does not lift the other', async () => {
    const storage = memoryStorage();
    // Owner A's obligation for the shared file resolved (done).
    storage.map.set(
      journalKeyOf(OWNER),
      docWithEntries(OWNER, [{ seq: 0, status: 'done', fileNames: ['shared.jpg'] }]),
    );
    // Owner B's obligation for the SAME file is still non-terminal.
    storage.map.set(
      journalKeyOf(OTHER_OWNER),
      docWithEntries(OTHER_OWNER, [{ seq: 0, status: 'cleanup', fileNames: ['shared.jpg'] }]),
    );
    const result = await readProtectedPhotoNames(storage);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') throw new Error('unreachable');
    // Protection is per-obligation, never global: B's open obligation
    // keeps the file protected even though A's resolved.
    expect(result.names.has('shared.jpg')).toBe(true);
  });

  it('E4D.90/97 — corrupt, vanished or foreign journals make the scan unresolvable (fail closed)', async () => {
    // Unparsable journal bytes.
    const corrupt = memoryStorage();
    corrupt.map.set(journalKeyOf(OWNER), '{not json!!');
    expect(await readProtectedPhotoNames(corrupt)).toEqual({ status: 'unresolvable' });

    // Valid JSON but ownerId mismatch — foreign data under this key.
    const foreign = memoryStorage();
    foreign.map.set(
      journalKeyOf(OWNER),
      docWithEntries(OTHER_OWNER, [{ seq: 0, status: 'cleanup', fileNames: ['x.jpg'] }]),
    );
    expect(await readProtectedPhotoNames(foreign)).toEqual({ status: 'unresolvable' });

    // Invalid run shape (entries not strictly increasing) — fails closed.
    const malformed = memoryStorage();
    malformed.map.set(
      journalKeyOf(OWNER),
      docWithEntries(OWNER, [
        { seq: 0, status: 'cleanup', fileNames: ['x.jpg'] },
        { seq: 0, status: 'cleanup', fileNames: ['y.jpg'] },
      ]),
    );
    expect(await readProtectedPhotoNames(malformed)).toEqual({ status: 'unresolvable' });

    // getAllKeys itself failing — state unknown.
    const broken = {
      ...memoryStorage(),
      getAllKeys: async () => {
        throw new Error('io');
      },
    };
    expect(await readProtectedPhotoNames(broken)).toEqual({ status: 'unresolvable' });

    // A key that enumerates but reads back null — vanished mid-scan.
    const vanishing = memoryStorage();
    vanishing.map.set(journalKeyOf(OWNER), docWithEntries(OWNER, []));
    const originalGet = vanishing.getItem;
    vanishing.getItem = async (key: string) => {
      void originalGet;
      void key;
      return null;
    };
    expect(await readProtectedPhotoNames(vanishing)).toEqual({ status: 'unresolvable' });
  });

  it('healthy journals with no run or no photo obligations scan clean', async () => {
    const storage = memoryStorage();
    // No journal files at all — a pristine install scans clean.
    const empty = await readProtectedPhotoNames(storage);
    expect(empty).toEqual({ status: 'ok', names: new Set() });

    // Journal present but run null — no obligations.
    storage.map.set(
      journalKeyOf(OWNER),
      JSON.stringify({
        version: MIGRATION_JOURNAL_VERSION,
        ownerId: OWNER,
        runtimeId: 'rt-1',
        writeSeq: 1,
        consent: 'pending',
        consentAt: '2026-01-01T00:00:00.000Z',
        run: null,
      } satisfies Partial<MigrationJournalFile>),
    );
    const noRun = await readProtectedPhotoNames(storage);
    expect(noRun.status).toBe('ok');
    if (noRun.status !== 'ok') throw new Error('unreachable');
    expect(noRun.names.size).toBe(0);

    // Unrelated keys never interfere with the scan.
    storage.map.set('@recipme/demo-favorites', '["x"]');
    storage.map.set('@recipe-manager/local-recipes/user-c/v1', '{}');
    const withNoise = await readProtectedPhotoNames(storage);
    expect(withNoise.status).toBe('ok');
  });
});

describe('canFinishEntryWithoutPhotos — act availability evidence (4D.7 fix 3-B)', () => {
  const photo = (over: Partial<MigrationPhoto>): MigrationPhoto => ({
    photoId: 'p1',
    fileName: 'a.jpg',
    state: 'pending',
    ...over,
  });
  const entry = (over: Partial<MigrationEntry>): MigrationEntry => ({
    seq: 0,
    localId: 'local-x',
    clientId: 'local-x',
    status: 'photos',
    ...over,
  });

  it('true only for photos entry with journaled photo failure and no register-dispatched', () => {
    expect(
      canFinishEntryWithoutPhotos(
        entry({ photos: [photo({ lastError: { code: 'upload-uncertain', at: 1 } })] }),
      ),
    ).toBe(true);
  });

  it('false without failure evidence — a transfer merely in progress is not abandonable', () => {
    expect(canFinishEntryWithoutPhotos(entry({ photos: [photo({})] }))).toBe(false);
    expect(canFinishEntryWithoutPhotos(entry({ photos: [] }))).toBe(false);
  });

  it('false outside photos status regardless of evidence', () => {
    for (const status of ['done', 'cleanup', 'review', 'created'] as const) {
      expect(
        canFinishEntryWithoutPhotos(
          entry({ status, photos: [photo({ lastError: { code: 'x', at: 1 } })] }),
        ),
      ).toBe(false);
    }
  });

  it('FALSE when any photo is register-dispatched — the uncertain landing holds the act', () => {
    expect(
      canFinishEntryWithoutPhotos(
        entry({
          photos: [
            photo({ photoId: 'p1', lastError: { code: 'attempts-exhausted', at: 1 } }),
            photo({ photoId: 'p2', state: 'register-dispatched' }),
          ],
        }),
      ),
    ).toBe(false);
  });

  it('entry-level lastError alone does NOT enable the act — evidence lives at photo level', () => {
    expect(
      canFinishEntryWithoutPhotos(entry({ lastError: { code: 'x', at: 1 }, photos: [photo({})] })),
    ).toBe(false);
  });

  it('entryHasPhotoFailureEvidence reads the real per-photo field', () => {
    expect(
      entryHasPhotoFailureEvidence(entry({ photos: [photo({ lastError: { code: 'x', at: 1 } })] })),
    ).toBe(true);
    expect(entryHasPhotoFailureEvidence(entry({ photos: [photo({})] }))).toBe(false);
    expect(entryHasPhotoFailureEvidence(entry({}))).toBe(false);
  });
});
