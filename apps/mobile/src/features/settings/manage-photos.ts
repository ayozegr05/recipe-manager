import { Directory, File, Paths } from 'expo-file-system';
import { RECIPE_PHOTOS_DIR, localPhotoFileNames } from '../recipes/data/local-recipe';
import {
  readGuestPartitionFile,
  GUEST_PARTITION_KEY,
  type MigrationPhotoProof,
} from '../recipes/lib/local-recipe-store';
import { photoProtectionRegistries } from '../recipes/lib/recipe-photos';
import { readAllOwnerManualProofs } from '../recipes/lib/recipe-photo-proofs';
import { REMOTE_CACHE_PREFIX } from '../recipes/lib/remote-recipe-store';
import { readProtectedPhotoNames } from '../sync/migration-journal';
import { sha256Hex } from '../sync/migration-photo-staging';
import { withPartitionLock } from '../sync/storage-partitions';

/**
 * User-controlled photo cleanup — "Manage local photos" (Phase 4D.8,
 * design §7.2, acceptance E4D.113–134).
 *
 * The ONLY physical deleter of recipe photo bytes anywhere in the app.
 * Retention-first: a file leaves the device only when the FULL
 * predicate passes with fresh state inside the guest partition lock —
 * the same serialization point every writer commits under:
 *
 *   eligible = file inside the app-managed `recipe-photos/` dir
 *     ∧ stat-ok (bytes readable — size is the exact hashed length)
 *     ∧ exactly ONE durable `migrationPhotoProofs[]` record binds the
 *       fileName (ambiguous provenance is never disposable)
 *     ∧ sha(current file bytes) === proof.localContentHash — the
 *       ORIGINAL local bytes, never the transformed upload hash
 *     ∧ the remote recipe freshly carries {remotePhotoId, publicId}
 *       AND a bounded probe of the concrete asset succeeds
 *     ∧ ∉ fresh references of the persisted collection
 *     ∧ ∉ non-terminal journal obligations of EVERY owner
 *     ∧ ∉ inflight/uncertain/draft registries
 *
 * ANY state read failing (partition unreadable, journals
 * unresolvable, directory unlistable) → eligibility ∅ and the delete
 * action disabled — unknown state is never proof a file is
 * disposable. The user's confirmation authorizes the ATTEMPT; the
 * predicate decides each file, re-run completely inside the delete
 * hold.
 *
 * Ownership bound: the flow enumerates ONLY the app-managed photos
 * directory — it never requests MediaLibrary permission and can never
 * enumerate or touch a gallery original.
 */

// ── Seams ────────────────────────────────────────────────────────────

/** Filesystem seam over the app-managed photos directory (injectable). */
export interface ManagedPhotosFs {
  /**
   * File names inside `recipe-photos/` restricted to image extensions
   * — never anything outside the managed directory. Throws when the
   * directory cannot be listed: unknown state must propagate.
   */
  list(): Promise<readonly string[]>;
  /** Reads the CURRENT bytes — throws when missing/unreadable. */
  readBytes(fileName: string): Promise<Uint8Array>;
  /**
   * Physically removes the file — the ONLY physical delete in the
   * app. Throws when the outcome is uncertain; the caller reports the
   * file kept.
   */
  delete(fileName: string): Promise<void>;
}

/**
 * Remote verification seam: the concrete remote photo MUST exist.
 * True ONLY when (a) the freshly fetched recipe metadata carries a
 * photo whose id AND publicId match the proof exactly, and (b) a
 * bounded availability probe of that concrete asset succeeds. Error,
 * timeout, absent resource, identity mismatch — anything but a
 * positive verification — is false.
 */
export type RemotePhotoVerifier = (input: {
  ownerId: string;
  recipeId: string;
  remotePhotoId: string;
  publicId: string;
}) => Promise<boolean>;

export interface ManagePhotosDeps {
  /** Enumerable storage — the journal scan + the guest partition read. */
  storage: {
    getItem(key: string): Promise<string | null>;
    getAllKeys(): Promise<readonly string[]>;
  };
  fs: ManagedPhotosFs;
  verifyRemote: RemotePhotoVerifier;
  sha256?: (bytes: Uint8Array) => Promise<string>;
  /** Test seam — registry snapshot; defaults to the live registries. */
  registries?: () => {
    inflight: ReadonlySet<string>;
    uncertain: ReadonlySet<string>;
    draft: ReadonlySet<string>;
  };
}

