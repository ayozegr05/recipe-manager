import { envSchema } from '../src/core/config';

describe('env config', () => {
  it('applies defaults on an empty environment', () => {
    const config = envSchema.parse({});
    expect(config.PORT).toBe(3000);
    expect(config.NODE_ENV).toBe('development');
  });

  it('coerces a string PORT to number', () => {
    expect(envSchema.parse({ PORT: '8080' }).PORT).toBe(8080);
  });

  it.each([{ PORT: 'abc' }, { PORT: '0' }, { PORT: '70000' }, { NODE_ENV: 'staging' }])(
    'rejects invalid env %o',
    (env) => {
      expect(envSchema.safeParse(env).success).toBe(false);
    },
  );

  it('accepts a valid MONGODB_URI', () => {
    const cfg = envSchema.parse({ MONGODB_URI: 'mongodb://localhost:27017/recipme' });
    expect(cfg.MONGODB_URI).toBe('mongodb://localhost:27017/recipme');
  });

  it.each([
    [{ MONGODB_URI: 'not-a-url' }],
    [{ MONGODB_URI: 'mongodb://unclosed[' }],
    [{ JWT_SECRET: 'short' }],
    [{ JWT_SECRET: 'x'.repeat(31) }],
  ])('rejects insecure database/secret config %o', (env) => {
    expect(envSchema.safeParse(env).success).toBe(false);
  });

  it('accepts a ≥32-char JWT_SECRET and leaves it optional', () => {
    expect(envSchema.parse({ JWT_SECRET: 's'.repeat(32) }).JWT_SECRET).toBe('s'.repeat(32));
    expect(envSchema.parse({}).JWT_SECRET).toBeUndefined();
  });
});
