import {
  PHOTO_MAX_EDGE_PX,
  capturePhotoFromCamera,
  cleanupOrphanPhotos,
  deletePhotoFile,
  persistPickedPhoto,
  pickPhotosFromGallery,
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
      return mockFiles.has(this.uri);
    }
    copy(target: MockFile) {
      mockFiles.set(target.uri, mockFiles.get(this.uri) ?? 'copied');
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
  mockUuidCounter = 0;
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
});

describe('deletePhotoFile / cleanupOrphanPhotos', () => {
  it('deletes the named file only', () => {
    mockFiles.set('doc/recipe-photos/a.jpg', 'x');
    mockFiles.set('doc/recipe-photos/b.jpg', 'x');
    deletePhotoFile('a.jpg');
    expect(mockFiles.has('doc/recipe-photos/a.jpg')).toBe(false);
    expect(mockFiles.has('doc/recipe-photos/b.jpg')).toBe(true);
  });

  it('keeps referenced files and removes the rest', () => {
    mockFiles.set('doc/recipe-photos/keep.jpg', 'x');
    mockFiles.set('doc/recipe-photos/orphan.jpg', 'x');
    mockFiles.set('doc/recipe-photos/notes.txt', 'x'); // not a photo — untouched
    cleanupOrphanPhotos(new Set(['keep.jpg']));
    expect(mockFiles.has('doc/recipe-photos/keep.jpg')).toBe(true);
    expect(mockFiles.has('doc/recipe-photos/orphan.jpg')).toBe(false);
    expect(mockFiles.has('doc/recipe-photos/notes.txt')).toBe(true);
  });
});