/** Production filesystem seam — the app-managed directory exclusively. */
export function createManagedPhotosFs(): ManagedPhotosFs {
  const photoDir = () => new Directory(Paths.document, RECIPE_PHOTOS_DIR);
  const fileOf = (fileName: string) => new File(photoDir(), fileName);
  return {
    async list() {
      const dir = photoDir();
      if (!dir.exists) return [];
      return dir
        .list()
        .filter((entry) => entry instanceof File && /\.(jpe?g|png)$/i.test(entry.name))
        .map((entry) => entry.name);
    },
    async readBytes(fileName) {
      const file = fileOf(fileName);
      if (!file.exists) throw new Error(`photo file missing: ${fileName}`);
      return file.bytes();
    },
    async delete(fileName) {
      const file = fileOf(fileName);
      if (!file.exists) return; // already absent — the desired end state
      file.delete();
      if (file.exists) throw new Error(`photo file deletion uncertain: ${fileName}`);
    },
  };
}

// ── Outcome vocabulary ───────────────────────────────────────────────

export interface EligiblePhoto {
  fileName: string;
  /** Exact byte length of the hashed content — the real size. */
  size: number;
  proof: MigrationPhotoProof;
}

export type KeptReason =
  /** No durable proof binds this file — provenance unknown. */
  | 'no-proof'
  /** Several proofs bind the same fileName — ambiguous provenance. */
  | 'ambiguous-proof'
  /** Bytes differ from the proof's localContentHash. */
  | 'content-mismatch'
  /** Referenced by the fresh persisted collection. */
  | 'referenced'
  /** Non-terminal journal obligation (any owner). */
  | 'protected'
  /** inflight/uncertain/draft registry membership. */
  | 'in-use'
  /** Bytes unreadable — stat/hash impossible. */
  | 'unreadable'
  /** Remote metadata or asset probe failed/absent/mismatched. */
  | 'remote-unverified';

export interface PhotoListing {
  status: 'ok' | 'error';
  eligible: readonly EligiblePhoto[];
  /** Files present in the directory but NOT eligible, with why. */
  kept: readonly { fileName: string; reason: KeptReason }[];
  /** Sum of eligible sizes — the reclaimable bytes. */
  reclaimableBytes: number;
}

export type DeleteOutcome =
  | { fileName: string; outcome: 'deleted' }
  | { fileName: string; outcome: 'kept'; reason: KeptReason | 'delete-failed' };

export interface DeleteResult {
  /** 'error' — state unresolvable inside the hold: ZERO deletions ran. */
  status: 'ok' | 'error';
  outcomes: readonly DeleteOutcome[];
}

// ── The predicate ────────────────────────────────────────────────────

const IMAGE_FILE = /\.(jpe?g|png)$/i;

/**
 * Full eligibility evaluation over FRESH state. Caller MUST hold the
 * guest partition lock — both public entry points do. Fail-closed:
 * any unresolvable state read yields `{status:'error'}` and zero
 * eligibility. When `onlyFiles` is given, the per-file work is
 * restricted to that subset (the delete revalidation path); the
 * protection reads are always complete.
 */
/**
 * Photo references held by EVERY owner partition (Phase 4F.1 §3.8.2):
 * live photo-add intents in the owners' remote caches bind their
 * local copies — a file referenced by ANY owner's intent is never
 * disposable. Fail-closed by doctrine: an unreadable or malformed
 * owner file means references cannot be proven absent — the caller
 * treats the state as unknown and disables deletion entirely.
 */
async function readOwnerPhotoIntentFileNames(storage: {
  getItem(key: string): Promise<string | null>;
  getAllKeys(): Promise<readonly string[]>;
}): Promise<{ status: 'ready'; fileNames: Set<string> } | { status: 'unresolvable' }> {
  let keys: readonly string[];
  try {
    keys = await storage.getAllKeys();
  } catch {
    return { status: 'unresolvable' };
  }
  const fileNames = new Set<string>();
  for (const key of keys.filter((k) => k.startsWith(REMOTE_CACHE_PREFIX) && k.endsWith('/v1'))) {
    let raw: string | null;
    try {
      raw = await storage.getItem(key);
    } catch {
      return { status: 'unresolvable' };
    }
    if (raw == null) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { status: 'unresolvable' };
    }
    const intents = (parsed as { pendingIntents?: unknown }).pendingIntents;
    if (intents == null) continue;
    if (!Array.isArray(intents)) return { status: 'unresolvable' };
    for (const intent of intents) {
      if (typeof intent !== 'object' || intent === null) return { status: 'unresolvable' };
      const rec = intent as Record<string, unknown>;
      if (rec.kind === 'photo-add') {
        if (typeof rec.fileName !== 'string' || rec.fileName.length === 0) {
          return { status: 'unresolvable' };
        }
        // A consumed-or-cancelled op still protects while it is
        // persisted — only terminal removal from the file releases.
        fileNames.add(rec.fileName);
      }
      if (rec.kind === 'create') {
        // 4F.3 (E4F.50): frozen photo references of a live create intent
        // bind their local files exactly like a photo-add does — reaper
        // and deletion stay vetoed while the create survives, and the
        // release happens only when the intent leaves the file (consumed
        // by the transaction — which re-binds the same files under the
        // minted photo-adds — or discarded explicitly).
        if (rec.photoRefs != null) {
          if (!Array.isArray(rec.photoRefs)) return { status: 'unresolvable' };
          for (const ref of rec.photoRefs) {
            if (typeof ref !== 'object' || ref === null) return { status: 'unresolvable' };
            const fileName = (ref as Record<string, unknown>).fileName;
            if (typeof fileName !== 'string' || fileName.length === 0) {
              return { status: 'unresolvable' };
            }
            fileNames.add(fileName);
          }
        }
      }
    }
  }
  return { status: 'ready', fileNames };
}

