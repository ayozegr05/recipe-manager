import request from 'supertest';

// Capture every line pino writes, using the REAL loggerOptions so the
// redaction paths under test are the production ones.
const mockLogLines: string[] = [];

jest.mock('../src/core/logger', () => {
  const { pino } = jest.requireActual<typeof import('pino')>('pino');
  const actual = jest.requireActual<typeof import('../src/core/logger')>('../src/core/logger');
  return {
    loggerOptions: actual.loggerOptions,
    serializeRequest: actual.serializeRequest,
    logger: pino(actual.loggerOptions, {
      write: (line: string) => {
        mockLogLines.push(line);
      },
    }),
  };
});

// Imported after the mock so pino-http + errorHandler pick up the
// capturing logger.
import { app } from '../src/app';

const allLogs = () => mockLogLines.join('');

describe('logging security', () => {
  it('never emits the Authorization header in request logs', async () => {
    const res = await request(app).get('/health').set('Authorization', 'Bearer secret-jwt-123');
    expect(res.status).toBe(200);

    // The req serializer emits only allowlisted transport metadata —
    // the header isn't merely redacted, it never reaches the log line.
    expect(allLogs()).not.toContain('secret-jwt-123');
    expect(allLogs()).not.toContain('authorization');
  });

  it('redacts Cookie and Set-Cookie headers', async () => {
    const res = await request(app).get('/health').set('Cookie', 'session=abc123; other=x');
    expect(res.status).toBe(200);

    expect(allLogs()).not.toContain('abc123');
  });

  it('does not log the raw body of a malformed-JSON error', async () => {
    const res = await request(app)
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send('{"api_key": "supersecret-payload-987"');

    expect(res.status).toBe(400);
    // The warn-level client-error log carries only sanitized fields —
    // the body-parser error type, never err.body (the raw payload).
    expect(allLogs()).toContain('entity.parse.failed');
    expect(allLogs()).not.toContain('supersecret-payload-987');
  });
});
