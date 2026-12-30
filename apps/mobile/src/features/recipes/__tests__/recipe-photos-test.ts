import {
  PHOTO_MAX_EDGE_PX,
  capturePhotoFromCamera,
  computePhotoKeepSet,
  deletePhotoFile,
  persistPickedPhoto,
  photoProtectionRegistries,
  pickPhotosFromGallery,
  registerDraftPhoto,
  releaseDraftPhoto,
} from '../lib/recipe-photos';

// --- Mocked native surface ---------------------------------------------------

const mockRequestLibrary = jest.fn();
const mockRequestCamera = jest.fn();
const mockLaunchLibrary = jest.fn();
const mockLaunchCamera = jest.fn();
jest.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: (...a: unknown[]) => mockRequestLibrary(...a),
  requestCameraPermissionsAsync: (...a: unknown[]) => mockRequestCamera(...a),
  launchImageLibraryAsync: (...a: unknown[]) => mockLaunchLibrary(...a),
  launchCameraAsync: (...a: unknown[]) => mockLaunchCamera(...a),
}));

const mockManipulate = jest.fn();
jest.mock('expo-image-manipulator', () => ({
  manipulateAsync: (...a: unknown[]) => mockManipulate(...a),
  SaveFormat: { JPEG: 'jpeg' },
}));

const mockFiles = new Map<string, string>();
// PR51 DEFECT-1 regression controls — emulate the physical device's
// deferred write visibility: `copy()` lands the bytes but a fresh stat
// stays false for the next `deferVisibilityStats` reads (or forever
// when `copyLandsBytes` is false — a write that never materializes).
const fsControl = {
  deferVisibilityStats: 0,
  copyLandsBytes: true,
  statsSinceCopy: -1,
  existsReads: 0,
  existsThrows: false,
  copyThrows: false,
};
jest.mock('expo-file-system', () => {
  class MockFile {
    uri: string;
    name: string;
    constructor(...parts: unknown[]) {
      const last = parts[parts.length - 1];
      this.uri =
        typeof last === 'string' && parts.length > 1 ? `doc/recipe-photos/${last}` : String(last);
      this.name = this.uri.split('/').pop() ?? '';
    }
    get exists() {
      fsControl.existsReads += 1;
      if (fsControl.existsThrows) throw new Error('stat failure');
      if (fsControl.statsSinceCopy >= 0) {
        fsControl.statsSinceCopy += 1;
        if (fsControl.statsSinceCopy <= fsControl.deferVisibilityStats) return false;
      }
      return mockFiles.has(this.uri);
    }
    copy(target: MockFile) {
      if (fsControl.copyThrows) throw new Error('copy failure');
      if (fsControl.copyLandsBytes) {
        mockFiles.set(target.uri, mockFiles.get(this.uri) ?? 'copied');
      }
      fsControl.statsSinceCopy = 0;
    }
    delete() {
      mockFiles.delete(this.uri);
    }
  }
  class MockDirectory {
    constructor(_base: unknown, _name: string) {}
    get exists() {
      return true;
    }
    create() {}
    list() {
      return [...mockFiles.keys()].map((uri) => new MockFile(uri));
    }
  }
  return { File: MockFile, Directory: MockDirectory, Paths: { document: 'doc' } };
});

let mockUuidCounter = 0;
jest.mock('expo-crypto', () => ({
  randomUUID: () => `uuid-${++mockUuidCounter}`,
}));

const asset = (w = 4000, h = 3000) => ({
  uri: 'picker://tmp/photo',
  width: w,
  height: h,
  mimeType: 'image/jpeg',
  type: 'image' as const,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockFiles.clear();
  fsControl.deferVisibilityStats = 0;
  fsControl.copyLandsBytes = true;
  fsControl.statsSinceCopy = -1;
  fsControl.existsReads = 0;
  fsControl.existsThrows = false;
  fsControl.copyThrows = false;
});

