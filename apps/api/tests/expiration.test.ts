import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import express from 'express';
import { pino } from 'pino';
import pinoHttp from 'pino-http';
import request from 'supertest';
import { RequestExpiredError, createErrorHandler } from '../src/core/errors';
import { loggerOptions, serializeRequest } from '../src/core/logger';
import { toLogSafeError } from '../src/core/logsafe';
import { responseTimeout } from '../src/core/middleware/responseTimeout';
import { createAuthRouter } from '../src/modules/auth/auth.routes';
import { login, logout, register } from '../src/modules/auth/auth.service';
import { Session } from '../src/modules/auth/session.model';
import { usersRouter } from '../src/modules/users/users.routes';
import { User } from '../src/modules/users/user.model';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 3B final remediation B — request-expiration mutation gates.
 * Deterministic: liveness is injected, never raced.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;
const reg = (email = `u-${randomBytes(6).toString('hex')}@example.com`) => ({
  email,
  password: TEST_PASSWORD,
  displayName: 'T',
});

const silentLogger = () => pino(loggerOptions, new Writable({ write: (_c, _e, cb) => cb() }));

/** Test app that simulates "request already timed out" for every hit. */
const expiredApp = (router: express.Router) =>
  express()
    .use((_req, res, next) => {
      res.locals.responseTimedOut = true;
      next();
    })
    .use(express.json())
    .use('/api/v1/auth', router)
    .use('/api/v1/users', usersRouter)
    .use(createErrorHandler(silentLogger()));

const passThrough: express.RequestHandler = (_req, _res, next) => next();

beforeAll(startTestDb);
afterEach(async () => {
  jest.restoreAllMocks();
  await clearTestDb();
});
afterAll(stopTestDb);

