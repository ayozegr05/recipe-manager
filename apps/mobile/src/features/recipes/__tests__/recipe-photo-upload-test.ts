import type { Recipe } from '@recipe-manager/shared';
import { ApiConfigError, ApiTimeoutError, type ApiClient } from '@/lib/api-client';
import {
  assertUploadUrl,
  uploadDeadlineMs,
  uploadRecipePhoto,
  type ProviderUploadTransport,
} from '../lib/recipe-photo-upload';

// expo-file-system: controllable payload size for the proportional
// upload deadline; null size reproduces the legacy fixed-deadline path
// every pre-existing test in this file relies on.
let mockFileSize: number | null = null;
jest.mock('expo-file-system', () => ({
  File: class {
    get size() {
      return mockFileSize;
    }
    bytes() {
      return Promise.resolve(new Uint8Array(0));
    }
  },
}));

/**
 * E4B.7 — client upload transport: host validation before dispatch,
 * deadline and cancellation honored, honest error propagation.
 * Fully deterministic: the API client and provider transport are fakes.
 */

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

const signBody = (url: string, publicId = 'recipme/o/r/p1/g1') => ({
  upload: { url, fields: { public_id: publicId, overwrite: 'false', signature: 's' }, publicId },
});

/** ApiClient stub returning per-path canned envelopes. */
const fakeApi = (signUrl: string, registerBody: unknown = { recipe }) => {
  const send = jest.fn(async (req: { path: string }) => {
    if (req.path.endsWith('/photos/sign')) return signBody(signUrl);
    if (req.path.endsWith('/photos')) return registerBody;
    throw new Error(`unexpected path ${req.path}`);
  });
  return { api: { send } as unknown as ApiClient, send };
};

const okTransport = () =>
  jest.fn(
    async (
      _url: string,
      _init: { method: 'POST'; body: FormData; redirect: 'error'; signal: AbortSignal },
    ): Promise<{ status: number }> => ({ status: 200 }),
  );

const file = { uri: 'file:///tmp/photo.jpg', name: 'photo.jpg', mimeType: 'image/jpeg' };
const ALLOWED = ['https://api.cloudinary.com'];

describe('assertUploadUrl (E4B.7)', () => {
  it('https + allowlisted origin → ok', () => {
    expect(
      assertUploadUrl('https://api.cloudinary.com/v1_1/x/upload', ALLOWED, { dev: false }).origin,
    ).toBe('https://api.cloudinary.com');
  });

  it('non-allowlisted https origin → rejected', () => {
    expect(() => assertUploadUrl('https://evil.example.com/up', ALLOWED, { dev: false })).toThrow(
      ApiConfigError,
    );
  });

  it('http public host → rejected even in dev; http private-LAN ok only in dev', () => {
    const lan = ['http://192.168.1.20:3000'];
    expect(() => assertUploadUrl('http://evil.example.com/up', ALLOWED, { dev: true })).toThrow(
      ApiConfigError,
    );
    expect(() =>
      assertUploadUrl('http://192.168.1.20:3000/api/v1/dev-photo-uploads/x', lan, { dev: false }),
    ).toThrow(ApiConfigError);
    expect(
      assertUploadUrl('http://192.168.1.20:3000/api/v1/dev-photo-uploads/x', lan, { dev: true })
        .origin,
    ).toBe('http://192.168.1.20:3000');
  });
});

