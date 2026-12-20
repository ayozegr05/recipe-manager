import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCloudinaryPhotoProvider } from '../src/modules/photos/cloudinary-provider';
import { createLocalPhotoProvider } from '../src/modules/photos/local-provider';
import { derivePhotoPublicId } from '../src/modules/photos/photo-provider';

/**
 * Provider unit tests (Phase 4B). Cloudinary's signing algorithm is
 * verified against the documented scheme with dummy credentials —
 * NOT a live-provider test (no authorized credentials in this env);
 * HTTP behavior is exercised through a mocked global fetch.
 */

const CFG = { cloudName: 'demo-cloud', apiKey: 'k123', apiSecret: 's3cr3t-test' };

describe('CloudinaryPhotoProvider', () => {
  const provider = createCloudinaryPhotoProvider(CFG);
  afterEach(() => jest.restoreAllMocks());

  it('signs the documented param set: overwrite=false + public_id + timestamp + sha1', async () => {
    const target = await provider.signUpload({ publicId: 'recipme/o/r/p/g' });
    expect(target.url).toBe('https://api.cloudinary.com/v1_1/demo-cloud/image/upload');
    expect(target.fields.overwrite).toBe('false');
    expect(target.fields.public_id).toBe('recipme/o/r/p/g');
    expect(target.fields.api_key).toBe('k123');
    // Independently recompute the documented signature.
    const expected = createHash('sha1')
      .update(
        `overwrite=false&public_id=recipme/o/r/p/g&timestamp=${target.fields.timestamp}` +
          CFG.apiSecret,
      )
      .digest('hex');
    expect(target.fields.signature).toBe(expected);
    // The secret itself is never a signed field.
    expect(Object.values(target.fields)).not.toContain(CFG.apiSecret);
  });

  it('verify: 404 → null; verified asset binds the SAME public_id; mismatch → null', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 404 }));
    await expect(provider.verify({ publicId: 'x' })).resolves.toBeNull();

    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          public_id: 'recipme/o/r/p/g',
          secure_url: 'https://res.cloudinary.com/demo/image/upload/v1/recipme/o/r/p/g.jpg',
          width: 800,
          height: 600,
          bytes: 12345,
        }),
        { status: 200 },
      ),
    );
    await expect(provider.verify({ publicId: 'recipme/o/r/p/g' })).resolves.toMatchObject({
      url: 'https://res.cloudinary.com/demo/image/upload/v1/recipme/o/r/p/g.jpg',
      width: 800,
      height: 600,
      bytes: 12345,
    });

    // Provider answered about a DIFFERENT asset → treated as absent.
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ public_id: 'recipme/other', secure_url: 'https://x' }), {
        status: 200,
      }),
    );
    await expect(provider.verify({ publicId: 'recipme/o/r/p/g' })).resolves.toBeNull();
  });

  it('destroy: result ok / not found both settle idempotently; failure throws for the caller to log', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(new Response(JSON.stringify({ result: 'ok' }), { status: 200 }));
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: 'not found' }), { status: 200 }),
    );
    await provider.destroy({ publicId: 'a' });
    await provider.destroy({ publicId: 'a' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ result: 'error' }), { status: 200 }),
    );
    await expect(provider.destroy({ publicId: 'a' })).rejects.toThrow();
  });
});

describe('LocalPhotoProvider', () => {
  let dir: string;
  let provider: ReturnType<typeof createLocalPhotoProvider>;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'recipme-uploads-'));
    provider = createLocalPhotoProvider({ dir, baseUrl: 'http://localhost:3000' });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sign targets the local receiver bound to the publicId', async () => {
    const pid = derivePhotoPublicId('o'.repeat(24), 'r'.repeat(24), 'p1', 'gen-1');
    const target = await provider.signUpload({ publicId: pid });
    expect(target.url).toBe(
      `http://localhost:3000/api/v1/dev-photo-uploads/${encodeURIComponent(pid)}`,
    );
  });

  it('receiveUpload → verify returns stored bytes; overwrite of an existing asset is refused', async () => {
    const pid = 'recipme/o/r/p/g';
    await provider.receiveUpload(pid, Buffer.from('img-bytes'));
    await expect(provider.verify({ publicId: pid })).resolves.toMatchObject({
      bytes: Buffer.byteLength('img-bytes'),
      url: `http://localhost:3000/api/v1/dev-photo-uploads/${encodeURIComponent(pid)}`,
    });
    await expect(provider.receiveUpload(pid, Buffer.from('x'))).rejects.toMatchObject({
      code: 'EEXIST',
    });
  });

  it('verify of a missing asset → null; destroy is idempotent (ENOENT ok)', async () => {
    await expect(provider.verify({ publicId: 'recipme/o/r/p/none' })).resolves.toBeNull();
    await provider.receiveUpload('recipme/o/r/p/d', Buffer.from('x'));
    await provider.destroy({ publicId: 'recipme/o/r/p/d' });
    await expect(provider.destroy({ publicId: 'recipme/o/r/p/d' })).resolves.toBeUndefined();
    await expect(stat(path.join(dir, 'recipme/o/r/p/d.bin'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('path traversal never escapes UPLOADS_DIR', async () => {
    await expect(provider.verify({ publicId: '../escape' })).rejects.toMatchObject({
      statusCode: 422,
    });
    await expect(
      provider.receiveUpload('recipme/../../escape', Buffer.from('x')),
    ).rejects.toThrow();
    await expect(provider.destroy({ publicId: 'recipme/../x' })).rejects.toMatchObject({
      statusCode: 422,
    });
  });
});