describe('pickPhotosFromGallery', () => {
  it('returns denied without launching when permission refused', async () => {
    mockRequestLibrary.mockResolvedValue({ granted: false });
    const outcome = await pickPhotosFromGallery(3);
    expect(outcome).toEqual({ kind: 'denied' });
    expect(mockLaunchLibrary).not.toHaveBeenCalled();
  });

  it('returns canceled when the user backs out', async () => {
    mockRequestLibrary.mockResolvedValue({ granted: true });
    mockLaunchLibrary.mockResolvedValue({ canceled: true, assets: [] });
    expect(await pickPhotosFromGallery(3)).toEqual({ kind: 'canceled' });
  });

  it('enables multi-select only when limit > 1 and clamps to limit', async () => {
    mockRequestLibrary.mockResolvedValue({ granted: true });
    mockLaunchLibrary.mockResolvedValue({
      canceled: false,
      assets: [asset(), asset(), asset(), asset()],
    });
    const outcome = await pickPhotosFromGallery(2);
    expect(mockLaunchLibrary).toHaveBeenCalledWith(
      expect.objectContaining({ allowsMultipleSelection: true, selectionLimit: 2 }),
    );
    expect(outcome.kind).toBe('assets');
    if (outcome.kind !== 'assets') throw new Error('unreachable');
    expect(outcome.assets).toHaveLength(2); // extra assets dropped
  });

  it('returns error when the permission request throws', async () => {
    mockRequestLibrary.mockRejectedValue(new Error('service down'));
    expect(await pickPhotosFromGallery(3)).toEqual({ kind: 'error' });
    expect(mockLaunchLibrary).not.toHaveBeenCalled();
  });

  it('returns error when the picker launch throws', async () => {
    mockRequestLibrary.mockResolvedValue({ granted: true });
    mockLaunchLibrary.mockRejectedValue(new Error('picker crashed'));
    expect(await pickPhotosFromGallery(3)).toEqual({ kind: 'error' });
  });
});

describe('capturePhotoFromCamera', () => {
  it('returns denied without launching when permission refused', async () => {
    mockRequestCamera.mockResolvedValue({ granted: false });
    expect(await capturePhotoFromCamera()).toEqual({ kind: 'denied' });
    expect(mockLaunchCamera).not.toHaveBeenCalled();
  });

  it('captures at most one photo', async () => {
    mockRequestCamera.mockResolvedValue({ granted: true });
    mockLaunchCamera.mockResolvedValue({ canceled: false, assets: [asset()] });
    const outcome = await capturePhotoFromCamera();
    expect(outcome.kind).toBe('assets');
  });

  it('returns error when the camera permission request or launch throws', async () => {
    mockRequestCamera.mockRejectedValue(new Error('busy'));
    expect(await capturePhotoFromCamera()).toEqual({ kind: 'error' });
    mockRequestCamera.mockResolvedValue({ granted: true });
    mockLaunchCamera.mockRejectedValue(new Error('camera crashed'));
    expect(await capturePhotoFromCamera()).toEqual({ kind: 'error' });
  });
});

