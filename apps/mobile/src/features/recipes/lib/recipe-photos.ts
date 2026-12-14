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
 *  - Cleanup is best-effort and never throws into the save flow; an
 *    orphaned file is harmless, a lost referenced file is not.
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

/**
 * Normalize + persist one picked asset. Returns the stored file name
 * (relative reference inside `recipe-photos/`).
 */
export async function persistPickedPhoto(asset: ImagePicker.ImagePickerAsset): Promise<string> {
  const dir = ensurePhotoDirectory();
  const fileName = `${Crypto.randomUUID()}.jpg`;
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
  try {
    new File(rendered.uri).copy(target);
  } catch (error) {
    // A failed copy may leave a partial file behind — remove it so the
    // aborted write can never be mistaken for a complete photo.
    try {
      if (target.exists) target.delete();
    } catch {
      // Unremovable artifact — cleanupOrphanPhotos reaps it later.
    }
    throw error;
  }
  return fileName;
}

/** Best-effort delete — a cleanup failure must not break the flow. */
export function deletePhotoFile(fileName: string): void {
  try {
    const file = new File(photoDirectory(), fileName);
    if (file.exists) file.delete();
  } catch {
    // Orphaned file — acceptable; never compromise recipe data.
  }
}

/**
 * Remove every file under `recipe-photos/` not in `keep`. Only files
 * matching the stored naming scheme are touched. Best-effort.
 */
export function cleanupOrphanPhotos(keep: ReadonlySet<string>): void {
  try {
    const dir = photoDirectory();
    if (!dir.exists) return;
    for (const entry of dir.list()) {
      if (
        entry instanceof File &&
        /^[\w.-]+\.jpe?g$/i.test(entry.name ?? '') &&
        !keep.has(entry.name)
      ) {
        try {
          entry.delete();
        } catch {
          // Skip this orphan; continue with the rest.
        }
      }
    }
  } catch {
    // Directory unreadable — leave everything in place.
  }
}
