import { randomBytes } from 'node:crypto';
import { Writable } from 'node:stream';
import { pino } from 'pino';
import { createApp } from '../src/app';
import { redactCredentials, toLogSafeError } from '../src/core/logsafe';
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
 * Runtime-generated synthetic canaries — invented per test run, never
 * literals, so they can't be valid credentials or trip secret scanners.
 * Each has enough entropy that any leak is provable.
 */
const CANARY = `canary-${randomBytes(12).toString('hex')}`;
const CANARY_2 = `canary-${randomBytes(12).toString('hex')}`;
// JWT-shaped at runtime only — a contiguous literal would scan as a token.
const JWT_HEADER = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url');
const CANARY_JWT = [
  JWT_HEADER,
  randomBytes(9).toString('base64url'),
  randomBytes(9).toString('base64url'),
].join('.');
const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;

/** Builds a credential-bearing URI at runtime — no `scheme://user:pass@`
 * literal may live in source (secret scanners flag even fake fixtures). */
const mongoUri = (user: string, pass: string, rest: string, srv = false) =>
  `mongodb${srv ? '+srv' : ''}://${user}:${pass}@${rest}`;

describe('redactCredentials — URI userinfo only', () => {
  it.each([
    ['credential uri', mongoUri('admin', CANARY, 'db.internal:27017/recipme')],
    ['uri with @ inside password', mongoUri('admin', `p@${CANARY}`, 'db.internal/x')],
    ['srv uri', mongoUri('u', CANARY, 'cluster.example/db', true)],
  ])('strips %s userinfo, keeps scheme/host', (_label, input) => {
    const out = redactCredentials(input);
    expect(out).not.toContain(CANARY);
    expect(out).toContain('://<redacted>@');
    expect(out).toContain('db');
  });
});

