import { Writable } from 'node:stream';
import { pino } from 'pino';
import { createApp } from '../src/app';
import { toLogSafeError, scrubText } from '../src/core/logsafe';
import { loggerOptions } from '../src/core/logger';
import { sanitizeMongoError } from '../src/core/db';
import request from 'supertest';
import { User } from '../src/modules/users/user.model';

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

/** Synthetic canaries — invented values that must never reach logs. */
const CANARY = 'canary-value-not-real';
// JWT-shaped at runtime only — a contiguous `eyJ…….…` literal would be
// flagged by secret scanners as a live token.
const CANARY_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'canarypayload', 'canarysig'].join('.');
const CANARY_REFRESH = `${'a'.repeat(24)}.${'s'.repeat(43)}`;
// Reuses the exact literal already classified by the owner as a test
// credential (GitGuardian incident #43328429) — not a new secret.
const TEST_PASSWORD = 'sup3r-secret-pass';

describe('scrubText — credential patterns', () => {
  it.each([
    ['credential uri', mongoUri('admin', CANARY, 'db.internal:27017/recipme'), CANARY],
    ['uri with @ inside password', mongoUri('admin', `p@${CANARY}`, 'db.internal/x'), CANARY],
    ['bearer token', `Authorization: Bearer ${CANARY}`, CANARY],
    ['jwt', `saw token ${CANARY_JWT} here`, 'canarysig'],
    ['refresh sid.secret', `presented ${CANARY_REFRESH}`, 's'.repeat(43)],
    ['kv secret', `login failed password=${CANARY}&t=1`, CANARY],
    ['kv colon', `debug token: ${CANARY}`, CANARY],
  ])('scrubs %s', (_label, input, canary) => {
    const out = scrubText(input);
    expect(out).not.toContain(canary);
    expect(out).toContain('<redacted>');
  });
});

describe('toLogSafeError — controlled diagnostic shape', () => {
  it('redacts credentials in message and stack', () => {
    const err = new Error(`connect failed ${mongoUri('admin', CANARY, 'db.internal:27017/x')}`);
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(json).not.toContain(CANARY);
    expect(json).toContain('<redacted>');
    expect(out.name).toBe('Error');
  });

  it('redacts credentials inside nested cause chains', () => {
    const cause = new Error(`uri ${mongoUri('u', CANARY, 'cluster.example/db', true)} rejected`);
    const err = new Error('bootstrap failed', { cause });
    const json = JSON.stringify(toLogSafeError(err));
    expect(json).not.toContain(CANARY);
    expect((toLogSafeError(err).cause as Record<string, unknown>).message).toContain('<redacted>');
  });

  it('drops sensitive-named custom properties; keeps allowlisted scalars + key names', () => {
    const err = new Error('boom') as Error & Record<string, unknown>;
    err.uri = mongoUri('a', 'b', 'host/db');
    err.token = 'tok_123';
    err.code = 'ECONNREFUSED';
    err.retryAfter = 30;
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(out.code).toBe('ECONNREFUSED');
    expect(out.uri).toBeUndefined();
    expect(out.token).toBeUndefined();
    expect(json).not.toContain('tok_123');
    // Values aren't trusted — but knowing the prop existed is useful.
    expect(out.extraProps).toEqual(['retryAfter']);
  });

  it('handles non-Error throws: strings scrubbed, objects never value-serialized', () => {
    expect(toLogSafeError(`${mongoUri('u', 'p', 'h/db')} exploded`).thrown).toContain('<redacted>');
    // A thrown object carrying a password leaks NOTHING — only key names.
    const obj = toLogSafeError({ email: 'a@b.com', password: CANARY });
    const json = JSON.stringify(obj);
    expect(json).not.toContain(CANARY);
    expect(json).not.toContain('a@b.com'); // values never serialized
    expect(json).toContain('email');
    expect(json).not.toContain('password'); // sensitive key names dropped
    expect(toLogSafeError(undefined).thrown).toBe('undefined');
    expect(toLogSafeError(42).thrown).toBe('42');
  });

  it('survives circular causes and deep nesting via the depth cap', () => {
    const err = new Error('top');
    (err as Error & { cause: unknown }).cause = err; // circular
    const out = toLogSafeError(err);
    expect(JSON.stringify(out)).toContain('depth-capped');
    // Deep chain — beyond MAX_DEPTH becomes a marker, not a crash.
    let deep: Error = new Error('bottom');
    for (let i = 0; i < 12; i++) deep = new Error(`l${i}`, { cause: deep });
    expect(() => JSON.stringify(toLogSafeError(deep))).not.toThrow();
  });

  it('redacts BEFORE truncating — a secret at the cut boundary leaves no fragment', () => {
    const err = new Error(`${'x'.repeat(600)} password=${CANARY}`);
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(json).not.toContain(CANARY);
    expect((out.message as string).length).toBeLessThanOrEqual(502);
  });
});

describe('sanitizeMongoError', () => {
  it('scrubs message + stack and preserves the error instance', () => {
    const err = new TypeError(`bad ${mongoUri('root', CANARY, 'db/x')}`);
    const out = sanitizeMongoError(err);
    expect(out).toBe(err);
    expect((out as Error).message).not.toContain(CANARY);
    expect((out as Error).stack).not.toContain(CANARY);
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

  it('drops body-bearing objects entirely from req logs', async () => {
    const { log, text } = makeCapture();
    log.info(
      { req: { body: { email: 'a@b.com', password: CANARY, refreshToken: 'rt_1' } } },
      'request',
    );
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain('rt_1');
    // The req serializer normalizes to a fixed safe shape — bodies are
    // never serialized at all.
    expect(out).not.toContain('a@b.com');
  });

  it('serializes a startup-style error without leaking the URI', async () => {
    const { log, text } = makeCapture();
    const err = new Error(`driver error ${mongoUri('svc', CANARY, 'prod.db:27017/recipme')}`);
    log.fatal({ err: toLogSafeError(err) }, 'api failed to start');
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain('svc:');
    expect(out).toContain('api failed to start');
  });
});

describe('real HTTP request paths (audit finding 2)', () => {
  it('query-string credentials in logged request lines are scrubbed', async () => {
    const { log, text } = makeCapture();
    const app = createApp({ logger: log });
    await request(app).get(`/api/v1/nope?token=${CANARY}&ok=1`);
    await request(app).get(`/health?password=${CANARY}`);
    await new Promise((r) => setTimeout(r, 50));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).toContain('<redacted>');
  });

  it('an unhandled route error reaches the log only through the safe shape', async () => {
    const { log, text } = makeCapture();
    const app = createApp({ logger: log });
    const spy = jest
      .spyOn(User, 'create')
      .mockRejectedValueOnce(
        new TypeError(`programming slip while handling ${mongoUri('u', CANARY, 'db/x')}`),
      );
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ email: 'valid.user@example.com', password: TEST_PASSWORD, displayName: 't' });
    spy.mockRestore();
    await new Promise((r) => setTimeout(r, 50));
    expect(res.status).toBe(500);
    const out = text();
    expect(out).toContain('unhandled error');
    expect(out).not.toContain(CANARY);
    expect(out).toContain('<redacted>');
  });
});
