import {
  categoriesPartitionKey,
  createCategoriesCacheStore,
  type CachedCategory,
} from '../categories-store';
import { MemStore } from '@/test-utils/mem-store';

/**
 * E5B store-level rows — the durable cache seam in isolation:
 * validation fail-closed (E5B.4/E5B.7-adjacent), owner partitioning
 * (E5B.2), atomic single-write commits (E5B.9), generation claims.
 */

const cat = (stableId: string, name: string): CachedCategory => ({
  stableId,
  name,
  updatedAt: '2027-01-15T08:00:00.000Z',
});

const OWNER_A = 'a'.repeat(24);
const OWNER_B = 'b'.repeat(24);

describe('categories cache store', () => {
  it('empty partition reads as empty; persisted catalog round-trips validated', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    expect((await store.load(OWNER_A)).status).toBe('empty');

    store.claim(OWNER_A);
    const items = [cat('uuid-1', 'Picoteo'), cat('uuid-2', 'Café con té')];
    const ok = await store.persist(OWNER_A, items, () => true);
    expect(ok).toBe(true);

    const read = await store.load(OWNER_A);
    expect(read.status).toBe('ready');
    expect(read.items).toEqual(items);
  });

  it('E5B.2 — owner partitions are byte-isolated: A customs invisible to B', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    await store.persist(OWNER_A, [cat('uuid-1', 'Secretos de A')], () => true);

    expect((await store.load(OWNER_B)).status).toBe('empty');
    // The keys themselves are distinct partitions.
    expect(categoriesPartitionKey(OWNER_A)).not.toBe(categoriesPartitionKey(OWNER_B));
  });

  it('E5B.4 — corrupt payloads read fail-closed: never fabricated entries, never a throw', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    const key = categoriesPartitionKey(OWNER_A);

    const garbage = [
      'not json at all',
      '{"version":99,"items":[]}', // wrong version
      '{"version":1,"items":[{"stableId":"","name":"x","updatedAt":"2027-01-15T08:00:00.000Z"}]}', // empty stableId
      '{"version":1,"items":[{"stableId":"ok","name":"","updatedAt":"2027-01-15T08:00:00.000Z"}]}', // empty name
      '{"version":1,"items":[{"stableId":"ok","name":"x","updatedAt":"no date"}]}', // bad date
      `{"version":1,"items":[{"stableId":"${'y'.repeat(65)}","name":"x","updatedAt":"2027-01-15T08:00:00.000Z"}]}`, // overlong id
    ];
    for (const payload of garbage) {
      mem.map.set(key, payload);
      const read = await store.load(OWNER_A);
      expect(read.status).toBe('corrupt');
      expect(read.items).toEqual([]);
    }
  });

  it('E5B.4 — a thrown read is typed error, never a crash', async () => {
    const mem = new MemStore(new Map());
    mem.map.set(categoriesPartitionKey(OWNER_A), '{"version":1,"items":[]}');
    mem.failNext('get');
    const store = createCategoriesCacheStore({ storage: mem });
    expect((await store.load(OWNER_A)).status).toBe('error');
  });

  it('a hung read degrades to typed timeout inside the bound', async () => {
    const mem = new MemStore(new Map());
    mem.holdAlways('get', categoriesPartitionKey(OWNER_A));
    const store = createCategoriesCacheStore({ storage: mem });
    const started = Date.now();
    const read = await store.load(OWNER_A);
    expect(read.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(5_000);
    mem.release();
  });

  it('E5B.9 — the commit is ONE atomic setItem of the whole catalog', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    const before = mem.ops.filter((o) => o.startsWith('set:')).length;
    await store.persist(
      OWNER_A,
      [cat('uuid-1', 'A'), cat('uuid-2', 'B'), cat('uuid-3', 'C')],
      () => true,
    );
    const writes = mem.ops.filter((o) => o.startsWith('set:')).length - before;
    // Exactly one write for a multi-entry catalog — readers can never
    // observe a half-written list.
    expect(writes).toBe(1);
  });

  it('a persist whose isLive oracle fails inside the lock commits zero bytes', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    const before = mem.ops.filter((o) => o.startsWith('set:')).length;
    const ok = await store.persist(OWNER_A, [cat('uuid-1', 'A')], () => false);
    expect(ok).toBe(false);
    expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBe(before);
  });

  it('a generation without the partition claim commits zero bytes', async () => {
    const mem = new MemStore(new Map());
    const storeA = createCategoriesCacheStore({ storage: mem });
    const storeB = createCategoriesCacheStore({ storage: mem });
    // B claims the partition AFTER A — A is now the stale generation.
    storeA.claim(OWNER_A);
    storeB.claim(OWNER_A);
    const before = mem.ops.filter((o) => o.startsWith('set:')).length;
    const ok = await storeA.persist(OWNER_A, [cat('uuid-1', 'Stale')], () => true);
    expect(ok).toBe(false);
    expect(mem.ops.filter((o) => o.startsWith('set:')).length).toBe(before);
    // The live generation writes fine.
    const okB = await storeB.persist(OWNER_A, [cat('uuid-1', 'Live')], () => true);
    expect(okB).toBe(true);
  });

  it('a persist storage failure returns false honestly — never a throw', async () => {
    const mem = new MemStore(new Map());
    const store = createCategoriesCacheStore({ storage: mem });
    store.claim(OWNER_A);
    mem.failNext('set');
    const ok = await store.persist(OWNER_A, [cat('uuid-1', 'A')], () => true);
    expect(ok).toBe(false);
  });
});