describe('service-level mutation gates (deterministic liveness)', () => {
  it('register: dead liveness → User.create never dispatched', async () => {
    const spy = jest.spyOn(User, 'create');
    await expect(register(reg(), () => false)).rejects.toBeInstanceOf(RequestExpiredError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('register: expiry AFTER User.create → Session.create never dispatched (uncertain outcome documented)', async () => {
    let calls = 0;
    const alive = () => ++calls <= 1; // true for the User.create gate only
    const sessionSpy = jest.spyOn(Session, 'create');
    await expect(register(reg(), alive)).rejects.toBeInstanceOf(RequestExpiredError);
    expect(sessionSpy).not.toHaveBeenCalled();
    // The already-dispatched User.create DID land — uncertain outcome
    // is documented, not rolled back (per audit: no rollback claimed).
    expect(await User.countDocuments()).toBe(1);
  });

  it('login: dead liveness → Session.create never dispatched', async () => {
    const input = reg();
    await register(input);
    const spy = jest.spyOn(Session, 'create');
    await expect(
      login({ email: input.email, password: TEST_PASSWORD }, () => false),
    ).rejects.toBeInstanceOf(RequestExpiredError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('logout: dead liveness → revocation CAS never dispatched, family stays live', async () => {
    const { tokens } = await register(reg());
    const session = await Session.findOne();
    const spy = jest.spyOn(Session, 'findOneAndUpdate');
    await expect(logout(tokens.refreshToken, () => false)).rejects.toBeInstanceOf(
      RequestExpiredError,
    );
    expect(spy).not.toHaveBeenCalled();
    expect((await Session.findById(session!._id))!.revokedAt).toBeNull();
  });
});

describe('route-level integration — expired request over HTTP', () => {
  it('register on an already-expired request → REQUEST_EXPIRED, zero mutation', async () => {
    const app = expiredApp(createAuthRouter(passThrough, passThrough, passThrough));
    const spy = jest.spyOn(User, 'create');
    const res = await request(app).post('/api/v1/auth/register').send(reg());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_EXPIRED');
    expect(spy).not.toHaveBeenCalled();
    expect(await User.countDocuments()).toBe(0);
  });

  it('PATCH /users/me on an expired request → REQUEST_EXPIRED, profile unchanged', async () => {
    const { user, tokens } = await register(reg());
    const app = expiredApp(createAuthRouter(passThrough, passThrough, passThrough));
    const res = await request(app)
      .patch('/api/v1/users/me')
      .set('Authorization', `Bearer ${tokens.accessToken}`)
      .send({ displayName: 'CHANGED' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_EXPIRED');
    expect((await User.findById(user.id))!.displayName).not.toBe('CHANGED');
  });

  it('logout on an expired request → REQUEST_EXPIRED, session still live', async () => {
    const { tokens } = await register(reg());
    const session = await Session.findOne();
    const app = expiredApp(createAuthRouter(passThrough, passThrough, passThrough));
    const res = await request(app)
      .post('/api/v1/auth/logout')
      .send({ refreshToken: tokens.refreshToken });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('REQUEST_EXPIRED');
    expect((await Session.findById(session!._id))!.revokedAt).toBeNull();
  });
});

describe('late errors after the response started — no unsanitized stderr', () => {
  const CANARY = `canary-${randomBytes(12).toString('hex')}`;

  function makeCapture() {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk, _enc, cb) {
        lines.push(chunk.toString());
        cb();
      },
    });
    return { log: pino(loggerOptions, stream), text: () => lines.join('') };
  }

  /** Raw HTTP get — resolves with whatever the wire carried, even on RST. */
  const rawGet = (server: http.Server, path: string) =>
    new Promise<{ status: number | undefined; body: string }>((resolve) => {
      const result = { status: undefined as number | undefined, body: '' };
      const req = http.get({ port: (server.address() as AddressInfo).port, path }, (res) => {
        result.status = res.statusCode;
        res.on('data', (d) => (result.body += d));
        res.on('end', () => resolve(result));
        res.on('aborted', () => resolve(result));
        res.on('error', () => resolve(result));
      });
      req.on('error', () => resolve(result));
    });

  it('error thrown mid-stream → allowlisted log + socket destroy, stderr stays clean', async () => {
    const { log, text } = makeCapture();
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const consoleSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);

    const app = express()
      .get('/late', (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial-');
        throw new Error(`late failure ${CANARY}`);
      })
      .use(createErrorHandler(log));
    const server = app.listen(0);
    try {
      const res = await rawGet(server, '/late');
      await new Promise((r) => setTimeout(r, 50));

      // 1) The connection was terminated. The wire carried at most ONE
      // response head — a second response is never injected (an RST may
      // discard the partial body, so only non-duplication is asserted).
      expect(res.body).not.toContain('500');
      expect(res.body).not.toContain('Internal');
      expect(res.body).not.toContain(CANARY);

      // 2) The error was recorded ONLY through the allowlisted shape.
      const out = text();
      expect(out).toContain('error after response started');
      expect(out).not.toContain(CANARY);

      // 3) The Express default logger never saw it — stderr untouched.
      const stderrOut = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      const consoleOut = consoleSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stderrOut).not.toContain(CANARY);
      expect(stderrOut).not.toContain('late failure');
      expect(consoleOut).not.toContain(CANARY);
    } finally {
      stderrSpy.mockRestore();
      consoleSpy.mockRestore();
      server.close();
    }
  });

  it('late error after responseTimeout → socket destroyed, nothing reaches stderr', async () => {
    const { log, text } = makeCapture();
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);

    const app = express()
      .use(responseTimeout(80))
      .get('/slow-then-throw', async (_req, _res) => {
        await new Promise((r) => setTimeout(r, 200));
        throw new Error(`expired work ${CANARY}`);
      })
      .use(createErrorHandler(log));
    const server = app.listen(0);
    try {
      const res = await rawGet(server, '/slow-then-throw');
      // Single 503 emitted by the deadline before the throw happened.
      expect(res.status).toBe(503);
      expect(res.body).toContain('RESPONSE_TIMEOUT');

      await new Promise((r) => setTimeout(r, 200)); // let the late throw land
      const out = text();
      expect(out).toContain('error after response started');
      expect(out).not.toContain(CANARY);
      const stderrOut = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stderrOut).not.toContain(CANARY);
    } finally {
      stderrSpy.mockRestore();
      server.close();
    }
  });

  it('production wiring — pino-http + shared serializers: a late error can never reach stderr raw', async () => {
    // 3E hygiene: the bootstrap path wires pino-http with the SAME
    // allowlisted err serializer as the error handler, so even an error
    // logged by the request logger itself is sanitized — no raw message
    // can reach stderr through either path.
    const { log, text } = makeCapture();
    const stderrSpy = jest.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const app = express()
      .use(
        pinoHttp({
          logger: log,
          serializers: { req: serializeRequest, err: toLogSafeError },
        }),
      )
      .get('/late-prod', (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.write('partial-');
        throw new Error(`prod-late ${CANARY}`);
      })
      .use(createErrorHandler(log));
    const server = app.listen(0);
    try {
      const res = await rawGet(server, '/late-prod');
      await new Promise((r) => setTimeout(r, 50));
      expect(res.body).not.toContain(CANARY);
      expect(text()).not.toContain(CANARY); // both logger paths sanitized
      const stderrOut = stderrSpy.mock.calls.map((c) => String(c[0])).join('');
      expect(stderrOut).not.toContain(CANARY);
      expect(stderrOut).not.toContain('prod-late');
    } finally {
      stderrSpy.mockRestore();
      server.close();
    }
  });
});
