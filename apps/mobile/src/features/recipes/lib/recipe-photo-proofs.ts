import { withPartitionLock } from '../../sync/storage-partitions';

/**
 * Durable manual-photo proof registry (Phase 4F.1, design 4F §3.8).
 *
 * A proof is the byte-provenance record that lets "Manage local
 * photos" verify a REMOTE landing before any local copy can ever be
 * eligible for user-confirmed deletion. The registry is partitioned
 * per owner — `@recipe-manager/photo-proofs/<userId>/v1` — and the
 * eligibility reader spans EVERY owner partition of the device (a
 * file protected by any owner is never disposable).
 *
 * Doctrines enforced here:
 *  - PROMOTION BEFORE CONSUMPTION: the store persists the proof BEFORE
 *    consuming the confirming photo-add intent, in EVERY confirmation
 *    path (direct echo, probe of an own generation, late-landing
 *    revalidation, 409 reconciled against the attempt history). If
 *    the promotion fails the intent stays alive and protected — there
 *    is never a coverage gap.
 *  - IDEMPOTENT UPSERT keyed by `{recipeId, photoId}`: the content is
 *    derived deterministically from the intent + attempt history, so
 *    a crash/retry rewrite is byte-identical. Exactly ONE proof per
 *    key — never duplicates. A DIFFERENT existing proof for the same
 *    key is an inconsistency and fails closed (never overwritten).
 *  - VALIDATION is total: a malformed registry or entry fails the
 *    read closed — unknown provenance is never disposable.
 */

export const MANUAL_PROOFS_PREFIX = '@recipe-manager/photo-proofs/';
export const MANUAL_PROOFS_VERSION = 1;

export const manualProofsKey = (userId: string) => `${MANUAL_PROOFS_PREFIX}${userId}/v1`;

export interface ManualPhotoProof {
  photoId: string;
  recipeId: string;
  publicId: string;
  generation: string;
  fileName: string;
  /** sha256 of the immutable snapshot of the original local bytes. */
  localContentHash: string;
  /** sha256 of the exact frozen upload payload bytes. */
  uploadContentHash: string;
  ownerId: string;
  /** ISO timestamp of the confirmation that produced the promotion. */
  confirmedAt: string;
}

interface ManualProofsFile {
  version: number;
  ownerId: string;
  proofs: ManualPhotoProof[];
}