describe('uploadRecipePhoto (E4B.7)', () => {
  it('tampered upload.url → ApiConfigError BEFORE any provider dispatch', async () => {
    const { api, send } = fakeApi('https://evil.example.com/steal');
    const transport = okTransport();
    await expect(
      uploadRecipePhoto({
        api,
        bearer: 't',
        recipeId: recipe.id,
        photoId: 'p1',
        baseRev: 1,
        file,
        allowedUploadOrigins: ALLOWED,
        transport,
      }),
    ).rejects.toBeInstanceOf(ApiConfigError);
    expect(transport).not.toHaveBeenCalled();
    // Only the sign call happened — register was never dispatched.
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('happy path: sign → provider upload → register returns the recipe', async () => {
    const { api, send } = fakeApi('https://api.cloudinary.com/v1_1/x/image/upload');
    const transport = okTransport();
    const out = await uploadRecipePhoto({
      api,
      bearer: 't',
      recipeId: recipe.id,
      photoId: 'p1',
      baseRev: 1,
      file,
      allowedUploadOrigins: ALLOWED,
      transport,
    });
    expect(transport).toHaveBeenCalledWith(
      'https://api.cloudinary.com/v1_1/x/image/upload',
      expect.objectContaining({ method: 'POST', redirect: 'error' }),
    );
    const body = transport.mock.calls[0]![1].body as FormData;
    expect(body.get('public_id')).toBe('recipme/o/r/p1/g1');
    expect(body.get('overwrite')).toBe('false');
    expect(body.get('file')).toBeTruthy();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]![0]).toMatchObject({
      method: 'POST',
      path: `/recipes/${recipe.id}/photos`,
      body: { photoId: 'p1', publicId: 'recipme/o/r/p1/g1', baseRev: 1 },
    });
    expect(out).toEqual({ recipe, replayed: false });
  });

  it('replayed register → {replayed:true} surfaced honestly', async () => {
    const { api } = fakeApi('https://api.cloudinary.com/u', {
      recipe,
      meta: { replayed: true },
    });
    const out = await uploadRecipePhoto({
      api,
      bearer: 't',
      recipeId: recipe.id,
      photoId: 'p1',
      baseRev: 1,
      file,
      allowedUploadOrigins: ALLOWED,
      transport: okTransport(),
    });
    expect(out.replayed).toBe(true);
  });

  it('provider non-2xx → PHOTO_PROVIDER_REJECTED ApiError', async () => {
    const { api } = fakeApi('https://api.cloudinary.com/u');
    const transport: ProviderUploadTransport = jest.fn(async () => ({ status: 400 }));
    await expect(
      uploadRecipePhoto({
        api,
        bearer: 't',
        recipeId: recipe.id,
        photoId: 'p1',
        baseRev: 1,
        file,
        allowedUploadOrigins: ALLOWED,
        transport,
      }),
    ).rejects.toMatchObject({ status: 400, code: 'PHOTO_PROVIDER_REJECTED' });
  });

  it('deadline fires during a hanging provider upload → ApiTimeoutError', async () => {
    const { api } = fakeApi('https://api.cloudinary.com/u');
    const hanging: ProviderUploadTransport = (_u, init) =>
      new Promise((_res, rej) =>
        init.signal.addEventListener('abort', () => rej(new Error('aborted'))),
      );
    await expect(
      uploadRecipePhoto({
        api,
        bearer: 't',
        recipeId: recipe.id,
        photoId: 'p1',
        baseRev: 1,
        file,
        allowedUploadOrigins: ALLOWED,
        transport: hanging,
        deadlineMs: 40,
      }),
    ).rejects.toBeInstanceOf(ApiTimeoutError);
  });

  it('caller abort during the provider leg → AbortError, register never dispatched', async () => {
    const { api, send } = fakeApi('https://api.cloudinary.com/u');
    const controller = new AbortController();
    const hanging: ProviderUploadTransport = (_u, init) =>
      new Promise((_res, rej) =>
        init.signal.addEventListener('abort', () => rej(new Error('aborted'))),
      );
    const pending = uploadRecipePhoto({
      api,
      bearer: 't',
      recipeId: recipe.id,
      photoId: 'p1',
      baseRev: 1,
      file,
      allowedUploadOrigins: ALLOWED,
      transport: hanging,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('uploadRecipePhoto — size-proportional upload deadline (4E follow-up)', () => {
  beforeEach(() => {
    mockFileSize = null;
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('the upload leg scales with the payload while sign/register keep the shared api-client deadline', async () => {
    mockFileSize = 1430810;
    const deadlines: number[] = [];
    const send = jest.fn(async (req: { path: string; deadlineMs?: number }) => {
      if (typeof req.deadlineMs === 'number') deadlines.push(req.deadlineMs);
      if (req.path.endsWith('/photos/sign'))
        return signBody('https://api.cloudinary.com/v1_1/x/image/upload');
      if (req.path.endsWith('/photos')) return { recipe };
      throw new Error(`unexpected path ${req.path}`);
    });
    const hanging: ProviderUploadTransport = (_u, init) =>
      new Promise((_res, rej) =>
        init.signal.addEventListener('abort', () => rej(new Error('aborted'))),
      );
    const pending = uploadRecipePhoto({
      api: { send } as unknown as ApiClient,
      bearer: 't',
      recipeId: recipe.id,
      photoId: 'p1',
      baseRev: 1,
      file,
      allowedUploadOrigins: ALLOWED,
      transport: hanging,
    });
    const expected = uploadDeadlineMs(1430810);
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'ApiTimeoutError',
      deadlineMs: expected,
    });
    // In flight beyond the legacy fixed deadline…
    await jest.advanceTimersByTimeAsync(15000);
    let settled = false;
    pending.catch(() => {
      settled = true;
    });
    await jest.advanceTimersByTimeAsync(0);
    expect(settled).toBe(false);
    // …and times out exactly at the proportional one.
    await jest.advanceTimersByTimeAsync(expected - 15000);
    await assertion;
    // The sign RPC carried the unchanged shared deadline — never the
    // proportional upload budget.
    expect(deadlines).toEqual([15000]);
  });

  it('a small payload keeps the legacy 15 s floor on the upload leg', async () => {
    mockFileSize = 20 * 1024;
    const { api } = fakeApi('https://api.cloudinary.com/u');
    const hanging: ProviderUploadTransport = (_u, init) =>
      new Promise((_res, rej) =>
        init.signal.addEventListener('abort', () => rej(new Error('aborted'))),
      );
    const pending = uploadRecipePhoto({
      api,
      bearer: 't',
      recipeId: recipe.id,
      photoId: 'p1',
      baseRev: 1,
      file,
      allowedUploadOrigins: ALLOWED,
      transport: hanging,
    });
    const assertion = expect(pending).rejects.toMatchObject({
      name: 'ApiTimeoutError',
      deadlineMs: 15000,
    });
    await jest.advanceTimersByTimeAsync(15000);
    await assertion;
  });
});

describe('uploadRecipePhoto — uncooperative transport (audit P2, PR #48)', () => {
  beforeEach(() => {
    mockFileSize = null;
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const monoInput = (
    transport: ProviderUploadTransport,
    signal?: AbortSignal,
  ): Parameters<typeof uploadRecipePhoto>[0] => ({
    api: fakeApi('https://api.cloudinary.com/v1_1/x/image/upload').api,
    bearer: 't',
    recipeId: recipe.id,
    photoId: 'p1',
    baseRev: 1,
    file,
    allowedUploadOrigins: ALLOWED,
    transport,
    signal,
  });

  const deafHanging = (): ProviderUploadTransport =>
    jest.fn((_url: string, _init: { signal: AbortSignal }) => new Promise(() => {})) as never;

  it('1. transport ignores abort and never answers: cancel at 200 ms rejects immediately — zero extra clock', async () => {
    mockFileSize = 10 * 1024 * 1024;
    const controller = new AbortController();
    const promise = uploadRecipePhoto(monoInput(deafHanging(), controller.signal));
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(200);
    controller.abort();
    // Zero additional time — the rejection cannot be deadline-driven.
    await jest.advanceTimersByTimeAsync(0);
    await assertion;
    await jest.advanceTimersByTimeAsync(120000);
  });

  it('2. transport answers 200 in the same tick the caller cancels: vetoed, never a success', async () => {
    let resolveTransport!: (v: { status: number }) => void;
    const transport = jest.fn(
      (_url: string, _init: { signal: AbortSignal }) =>
        new Promise<{ status: number }>((res) => {
          resolveTransport = res;
        }),
    ) as never;
    const controller = new AbortController();
    const promise = uploadRecipePhoto(monoInput(transport, controller.signal));
    const assertion = expect(promise).rejects.toMatchObject({ name: 'AbortError' });
    await jest.advanceTimersByTimeAsync(200);
    // Exchange settles first, abort lands in the same synchronous batch —
    // the late-result veto must refuse the success.
    resolveTransport({ status: 200 });
    controller.abort();
    await jest.advanceTimersByTimeAsync(0);
    await assertion;
  });

  it('3. already-aborted signal: zero transport dispatch', async () => {
    const controller = new AbortController();
    controller.abort();
    const transport = deafHanging();
    await expect(uploadRecipePhoto(monoInput(transport, controller.signal))).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it('4. a cooperative 200 inside the proportional deadline still completes sign→upload→register', async () => {
    mockFileSize = 1430810;
    const transport = okTransport();
    await expect(uploadRecipePhoto(monoInput(transport))).resolves.toMatchObject({
      replayed: false,
    });
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
