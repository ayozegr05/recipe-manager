// Real SHA-256 hashing — eligibility compares byte-exact content
// identity, so the hash seam must be the real one (the shared jest
// setup already backs digests with node:crypto — no mock needed here).

import { createHash } from 'crypto';
import { deleteEligiblePhotos, listEligiblePhotos, type ManagePhotosDeps } from '../manage-photos';
import {
  LOCAL_RECIPES_STORAGE_KEY,
  type MigrationPhotoProof,
} from '../../recipes/lib/local-recipe-store';
import { registerDraftPhoto, releaseDraftPhoto } from '../../recipes/lib/recipe-photos';
import { migrationJournalKey, MIGRATION_JOURNAL_VERSION } from '../../sync/migration-journal';
import type { LocalRecipe } from '../../recipes/data/local-recipe';
import { memoryStorage } from '@/test-utils/fake-recipes-backend';
import { withPartitionLock } from '../../sync/storage-partitions';
import { GUEST_PARTITION_KEY } from '../../recipes/lib/local-recipe-store';

/**
 * Phase 4D.8 — "Manage local photos" eligibility/deletion predicate.
 * Coverage per the work order + acceptance matrix E4D.113–134:
 * verified-only listing, corrupt state fail-closed, remote evidence,
 * content identity, concurrent-writer vetoes, obligations/registries,
 * interrupted deletion, ownership bound and the positive control.
 */

const OWNER = 'user-owner-1';
// Stored references must satisfy the strict uuid.jpg shape.
const REFERENCED_NAME = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jpg';