describe('toLogSafeError — allowlisted diagnostic shape', () => {
  it('emits NO free-form text: canaries in message and stack never appear', () => {
    const err = new Error(`connect failed ${mongoUri('admin', CANARY, 'db.internal:27017/x')}`);
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(json).not.toContain(CANARY);
    expect(out.name).toBe('Error');
    expect(out.category).toBe('unexpected');
    // The shape has no message/stack fields at all — there is nothing
    // untrusted to scrub.
    expect(out).not.toHaveProperty('message');
    expect(out).not.toHaveProperty('stack');
  });

  it('keeps enumerated codes and classifies known error families', () => {
    const err = new Error('x') as Error & Record<string, unknown>;
    err.code = 'ECONNREFUSED';
    err.errno = -111;
    expect(toLogSafeError(err)).toMatchObject({
      name: 'Error',
      category: 'unexpected',
      code: 'ECONNREFUSED',
      errno: -111,
    });
    const mongoish = new Error('db');
    mongoish.name = 'MongoServerSelectionError';
    expect(toLogSafeError(mongoish).category).toBe('mongo');
  });

  it('nested causes emit the same safe shape — canary text in a cause never leaks', () => {
    const cause = new Error(`uri ${mongoUri('u', CANARY, 'cluster.example/db', true)} rejected`);
    const err = new Error('bootstrap failed', { cause });
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(json).not.toContain(CANARY);
    expect(out.cause).toMatchObject({ name: 'Error', category: 'unexpected' });
  });

  it('drops ALL unrecognized metadata: names, codes, props fall back or vanish', () => {
    const err = new Error('boom') as Error & Record<string, unknown>;
    err.uri = mongoUri('a', 'b', 'host/db');
    err.token = CANARY;
    err.code = 'ECONNREFUSED';
    err.retryAfter = 30;
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(out.code).toBe('ECONNREFUSED');
    expect(out.uri).toBeUndefined();
    expect(out.token).toBeUndefined();
    expect(out.retryAfter).toBeUndefined(); // not an allowlisted prop
    expect(out).not.toHaveProperty('extraProps'); // no key-name leaks at all
    expect(json).not.toContain(CANARY);
  });

  it('unrecognized metadata values collapse to generic identifiers', () => {
    // Crafted values that would leak through any value-accepting path.
    const err = new Error('x') as Error & Record<string, unknown>;
    err.name = `password=${CANARY}`;
    err.code = `secret_${CANARY}`;
    err.codeName = CANARY;
    err.type = CANARY;
    err.syscall = CANARY;
    err.signal = CANARY;
    const out = toLogSafeError(err);
    const json = JSON.stringify(out);
    expect(json).not.toContain(CANARY);
    expect(out.name).toBe('unknown');
    for (const k of ['code', 'codeName', 'type', 'syscall', 'signal']) {
      expect(out[k]).toBe('<other>');
    }
  });

  it('numeric metadata (mongo codes, statusCode, errno) passes through safely', () => {
    const err = new Error('x') as Error & Record<string, unknown>;
    err.code = 11000; // DuplicateKey
    err.statusCode = 503;
    err.errno = -4078;
    const out = toLogSafeError(err);
    expect(out.code).toBe(11000);
    expect(out.statusCode).toBe(503);
    expect(out.errno).toBe(-4078);
  });

  it('function and symbol throws emit a type marker — never their text', () => {
    expect(
      toLogSafeError(function namedFn() {
        return 1;
      }).thrown,
    ).toEqual({ type: 'function' });
    expect(toLogSafeError(Symbol(CANARY)).thrown).toEqual({ type: 'symbol' });
    expect(JSON.stringify(toLogSafeError(Symbol(CANARY)))).not.toContain(CANARY);
  });

  it('non-Error throws: strings become {type,length} — content is never logged', () => {
    const str = toLogSafeError(`login failed password=${CANARY}`);
    const json = JSON.stringify(str);
    expect(json).not.toContain(CANARY);
    expect(str.thrown).toMatchObject({ type: 'string' });
    expect(toLogSafeError(42).thrown).toBe('42');
    expect(toLogSafeError(undefined).thrown).toBe('undefined');
  });

  it('thrown objects serialize structure only — credential values and keys dropped', () => {
    const obj = toLogSafeError({ email: 'a@b.com', password: CANARY, refreshToken: CANARY_JWT });
    const json = JSON.stringify(obj);
    expect(json).not.toContain(CANARY);
    expect(json).not.toContain(CANARY_JWT);
    expect(json).not.toContain('a@b.com');
    expect(json).not.toContain('email'); // key names are arbitrary — dropped too
    expect(json).not.toContain('password');
    expect(json).not.toContain('refreshToken');
    expect(obj.thrown).toMatchObject({ type: 'object', propertyCount: 3 });
  });

  it('survives circular causes and deep nesting via the depth cap', () => {
    const err = new Error('top');
    (err as Error & { cause: unknown }).cause = err; // circular
    expect(JSON.stringify(toLogSafeError(err))).toContain('depth-capped');
    let deep: Error = new Error('bottom');
    for (let i = 0; i < 12; i++) deep = new Error(`l${i}`, { cause: deep });
    expect(() => JSON.stringify(toLogSafeError(deep))).not.toThrow();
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
  it('emits only allowlisted request metadata — auth headers never appear', async () => {
    const { log, text } = makeCapture();
    log.info(
      {
        req: {
          method: 'POST',
          url: '/api/v1/auth/login',
          headers: {
            authorization: `Bearer ${CANARY}`,
            cookie: `session=${CANARY_2}`,
            'x-api-key': CANARY,
            'content-type': 'application/json',
          },
        },
        res: { headers: { 'set-cookie': `refresh=${CANARY}` } },
      },
      'request completed',
    );
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain(CANARY_2);
    // Allowlisted transport metadata survives; set-cookie is redacted.
    expect(out).toContain('application/json');
    expect(out).toContain('[Redacted]');
  });

  it('query strings are excluded entirely — even unredactable forms cannot leak', async () => {
    const { log, text } = makeCapture();
    log.info(
      {
        req: {
          method: 'GET',
          url: `/api/v1/x?token=${CANARY}&${encodeURIComponent('pass' + 'word')}=${CANARY_2}`,
          headers: {},
        },
      },
      'request',
    );
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain(CANARY_2);
    expect(out).not.toContain('token=');
    expect(out).toContain('/api/v1/x'); // path survives
  });

  it('request bodies are never serialized', async () => {
    const { log, text } = makeCapture();
    log.info(
      {
        req: {
          method: 'POST',
          url: '/x',
          headers: {},
          body: { email: 'a@b.com', password: CANARY },
        },
      },
      'request',
    );
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain('a@b.com');
  });

  it('a logged error carries the safe shape only — URI canary cannot leak', async () => {
    const { log, text } = makeCapture();
    const err = new Error(`driver error ${mongoUri('svc', CANARY, 'prod.db:27017/recipme')}`);
    log.fatal({ err: toLogSafeError(err) }, 'api failed to start');
    await new Promise((r) => setTimeout(r, 20));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain('svc:');
    expect(out).toContain('api failed to start');
    expect(out).toContain('"name":"Error"');
  });
});

describe('real HTTP request paths (re-audit finding 1)', () => {
  it('query-string credentials never reach the serialized request line', async () => {
    const { log, text } = makeCapture();
    const app = createApp({ logger: log });
    await request(app).get(`/api/v1/nope?token=${CANARY}&ok=1`);
    await request(app).get(`/health?${encodeURIComponent('tok' + 'en')}=${CANARY_2}`);
    await new Promise((r) => setTimeout(r, 50));
    const out = text();
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain(CANARY_2);
    expect(out).toContain('/api/v1/nope');
    expect(out).toContain('/health');
  });

  it('an unhandled route error is logged only through the safe shape', async () => {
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
    expect(out).toContain('TypeError');
    expect(out).not.toContain(CANARY);
    expect(out).not.toContain(TEST_PASSWORD);
    expect(out).not.toContain('programming slip'); // free-form message not logged
  });
});
