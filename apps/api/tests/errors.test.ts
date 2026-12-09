import express from 'express';
import request from 'supertest';
import { app } from '../src/app';
import { errorHandler } from '../src/core/errors';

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

  it('delegates to the Express default handler when headers are already sent', async () => {
    // Route that commits a response and then throws — errorHandler must not
    // attempt a second write; the default handler terminates the connection
    // instead of corrupting the in-flight response.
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
