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
});
