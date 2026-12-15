import express from 'express';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { createApp } from '../src/app';
import { createRateLimiter } from '../src/core/middleware/rateLimit';
import { responseTimeout } from '../src/core/middleware/responseTimeout';
import { corsMiddleware } from '../src/core/middleware/cors';
import { applyServerTimeouts } from '../src/core/bootstrap';
import { config } from '../src/core/config';
import { User } from '../src/modules/users/user.model';

// Reuses the literal already classified as a test credential by the
// owner (GitGuardian incident #43328429).
const validRegister = {
  email: 'ratelimit@test.com',
  password: 'sup3r-secret-pass',
  displayName: 'RL',
};

describe('rate limiter contract (plan §8)', () => {
  it('returns 429 RATE_LIMITED in the API error shape after the limit', async () => {
    const mini = express();
    mini.use(express.json());
    mini.post('/hit', createRateLimiter({ limit: 10, windowMs: 15 * 60 * 1000 }), (_req, res) =>
      res.json({ ok: true }),
    );
    let last = await request(mini).post('/hit');
    for (let i = 0; i < 10 && last.status !== 429; i++) {
      last = await request(mini).post('/hit');
    }
    expect(last.status).toBe(429);
    expect(last.body.error.code).toBe('RATE_LIMITED');
    expect(last.headers['ratelimit-limit']).toBe('10');
  });
});

describe('trusted proxy & per-IP identity (audit finding 1)', () => {
  // Service-layer outcome is irrelevant — the limiter gates first; with
  // no database the service fails and the limiter still counts.
  const hit = (app: express.Express, xff?: string) => {
    const req = request(app).post('/api/v1/auth/login').send({
      email: 'a@b.com',
      password: 'x',
    });
    return xff ? req.set('X-Forwarded-For', xff) : req;
  };

  it('default (no trusted proxy): rotating X-Forwarded-For cannot evade the limit', async () => {
    const app = createApp({ authRateLimitMax: 3, trustProxy: false });
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await hit(app, `10.9.9.${i}`)).status);
    }
    // Budget exhausted by the same socket IP no matter how many forged
    // forwarded identities the client presented.
    expect(statuses.filter((s) => s === 429).length).toBe(3);
  });

  it('trusted proxy: XFF is honoured and identifies distinct clients', async () => {
    const app = createApp({ authRateLimitMax: 2, trustProxy: 'loopback' });
    // Known-proxy topology: each forwarded client gets its own budget —
    // 4 distinct forwarded IPs never exhaust a single one.
    for (let i = 0; i < 4; i++) {
      expect((await hit(app, `10.9.9.${i}`)).status).not.toBe(429);
    }
    // …but one repeated forwarded IP exhausts its own budget (3rd hit).
    await hit(app, '10.1.1.1');
    await hit(app, '10.1.1.1');
    expect((await hit(app, '10.1.1.1')).status).toBe(429);
  });

  it('register and login share ONE budget on the real routes', async () => {
    const app = createApp({ authRateLimitMax: 2 });
    await request(app).post('/api/v1/auth/register').send(validRegister);
    await request(app).post('/api/v1/auth/login').send({ email: 'a@b.com', password: 'x' });
    const third = await request(app).post('/api/v1/auth/register').send(validRegister);
    const fourth = await request(app).post('/api/v1/auth/login').send({
      email: 'a@b.com',
      password: 'x',
    });
    expect(third.status).toBe(429);
    expect(fourth.status).toBe(429);
    expect(third.body.error.code).toBe('RATE_LIMITED');
  });
});

