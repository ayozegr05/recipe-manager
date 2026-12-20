import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { createCloudinaryPhotoProvider } from '../src/modules/photos/cloudinary-provider';
import { createLocalPhotoProvider } from '../src/modules/photos/local-provider';
import { derivePhotoPublicId } from '../src/modules/photos/photo-provider';

/** Real decodable 1×1 PNG — required by the decode-validating local provider. */
const realPng = (): Buffer => {
  const p = new PNG({ width: 1, height: 1 });
  p.data = Buffer.from([255, 0, 0, 255]);
  return PNG.sync.write(p);
};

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
    provider = createLocalPhotoProvider({
      dir,
      baseUrl: 'http://localhost:3000',
      secret: 'local-test-secret',
    });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('sign targets the local receiver bound to the publicId with an upload capability', async () => {
    const pid = derivePhotoPublicId('o'.repeat(24), 'r'.repeat(24), 'p1', 'gen-1');
    const target = await provider.signUpload({ publicId: pid });
    expect(target.url).toMatch(
      new RegExp(
        `^http://localhost:3000/api/v1/dev-photo-uploads/${encodeURIComponent(pid)}\\?cap=upload\\.`,
      ),
    );
    // Capability is unforgeable and generation-bound.
    const cap = new URL(target.url).searchParams.get('cap')!;
    expect(provider.checkCap('upload', pid, cap)).toBe(true);
    expect(provider.checkCap('read', pid, cap)).toBe(false);
    expect(provider.checkCap('upload', 'recipme/o/r/p/other', cap)).toBe(false);
    expect(provider.checkCap('upload', pid, 'upload.forged')).toBe(false);
  });

  it('verify returns a read capability; receiveUpload is create-only idempotent', async () => {
    const pid = 'recipme/o/r/p/g';
    const png = realPng();
    await provider.receiveUpload(pid, png);
    const meta = await provider.verify({ publicId: pid });
    expect(meta).toMatchObject({ bytes: png.length });
    const readCap = new URL(meta!.url).searchParams.get('cap')!;
    expect(provider.checkCap('read', pid, readCap)).toBe(true);
    expect(provider.checkCap('upload', pid, readCap)).toBe(false);
    // Undecodable bytes on disk can never verify → never register.
    const bad = 'recipme/o/r/p/bad';
    await provider.receiveUpload(bad, Buffer.from('img-bytes'));
    await expect(provider.verify({ publicId: bad })).resolves.toBeNull();
    // Re-upload of the same generation keeps the original bytes (no overwrite).
    await provider.receiveUpload(pid, Buffer.from('x'));
    await expect(provider.readAsset(pid)).resolves.toEqual(png);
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
