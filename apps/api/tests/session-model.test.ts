import type { Types } from 'mongoose';
import { PREVIOUS_HASHES_LIMIT, Session } from '../src/modules/auth/session.model';
import { User } from '../src/modules/users/user.model';
import { startTestDb, stopTestDb } from './helpers/db';

let userId: Types.ObjectId;

const inThirtyDays = () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
const sessionBase = () => ({
  userId,
  tokenHash: 'a'.repeat(64),
  rotatedAt: new Date(),
  expiresAt: inThirtyDays(),
});

beforeAll(async () => {
  await startTestDb();
  await Session.createIndexes();
  const user = await User.create({
    email: 'owner@example.com',
    passwordHash: 'x'.repeat(60),
    displayName: 'Owner',
  });
  userId = user._id;
});
afterEach(async () => {
  await Session.deleteMany({});
});
afterAll(stopTestDb);

describe('Session model', () => {
  it('persists a valid session family document', async () => {
    const s = await Session.create(sessionBase());
    expect(s.userId.toString()).toBe(userId.toString());
    expect(s.previousHashes).toEqual([]);
    expect(s.revokedAt).toBeNull();
    expect(s.revokedReason).toBeNull();
    expect(s.createdAt).toBeInstanceOf(Date);
  });

  const invalidDocs: Record<string, unknown>[] = [
    { ...sessionBase(), userId: undefined },
    { ...sessionBase(), tokenHash: undefined },
    { ...sessionBase(), rotatedAt: undefined },
    { ...sessionBase(), expiresAt: undefined },
    { ...sessionBase(), revokedReason: 'made_up' },
  ];
  it.each(invalidDocs)('rejects a missing/invalid field: %o', async (doc) => {
    await expect(Session.create(doc as never)).rejects.toThrow();
  });

  it('keeps required indexes (userId, tokenHash, TTL on expiresAt)', async () => {
    const indexes = await Session.collection.indexes();
    const keys = indexes.map((i) => i.key);
    expect(keys).toContainEqual({ userId: 1 });
    expect(keys).toContainEqual({ tokenHash: 1 });
    const ttl = indexes.find((i) => i.expireAfterSeconds === 0);
    expect(ttl?.key).toEqual({ expiresAt: 1 });
  });

  it('enforces the bounded previousHashes history', async () => {
    const tooMany = Array.from({ length: PREVIOUS_HASHES_LIMIT + 1 }, (_, i) => ({
      hash: `hash-${i}`,
      rotatedAt: new Date(),
    }));
    await expect(Session.create({ ...sessionBase(), previousHashes: tooMany })).rejects.toThrow(
      /bounded to 10/,
    );
    const atLimit = tooMany.slice(0, PREVIOUS_HASHES_LIMIT);
    const s = await Session.create({ ...sessionBase(), previousHashes: atLimit });
    expect(s.previousHashes).toHaveLength(PREVIOUS_HASHES_LIMIT);
  });

  it('supports the rotation $push + $slice update shape (bounded)', async () => {
    const s = await Session.create(sessionBase());
    for (let i = 0; i < PREVIOUS_HASHES_LIMIT + 3; i++) {
      await Session.findOneAndUpdate(
        { _id: s._id },
        {
          $push: {
            previousHashes: {
              $each: [{ hash: `rot-${i}`, rotatedAt: new Date() }],
              $slice: -PREVIOUS_HASHES_LIMIT,
            },
          },
        },
      );
    }
    const reloaded = await Session.findById(s._id);
    expect(reloaded?.previousHashes).toHaveLength(PREVIOUS_HASHES_LIMIT);
    expect(reloaded?.previousHashes.at(-1)?.hash).toBe(`rot-${PREVIOUS_HASHES_LIMIT + 2}`);
    expect(reloaded?.previousHashes.at(0)?.hash).toBe('rot-3'); // oldest dropped
  });

  it('serializes to JSON without tokenHash or previousHashes', async () => {
    const s = await Session.create({
      ...sessionBase(),
      previousHashes: [{ hash: 'h1', rotatedAt: new Date() }],
    });
    const json = s.toJSON() as Record<string, unknown>;
    expect(json.tokenHash).toBeUndefined();
    expect(json.previousHashes).toBeUndefined();
    expect(json.__v).toBeUndefined();
  });

  it('accepts every documented revokedReason and rejects others', async () => {
    for (const reason of ['logout', 'user_revoked', 'reuse_detected', 'user_deleted'] as const) {
      const s = await Session.create({
        ...sessionBase(),
        revokedAt: new Date(),
        revokedReason: reason,
      });
      expect(s.revokedReason).toBe(reason);
      await Session.deleteMany({});
    }
  });
});
