import { healthResponseSchema, recipeDifficultySchema } from '../src';

describe('healthResponseSchema', () => {
  it('accepts a valid health response', () => {
    const result = healthResponseSchema.safeParse({
      status: 'ok',
      service: 'api',
      version: '0.0.0',
      timestamp: new Date().toISOString(),
    });
    expect(result.success).toBe(true);
  });

  it.each([
    [
      'wrong status',
      { status: 'down', service: 'api', version: '1', timestamp: new Date().toISOString() },
    ],
    ['missing field', { status: 'ok', service: 'api' }],
    ['bad timestamp', { status: 'ok', service: 'api', version: '1', timestamp: 'not-a-date' }],
  ])('rejects %s', (_label, payload) => {
    expect(healthResponseSchema.safeParse(payload).success).toBe(false);
  });
});

describe('recipeDifficultySchema', () => {
  it('accepts known difficulties and rejects others', () => {
    expect(recipeDifficultySchema.safeParse('easy').success).toBe(true);
    expect(recipeDifficultySchema.safeParse('extreme').success).toBe(false);
  });
});