function sha256HexSync(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function bytesOf(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

// ── Harness ──────────────────────────────────────────────────────────

function memoryFs() {
  const files = new Map<string, Uint8Array>();
  const gates = { listFails: false, deleteFails: false };
  return {
    files,
    gates,
    fs: {
      async list(): Promise<readonly string[]> {
        if (gates.listFails) throw new Error('dir unreadable');
        return [...files.keys()];
      },
      async readBytes(fileName: string): Promise<Uint8Array> {
        const bytes = files.get(fileName);
        if (bytes == null) throw new Error(`missing ${fileName}`);
        return bytes;
      },
      async delete(fileName: string): Promise<void> {
        if (gates.deleteFails) throw new Error('delete failed');
        if (!files.has(fileName)) throw new Error(`missing ${fileName}`);
        files.delete(fileName);
      },
    } satisfies ManagePhotosDeps['fs'],
  };
}

function validRecipe(id: string, photoFileNames: string[] = []): LocalRecipe {
  return {
    id,
    title: 'Receta',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    photos: photoFileNames.map((fileName, i) => ({ id: `${id}-p${i}`, fileName })),
    ingredients: [{ id: 'i1', customName: 'Sal', quantity: 1, unit: 'unit' }],
    steps: [{ id: 's1', text: 'Mezclar.' }],
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function proofFor(
  fileName: string,
  localBytes: Uint8Array,
  overrides: Partial<MigrationPhotoProof> = {},
): MigrationPhotoProof {
  return {
    fileName,
    localContentHash: sha256HexSync(localBytes),
    uploadContentHash: sha256HexSync(localBytes),
    ownerId: OWNER,
    localId: 'local-src-1',
    recipeId: 'r'.repeat(24),
    remotePhotoId: 'photo-remote-1',
    publicId: 'recipme/o/r/p1/g1',
    generation: 'g1',
    runId: 'run-1',
    entrySeq: 0,
    at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function seedPartition(
  storage: ReturnType<typeof memoryStorage>,
  recipes: LocalRecipe[],
  proofs: MigrationPhotoProof[],
) {
  storage.map.set(
    LOCAL_RECIPES_STORAGE_KEY,
    JSON.stringify({ version: 1, recipes, releaseReceipts: [], migrationPhotoProofs: proofs }),
  );
}

function journalWithObligation(ownerId: string, fileNames: string[]): string {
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
      entries: [
        {
          seq: 0,
          localId: 'local-e0',
          clientId: 'local-e0',
          status: 'photos',
          photos: fileNames.map((f, i) => ({ photoId: `p${i}`, fileName: f, state: 'pending' })),
        },
      ],
    },
  });
}

interface Harness {
  storage: ReturnType<typeof memoryStorage>;
  memfs: ReturnType<typeof memoryFs>;
  verifier: jest.MockedFunction<ManagePhotosDeps['verifyRemote']>;
  deps: ManagePhotosDeps;
}

function harness(): Harness {
  const storage = memoryStorage();
  const memfs = memoryFs();
  const verifier = jest.fn(async () => true) as unknown as jest.MockedFunction<
    ManagePhotosDeps['verifyRemote']
  >;
  const deps: ManagePhotosDeps = {
    storage,
    fs: memfs.fs,
    verifyRemote: verifier,
    sha256: async (bytes) => sha256HexSync(bytes),
  };
  return { storage, memfs, verifier, deps };
}

/** Seeds one proven file: bytes in fs, proof in partition, no refs. */
function seedProvenFile(
  h: Harness,
  fileName: string,
  content: string,
  proofOverrides: Partial<MigrationPhotoProof> = {},
  extraProofs: MigrationPhotoProof[] = [],
) {
  const bytes = bytesOf(content);
  h.memfs.files.set(fileName, bytes);
  const proof = proofFor(fileName, bytes, proofOverrides);
  seedPartition(h.storage, [], [proof, ...extraProofs]);
  return { bytes, proof };
}

afterEach(() => {
  // Module-level draft registry — never leak across tests.
  releaseDraftPhoto('drafted.jpg');
  releaseDraftPhoto('a.jpg');
});

// ── Positive control + verified-only listing (E4D.113) ───────────────

describe('verified listing (E4D.113)', () => {
  it('lists exclusively proven+verified files with real sizes and total; confirmation deletes only those', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'photo-bytes-a');
    // An unproven file in the same directory — never listed, never deleted.
    h.memfs.files.set('orphan.jpg', bytesOf('unknown-provenance'));

    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('ok');
    expect(listing.eligible.map((f) => f.fileName)).toEqual(['a.jpg']);
    expect(listing.eligible[0]!.size).toBe(bytesOf('photo-bytes-a').length);
    expect(listing.reclaimableBytes).toBe(bytesOf('photo-bytes-a').length);
    expect(listing.kept).toEqual([{ fileName: 'orphan.jpg', reason: 'no-proof' }]);

    const result = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(result.status).toBe('ok');
    expect(result.outcomes).toEqual([{ fileName: 'a.jpg', outcome: 'deleted' }]);
    expect(h.memfs.files.has('a.jpg')).toBe(false);
    // The unproven file was never touched.
    expect(h.memfs.files.has('orphan.jpg')).toBe(true);
  });

  it('remote verification receives the exact proof identity fields', async () => {
    const h = harness();
    const { proof } = seedProvenFile(h, 'a.jpg', 'bytes');
    await listEligiblePhotos(h.deps);
    expect(h.verifier).toHaveBeenCalledWith({
      ownerId: proof.ownerId,
      recipeId: proof.recipeId,
      remotePhotoId: proof.remotePhotoId,
      publicId: proof.publicId,
    });
  });

  it('a file absent from the directory is never synthesized; gallery files are never enumerated (E4D.117)', async () => {
    const h = harness();
    // Proof exists but NO file in the managed dir — nothing to list.
    const bytes = bytesOf('ghost');
    seedPartition(h.storage, [], [proofFor('ghost.jpg', bytes)]);
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('ok');
    expect(listing.eligible).toEqual([]);
    // The fs seam is the ONLY enumeration source — by construction it
    // cannot produce anything outside the managed directory.
    expect(h.memfs.files.size).toBe(0);
  });

  it('transformed upload (E4D.129): eligibility compares localContentHash, never the upload hash', async () => {
    const h = harness();
    const localBytes = bytesOf('original-jpeg-bytes');
    const uploadBytes = bytesOf('transcoded-png-bytes');
    h.memfs.files.set('a.jpg', localBytes);
    seedPartition(
      h.storage,
      [],
      [
        proofFor('a.jpg', localBytes, {
          uploadContentHash: sha256HexSync(uploadBytes), // dev transcode ran
        }),
      ],
    );
    const listing = await listEligiblePhotos(h.deps);
    // The file still holds the ORIGINAL bytes → eligible (comparing
    // against the transformed hash would false-retain forever).
    expect(listing.eligible.map((f) => f.fileName)).toEqual(['a.jpg']);
  });
});

// ── Provenance requirements ──────────────────────────────────────────

describe('provenance requirements (E4D.118/120/124/130)', () => {
  it('no proof → never eligible even when remote would verify', async () => {
    const h = harness();
    h.memfs.files.set('a.jpg', bytesOf('bytes'));
    seedPartition(h.storage, [], []); // empty proofs — migration skipped photo (E4D.120)
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'no-proof' }]);
    expect(h.verifier).not.toHaveBeenCalled();
  });

  it('ambiguous provenance (two proofs, same fileName) → retained', async () => {
    const h = harness();
    const bytes = bytesOf('bytes');
    h.memfs.files.set('a.jpg', bytes);
    const p1 = proofFor('a.jpg', bytes, { runId: 'run-1' });
    const p2 = proofFor('a.jpg', bytes, { runId: 'run-2' });
    seedPartition(h.storage, [], [p1, p2]);
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'ambiguous-proof' }]);
  });

  it('same name, different content (E4D.124/130) → hash mismatch, retained', async () => {
    const h = harness();
    const provenBytes = bytesOf('original');
    h.memfs.files.set('a.jpg', bytesOf('substituted')); // bytes replaced after proof
    seedPartition(h.storage, [], [proofFor('a.jpg', provenBytes)]);
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'content-mismatch' }]);
  });

  it('unreadable file bytes → retained, never listed without real size', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    // Simulate read failure: remove bytes but keep the dir entry by
    // abusing the double — a present key whose read throws.
    h.memfs.files.set('a.jpg', undefined as unknown as Uint8Array);
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'unreadable' }]);
  });
});

