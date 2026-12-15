import { User, toPublicUser } from '../src/modules/users/user.model';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

const base = {
  email: 'user@example.com',
  passwordHash: 'x'.repeat(60),
  displayName: 'Test User',
};

beforeAll(async () => {
  await startTestDb();
  await User.createIndexes();
});
afterEach(clearTestDb);
afterAll(stopTestDb);

describe('User model', () => {
  it('persists a valid user with defaults', async () => {
    const user = await User.create(base);
    expect(user.locale).toBe('es');
    expect(user.deletedAt).toBeNull();
    expect(user.createdAt).toBeInstanceOf(Date);
    expect(user.updatedAt).toBeInstanceOf(Date);
  });

  it('normalizes email to lowercase and trims it', async () => {
    const user = await User.create({ ...base, email: '  User@Example.COM ' });
    expect(user.email).toBe('user@example.com');
  });

  it('enforces the unique email index on a normalized duplicate', async () => {
    await User.create(base);
    await expect(User.create({ ...base, email: 'USER@example.com' })).rejects.toMatchObject({
      code: 11000,
    });
  });

  it('lets exactly one writer win a concurrent duplicate insert', async () => {
    const results = await Promise.allSettled([User.create(base), User.create({ ...base })]);
    const succeeded = results.filter((r) => r.status === 'fulfilled');
    const failed = results.filter((r) => r.status === 'rejected');
    expect(succeeded).toHaveLength(1);
    expect(failed).toHaveLength(1);
    expect((failed[0] as PromiseRejectedResult).reason).toMatchObject({ code: 11000 });
    expect(await User.countDocuments({ email: base.email })).toBe(1);
  });

  const invalidUsers: [Record<string, unknown>, string][] = [
    [{ ...base, email: undefined }, 'email'],
    [{ ...base, passwordHash: undefined }, 'passwordHash'],
    [{ ...base, displayName: undefined }, 'displayName'],
    [{ ...base, displayName: '' }, 'displayName'],
    [{ ...base, displayName: 'x'.repeat(81) }, 'displayName'],
  ];
  it.each(invalidUsers)('rejects a missing/invalid required field: %o', async (doc, field) => {
    await expect(User.create(doc as never)).rejects.toThrow(
      expect.objectContaining({ name: 'ValidationError' }),
    );
    void field;
  });

  it('does not return passwordHash by default (select: false)', async () => {
    await User.create(base);
    const found = await User.findOne({ email: base.email });
    expect(found?.passwordHash).toBeUndefined();
    const withHash = await User.findOne({ email: base.email }).select('+passwordHash');
    expect(withHash?.passwordHash).toBe(base.passwordHash);
  });

  it('serializes to JSON without passwordHash or __v', async () => {
    const user = await User.create(base);
    const json = user.toJSON() as Record<string, unknown>;
    expect(json.passwordHash).toBeUndefined();
    expect(json.__v).toBeUndefined();
  });

  it('toPublicUser exposes only the public contract', async () => {
    const user = await User.create(base);
    const pub = toPublicUser(user);
    expect(pub).toEqual({
      id: user._id.toString(),
      email: base.email,
      displayName: base.displayName,
      locale: 'es',
      createdAt: user.createdAt.toISOString(),
      updatedAt: user.updatedAt.toISOString(),
    });
    expect(pub).not.toHaveProperty('passwordHash');
    expect(pub).not.toHaveProperty('deletedAt');
  });
});
