/**
 * 4D.7 physical-acceptance fix 3-A — automated coverage for the
 * multipart payload contract that mocks never exercised.
 *
 * Why this file exists: expo/fetch converts FormData through its own
 * `convertFormDataAsync`, which accepts strings, Blobs and objects
 * exposing a `bytes()` method. The React Native `{ uri, name, type }`
 * convention is REJECTED before any network access
 * (`Unsupported FormDataPart implementation`, expo/expo#33134) — on
 * the physical device the upload POST never left the phone while every
 * jest test passed, because jest's FormData (undici) silently
 * stringifies non-Blob parts and the transport seam was always mocked.
 *
 * These tests therefore:
 *  1. install a verbatim-storing FormData double mirroring the expo
 *     winter patch semantics (what runs on device — RN's FormData
 *     stores `[name, value]` verbatim and the winter `entries()` patch
 *     yields them unmodified);
 *  2. run the REAL `convertFormDataAsync` shipped in the installed
 *     expo package over the payload built by the production helper —
 *     the exact converter that rejected the old shape;
 *  3. prove the regression discriminator: the OLD `{uri}` shape still
 *     throws in that converter — this test would have caught 3-A;
 *  4. verify the bytes are read lazily from the real file through
 *     expo-file-system at dispatch time, preserving provenance.
 */
import type { Recipe } from '@recipe-manager/shared';
import type { ApiClient } from '@/lib/api-client';
import {
  buildPhotoUploadFormData,
  uploadRecipePhoto,
  type ProviderUploadTransport,
} from '../lib/recipe-photo-upload';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { convertFormDataAsync } = require('expo/build/winter/fetch/convertFormData') as {
  convertFormDataAsync: (
    formData: { entries: () => Iterable<[string, unknown]> },
    boundary?: string,
  ) => Promise<{ body: Uint8Array; boundary: string }>;
};

// ── expo-file-system mock — records constructions, serves canned bytes ──
const mockFileBytesByUri = new Map<string, Uint8Array>();
const mockConstructedUris: string[] = [];
jest.mock('expo-file-system', () => ({
  File: class MockFile {
    uri: string;
    constructor(...parts: unknown[]) {
      this.uri = String(parts[parts.length - 1]);
      mockConstructedUris.push(this.uri);
    }
    async bytes(): Promise<Uint8Array> {
      const bytes = mockFileBytesByUri.get(this.uri);
      if (bytes == null) throw new Error(`missing file ${this.uri}`);
      return bytes;
    }
  },
  Directory: class {},
  Paths: { cache: 'cache', document: 'doc' },
}));

// ── Verbatim FormData mirroring the device winter semantics ──────────
class VerbatimFormData {
  parts: [string, unknown][] = [];
  append(name: string, value: unknown) {
    this.parts.push([String(name), value]);
  }
  *entries(): Generator<[string, unknown]> {
    for (const [name, value] of this.parts) yield [name, value];
  }
}

const realFormData = global.FormData;

beforeAll(() => {
  // The production helper resolves the global at call time — exactly
  // like on device, where the winter patch makes it verbatim.
  (global as { FormData: unknown }).FormData = VerbatimFormData;
});

afterAll(() => {
  (global as { FormData: unknown }).FormData = realFormData;
});

beforeEach(() => {
  mockFileBytesByUri.clear();
  mockConstructedUris.length = 0;
});

const fileBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const file = { uri: 'file:///staging/attempt-1.jpg', name: 'photo.jpg', mimeType: 'image/jpeg' };
const fields = { public_id: 'recipme/o/r/p1/g1', signature: 'sig', overwrite: 'false' };

const bodyText = (body: Uint8Array): string => Buffer.from(body).toString('latin1');

