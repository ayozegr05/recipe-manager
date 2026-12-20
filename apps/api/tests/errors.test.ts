import express from 'express';
import request from 'supertest';
import { app } from '../src/app';
import { errorHandler } from '../src/core/errors';
import { logger } from '../src/core/logger';

describe('HTTP error handling', () => {
  it('returns 400 INVALID_JSON for a malformed JSON body', async () => {
    const res = await request(app)
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send('{"broken": ');

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      error: { code: 'INVALID_JSON', message: expect.any(String), details: {} },
    });
  });

  it('does not echo the raw payload in the 400 response', async () => {
    const res = await request(app)
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send('{"secret_field": "should-not-leak"');

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body)).not.toContain('should-not-leak');
  });

  it('returns 413 PAYLOAD_TOO_LARGE for a body over the 1 MB limit', async () => {
    const res = await request(app)
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send({ padding: 'x'.repeat(1024 * 1024 + 1) });

    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('returns 404 NOT_FOUND in the error contract for unknown routes', async () => {
    const res = await request(app).get('/api/v1/no-such-route');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: { code: 'NOT_FOUND', message: expect.any(String), details: {} },
    });
  });

  it('returns 404 NOT_FOUND for unknown unversioned routes', async () => {
    const res = await request(app).get('/nope');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('terminates the connection when headers are already sent — never the Express default handler', async () => {
    // Route that commits a response and then throws — errorHandler must not
    // attempt a second write NOR delegate to the default handler (which would
    // dump the raw error to stderr); it logs the sanitized shape and
    // destroys the socket.
    const miniApp = express();
    miniApp.get('/partial', (_req, res) => {
      res.status(200).set('Content-Type', 'text/plain').flushHeaders();
      res.write('partial');
      throw new Error('boom after headers');
    });
    miniApp.use(errorHandler);

    await expect(request(miniApp).get('/partial')).rejects.toThrow(
      /aborted|socket hang up|ECONNRESET/i,
    );
  });
});

describe('HTTP 500 — non-AppError regression suite', () => {
  it('unhandled route error → INTERNAL_ERROR contract, no internals, logged once sanitized', async () => {
    const CANARY = `secret-marker-${Date.now()}`;
    const spy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const miniApp = express();
      miniApp.get('/boom', () => {
        throw new Error(`unhandled ${CANARY}`);
      });
      miniApp.use(errorHandler);

      const res = await request(miniApp).get('/boom');
      expect(res.status).toBe(500);
      expect(res.body).toEqual({
        error: { code: 'INTERNAL_ERROR', message: 'Internal server error', details: {} },
      });
      // No internals leak into the body.
      expect(JSON.stringify(res.body)).not.toContain(CANARY);

      // Logged exactly once, through the allowlisted toLogSafeError shape —
      // the raw message can never reach the log.
      expect(spy).toHaveBeenCalledTimes(1);
      const [logged] = spy.mock.calls[0]!;
      expect((logged as { err?: { name?: string } }).err?.name).toBe('Error');
      expect(JSON.stringify(logged)).not.toContain(CANARY);
    } finally {
      spy.mockRestore();
    }
  });

  it('rejected (non-Error) throw inside a route → same 500 contract', async () => {
    const spy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    try {
      const miniApp = express();
      miniApp.get('/reject', (_req, _res, next) => {
        next('stringly-typed-boom'); // non-Error rejection forwarded to the handler
      });
      miniApp.use(errorHandler);

      const res = await request(miniApp).get('/reject');
      expect(res.status).toBe(500);
      expect(res.body.error.code).toBe('INTERNAL_ERROR');
      expect(JSON.stringify(res.body)).not.toContain('stringly-typed-boom');
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