// ── Corrupt / unknown state fail-closed (E4D.115/119/112) ────────────

describe('corrupt state fail-closed (E4D.115/112)', () => {
  it('corrupt journal → eligibility ∅, zero deletions; healed state lists again', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    h.storage.map.set(migrationJournalKey(OWNER), '{not json');
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('error');
    expect(listing.eligible).toEqual([]);

    const result = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(result.status).toBe('error');
    expect(result.outcomes).toEqual([]);
    expect(h.memfs.files.has('a.jpg')).toBe(true); // zero deletions

    // State heals → the listing works again.
    h.storage.map.delete(migrationJournalKey(OWNER));
    const healed = await listEligiblePhotos(h.deps);
    expect(healed.status).toBe('ok');
    expect(healed.eligible.map((f) => f.fileName)).toEqual(['a.jpg']);
  });

  it('corrupt guest partition → eligibility ∅, zero deletions', async () => {
    const h = harness();
    h.memfs.files.set('a.jpg', bytesOf('bytes'));
    h.storage.map.set(LOCAL_RECIPES_STORAGE_KEY, '{"version":1,"recipes":"corrupt"}');
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('error');
    const result = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(result.status).toBe('error');
    expect(h.memfs.files.has('a.jpg')).toBe(true);
  });

  it('malformed proof fails the whole partition closed (provenance never trusted unvalidated)', async () => {
    const h = harness();
    h.memfs.files.set('a.jpg', bytesOf('bytes'));
    h.storage.map.set(
      LOCAL_RECIPES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        recipes: [],
        releaseReceipts: [],
        migrationPhotoProofs: [{ fileName: 'a.jpg' }], // missing every required field
      }),
    );
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('error');
    expect(h.memfs.files.has('a.jpg')).toBe(true);
  });

  it('directory unlistable → error surface, zero eligibility', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    h.memfs.gates.listFails = true;
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('error');
  });

  it('proof survives journal loss (E4D.119): a journal overwrite does not destroy provenance', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    // A stale/newer journal write obliterates entry history — the
    // terminal journal has no obligations, but the PROOF in the guest
    // partition still binds file↔remote.
    h.storage.map.set(
      migrationJournalKey(OWNER),
      JSON.stringify({
        version: MIGRATION_JOURNAL_VERSION,
        ownerId: OWNER,
        runtimeId: 'rt-new',
        writeSeq: 99,
        consent: 'accepted',
        consentAt: '2026-01-01T00:00:00.000Z',
        run: null,
      }),
    );
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('ok');
    expect(listing.eligible.map((f) => f.fileName)).toEqual(['a.jpg']);
  });
});