describe('buildPhotoUploadFormData — payload construction', () => {
  it('appends every signed field verbatim plus a bytes-capable file part', () => {
    mockFileBytesByUri.set(file.uri, fileBytes);
    const form = buildPhotoUploadFormData(fields, file) as unknown as VerbatimFormData;
    const entries = [...form.entries()];
    for (const [key, value] of Object.entries(fields)) {
      expect(entries).toContainEqual([key, value]);
    }
    const filePart = entries.find(([name]) => name === 'file')?.[1] as {
      bytes: () => Promise<Uint8Array>;
      name: string;
      type: string;
    };
    expect(typeof filePart.bytes).toBe('function');
    expect(filePart.name).toBe('photo.jpg');
    expect(filePart.type).toBe('image/jpeg');
  });

  it('reads bytes lazily through expo-file-system at dispatch time — never eagerly', async () => {
    mockFileBytesByUri.set(file.uri, fileBytes);
    const form = buildPhotoUploadFormData(fields, file) as unknown as VerbatimFormData;
    // Construction alone must not touch the filesystem.
    expect(mockConstructedUris).toEqual([]);
    const filePart = [...form.entries()].find(([name]) => name === 'file')?.[1] as {
      bytes: () => Promise<Uint8Array>;
    };
    const bytes = await filePart.bytes();
    expect(mockConstructedUris).toEqual([file.uri]);
    expect([...bytes]).toEqual([...fileBytes]);
  });

  it('a missing file rejects at read time — never downgraded to success', async () => {
    const form = buildPhotoUploadFormData(fields, file) as unknown as VerbatimFormData;
    const filePart = [...form.entries()].find(([name]) => name === 'file')?.[1] as {
      bytes: () => Promise<Uint8Array>;
    };
    await expect(filePart.bytes()).rejects.toThrow('missing file');
  });
});

describe('REAL expo converter contract (3-A regression)', () => {
  it('the production payload converts — exact bytes, framing and fields', async () => {
    mockFileBytesByUri.set(file.uri, fileBytes);
    const form = buildPhotoUploadFormData(fields, file) as unknown as VerbatimFormData;
    const { body, boundary } = await convertFormDataAsync(form, 'testboundary');
    expect(boundary).toBe('testboundary');
    const text = bodyText(body);
    // Every signed field present as its own part.
    expect(text).toContain('content-disposition: form-data; name="public_id"');
    expect(text).toContain('recipme/o/r/p1/g1');
    expect(text).toContain('content-disposition: form-data; name="signature"');
    // The file part carries filename + content-type framing…
    expect(text).toContain('content-disposition: form-data; name="file"; filename="photo.jpg"');
    expect(text).toContain('content-type: image/jpeg');
    // …and the EXACT file bytes arrive in the body.
    const idx = text.indexOf('content-type: image/jpeg');
    const afterHeaders = body.slice(idx);
    const bytesAt = afterHeaders.findIndex((v, i) =>
      fileBytes.every((b, j) => afterHeaders[i + j] === b),
    );
    expect(bytesAt).toBeGreaterThanOrEqual(0);
  });

  it('DISCRIMINATOR: the old RN {uri} shape is rejected by the same converter', async () => {
    const form = new VerbatimFormData();
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    form.append('file', {
      uri: file.uri,
      name: file.name,
      type: file.mimeType,
    });
    await expect(convertFormDataAsync(form, 'testboundary')).rejects.toThrow(
      'Unsupported FormDataPart implementation',
    );
  });
});

describe('uploadRecipePhoto — transport conversion end-to-end', () => {
  const recipe: Recipe = {
    id: 'r'.repeat(24),
    clientId: 'mr-x',
    title: 'T',
    categoryId: 'mains',
    prepMinutes: 10,
    minutes: 10,
    difficulty: 'easy',
    servings: 2,
    ingredients: [{ id: 'i1', customName: 'sal' }],
    steps: [{ id: 's1', text: 'x' }],
    photos: [],
    favorite: false,
    tags: [],
    source: { type: 'manual' },
    rev: 2,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };

  it('the dispatched body converts through the real converter inside the transport', async () => {
    mockFileBytesByUri.set(file.uri, fileBytes);
    const api = {
      send: jest.fn(async (req: { path: string }) => {
        if (req.path.endsWith('/photos/sign')) {
          return {
            upload: {
              url: 'https://api.cloudinary.com/v1_1/x/image/upload',
              fields,
              publicId: 'recipme/o/r/p1/g1',
            },
          };
        }
        return { recipe };
      }),
    } as unknown as ApiClient;

    // A transport that does what expo/fetch does — convert the payload
    // through the real converter before dispatching. If the shape is
    // wrong this throws exactly like the device did.
    let converted = false;
    const transport: ProviderUploadTransport = async (_url, init) => {
      await convertFormDataAsync(init.body as unknown as VerbatimFormData, 'testboundary');
      converted = true;
      return { status: 200 };
    };

    const out = await uploadRecipePhoto({
      api,
      bearer: 't',
      recipeId: recipe.id,
      photoId: 'p1',
      baseRev: 1,
      file,
      allowedUploadOrigins: ['https://api.cloudinary.com'],
      transport,
    });
    expect(converted).toBe(true);
    expect(out.recipe.id).toBe(recipe.id);
  });
});