async function evaluateEligibility(
  deps: ManagePhotosDeps,
  onlyFiles?: ReadonlySet<string>,
): Promise<
  | { status: 'error' }
  | {
      status: 'ok';
      eligible: EligiblePhoto[];
      kept: { fileName: string; reason: KeptReason }[];
    }
> {
  const sha256 = deps.sha256 ?? sha256Hex;
  const registries = (deps.registries ?? photoProtectionRegistries)();

  // Fresh protection state — every read fail-closed.
  const partition = await readGuestPartitionFile(deps.storage);
  if (partition.status === 'unreadable') return { status: 'error' };
  const protectedNames = await readProtectedPhotoNames(deps.storage);
  if (protectedNames.status === 'unresolvable') return { status: 'error' };
  // 4F.1 coordination — owner photo intents (protection) + manual
  // proofs (eligibility evidence) across EVERY owner partition.
  const ownerPhotoRefs = await readOwnerPhotoIntentFileNames(deps.storage);
  if (ownerPhotoRefs.status === 'unresolvable') return { status: 'error' };
  const manualProofs = await readAllOwnerManualProofs(deps.storage);
  if (manualProofs.status === 'corrupt') return { status: 'error' };

  let files: readonly string[];
  try {
    files = (await deps.fs.list()).filter((name) => IMAGE_FILE.test(name));
  } catch {
    return { status: 'error' };
  }

  const references = new Set<string>();
  if (partition.status === 'ready') {
    for (const recipe of partition.recipes) {
      for (const name of localPhotoFileNames(recipe)) references.add(name);
    }
  }
  const proofs = [
    ...(partition.status === 'ready' ? partition.migrationPhotoProofs : []),
    // Manual proofs share the exact verification contract — mapped
    // into the migration-proof shape so exactly-one-binding and the
    // remote identity probe apply unchanged.
    ...manualProofs.proofs.map((p) => ({
      fileName: p.fileName,
      localContentHash: p.localContentHash,
      uploadContentHash: p.uploadContentHash,
      ownerId: p.ownerId,
      localId: '',
      recipeId: p.recipeId,
      remotePhotoId: p.photoId,
      publicId: p.publicId,
      generation: p.generation,
      runId: '',
      entrySeq: 0,
      at: p.confirmedAt,
    })),
  ];

  const eligible: EligiblePhoto[] = [];
  const kept: { fileName: string; reason: KeptReason }[] = [];

  for (const fileName of files) {
    if (onlyFiles != null && !onlyFiles.has(fileName)) continue;

    // Protection precedes everything — a held file is never probed.
    if (references.has(fileName)) {
      kept.push({ fileName, reason: 'referenced' });
      continue;
    }
    if (protectedNames.names.has(fileName)) {
      kept.push({ fileName, reason: 'protected' });
      continue;
    }
    if (ownerPhotoRefs.fileNames.has(fileName)) {
      kept.push({ fileName, reason: 'protected' });
      continue;
    }
    if (
      registries.inflight.has(fileName) ||
      registries.uncertain.has(fileName) ||
      registries.draft.has(fileName)
    ) {
      kept.push({ fileName, reason: 'in-use' });
      continue;
    }

    // Durable provenance — exactly one proof may bind the file.
    const bound = proofs.filter((p) => p.fileName === fileName);
    if (bound.length === 0) {
      kept.push({ fileName, reason: 'no-proof' });
      continue;
    }
    if (bound.length > 1) {
      kept.push({ fileName, reason: 'ambiguous-proof' });
      continue;
    }
    const proof = bound[0]!;

    // Content identity — the CURRENT bytes must be the proven original.
    let bytes: Uint8Array;
    try {
      bytes = await deps.fs.readBytes(fileName);
    } catch {
      kept.push({ fileName, reason: 'unreadable' });
      continue;
    }
    const hash = await sha256(bytes);
    if (hash !== proof.localContentHash) {
      kept.push({ fileName, reason: 'content-mismatch' });
      continue;
    }

    // Remote verification — metadata identity AND concrete asset probe.
    let remoteOk: boolean;
    try {
      remoteOk = await deps.verifyRemote({
        ownerId: proof.ownerId,
        recipeId: proof.recipeId,
        remotePhotoId: proof.remotePhotoId,
        publicId: proof.publicId,
      });
    } catch {
      remoteOk = false;
    }
    if (!remoteOk) {
      kept.push({ fileName, reason: 'remote-unverified' });
      continue;
    }

    eligible.push({ fileName, size: bytes.length, proof });
  }

  return { status: 'ok', eligible, kept };
}