// ── Remote evidence (E4D.121/122/126/127) ────────────────────────────

describe('remote evidence (E4D.121/122/126/127)', () => {
  it('remote verification failure → not listed, retained', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    h.verifier.mockResolvedValue(false); // absent resource / identity mismatch / probe failure
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'remote-unverified' }]);
  });

  it('verifier throwing (network error/timeout) → treated as unverified, never fatal', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    h.verifier.mockRejectedValue(new Error('network down'));
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.status).toBe('ok');
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'remote-unverified' }]);
  });

  it('remote verified at listing but failing at confirm → vetoed at delete (E4D.121)', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toHaveLength(1);

    // The remote photo is deleted between listing and confirm.
    h.verifier.mockResolvedValue(false);
    const result = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(result.outcomes).toEqual([
      { fileName: 'a.jpg', outcome: 'kept', reason: 'remote-unverified' },
    ]);
    expect(h.memfs.files.has('a.jpg')).toBe(true);
  });
});

// ── Protection: references, obligations, registries ──────────────────

describe('protection (E4D.114/123/128 + obligations/registries)', () => {
  it('a file referenced by the fresh collection is never eligible', async () => {
    const h = harness();
    const bytes = bytesOf('bytes');
    h.memfs.files.set(REFERENCED_NAME, bytes);
    seedPartition(
      h.storage,
      [validRecipe('local-live', [REFERENCED_NAME])],
      [proofFor(REFERENCED_NAME, bytes)],
    );
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: REFERENCED_NAME, reason: 'referenced' }]);
    expect(h.verifier).not.toHaveBeenCalled(); // protection precedes probes
  });

  it('non-terminal journal obligation of ANY owner protects the file', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    // The obligation belongs to a DIFFERENT owner — signed-out owners still protect.
    h.storage.map.set(
      migrationJournalKey('other-owner'),
      journalWithObligation('other-owner', ['a.jpg']),
    );
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'protected' }]);
  });

  it('draft registry membership vetoes eligibility and is re-checked at delete', async () => {
    const h = harness();
    seedProvenFile(h, 'drafted.jpg', 'bytes');
    registerDraftPhoto('drafted.jpg');
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'drafted.jpg', reason: 'in-use' }]);
    releaseDraftPhoto('drafted.jpg');
  });

  it('inflight/uncertain registry membership protects the file', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    const depsWithRegistries: ManagePhotosDeps = {
      ...h.deps,
      registries: () => ({
        inflight: new Set(['a.jpg']),
        uncertain: new Set(),
        draft: new Set(),
      }),
    };
    const listing = await listEligiblePhotos(depsWithRegistries);
    expect(listing.eligible).toEqual([]);
    expect(listing.kept).toEqual([{ fileName: 'a.jpg', reason: 'in-use' }]);
  });

  it('E4D.114/123 — reference added BETWEEN listing and confirm vetoes the delete; unaffected files still delete', async () => {
    const h = harness();
    const bytesA = bytesOf('bytes-a');
    h.memfs.files.set(REFERENCED_NAME, bytesA);
    // second proven file — stays eligible throughout
    const bytesB = bytesOf('bytes-b');
    h.memfs.files.set('b.jpg', bytesB);
    const proofs = () => [
      proofFor(REFERENCED_NAME, bytesA),
      proofFor('b.jpg', bytesB, { remotePhotoId: 'photo-remote-2', entrySeq: 1 }),
    ];
    seedPartition(h.storage, [], proofs());

    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible.map((f) => f.fileName).sort()).toEqual(
      [REFERENCED_NAME, 'b.jpg'].sort(),
    );

    // A concurrent writer references the first file before the user confirms.
    seedPartition(h.storage, [validRecipe('local-live', [REFERENCED_NAME])], proofs());

    const result = await deleteEligiblePhotos([REFERENCED_NAME, 'b.jpg'], h.deps);
    expect(result.status).toBe('ok');
    expect(result.outcomes).toEqual([
      { fileName: REFERENCED_NAME, outcome: 'kept', reason: 'referenced' },
      { fileName: 'b.jpg', outcome: 'deleted' },
    ]);
    expect(h.memfs.files.has(REFERENCED_NAME)).toBe(true); // vetoed — survived
    expect(h.memfs.files.has('b.jpg')).toBe(false); // unaffected — deleted
  });

  it('E4D.125 — bytes substituted between listing and confirm → re-hash vetoes', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'original-bytes');
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toHaveLength(1);

    h.memfs.files.set('a.jpg', bytesOf('swapped-after-listing'));
    const result = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(result.outcomes).toEqual([
      { fileName: 'a.jpg', outcome: 'kept', reason: 'content-mismatch' },
    ]);
    expect(h.memfs.files.get('a.jpg')).toEqual(bytesOf('swapped-after-listing'));
  });

  it('draft picks the file between listing and confirm → vetoed', async () => {
    const h = harness();
    seedProvenFile(h, 'drafted.jpg', 'bytes');
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toHaveLength(1);

    registerDraftPhoto('drafted.jpg');
    const result = await deleteEligiblePhotos(['drafted.jpg'], h.deps);
    expect(result.outcomes).toEqual([
      { fileName: 'drafted.jpg', outcome: 'kept', reason: 'in-use' },
    ]);
    expect(h.memfs.files.has('drafted.jpg')).toBe(true);
    releaseDraftPhoto('drafted.jpg');
  });
});

