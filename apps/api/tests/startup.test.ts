import type { Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import { bootstrap } from '../src/core/bootstrap';
import { config } from '../src/core/config';
import { StartupConfigError, decodeJwtSecret } from '../src/core/secrets';
import { redactCredentials, sanitizeMongoError } from '../src/core/db';

const validSecret = () => randomBytes(48).toString('base64url');
const fakeServer = {} as Server;

/** Deps that record call order and never touch the network or a DB. */
function makeDeps(overrides: Partial<Parameters<typeof bootstrap>[0]> = {}) {
  const calls: string[] = [];
  const deps: Parameters<typeof bootstrap>[0] = {
    jwtSecret: validSecret(),
    mongodbUri: 'mongodb://localhost:27017/recipme-test',
    connect: async () => {
      calls.push('connect');
    },
    createIndexes: async () => {
      calls.push('indexes');
    },
    seedCategories: async () => {
      calls.push('seed');
    },
    listen: () => {
      calls.push('listen');
      return fakeServer;
    },
    installShutdown: () => {
      calls.push('shutdown');
    },
    ...overrides,
  };
  return { deps, calls };
}

describe('bootstrap ordering', () => {
  it('listens only after successful connect + index creation', async () => {
    const { deps, calls } = makeDeps();
    const server = await bootstrap(deps);
    expect(calls).toEqual(['connect', 'indexes', 'seed', 'listen', 'shutdown']);
    expect(server).toBe(fakeServer);
  });

  it.each([
    ['connect', async () => Promise.reject(new Error('ECONNREFUSED'))],
    ['createIndexes', async () => Promise.reject(new Error('index build failed'))],
    ['seedCategories', async () => Promise.reject(new Error('seed upsert failed'))],
  ] as const)('never listens when %s fails', async (stage, fail) => {
    const { deps, calls } = makeDeps({ [stage]: fail });
    await expect(bootstrap(deps)).rejects.toThrow();
    expect(calls).not.toContain('listen');
    expect(calls).not.toContain('shutdown');
  });
});

describe('JWT_SECRET startup enforcement', () => {
  it('refuses to boot when the secret is entirely missing', async () => {
    const { deps, calls } = makeDeps({ jwtSecret: undefined });
    const restore = jest.replaceProperty(config, 'JWT_SECRET', undefined);
    try {
      await expect(bootstrap(deps)).rejects.toThrow(StartupConfigError);
    } finally {
      restore.restore();
    }
    expect(calls).toEqual([]); // fails before any DB or socket work
  });

  it.each([
    ['empty', ''],
    ['malformed (not base64url)', 'not!base64*secret'],
    ['padded (non-canonical)', 'AAAA'.repeat(11) + '='],
    ['non-canonical trailing bits', 'B'.repeat(43)], // decodes ≠ re-encodes
    ['insufficient (<32 bytes decoded)', 'AAAA'], // decodes to 3 bytes
    ['insufficient (32 chars ≠ 32 bytes)', 's'.repeat(32)], // decodes to 24 bytes
  ])('refuses to boot with a %s secret', async (_label, secret) => {
    const { deps, calls } = makeDeps({ jwtSecret: secret });
    await expect(bootstrap(deps)).rejects.toThrow(StartupConfigError);
    expect(calls).toEqual([]); // fails before any DB or socket work
  });

  it('accepts a base64url secret decoding to ≥32 bytes', () => {
    expect(decodeJwtSecret(validSecret())).toBeInstanceOf(Buffer);
    expect(decodeJwtSecret(validSecret()).length).toBe(48);
  });
});

describe('credential redaction', () => {
  it('strips user:password@ from mongodb URIs', () => {
    const uri = 'mongodb+srv://admin:s3cretP@ss@cluster0.example.net/recipme';
    expect(redactCredentials(`failed to reach ${uri} (timeout)`)).toBe(
      'failed to reach mongodb+srv://<redacted>@cluster0.example.net/recipme (timeout)',
    );
  });

  it('leaves URIs without credentials untouched', () => {
    const text = 'mongodb://localhost:27017/recipme refused';
    expect(redactCredentials(text)).toBe(text);
  });

  it('startup failures do not expose credentials', async () => {
    const { deps } = makeDeps({
      connect: async () =>
        Promise.reject(
          new Error('invalid uri mongodb://admin:s3cretP@ss@db.internal:27017/recipme'),
        ),
    });
    await expect(bootstrap(deps)).rejects.toThrow(/<redacted>/);
    await expect(bootstrap(deps)).rejects.not.toThrow(/s3cretP@ss/);
  });

  it('sanitizeMongoError scrubs message and stack but preserves identity', () => {
    const err = new Error('cannot connect to mongodb://u:p@host:27017/db');
    const out = sanitizeMongoError(err) as Error;
    expect(out).toBe(err);
    expect(out.message).not.toContain('u:p@');
    expect(out.stack).not.toContain('u:p@');
  });
});