// ── Public API ───────────────────────────────────────────────────────

/**
 * Read-only listing under ONE guest-partition-lock hold (design §7.2):
 * exclusively migrated copies passing the full predicate, with real
 * sizes and the total reclaimable. Files that cannot be verified are
 * never listed — they surface in `kept` so the user knows retention
 * happened. `status:'error'` = state unresolvable → the UI disables
 * the delete action entirely.
 */
export async function listEligiblePhotos(deps: ManagePhotosDeps): Promise<PhotoListing> {
  return withPartitionLock(GUEST_PARTITION_KEY, async () => {
    const evaluated = await evaluateEligibility(deps);
    if (evaluated.status === 'error') {
      return { status: 'error', eligible: [], kept: [], reclaimableBytes: 0 };
    }
    return {
      status: 'ok',
      eligible: evaluated.eligible,
      kept: evaluated.kept,
      reclaimableBytes: evaluated.eligible.reduce((sum, f) => sum + f.size, 0),
    };
  });
}

/**
 * User-confirmed deletion — per file, inside ONE lock hold shared with
 * every writer (design §7.2): the FULL predicate re-runs on fresh
 * state for the selected files — fresh references, registries, proofs,
 * re-hashed bytes and a fresh remote probe. A file that became
 * referenced/protected/in-flight, whose bytes no longer match, or
 * whose remote photo no longer verifies is VETOED — never deleted.
 * Per-file outcomes are reported honestly; a file whose deletion
 * itself fails is reported kept.
 *
 * Interrupted deletion is honest by construction: nothing durable
 * records a deletion plan, so process death mid-batch leaves each
 * file either deleted or present — re-opening the flow re-derives
 * eligibility from scratch.
 */
export async function deleteEligiblePhotos(
  fileNames: readonly string[],
  deps: ManagePhotosDeps,
): Promise<DeleteResult> {
  if (fileNames.length === 0) return { status: 'ok', outcomes: [] };
  return withPartitionLock(GUEST_PARTITION_KEY, async () => {
    const evaluated = await evaluateEligibility(deps, new Set(fileNames));
    if (evaluated.status === 'error') return { status: 'error', outcomes: [] };

    const stillEligible = new Map(evaluated.eligible.map((f) => [f.fileName, f]));
    const keptReasons = new Map(evaluated.kept.map((k) => [k.fileName, k.reason]));
    const outcomes: DeleteOutcome[] = [];

    for (const fileName of fileNames) {
      if (!stillEligible.has(fileName)) {
        outcomes.push({
          fileName,
          outcome: 'kept',
          // Absent from the fresh listing entirely (vanished between
          // list and confirm) → its bytes are unreadable by definition;
          // never claim a deletion we did not perform.
          reason: keptReasons.get(fileName) ?? 'unreadable',
        });
        continue;
      }
      // Final protection re-check — the CURRENT registries, read
      // synchronously IMMEDIATELY before the delete invocation with no
      // await in between. The evaluation above snapshots them once and
      // then awaits (remote probes included): a file registered as
      // inflight/uncertain/draft during those awaits would otherwise be
      // deleted on stale protection state. Both the registration and
      // this check are synchronous, so within the JS runtime no
      // interleaving can open between the check and the invocation.
      const protection = (deps.registries ?? photoProtectionRegistries)();
      if (
        protection.inflight.has(fileName) ||
        protection.uncertain.has(fileName) ||
        protection.draft.has(fileName)
      ) {
        outcomes.push({ fileName, outcome: 'kept', reason: 'in-use' });
        continue;
      }
      try {
        await deps.fs.delete(fileName);
        outcomes.push({ fileName, outcome: 'deleted' });
      } catch {
        outcomes.push({ fileName, outcome: 'kept', reason: 'delete-failed' });
      }
    }
    return { status: 'ok', outcomes };
  });
}
