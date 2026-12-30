import * as ImagePicker from 'expo-image-picker';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { Directory, File, Paths } from 'expo-file-system';
import * as Crypto from 'expo-crypto';
import { RECIPE_PHOTOS_DIR } from '../data/local-recipe';

/**
 * Photo pipeline for the recipe editor — pick/capture → normalize →
 * persist inside the app-owned `recipe-photos/` document directory.
 *
 * Guarantees:
 *  - Longest side is capped at ~1600 px (proportional, never upscaled).
 *    `manipulateAsync` also bakes EXIF orientation into the pixels.
 *  - Stored records keep only the FILE NAME (relative reference) — the
 *    absolute document path is resolved at render time.
 *  - **Retention-first (Phase 4D.4, Rev 4D.5 product decision):** no
 *    automatic physical deletion exists anywhere — the hydrate-time
 *    orphan sweep is retired and `deletePhotoFile` is pure
 *    reference-removal. The only physical deleter is the
 *    user-initiated "Manage local photos" flow (4D.8); unknown or
 *    unverifiable provenance is NEVER disposable.
 */

export const PHOTO_MAX_EDGE_PX = 1600;
export const PHOTO_JPEG_QUALITY = 0.8;

export type PhotoPickOutcome =
  | { kind: 'assets'; assets: ImagePicker.ImagePickerAsset[] }
  | { kind: 'canceled' }
  | { kind: 'denied' }
  /** Permission request or picker launch itself threw. */
  | { kind: 'error' };

export function createId(): string {
  return Crypto.randomUUID();
}

function photoDirectory(): Directory {
  return new Directory(Paths.document, RECIPE_PHOTOS_DIR);
}

function ensurePhotoDirectory(): Directory {
  const dir = photoDirectory();
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

/** Gallery pick — up to `limit` images. Requests permission lazily. */
export async function pickPhotosFromGallery(limit: number): Promise<PhotoPickOutcome> {
  try {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) return { kind: 'denied' };
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsMultipleSelection: limit > 1,
      selectionLimit: limit,
      quality: 1,
    });
    if (result.canceled) return { kind: 'canceled' };
    return { kind: 'assets', assets: result.assets.slice(0, limit) };
  } catch {
    // A rejected permission request or picker launch is an error, not a
    // cancel — the caller surfaces it so the user can retry.
    return { kind: 'error' };
  }
}

/** Camera capture — single shot. Requests permission lazily. */
export async function capturePhotoFromCamera(): Promise<PhotoPickOutcome> {
  try {
    const permission = await ImagePicker.requestCameraPermissionsAsync();
    if (!permission.granted) return { kind: 'denied' };
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ['images'],
      quality: 1,
    });
    if (result.canceled) return { kind: 'canceled' };
    return { kind: 'assets', assets: result.assets.slice(0, 1) };
  } catch {
    return { kind: 'error' };
  }
}

// ── Protection registries (Phase 4D.4, §7.2 + Rev 4D.4r1) ────────────
//
// In-memory BY DESIGN: a crash empties them, and a committed reference
// is rediscovered from persisted state — the registries only ever ADD
// protection for files whose reference is not (yet) durable. Writer
// ordering: register inflight → write bytes → draft-lifetime
// protection → reference persisted in-lock → unregister only on a
// confirmed outcome; an ambiguous outcome lands in `uncertainFiles`.
const inflightFiles = new Set<string>();
const uncertainFiles = new Set<string>();
const draftPhotoNames = new Set<string>();

/** Copies — callers never mutate the registries. */
export function photoProtectionRegistries(): {
  inflight: ReadonlySet<string>;
  uncertain: ReadonlySet<string>;
  draft: ReadonlySet<string>;
} {
  return {
    inflight: new Set(inflightFiles),
    uncertain: new Set(uncertainFiles),
    draft: new Set(draftPhotoNames),
  };
}

/** A file an open draft holds is never eligible for deletion (§7.2). */
export function registerDraftPhoto(fileName: string): void {
  draftPhotoNames.add(fileName);
}

/** Draft lifetime ended for this file — committed or abandoned. */
export function releaseDraftPhoto(fileName: string): void {
  draftPhotoNames.delete(fileName);
}

/**
 * Normalize + persist one picked asset. Returns the stored file name
 * (relative reference inside `recipe-photos/`).
 *
 * Writer ordering (4D.4r1): the file is registered `inflight` BEFORE
 * its bytes are written; on success the registration moves to
 * `draftPhotoNames` — the only caller is the draft editor, and the
 * draft protects the file for its whole lifetime (released on
 * save-commit or discard-resolve via `deletePhotoFile`/`releaseDraftPhoto`).
 * On failure the registration drops; if the partial artifact could not
 * be removed the file is `uncertain` — retained until a fresh read
 * resolves it, never assumed disposable.
 */
/**
 * Bounded verify-after-write (PR51 DEFECT-1): `File.copy()` completes
 * on the JS thread before the bytes are observable to a fresh stat —
 * on physical devices the copied file can stay invisible for tens of
 * milliseconds (proven: staging stat false at +ms, true moments later,
 * bytes always present afterwards). Resolving the persistence promise
 * inside that window is a lie the synced-op freeze cannot survive, so
 * the write is re-stated until observable. A write that NEVER becomes
 * visible is a failed write: the artifact is removed best-effort and
 * the error propagates — callers get an honest rejection either way.
 */