describe('auth body limit & cache contract (audit finding 4)', () => {
  const app = createApp({ authRateLimitMax: 1000 });

  it('rejects an auth payload above the dedicated 10kb limit with 413', async () => {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({ ...validRegister, displayName: 'x'.repeat(11 * 1024) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('marks token-bearing auth responses no-store', async () => {
    const res = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'a@b.com', password: 'x' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('maps genuine database-unavailability to a stable 503 contract', async () => {
    const dbDown = Object.assign(new Error('simulated network loss'), {
      name: 'MongoNetworkError',
    });
    const spy = jest.spyOn(User, 'create').mockRejectedValueOnce(dbDown);
    const res = await request(app).post('/api/v1/auth/register').send(validRegister);
    spy.mockRestore();
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('does NOT mask programming errors as 503', async () => {
    const spy = jest
      .spyOn(User, 'create')
      .mockRejectedValueOnce(new TypeError('cannot read properties of undefined'));
    const res = await request(app).post('/api/v1/auth/register').send(validRegister);
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});

/** Reads a raw socket response until close or deadline. */
function collect(socket: net.Socket, deadlineMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const t = setTimeout(() => {
      socket.destroy();
      reject(new Error(`socket still open after ${deadlineMs}ms — got: ${buf.slice(0, 80)}`));
    }, deadlineMs);
    socket.on('data', (d) => (buf += d.toString('utf8')));
    socket.on('close', () => {
      clearTimeout(t);
      resolve(buf);
    });
    socket.on('error', () => {
      clearTimeout(t);
      resolve(buf);
    });
  });
}

describe('bounded request lifecycle — real sockets (audit finding 3)', () => {
  const newServer = (timeouts: Parameters<typeof applyServerTimeouts>[1]) => {
    const server = http.createServer(createApp());
    applyServerTimeouts(server, timeouts);
    return server;
  };

  it('408 + close when request headers stall past the reception bound', async () => {
    const server = newServer({ headersTimeout: 150 });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;

    const socket = net.connect(port, '127.0.0.1');
    socket.write('POST /api/v1/auth/login HTTP/1.1\r\nHost: x\r\n');
    const out = await collect(socket, 4_000);

    expect(out).toContain('408');
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('408 + close when the body stalls past the reception bound', async () => {
    const server = newServer({ headersTimeout: 150 });
    await new Promise<void>((r) => server.listen(0, r));
    const port = (server.address() as AddressInfo).port;

    const socket = net.connect(port, '127.0.0.1');
    socket.write(
      'POST /api/v1/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"email":',
    );
    const out = await collect(socket, 4_000);

    expect(out).toContain('408');
    await new Promise<void>((r) => server.close(() => r()));
  });

  it('responseTimeout emits a single 503 when the handler overruns', async () => {
    const mini = express()
      .use(responseTimeout(80))
      .get('/slow', (_req, res) => {
        setTimeout(() => {
          try {
            res.json({ ok: true }); // late write — must not duplicate
          } catch {
            /* expected: headers already sent */
          }
        }, 400);
      });
    const res = await request(mini).get('/slow');
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('RESPONSE_TIMEOUT');
  });

  it('applies configured timeouts to the server', () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    applyServerTimeouts(server);
    expect(server.headersTimeout).toBe(config.SERVER_HEADERS_TIMEOUT_MS);
    expect(server.requestTimeout).toBe(config.SERVER_REQUEST_TIMEOUT_MS);
    server.close();
  });
});

describe('CORS allowlist', () => {
  const cors = corsMiddleware(config.CORS_ORIGINS);
  const mini = express()
    .use(cors)
    .get('/x', (_req, res) => res.json({ ok: true }));

  it('emits headers only for allowlisted origins', async () => {
    const res = await request(mini).get('/x').set('Origin', 'https://allowed.example.com');
    // Default test env has an empty allowlist — nothing is emitted.
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('emits the origin + preflight when configured', async () => {
    const app2 = express()
      .use(corsMiddleware(['https://app.example.com']))
      .get('/x', (_req, res) => res.json({ ok: true }));
    const res = await request(app2).get('/x').set('Origin', 'https://app.example.com');
    expect(res.headers['access-control-allow-origin']).toBe('https://app.example.com');
    const pre = await request(app2)
      .options('/x')
      .set('Origin', 'https://app.example.com')
      .set('Access-Control-Request-Method', 'POST');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-methods']).toContain('POST');
  });
});
