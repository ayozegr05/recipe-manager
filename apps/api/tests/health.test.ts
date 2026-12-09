import { healthResponseSchema } from '@recipe-manager/shared';
import request from 'supertest';
import { app } from '../src/app';

describe('GET /health', () => {
  it('returns 200 with a contract-valid payload', async () => {
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(() => healthResponseSchema.parse(res.body)).not.toThrow();
    expect(res.body.status).toBe('ok');
    expect(res.body.service).toBe('recipe-manager-api');
  });
});
