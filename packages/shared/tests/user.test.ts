import { publicUserSchema, updateUserRequestSchema } from '../src/schemas/user';

const pub = {
  id: '507f1f77bcf86cd799439011',
  email: 'a@b.com',
  displayName: 'Ayoze',
  locale: 'es',
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

describe('public user schema', () => {
  it('accepts a complete public user', () => {
    expect(
      publicUserSchema.parse({ ...pub, avatarUrl: 'https://cdn.example.com/a.png' }).avatarUrl,
    ).toBeDefined();
  });
  it('accepts a user without avatar', () => {
    expect(publicUserSchema.parse(pub).avatarUrl).toBeUndefined();
  });
  it.each([
    [{ ...pub, id: '' }],
    [{ ...pub, email: 'not-an-email' }],
    [{ ...pub, displayName: '' }],
    [{ ...pub, locale: 'x' }],
    [{ ...pub, createdAt: 'not-a-date' }],
  ])('rejects invalid field %o', (doc) => {
    expect(publicUserSchema.safeParse(doc).success).toBe(false);
  });
});

describe('updateUserRequestSchema', () => {
  it('requires at least one field', () => {
    expect(updateUserRequestSchema.safeParse({}).success).toBe(false);
    expect(updateUserRequestSchema.safeParse({ displayName: 'New' }).success).toBe(true);
    expect(updateUserRequestSchema.safeParse({ locale: 'en' }).success).toBe(true);
  });
});