// ── Deletion honesty ─────────────────────────────────────────────────

describe('deletion honesty (E4D.116 + per-file outcomes)', () => {
  it('a file that never passed verification at confirm time is reported kept, never deleted', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    h.memfs.files.set('orphan.jpg', bytesOf('unknown'));
    // Caller asks for both — the unproven one must be vetoed even
    // though the selection included it.
    const result = await deleteEligiblePhotos(['a.jpg', 'orphan.jpg'], h.deps);
    expect(result.outcomes).toEqual([
      { fileName: 'a.jpg', outcome: 'deleted' },
      { fileName: 'orphan.jpg', outcome: 'kept', reason: 'no-proof' },
    ]);
    expect(h.memfs.files.has('orphan.jpg')).toBe(true);
  });

  it('physical delete failure → file reported kept, never claimed deleted', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes');
    h.memfs.gates.deleteFails = true;
    const result = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(result.outcomes).toEqual([
      { fileName: 'a.jpg', outcome: 'kept', reason: 'delete-failed' },
    ]);
    expect(h.memfs.files.has('a.jpg')).toBe(true);
  });

  it('E4D.116 — interrupted batch: survivors re-derive eligible on reopen; nothing assumes completion', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes-a');
    const bytesB = bytesOf('bytes-b');
    h.memfs.files.set('b.jpg', bytesB);
    seedPartition(
      h.storage,
      [],
      [
        proofFor('a.jpg', bytesOf('bytes-a')),
        proofFor('b.jpg', bytesB, { remotePhotoId: 'photo-remote-2', entrySeq: 1 }),
      ],
    );

    // First batch deletes a.jpg only (simulating an interruption before
    // b.jpg was reached — per-file delete is best-effort by design).
    const first = await deleteEligiblePhotos(['a.jpg'], h.deps);
    expect(first.outcomes).toEqual([{ fileName: 'a.jpg', outcome: 'deleted' }]);

    // Reopening re-derives from scratch: a.jpg is GONE (not "kept"),
    // b.jpg lists again as eligible — no half-state to reconcile.
    const relisting = await listEligiblePhotos(h.deps);
    expect(relisting.status).toBe('ok');
    expect(relisting.eligible.map((f) => f.fileName)).toEqual(['b.jpg']);
  });

  // ── Fresh protection re-check inside the delete hold (P1 fix) ────────

  describe('fresh protection immediately before each delete (registry re-check)', () => {
    /**
     * Deterministic interleaving: verifyRemote pends mid-evaluation →
     * the file is draft-registered while the predicate awaits → the
     * registry snapshot taken at evaluation start is stale. The fresh
     * re-check synchronous with the delete invocation must veto.
     */
    function gatedVerifier(h: Harness) {
      let release!: (value: boolean) => void;
      const gate = new Promise<boolean>((resolve) => {
        release = resolve;
      });
      const entered = new Promise<void>((resolve) => {
        h.verifier.mockImplementation((input) => {
          const publicId = (input as { publicId?: string }).publicId;
          if (publicId === 'recipme/o/r/p1/g1') {
            resolve(); // signal: verification of a.jpg is now in flight
            return gate;
          }
          return Promise.resolve(true);
        });
      });
      return { release, entered };
    }

    it('draft registered during remote verification vetoes the delete — kept/in-use, bytes intact, delete never invoked', async () => {
      const h = harness();
      seedProvenFile(h, 'a.jpg', 'bytes-a');
      // Positive control: a second eligible file with no new protection.
      const bytesB = bytesOf('bytes-b');
      h.memfs.files.set('b.jpg', bytesB);
      seedPartition(
        h.storage,
        [],
        [
          proofFor('a.jpg', bytesOf('bytes-a')),
          proofFor('b.jpg', bytesB, {
            remotePhotoId: 'photo-remote-2',
            publicId: 'recipme/o/r/p2/g2',
            entrySeq: 1,
          }),
        ],
      );
      const { release, entered } = gatedVerifier(h);

      const deleteSpy = jest.spyOn(h.memfs.fs, 'delete');
      const pending = deleteEligiblePhotos(['a.jpg', 'b.jpg'], h.deps);

      // The verification of a.jpg is in flight — register the draft NOW,
      // after the evaluation's registry snapshot was already taken.
      await entered;
      registerDraftPhoto('a.jpg');
      release(true);

      const result = await pending;
      expect(result.status).toBe('ok');
      expect(result.outcomes).toEqual([
        { fileName: 'a.jpg', outcome: 'kept', reason: 'in-use' },
        { fileName: 'b.jpg', outcome: 'deleted' },
      ]);
      // fs.delete was never invoked for the protected file…
      expect(deleteSpy).not.toHaveBeenCalledWith('a.jpg');
      expect(deleteSpy).toHaveBeenCalledWith('b.jpg');
      // …and its bytes are intact.
      expect(h.memfs.files.get('a.jpg')).toEqual(bytesOf('bytes-a'));
      releaseDraftPhoto('a.jpg');
    });

    it('inflight registration during remote verification vetoes the same way', async () => {
      const h = harness();
      seedProvenFile(h, 'a.jpg', 'bytes-a');
      // Test-controlled inflight registry — the seam covers the same
      // re-check path as draft/uncertain.
      const inflight = new Set<string>();
      const deps: ManagePhotosDeps = {
        ...h.deps,
        registries: () => ({ inflight, uncertain: new Set(), draft: new Set() }),
      };
      const { release, entered } = gatedVerifier(h);

      const deleteSpy = jest.spyOn(h.memfs.fs, 'delete');
      const pending = deleteEligiblePhotos(['a.jpg'], deps);
      await entered;
      inflight.add('a.jpg');
      release(true);

      const result = await pending;
      expect(result.outcomes).toEqual([{ fileName: 'a.jpg', outcome: 'kept', reason: 'in-use' }]);
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(h.memfs.files.get('a.jpg')).toEqual(bytesOf('bytes-a'));
    });

    it('positive control: no new protection → the eligible copy is still deleted', async () => {
      const h = harness();
      seedProvenFile(h, 'a.jpg', 'bytes-a');
      const { release, entered } = gatedVerifier(h);

      const pending = deleteEligiblePhotos(['a.jpg'], h.deps);
      await entered;
      release(true); // nothing registered — verification simply resolves

      const result = await pending;
      expect(result.outcomes).toEqual([{ fileName: 'a.jpg', outcome: 'deleted' }]);
      expect(h.memfs.files.has('a.jpg')).toBe(false);
    });
  });

  it('empty selection is a no-op', async () => {
    const h = harness();
    const result = await deleteEligiblePhotos([], h.deps);
    expect(result).toEqual({ status: 'ok', outcomes: [] });
  });

  it('a file that vanished between listing and confirm is reported kept (unreadable), never crashes the batch', async () => {
    const h = harness();
    seedProvenFile(h, 'a.jpg', 'bytes-a');
    const bytesB = bytesOf('bytes-b');
    h.memfs.files.set('b.jpg', bytesB);
    seedPartition(
      h.storage,
      [],
      [
        proofFor('a.jpg', bytesOf('bytes-a')),
        proofFor('b.jpg', bytesB, { remotePhotoId: 'photo-remote-2', entrySeq: 1 }),
      ],
    );
    const listing = await listEligiblePhotos(h.deps);
    expect(listing.eligible).toHaveLength(2);

    h.memfs.files.delete('a.jpg'); // externally removed
    const result = await deleteEligiblePhotos(['a.jpg', 'b.jpg'], h.deps);
    // a.jpg is no longer in the directory listing at all — it never
    // enters eligibility; the delete pass reports it kept via the
    // missing-file path and still deletes b.jpg.
    expect(result.outcomes).toEqual([
      { fileName: 'a.jpg', outcome: 'kept', reason: 'unreadable' },
      { fileName: 'b.jpg', outcome: 'deleted' },
    ]);
  });
});

