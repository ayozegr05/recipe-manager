import express from 'express';
import { randomBytes } from 'node:crypto';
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

// Runtime-generated per run — fictitious literal fixtures get flagged
// by secret scanners; generated values provably are not credentials.
const validRegister = {
  email: 'ratelimit@test.com',
  password: `t-${randomBytes(12).toString('base64url')}`,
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

describe('bounded request lifecycle — real sockets (audit finding 3 / re-audit finding 2)', () => {
  /** Server wiring = the actual applyServerTimeouts + responseTimeout
   * middleware used in production, around a controllable slow route. */
  const newServer = (
    timeouts: Parameters<typeof applyServerTimeouts>[1],
    responseMs: number,
    handler: express.RequestHandler,
  ) => {
    const app = express()
      .use(responseTimeout(responseMs))
      .get('/slow', handler)
      .use((_req, res) => res.status(404).end());
    const server = http.createServer(app);
    applyServerTimeouts(server, timeouts);
    return server;
  };

  const listen = async (server: http.Server) => {
    await new Promise<void>((r) => server.listen(0, r));
    return (server.address() as AddressInfo).port;
  };
  const close = (server: http.Server) => new Promise<void>((r) => server.close(() => r()));

  it('stalled request HEADERS → socket destroyed, no response injected', async () => {
    const server = http.createServer(createApp());
    applyServerTimeouts(server, { headersTimeout: 150 });
    const port = await listen(server);

    const socket = net.connect(port, '127.0.0.1');
    socket.write('POST /api/v1/auth/login HTTP/1.1\r\nHost: x\r\n');
    const t0 = Date.now();
    const out = await collect(socket, 4_000);

    expect(Date.now() - t0).toBeLessThan(2_000); // bounded, not hung
    expect(out).toBe(''); // no response bytes were ever injected
    await close(server);
  });

  it('stalled request BODY → bounded by the response deadline, one response', async () => {
    // Headers complete → request dispatched → the socket is in-flight,
    // so the idle bound must NOT reap it. The post-dispatch deadline
    // (responseTimeout middleware) owns the bound and answers once.
    const server = http.createServer(createApp({ responseTimeoutMs: 300 }));
    applyServerTimeouts(server, { headersTimeout: 150 });
    const port = await listen(server);

    const socket = net.connect(port, '127.0.0.1');
    socket.write(
      'POST /api/v1/auth/login HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"email":',
    );
    const out = await collect(socket, 5_000);

    expect(out.match(/HTTP\/1\.1 /g)?.length).toBe(1);
    expect(out).toContain('503');
    expect(out).toContain('RESPONSE_TIMEOUT');
    await close(server);
  });

  it('in-flight processing is NOT reaped by the idle bound — handler completes normally', async () => {
    // Socket idle bound 100ms < handler completion 250ms < responseTimeout 800ms.
    const server = newServer({ headersTimeout: 100 }, 800, (_req, res) => {
      setTimeout(() => res.json({ ok: true }), 250);
    });
    const port = await listen(server);

    const socket = net.connect(port, '127.0.0.1');
    socket.write('GET /slow HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    const out = await collect(socket, 5_000);

    expect(out).toContain('200');
    expect(out).toContain('"ok":true');
    await close(server);
  });

  it('processing overrun → exactly ONE 503; late completion writes nothing', async () => {
    const server = newServer({ headersTimeout: 5_000 }, 120, (_req, res) => {
      setTimeout(() => {
        try {
          res.json({ late: true }); // fires after the deadline — cannot duplicate
        } catch {
          /* headers already sent — exactly the expected outcome */
        }
      }, 400);
    });
    const port = await listen(server);

    const socket = net.connect(port, '127.0.0.1');
    socket.write('GET /slow HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    const out = await collect(socket, 5_000);

    expect(out.match(/HTTP\/1\.1 /g)?.length).toBe(1);
    expect(out).toContain('503');
    expect(out).toContain('RESPONSE_TIMEOUT');
    expect(out).not.toContain('"late":true');
    await close(server);
  });

  it('partial response → socket destroyed, never a second response in-stream', async () => {
    const server = newServer({ headersTimeout: 5_000 }, 120, (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial-');
      res.flushHeaders();
      // stalls here — never completes
    });
    const port = await listen(server);

    const socket = net.connect(port, '127.0.0.1');
    socket.write('GET /slow HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    const out = await collect(socket, 5_000);

    expect(out.match(/HTTP\/1\.1 /g)?.length).toBe(1); // exactly one response head
    expect(out).toContain('200');
    expect(out).toContain('partial-');
    expect(out).not.toContain('503'); // nothing appended to the open stream
    await close(server);
  });

  it('idle keep-alive socket → completes normally, reaped by keepAliveTimeout', async () => {
    const server = newServer({ headersTimeout: 120 }, 5_000, (_req, res) => res.json({ ok: true }));
    server.keepAliveTimeout = 150; // Node's own idle-connection bound
    const port = await listen(server);

    const socket = net.connect(port, '127.0.0.1');
    socket.write('GET /slow HTTP/1.1\r\nHost: x\r\n\r\n'); // keep-alive
    const out = await collect(socket, 5_000);

    // The completed response is delivered intact; the now-idle socket is
    // closed by the keep-alive bound, not by an injected error reply.
    expect(out).toContain('200');
    expect(out).toContain('"ok":true');
    await close(server);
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
