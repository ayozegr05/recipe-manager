import * as Crypto from 'expo-crypto';
import { Directory, File, Paths } from 'expo-file-system';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { RECIPE_PHOTOS_DIR } from '../recipes/data/local-recipe';

/**
 * Byte provenance staging for the migration photo transfer (Phase
 * 4D.6, design §6 step 1).
 *
 * The original local file is mutable in principle (the user may edit
 * the recipe mid-migration), so the bytes are copied ONCE into a
 * private per-attempt staging blob and every later step — hashing,
 * transform, transport — reads the staged copy exclusively. Staged
 * blobs are immutable BY CONSTRUCTION: each key is written exactly
 * once, owned by a single attempt, never rewritten and never touched
 * by any other writer (they live outside `recipe-photos/`, so the
 * editor pipeline and the 4D.8 cleanup never scan them). That is what
 * makes `hash == bytes handed to the transport` demonstrable after a
 * restart; a post-upload re-hash is only an extra tamper signal,
 * never the proof itself.
 *
 * Blobs are staging, not kept copies: the engine discards them when
 * the attempt resolves. An orphaned blob (crash before resolution) is
 * bounded noise inside the app-private directory — never user data,
 * never referenced by recipes.
 */

export const MIGRATION_STAGING_DIR = 'migration-staging';

/** sha256 over the exact bytes — hex encoded (canonical, binary-true). */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await Crypto.digest(Crypto.CryptoDigestAlgorithm.SHA256, bytes as BufferSource);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function stagingDirectory(): Directory {
  return new Directory(Paths.document, MIGRATION_STAGING_DIR);
}

function ensureStagingDirectory(): Directory {
  const dir = stagingDirectory();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

function stagingFile(blobKey: string): File {
  return new File(stagingDirectory(), blobKey);
}

/** Keys are path-safe single segments — a crafted key must never escape the directory. */
export function isValidBlobKey(blobKey: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(blobKey);
}

export interface MigrationPhotoStaging {
  /** Reads the CURRENT bytes of an original recipe photo — throws when missing/unreadable. */
  readOriginalBytes(fileName: string): Promise<Uint8Array>;
  /**
   * Writes a private per-attempt blob exactly once. Throws when the
   * key already exists — a reused key would violate write-once
   * immutability.
   */
  stage(blobKey: string, bytes: Uint8Array): Promise<void>;
  /** Reads a staged blob — null when absent (evicted/crashed before staging). */
  readStaged(blobKey: string): Promise<Uint8Array | null>;
  /** The file URI the transport multipart handoff reads. */
  stagedUri(blobKey: string): string;
  /**
   * Removal once the attempt resolves — never throws. Resolves `true`
   * only when the key is CONFIRMED absent (deleted or never written);
   * `false` when the outcome is uncertain. The engine's orphan
   * reconciler blocks new attempts while any discard stays
   * unconfirmed, so a false here can never feed unbounded accumulation.
   */
  discard(blobKey: string): Promise<boolean>;
  /**
   * Enumerates every staged blob key — the restart-safe orphan
   * reconciliation input (§6). Throws when the directory cannot be
   * listed: an unknown staging state must never be treated as empty.
   */
  listStaged(): Promise<readonly string[]>;
}

export function createMigrationPhotoStaging(): MigrationPhotoStaging {
  return {
    async readOriginalBytes(fileName) {
      const file = new File(new Directory(Paths.document, RECIPE_PHOTOS_DIR), fileName);
      if (!file.exists) throw new Error(`photo file missing: ${fileName}`);
      return file.bytes();
    },

    async stage(blobKey, bytes) {
      if (!isValidBlobKey(blobKey)) throw new Error('invalid staging blob key');
      ensureStagingDirectory();
      const file = stagingFile(blobKey);
      if (file.exists) throw new Error('staging blob keys are write-once');
      await file.write(bytes);
    },

    async readStaged(blobKey) {
      if (!isValidBlobKey(blobKey)) return null;
      const file = stagingFile(blobKey);
      if (!file.exists) return null;
      try {
        return await file.bytes();
      } catch {
        return null;
      }
    },

    stagedUri(blobKey) {
      return stagingFile(blobKey).uri;
    },

    async discard(blobKey) {
      // An invalid key was never written (stage rejects them) — absent.
      if (!isValidBlobKey(blobKey)) return true;
      try {
        const file = stagingFile(blobKey);
        if (file.exists) file.delete();
        return true;
      } catch {
        // Deletion outcome uncertain — the blob may still exist.
        return false;
      }
    },

    async listStaged() {
      const dir = stagingDirectory();
      if (!dir.exists) return [];
      return dir
        .list()
        .filter((entry) => entry instanceof File && isValidBlobKey(entry.name))
        .map((entry) => entry.name);
    },
  };
}

/**
 * Dev-provider JPEG→PNG transcode (design §6 P2-03): re-encodes the
 * IMMUTABLE staged snapshot — never the mutable original — and returns
 * the converted bytes. The local JPEG file is never modified. A
 * conversion failure throws: the caller retains the photo with
 * `lastError:'unsupported-format'`.
 */
export async function transcodeSnapshotToPng(input: {
  staging: MigrationPhotoStaging;
  snapshotRef: string;
}): Promise<Uint8Array> {
  const rendered = await manipulateAsync(input.staging.stagedUri(input.snapshotRef), [], {
    format: SaveFormat.PNG,
  });
  const renderedFile = new File(rendered.uri);
  try {
    return await renderedFile.bytes();
  } finally {
    try {
      if (renderedFile.exists) renderedFile.delete();
    } catch {
      // Cache artifact — best-effort.
    }
  }
}