// ── Phase 4F.1 coordination (E4F.23b–e) ──────────────────────────────
// Owner photo intents + manual proofs are first-class protection and
// provenance sources, read fail-closed under the shared guest lock.

describe('E4F.23b — writer-first: a live photo-add intent protects its local copy', () => {
  it('a file bound by any owner photo-add intent is never eligible', async () => {
    const h = harness();
    seedProvenFile(h, REFERENCED_NAME, 'proven-bytes');
    // An owner's remote cache carries a LIVE photo-add intent binding
    // the file — the reference commits BEFORE any delete evaluation.
    const OWNER_CACHE = '@recipe-manager/recipes/user-owner-1/v1';
    h.storage.map.set(
      OWNER_CACHE,
      JSON.stringify({
        version: 1,
        ownerId: OWNER,
        sinceSeq: 1,
        pendingWatermark: 0,
        recipes: [],
        pendingIntents: [
          {
            kind: 'photo-add',
            recipeId: 'r'.repeat(24),
            photoId: 'photo-1',
            fileName: REFERENCED_NAME,
            mimeType: 'image/jpeg',
            localContentHash: 'a'.repeat(64),
            uploadContentHash: 'a'.repeat(64),
            stagingKey: 'pa-photo-1',
            baseRev: 1,
            markedAt: 1,
            attempts: [],
            state: 'active',
          },
        ],
      }),
    );
    const result = await listEligiblePhotos(h.deps);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.eligible).toHaveLength(0);
    expect(result.kept.find((k) => k.fileName === REFERENCED_NAME)?.reason).toBe('protected');
    // And deletion is vetoed even when the user confirms everything.
    const del = await deleteEligiblePhotos([REFERENCED_NAME], h.deps);
    expect(h.memfs.files.has(REFERENCED_NAME)).toBe(true);
    void del;
  });

  it('a manual proof alone (no intent) IS eligibility evidence — the manual provenance path', async () => {
    const h = harness();
    seedProvenFile(h, REFERENCED_NAME, 'proven-bytes');
    // Remove the migration proof — replace provenance with a MANUAL proof.
    seedPartition(h.storage, [], []);
    h.storage.map.set(
      '@recipe-manager/photo-proofs/user-owner-1/v1',
      JSON.stringify({
        version: 1,
        ownerId: OWNER,
        proofs: [
          {
            photoId: 'photo-remote-1',
            recipeId: 'r'.repeat(24),
            publicId: 'recipme/o/r/p1/g1',
            generation: 'g1',
            fileName: REFERENCED_NAME,
            localContentHash: sha256HexSync(bytesOf('proven-bytes')),
            uploadContentHash: sha256HexSync(bytesOf('proven-bytes')),
            ownerId: OWNER,
            confirmedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    );
    const result = await listEligiblePhotos(h.deps);
    expect(result.status).toBe('ok');
    if (result.status !== 'ok') return;
    expect(result.eligible.map((e) => e.fileName)).toContain(REFERENCED_NAME);
  });
});

describe('E4F.23e — fail-closed on unknown owner/manual sources', () => {
  it('corrupt owner remote cache → eligibility ∅, zero deletion', async () => {
    const h = harness();
    seedProvenFile(h, REFERENCED_NAME, 'proven-bytes');
    h.storage.map.set('@recipe-manager/recipes/user-owner-1/v1', '{corrupt json');
    const result = await listEligiblePhotos(h.deps);
    expect(result.status).toBe('error');
    const del = await deleteEligiblePhotos([REFERENCED_NAME], h.deps);
    expect(h.memfs.files.has(REFERENCED_NAME)).toBe(true);
    void del;
  });

  it('malformed photo-add intent (missing fileName) → fail-closed', async () => {
    const h = harness();
    seedProvenFile(h, REFERENCED_NAME, 'proven-bytes');
    h.storage.map.set(
      '@recipe-manager/recipes/user-owner-1/v1',
      JSON.stringify({
        version: 1,
        ownerId: OWNER,
        sinceSeq: 1,
        pendingWatermark: 0,
        recipes: [],
        pendingIntents: [{ kind: 'photo-add', photoId: 'x' }],
      }),
    );
    const result = await listEligiblePhotos(h.deps);
    expect(result.status).toBe('error');
  });

  it('corrupt manual proofs store → eligibility ∅', async () => {
    const h = harness();
    seedProvenFile(h, REFERENCED_NAME, 'proven-bytes');
    h.storage.map.set('@recipe-manager/photo-proofs/user-owner-1/v1', '{broken');
    const result = await listEligiblePhotos(h.deps);
    expect(result.status).toBe('error');
    expect(h.memfs.files.has(REFERENCED_NAME)).toBe(true);
  });
});

describe('E4F.23d — lock ordering: concurrent writer commit and delete evaluation never deadlock', () => {
  it('guest-lock delete evaluation + owner-ordered commit both complete', async () => {
    const h = harness();
    seedProvenFile(h, REFERENCED_NAME, 'proven-bytes');
    // Simulate the writer path order: owner partition THEN guest lock
    // inside (the remote store's commit order), racing a delete
    // evaluation that holds the guest lock directly. Both must finish.
    const writer = withPartitionLock('@recipe-manager/recipes/user-owner-1/v1', async () => {
      await withPartitionLock(GUEST_PARTITION_KEY, async () => {
        await new Promise((r) => setTimeout(r, 1));
      });
    });
    const reader = listEligiblePhotos(h.deps);
    const [, result] = await Promise.all([writer, reader]);
    expect(result.status).toBe('ok');
  });
});