interface StorageLike {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function isValidManualPhotoProof(p: unknown): p is ManualPhotoProof {
  if (!isPlainObject(p)) return false;
  return (
    typeof p.photoId === 'string' &&
    p.photoId.length > 0 &&
    typeof p.recipeId === 'string' &&
    p.recipeId.length > 0 &&
    typeof p.publicId === 'string' &&
    p.publicId.length > 0 &&
    typeof p.generation === 'string' &&
    p.generation.length > 0 &&
    typeof p.fileName === 'string' &&
    p.fileName.length > 0 &&
    typeof p.localContentHash === 'string' &&
    SHA256_HEX.test(p.localContentHash) &&
    typeof p.uploadContentHash === 'string' &&
    SHA256_HEX.test(p.uploadContentHash) &&
    typeof p.ownerId === 'string' &&
    p.ownerId.length > 0 &&
    typeof p.confirmedAt === 'string' &&
    p.confirmedAt.length > 0
  );
}

function parseProofsFile(raw: string, userId: string): ManualProofsFile | null {
  try {
    const parsed = JSON.parse(raw) as ManualProofsFile;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      parsed.version !== MANUAL_PROOFS_VERSION ||
      parsed.ownerId !== userId ||
      !Array.isArray(parsed.proofs) ||
      !parsed.proofs.every(isValidManualPhotoProof) ||
      new Set(parsed.proofs.map((p) => `${p.recipeId}/${p.photoId}`)).size !== parsed.proofs.length
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Read one owner's registry. Result vocabulary is explicit — never a
 * silent empty:
 *  - `'empty'` — no file: proven fact of zero proofs.
 *  - `'corrupt'` — file exists but fails validation: UNKNOWN state,
 *    fail-closed consumers must treat it as "cannot prove anything".
 */
export async function readManualPhotoProofs(
  storage: Pick<StorageLike, 'getItem'>,
  userId: string,
): Promise<
  { status: 'ready'; proofs: ManualPhotoProof[] } | { status: 'empty' } | { status: 'corrupt' }
> {
  const raw = await storage.getItem(manualProofsKey(userId));
  if (raw == null) return { status: 'empty' };
  const parsed = parseProofsFile(raw, userId);
  if (!parsed) return { status: 'corrupt' };
  return { status: 'ready', proofs: parsed.proofs };
}

/** Same proof content — the idempotency comparison is by VALUE, never by presence. */
export function sameProofContent(a: ManualPhotoProof, b: ManualPhotoProof): boolean {
  return (
    a.photoId === b.photoId &&
    a.recipeId === b.recipeId &&
    a.publicId === b.publicId &&
    a.generation === b.generation &&
    a.fileName === b.fileName &&
    a.localContentHash === b.localContentHash &&
    a.uploadContentHash === b.uploadContentHash &&
    a.ownerId === b.ownerId
  );
}

export class ManualPhotoProofError extends Error {
  constructor(
    public readonly reason: 'corrupt-registry' | 'conflicting-proof',
    message: string,
  ) {
    super(message);
    this.name = 'ManualPhotoProofError';
  }
}

/**
 * Idempotent upsert — serialized on the proofs key's own partition
 * lock. Lock-order doctrine (design 4F §3.8.2): callers inside the
 * store already hold the owner-partition cache lock; this lock is
 * LEAF — nothing is ever acquired inside it, so it can never invert
 * the global `owner → guest → journal` order.
 *
 *  - Absent key → inserted.
 *  - Identical content → no-op success (crash/retry idempotency).
 *  - DIFFERENT content for the same `{recipeId, photoId}` → throws
 *    `conflicting-proof`: an inconsistency is never overwritten.
 *  - Corrupt registry → throws `corrupt-registry`: unknown provenance
 *    must stay unknown until repaired — never silently wiped.
 */
export async function upsertManualPhotoProof(
  storage: StorageLike,
  userId: string,
  proof: ManualPhotoProof,
): Promise<void> {
  if (!isValidManualPhotoProof(proof) || proof.ownerId !== userId) {
    throw new ManualPhotoProofError('conflicting-proof', 'proof fails validation or owner binding');
  }
  const key = manualProofsKey(userId);
  await withPartitionLock(key, async () => {
    const raw = await storage.getItem(key);
    const file = raw == null ? null : parseProofsFile(raw, userId);
    if (raw != null && !file) {
      throw new ManualPhotoProofError(
        'corrupt-registry',
        'manual proofs registry is corrupt — refusing to write over unknown provenance',
      );
    }
    const proofs = file?.proofs ?? [];
    const idx = proofs.findIndex(
      (p) => p.recipeId === proof.recipeId && p.photoId === proof.photoId,
    );
    if (idx >= 0) {
      if (sameProofContent(proofs[idx]!, proof)) return; // idempotent no-op
      throw new ManualPhotoProofError(
        'conflicting-proof',
        'a different proof already binds this recipe/photo — inconsistency, never overwritten',
      );
    }
    const next: ManualProofsFile = {
      version: MANUAL_PROOFS_VERSION,
      ownerId: userId,
      proofs: [...proofs, proof],
    };
    await storage.setItem(key, JSON.stringify(next));
  });
}

/**
 * Scan EVERY owner partition of the device — the multi-owner reader
 * "Manage local photos" composes. Unparseable keys are skipped (they
 * are not proofs keys); a corrupt OWNER registry is reported, never
 * hidden — the caller fails closed on it.
 */
export async function readAllOwnerManualProofs(storage: {
  getItem(key: string): Promise<string | null>;
  getAllKeys(): Promise<readonly string[]>;
}): Promise<{ status: 'ready'; proofs: ManualPhotoProof[] } | { status: 'corrupt' }> {
  const keys = await storage.getAllKeys();
  const proofsKeys = keys.filter((k) => k.startsWith(MANUAL_PROOFS_PREFIX) && k.endsWith('/v1'));
  const all: ManualPhotoProof[] = [];
  for (const key of proofsKeys) {
    const userId = key.slice(MANUAL_PROOFS_PREFIX.length, -'/v1'.length);
    const raw = await storage.getItem(key);
    if (raw == null) continue;
    const parsed = parseProofsFile(raw, userId);
    if (!parsed) return { status: 'corrupt' };
    all.push(...parsed.proofs);
  }
  return { status: 'ready', proofs: all };
}