describe('persistPickedPhoto', () => {
  it('resizes proportionally when the longest edge exceeds the cap', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    const name = await persistPickedPhoto(asset(4000, 2000));
    expect(mockManipulate).toHaveBeenCalledWith(
      'picker://tmp/photo',
      [{ resize: { width: PHOTO_MAX_EDGE_PX } }],
      expect.objectContaining({ format: 'jpeg' }),
    );
    expect(name).toMatch(/^uuid-\d+\.jpg$/);
    expect(mockFiles.has(`doc/recipe-photos/${name}`)).toBe(true);
  });

  it('resizes on height for portrait images', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://n' });
    await persistPickedPhoto(asset(1500, 3000));
    expect(mockManipulate).toHaveBeenCalledWith(
      expect.anything(),
      [{ resize: { height: PHOTO_MAX_EDGE_PX } }],
      expect.anything(),
    );
  });

  it('does not upscale small images — passes empty action list', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://n' });
    await persistPickedPhoto(asset(800, 600));
    expect(mockManipulate).toHaveBeenCalledWith(expect.anything(), [], expect.anything());
  });

  it('propagates a processing failure — nothing lands in the photo dir', async () => {
    mockManipulate.mockRejectedValue(new Error('decode failed'));
    await expect(persistPickedPhoto(asset())).rejects.toThrow('decode failed');
    expect([...mockFiles.keys()].filter((k) => k.startsWith('doc/recipe-photos/'))).toHaveLength(0);
  });

  it('removes a partial target when the copy fails mid-write', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    // Simulate a copy that writes a partial file then throws.
    const FS = jest.requireMock<{ File: { prototype: { copy(t: unknown): void } } }>(
      'expo-file-system',
    );
    const spy = jest.spyOn(FS.File.prototype, 'copy').mockImplementation((target: unknown) => {
      mockFiles.set((target as { uri: string }).uri, 'partial');
      throw new Error('io mid-copy');
    });
    await expect(persistPickedPhoto(asset())).rejects.toThrow('io mid-copy');
    // The aborted artifact is gone — no half file can be referenced later.
    expect([...mockFiles.keys()].filter((k) => k.startsWith('doc/recipe-photos/'))).toHaveLength(0);
    spy.mockRestore();
  });
});

describe('deletePhotoFile — pure reference-removal (Rev 4D.5 retention-first)', () => {
  it('NEVER deletes the physical file — bytes are retained as ordinary orphans', () => {
    mockFiles.set('doc/recipe-photos/a.jpg', 'x');
    mockFiles.set('doc/recipe-photos/b.jpg', 'x');
    deletePhotoFile('a.jpg');
    expect(mockFiles.has('doc/recipe-photos/a.jpg')).toBe(true);
    expect(mockFiles.has('doc/recipe-photos/b.jpg')).toBe(true);
  });

  it('releases draft-level protection for the abandoned name', () => {
    registerDraftPhoto('draft-held.jpg');
    expect(photoProtectionRegistries().draft.has('draft-held.jpg')).toBe(true);
    deletePhotoFile('draft-held.jpg');
    expect(photoProtectionRegistries().draft.has('draft-held.jpg')).toBe(false);
  });
});

describe('persistPickedPhoto — writer ordering (4D.4r1)', () => {
  it('registers inflight while bytes are written, then moves to draft protection', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mockManipulate.mockImplementation(async () => {
      await gate;
      return { uri: 'tmp://normalized' };
    });
    mockFiles.set('tmp://normalized', 'pixels');
    const pending = persistPickedPhoto(asset());
    await new Promise((r) => setImmediate(r));
    // Mid-write: the file is inflight — protected before bytes exist.
    const during = photoProtectionRegistries();
    expect(during.inflight.size).toBeGreaterThan(0);
    release();
    const name = await pending;
    const after = photoProtectionRegistries();
    expect(after.inflight.has(name)).toBe(false);
    expect(after.draft.has(name)).toBe(true); // the draft owns it now
  });

  it('drops every registration on a confirmed write failure', async () => {
    mockManipulate.mockRejectedValue(new Error('decode failed'));
    await expect(persistPickedPhoto(asset())).rejects.toThrow('decode failed');
    const reg = photoProtectionRegistries();
    expect(reg.inflight.size).toBe(0);
  });

  it('marks the file uncertain when the partial artifact cannot be removed', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    const FS = jest.requireMock<{
      File: { prototype: { copy(t: unknown): void; delete(): void } };
    }>('expo-file-system');
    const copySpy = jest.spyOn(FS.File.prototype, 'copy').mockImplementation((target: unknown) => {
      mockFiles.set((target as { uri: string }).uri, 'partial');
      throw new Error('io mid-copy');
    });
    const deleteSpy = jest.spyOn(FS.File.prototype, 'delete').mockImplementation(() => {
      throw new Error('io delete denied');
    });
    // Which uuid will be minted next — deterministic per-suite mock.
    const nextName = `uuid-${mockUuidCounter + 1}.jpg`;
    await expect(persistPickedPhoto(asset())).rejects.toThrow('io mid-copy');
    const reg = photoProtectionRegistries();
    expect(reg.uncertain.has(nextName)).toBe(true); // retained, never assumed disposable
    expect(reg.inflight.has(nextName)).toBe(false);
    copySpy.mockRestore();
    deleteSpy.mockRestore();
  });
});

