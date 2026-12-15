import {
  authTokensSchema,
  displayNameSchema,
  emailSchema,
  loginRequestSchema,
  logoutRequestSchema,
  passwordSchema,
  refreshRequestSchema,
  refreshTokenSchema,
  registerRequestSchema,
} from '../src/schemas/auth';

describe('auth schemas', () => {
  it('normalizes email (trim + lowercase)', () => {
    expect(emailSchema.parse('  User@Example.COM ')).toBe('user@example.com');
  });

  it.each(['not-an-email', 'a@b', 'x'.repeat(260) + '@x.com'])('rejects invalid email %s', (v) => {
    expect(emailSchema.safeParse(v).success).toBe(false);
  });

  it.each(['123456789', 'x'.repeat(129)])('rejects out-of-bounds password %s', (v) => {
    expect(passwordSchema.safeParse(v).success).toBe(false);
  });
  it('accepts a 10-char password', () => {
    expect(passwordSchema.parse('x'.repeat(10))).toHaveLength(10);
  });

  it.each(['', '   ', 'x'.repeat(81)])('rejects invalid displayName %s', (v) => {
    expect(displayNameSchema.safeParse(v).success).toBe(false);
  });

  it('validates a register request', () => {
    const req = registerRequestSchema.parse({
      email: 'a@b.com',
      password: 'x'.repeat(10),
      displayName: 'Ayoze',
    });
    expect(req.email).toBe('a@b.com');
  });

  it('validates a login request', () => {
    expect(
      loginRequestSchema.safeParse({ email: 'a@b.com', password: 'p'.repeat(10) }).success,
    ).toBe(true);
  });

  const goodToken = 'abcdef0123456789abcdef01.' + 's'.repeat(43);
  it('accepts the {sid}.{secret} refresh token shape', () => {
    expect(refreshTokenSchema.parse(goodToken)).toBe(goodToken);
    expect(refreshRequestSchema.safeParse({ refreshToken: goodToken }).success).toBe(true);
    expect(logoutRequestSchema.safeParse({ refreshToken: goodToken }).success).toBe(true);
  });

  it.each(['plain-token', 'xyz.' + 's'.repeat(43), 'abcdef0123456789abcdef01.', 'a.b'])(
    'rejects malformed refresh token %s',
    (v) => {
      expect(refreshTokenSchema.safeParse(v).success).toBe(false);
    },
  );

  it('validates the token-pair response shape', () => {
    expect(
      authTokensSchema.safeParse({ accessToken: 'jwt', refreshToken: goodToken }).success,
    ).toBe(true);
  });
});
