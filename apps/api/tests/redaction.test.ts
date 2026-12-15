import { Writable } from 'node:stream';
import { pino } from 'pino';
import { toLogSafeError } from '../src/core/logsafe';
import { loggerOptions } from '../src/core/logger';
import { sanitizeMongoError } from '../src/core/db';

/** Captures real serialized pino output, one JSON object per line. */
function makeCapture() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      lines.push(chunk.toString());
      cb();
    },
  });
  const log = pino(loggerOptions, stream);
  return { log, lines, text: () => lines.join('') };
}

/**
 * Builds a credential-bearing URI at runtime — no `scheme://user:pass@`
 * literal may live in source (secret scanners flag even fake fixtures).
 */
const mongoUri = (user: string, pass: string, rest: string, srv = false) =>
  `mongodb${srv ? '+srv' : ''}://${user}:${pass}@${rest}`;

describe('toLogSafeError — controlled diagnostic shape', () => {
  it('redacts credentials in message and stack', () => {
    const err = new Error(
      `connect failed ${mongoUri('admin', 's3cret', 'db.internal:27017/recipme')}`,
    );
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(json).not.toContain('s3cret');
    expect(json).toContain('<redacted>');
    expect(out.name).toBe('Error');
  });

  it('redacts credentials inside nested cause chains', () => {
    const cause = new Error(`uri ${mongoUri('u', 'p%40ss', 'cluster.example/db', true)} rejected`);
    const err = new Error('bootstrap failed', { cause });
    const json = JSON.stringify(toLogSafeError(err));
    expect(json).not.toContain('p%40ss');
    expect((toLogSafeError(err).cause as Record<string, unknown>).message).toContain('<redacted>');
  });

  it('drops sensitive-named custom properties but keeps useful scalars', () => {
    const err = new Error('boom') as Error & Record<string, unknown>;
    err.uri = mongoUri('a', 'b', 'host/db');
    err.token = 'tok_123';
    err.code = 'ECONNREFUSED';
    err.retryAfter = 30;
    const out = toLogSafeError(err);
    expect(out.code).toBe('ECONNREFUSED');
    expect(out.retryAfter).toBe(30);
    expect(out.uri).toBeUndefined();
    expect(out.token).toBeUndefined();
  });

  it('handles non-Error throws (string, object, undefined)', () => {
    expect(toLogSafeError(`${mongoUri('u', 'p', 'h/db')} exploded`).thrown).toContain('<redacted>');
    expect(toLogSafeError({ weird: 1 }).thrown).toBe('{"weird":1}');
    expect(toLogSafeError(undefined).thrown).toBe('undefined');
  });
});

describe('sanitizeMongoError', () => {
  it('scrubs message + stack and preserves the error instance', () => {
    const err = new TypeError(`bad ${mongoUri('root', 'toor', 'db/x')}`);
    const out = sanitizeMongoError(err);
    expect(out).toBe(err);
    expect((out as Error).message).not.toContain('toor');
    expect((out as Error).stack).not.toContain('toor');
  });
});

describe('pino serialized output (real log lines)', () => {
  it('redacts authorization, cookie, x-api-key and set-cookie headers', async () => {
    const { log, text } = makeCapture();
    log.info(
      {
        req: {
          headers: {
            authorization: 'Bearer sensitive-token-123',
            cookie: 'session=abc123',
            'x-api-key': 'key-999',
            'set-cookie': 'a=b',
          },
        },
        res: { headers: { 'set-cookie': 'refresh=xyz' } },
      },
      'request completed',
    );
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain('sensitive-token-123');
    expect(out).not.toContain('session=abc123');
    expect(out).not.toContain('key-999');
    expect(out).not.toContain('refresh=xyz');
    expect(out).toContain('[Redacted]');
  });

  it('redacts credential-bearing body fields if ever logged', async () => {
    const { log, text } = makeCapture();
    log.info(
      { req: { body: { email: 'a@b.com', password: 'hunter2', refreshToken: 'rt_1' } } },
      'request',
    );
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('rt_1');
    expect(out).toContain('a@b.com'); // email itself is not a secret
  });

  it('serializes a startup-style error without leaking the URI', async () => {
    const { log, text } = makeCapture();
    const err = new Error(`driver error ${mongoUri('svc', 'pw%21', 'prod.db:27017/recipme')}`);
    log.fatal({ err: toLogSafeError(err) }, 'api failed to start');
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain('pw%21');
    expect(out).not.toContain('svc:');
    expect(out).toContain('api failed to start');
  });
});