const VISIBILITY_TIMEOUT_MS = 2000;
const VISIBILITY_POLL_MS = 25;

/** Distinct rejection for the uncertain-visibility path — callers and
 *  tests must never confuse it with a copy() failure. */
export const PHOTO_VISIBILITY_UNCERTAIN = 'photo write visibility uncertain — copy retained';

async function awaitVisibility(target: File): Promise<void> {
  const deadline = Date.now() + VISIBILITY_TIMEOUT_MS;
  for (;;) {
    try {
      if (target.exists) return;
    } catch {
      // A throwing stat is unknown, not absent — keep polling.
    }
    if (Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, VISIBILITY_POLL_MS));
  }
  // One definitive stat AT the error boundary: visibility resolving
  // just as the wait expires is a success, never an uncertain outcome.
  try {
    if (target.exists) return;
  } catch {
    // Still unknown — fall through to the uncertain rejection.
  }
  throw new Error(PHOTO_VISIBILITY_UNCERTAIN);
}

export async function persistPickedPhoto(asset: ImagePicker.ImagePickerAsset): Promise<string> {
  const dir = ensurePhotoDirectory();
  const fileName = `${Crypto.randomUUID()}.jpg`;
  inflightFiles.add(fileName);
  try {
    const longest = Math.max(asset.width, asset.height);
    const actions =
      longest > PHOTO_MAX_EDGE_PX
        ? [
            {
              resize:
                asset.width >= asset.height
                  ? { width: PHOTO_MAX_EDGE_PX }
                  : { height: PHOTO_MAX_EDGE_PX },
            },
          ]
        : [];
    const rendered = await manipulateAsync(asset.uri, actions, {
      compress: PHOTO_JPEG_QUALITY,
      format: SaveFormat.JPEG,
    });
    const target = new File(dir, fileName);
    // Phase 1 — the copy operation itself. A copy() throw means the
    // write FAILED: the artifact is partial by definition and the
    // best-effort removal keeps it from masquerading as a photo.
    try {
      new File(rendered.uri).copy(target);
    } catch (error) {
      try {
        if (target.exists) target.delete();
      } catch {
        // Unremovable artifact in unknown state — uncertain, retained.
        uncertainFiles.add(fileName);
      }
      throw error;
    }
    // Phase 2 — the copy COMPLETED. From here the bytes are potentially
    // valid no matter what any stat says: a visibility timeout or a
    // throwing stat NEVER deletes them. The file is retained and
    // protected as uncertain (4D.4r1) — the user-initiated cleanup flow
    // owns its fate — and the pick rejects honestly so the user can
    // retry. A copy landing late is harmless: it becomes an ordinary
    // retained orphan, never a dangling reference.
    try {
      await awaitVisibility(target);
    } catch (error) {
      uncertainFiles.add(fileName);
      throw error;
    }
    // Confirmed write — the draft pipeline owns the file now.
    draftPhotoNames.add(fileName);
    return fileName;
  } finally {
    inflightFiles.delete(fileName);
  }
}

/**
 * Pure REFERENCE-removal (Rev 4D.4/4D.5): NEVER deletes the physical
 * file — migration and ordinary paths perform zero file deletion. The
 * writer-level draft protection is released: the caller declares this
 * reference abandoned, so the file becomes an ordinary orphan —
 * RETAINED on disk until the user-initiated cleanup flow (4D.8);
 * files without a durable proof are never disposable.
 */
export function deletePhotoFile(fileName: string): void {
  draftPhotoNames.delete(fileName);
}

/**
 * The keep-set computation (§7.2 predicate — the part 4D.4 owns):
 * `referenced ∪ protected ∪ inflight ∪ draft ∪ uncertain`. This is a
 * COMPUTATION seam only — nothing in 4D.4 deletes; the user-initiated
 * flow (4D.8) additionally requires durable `photoProofs[]` and remote
 * verification before any file may leave.
 *
 * Fail-closed: unresolvable protection state (missing/corrupt journal,
 * unreadable storage) propagates as `'unresolvable'` — a partial
 * keep-set is NEVER presented as complete, so downstream deletion
 * stays disabled (zero deletions on unknown state).
 */
export type PhotoKeepSet = { status: 'ok'; keep: ReadonlySet<string> } | { status: 'unresolvable' };

export function computePhotoKeepSet(input: {
  /** File names referenced by the FRESH persisted collection. */
  references: Iterable<string>;
  /** Non-terminal journal obligations — or `'unresolvable'`. */
  protectedNames: ReadonlySet<string> | 'unresolvable';
}): PhotoKeepSet {
  if (input.protectedNames === 'unresolvable') return { status: 'unresolvable' };
  const keep = new Set<string>(input.references);
  for (const name of input.protectedNames) keep.add(name);
  for (const name of inflightFiles) keep.add(name);
  for (const name of uncertainFiles) keep.add(name);
  for (const name of draftPhotoNames) keep.add(name);
  return { status: 'ok', keep };
}