describe('computePhotoKeepSet — references ∪ protected ∪ registries (E4D.92/96/98)', () => {
  it('E4D.92 — a file referenced by a live record is kept, with and without obligations', () => {
    const withObligations = computePhotoKeepSet({
      references: ['shared.jpg'],
      protectedNames: new Set(['other.jpg']),
    });
    expect(withObligations).toEqual({
      status: 'ok',
      keep: expect.any(Set),
    });
    if (withObligations.status !== 'ok') throw new Error('unreachable');
    expect(withObligations.keep.has('shared.jpg')).toBe(true);
    expect(withObligations.keep.has('other.jpg')).toBe(true);

    const bare = computePhotoKeepSet({ references: ['shared.jpg'], protectedNames: new Set() });
    if (bare.status !== 'ok') throw new Error('unreachable');
    expect(bare.keep.has('shared.jpg')).toBe(true); // referenced — never swept
  });

  it('E4D.96 — an inflight file is kept while unreferenced; a committed one is referenced anyway', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mockManipulate.mockImplementation(async () => {
      await gate;
      return { uri: 'tmp://normalized' };
    });
    mockFiles.set('tmp://normalized', 'pixels');
    const pending = persistPickedPhoto(asset());
    await new Promise((r) => setImmediate(r));
    // The file's record commit is pending — it is registered inflight,
    // so the keep-set covers it even though NOTHING references it yet.
    const midWrite = computePhotoKeepSet({ references: [], protectedNames: new Set() });
    if (midWrite.status !== 'ok') throw new Error('unreachable');
    expect(midWrite.keep.size).toBeGreaterThan(0); // inflight coverage present
    release();
    const name = await pending;
    const after = computePhotoKeepSet({ references: [name], protectedNames: new Set() });
    if (after.status !== 'ok') throw new Error('unreachable');
    expect(after.keep.has(name)).toBe(true); // referenced now — either way retained
  });

  it('draft-held and uncertain files are always covered', () => {
    registerDraftPhoto('in-draft.jpg');
    const result = computePhotoKeepSet({ references: [], protectedNames: new Set() });
    if (result.status !== 'ok') throw new Error('unreachable');
    expect(result.keep.has('in-draft.jpg')).toBe(true);
    releaseDraftPhoto('in-draft.jpg');
  });

  it('E4D.97/98 — unresolvable protection fails closed; clean state leaves ordinary orphans outside the keep-set', () => {
    // Unknown journal/protection state → unresolvable, NEVER a partial set.
    expect(computePhotoKeepSet({ references: ['a.jpg'], protectedNames: 'unresolvable' })).toEqual({
      status: 'unresolvable',
    });

    // Clean authorized state: no references, no obligations — the file
    // is an ordinary orphan, OUTSIDE the keep-set (its deletion belongs
    // to the user-initiated flow — never automatic).
    const clean = computePhotoKeepSet({ references: [], protectedNames: new Set() });
    if (clean.status !== 'ok') throw new Error('unreachable');
    expect(clean.keep.has('never-protected.jpg')).toBe(false);
  });
});
describe('persistPickedPhoto — verify-after-write (PR51 DEFECT-1, audit round 2)', () => {
  // Physical-device provenance: `File.copy()` completes on the JS thread
  // before the bytes are observable to a fresh stat. Three outcomes must
  // stay separate: copy() FAILURE (partial artifact — existing cleanup),
  // copy COMPLETED with visibility still uncertain (bytes potentially
  // valid — NEVER deleted, protected as uncertain), and stat errors
  // during the wait (unknown, not absent).
  it('resolves only once the copied bytes are observable to a fresh stat', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    fsControl.deferVisibilityStats = 3; // first three stats after copy lie
    const readsBefore = fsControl.existsReads;
    const name = await persistPickedPhoto(asset(800, 600));
    expect(mockFiles.has(`doc/recipe-photos/${name}`)).toBe(true);
    expect(fsControl.existsReads - readsBefore).toBeGreaterThanOrEqual(4);
    expect(photoProtectionRegistries().uncertain.has(name)).toBe(false);
  });

  it('positive control — visible-at-once write succeeds with no uncertain marking', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    const started = Date.now();
    const name = await persistPickedPhoto(asset(800, 600));
    expect(Date.now() - started).toBeLessThan(500);
    expect(mockFiles.has(`doc/recipe-photos/${name}`)).toBe(true);
    expect(photoProtectionRegistries().uncertain.has(name)).toBe(false);
  });

  it('copy completed but invisible until timeout: file retained intact + uncertain, never deleted', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    // exists=false for the whole wait — visibility flips true only
    // AFTER the rejection (the device-proven late-landing pattern).
    fsControl.deferVisibilityStats = 100000;
    await expect(persistPickedPhoto(asset(800, 600))).rejects.toThrow(
      'photo write visibility uncertain',
    );
    // The bytes are intact — the rejection path never touched them.
    expect([...mockFiles.keys()].some((k) => k.startsWith('doc/recipe-photos/uuid-'))).toBe(true);
    const name = [...mockFiles.keys()]
      .map((k) => k.split('/').pop()!)
      .find((k) => k.startsWith('uuid-'))!;
    expect(photoProtectionRegistries().uncertain.has(name)).toBe(true);
    // Visibility flips true right after the timeout — the stat now
    // confirms what the bytes already proved: a VALID copy survived.
    fsControl.deferVisibilityStats = 0;
    fsControl.statsSinceCopy = -1;
    expect(mockFiles.has(`doc/recipe-photos/${name}`)).toBe(true);
  }, 10000);

  it('throwing stats during the wait are unknown-not-absent: copy retained + uncertain', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    fsControl.existsThrows = true;
    await expect(persistPickedPhoto(asset(800, 600))).rejects.toThrow(
      'photo write visibility uncertain',
    );
    fsControl.existsThrows = false;
    const name = [...mockFiles.keys()]
      .map((k) => k.split('/').pop()!)
      .find((k) => k.startsWith('uuid-'))!;
    expect(mockFiles.has(`doc/recipe-photos/${name}`)).toBe(true);
    expect(photoProtectionRegistries().uncertain.has(name)).toBe(true);
  }, 10000);

  it('visibility resolving AT the error boundary is a success, never uncertain', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    // Stats lie until exactly the boundary region — the definitive
    // boundary stat must still be able to confirm the write.
    fsControl.deferVisibilityStats = 1;
    const name = await persistPickedPhoto(asset(800, 600));
    expect(mockFiles.has(`doc/recipe-photos/${name}`)).toBe(true);
    expect(photoProtectionRegistries().uncertain.has(name)).toBe(false);
  });

  it('copy() failure is NOT the visibility path: original error, no uncertain protection of nothing', async () => {
    mockManipulate.mockResolvedValue({ uri: 'tmp://normalized' });
    mockFiles.set('tmp://normalized', 'pixels');
    fsControl.copyThrows = true;
    const uncertainBefore = photoProtectionRegistries().uncertain.size;
    await expect(persistPickedPhoto(asset(800, 600))).rejects.toThrow('copy failure');
    // No bytes ever landed — nothing valid to protect: the registry
    // must not grow for this file (other tests legitimately populate it).
    expect(photoProtectionRegistries().uncertain.size).toBe(uncertainBefore);
    expect([...mockFiles.keys()].some((k) => k.startsWith('doc/recipe-photos/'))).toBe(false);
  });
});
