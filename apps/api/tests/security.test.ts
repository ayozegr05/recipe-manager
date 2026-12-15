import express from 'express';
import http from 'node:http';
import request from 'supertest';
import { createRateLimiter } from '../src/core/middleware/rateLimit';
import { corsMiddleware } from '../src/core/middleware/cors';
import {
  SERVER_HEADERS_TIMEOUT_MS,
  SERVER_REQUEST_TIMEOUT_MS,
  applyServerTimeouts,
} from '../src/core/bootstrap';
import { config } from '../src/core/config';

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

describe('bounded request lifecycle', () => {
  it('applies headers and request timeouts to the server', () => {
    const server = http.createServer((_req, res) => res.end('ok'));
    applyServerTimeouts(server);
    expect(server.headersTimeout).toBe(SERVER_HEADERS_TIMEOUT_MS);
    expect(server.requestTimeout).toBe(SERVER_REQUEST_TIMEOUT_MS);
    expect(SERVER_HEADERS_TIMEOUT_MS).toBeLessThan(SERVER_REQUEST_TIMEOUT_MS);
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
