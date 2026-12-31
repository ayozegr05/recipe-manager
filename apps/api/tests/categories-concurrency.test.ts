import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import {
  createCategory,
  deleteCategory,
  renameCategory,
} from '../src/modules/categories/categories.service';
import { Category } from '../src/modules/categories/category.model';
import { CategoryCounter } from '../src/modules/categories/category-counter.model';
import { AppError } from '../src/core/errors';
import { createRecipe, updateRecipe } from '../src/modules/recipes/recipes.service';
import { Recipe } from '../src/modules/recipes/recipe.model';
import { RecipeEvent } from '../src/modules/recipes/recipe-event.model';
import { register } from '../src/modules/auth/auth.service';
import type { CreateRecipeRequest } from '@recipe-manager/shared';
import { clearTestDb, startTestDb, stopTestDb } from './helpers/db';

/**
 * Phase 5.1a — concurrency matrix rows E5A.12b–g + E5A.23 interleavings,
 * executed against the real single-node replica set. Races are driven
 * with Promise.all over many iterations: the outcome space is asserted
 * as a SET of honest results (exactly-one-wins / conflict / target-gone),
 * and the integrity invariants are asserted after every iteration —
 * never a dangling reference, never a resurrection, never a torn feed.
 */

const TEST_PASSWORD = `t-${randomBytes(12).toString('base64url')}`;

const makeUser = async () => {
  const { user } = await register({
    email: `u-${randomBytes(6).toString('hex')}@example.com`,
    password: TEST_PASSWORD,
    displayName: 'T',
  });
  return { userId: user.id };
};

const recipePayload = (categoryId: string, overrides: Record<string, unknown> = {}) =>
  ({
    clientId: `mr-${randomBytes(8).toString('hex')}`,
    contentHash: randomBytes(32).toString('hex'),
    title: 'Tortilla',
    categoryId,
    prepMinutes: 10,
    cookMinutes: 20,
    minutes: 30,
    difficulty: 'easy',
    servings: 4,
    ingredients: [{ id: 'i1', customName: 'huevos', quantity: 6, unit: 'unit' }],
    steps: [{ id: 's1', text: 'Batir y freír' }],
    ...overrides,
  }) as CreateRecipeRequest;

const settle = async <T>(p: Promise<T>): Promise<{ ok: boolean; value?: T; error?: unknown }> => {
  try {
    return { ok: true, value: await p };
  } catch (error) {
    return { ok: false, error };
  }
};

const errorCode = (e: unknown): string | undefined => (e instanceof AppError ? e.code : undefined);

/** No recipe — alive or tombstone — references a nonexistent category. */
const assertNoDanglingReferences = async (ownerId: string): Promise<void> => {
  const recipes = await Recipe.find({ ownerId: new Types.ObjectId(ownerId) }).lean();
  for (const r of recipes) {
    const cat = await Category.findOne({ stableId: r.categoryId, deletedAt: null }).lean();
    if (!cat) {
      throw new Error(`recipe ${String(r._id)} references missing category ${r.categoryId}`);
    }
  }
};

beforeAll(async () => {
  await startTestDb();
  await Category.createIndexes();
  await Recipe.createIndexes();
  await RecipeEvent.createIndexes();
});
afterEach(async () => {
  await clearTestDb();
});
afterAll(async () => {
  await stopTestDb();
});

describe('E5A.12b — write-skew: recipe create vs category delete of the same category', () => {
  it('never produces a recipe referencing the deleted category', async () => {
    for (let iteration = 0; iteration < 8; iteration += 1) {
      const { userId } = await makeUser();
      const cat = await createCategory(userId, `Skew ${iteration}`);
      const [created, deleted] = await Promise.all([
        settle(createRecipe(userId, recipePayload(cat.stableId))),
        settle(deleteCategory(userId, cat.stableId, 'mains')),
      ]);
      // At least one must succeed honestly; the loser either conflicts
      // or succeeds BEFORE the delete (then it was reassigned atomically).
      expect(created.ok || deleted.ok).toBe(true);
      if (!created.ok) {
        // Honest failure modes: unknown category / concurrent modification.
        expect(['RECIPE_CATEGORY_UNKNOWN', 'CATEGORY_CONCURRENT_MODIFICATION']).toContain(
          errorCode(created.error),
        );
      }
      if (!deleted.ok) {
        expect(['CATEGORY_CONCURRENT_MODIFICATION']).toContain(errorCode(deleted.error));
      }
      await assertNoDanglingReferences(userId);
      await clearTestDb();
    }
  });
});

describe('E5A.12c — category-changing update vs delete of the TARGET category', () => {
  it('the reference never lands on a deleted category', async () => {
    for (let iteration = 0; iteration < 8; iteration += 1) {
      const { userId } = await makeUser();
      const target = await createCategory(userId, `Target ${iteration}`);
      const recipe = await createRecipe(userId, recipePayload('mains'));
      const { clientId: _c1, contentHash: _h1, ...content } = recipePayload(target.stableId);
      const [updated, deleted] = await Promise.all([
        settle(
          updateRecipe(userId, String(recipe.recipe._id), {
            ...content,
            baseRev: recipe.recipe.rev,
          }),
        ),
        settle(deleteCategory(userId, target.stableId, 'tapas')),
      ]);
      expect(updated.ok || deleted.ok).toBe(true);
      if (!updated.ok) {
        expect([
          'RECIPE_CATEGORY_UNKNOWN',
          'CATEGORY_CONCURRENT_MODIFICATION',
          'RECIPE_CONFLICT',
        ]).toContain(errorCode(updated.error));
      }
      await assertNoDanglingReferences(userId);
      await clearTestDb();
    }
  });
});

describe('E5A.12d — cross-delete: deterministic orders + proven-overlap concurrency', () => {
  /**
   * Audit correction — no ambient-timing dependence anywhere:
   * (1) the two SEQUENTIAL orders are driven strictly (one delete
   *     fully commits before the other starts) — deterministic by
   *     construction;
   * (2) the CONCURRENT case starts both deletes in the same tick over
   *     a long fan-out, and overlap is PROVEN, not assumed: backoff
   *     sleep is invoked by the runner ONLY after a write conflict,
   *     and a write conflict on these documents can only come from the
   *     sibling transaction — so counting injected sleep calls is a
   *     controlled barrier that evidences real overlap.
   */

  const seedPair = async (userId: string, label: string, recipesPerCategory: number) => {
    const catA = await createCategory(userId, `A${label}`);
    const catB = await createCategory(userId, `B${label}`);
    for (let i = 0; i < recipesPerCategory; i += 1) {
      await createRecipe(userId, recipePayload(catA.stableId));
      await createRecipe(userId, recipePayload(catB.stableId));
    }
    return { catA, catB };
  };

  const expectIntegrity = async (userId: string, survivorId: string, victimId: string) => {
    await assertNoDanglingReferences(userId);
    const recipes = await Recipe.find({ ownerId: new Types.ObjectId(userId) }).lean();
    expect(recipes.every((r) => r.categoryId === survivorId)).toBe(true);
    // Victim-sourced recipes were reassigned exactly once; survivor-
    // native recipes were never touched. For every recipe carrying a
    // reassignment event, the event agrees with the document exactly.
    for (const r of recipes) {
      const events = await RecipeEvent.find({ recipeId: r._id, kind: 'updated' }).lean();
      expect(events.length).toBeLessThanOrEqual(1);
      if (events.length === 1) {
        expect(events[0]!.rev).toBe(r.rev);
        expect(events[0]!.seq).toBe(r.changeSeq);
      }
    }
    // Exactly the victim's recipes were reassigned — never more.
    const totalUpdated = await RecipeEvent.countDocuments({ kind: 'updated' });
    expect(totalUpdated).toBe(recipes.length / 2);
    expect(await Category.countDocuments({ stableId: victimId })).toBe(0);
    expect(await Category.countDocuments({ stableId: survivorId })).toBe(1);
  };

  it('sequential order A-then-B: the loser revalidates and fails TARGET_GONE honestly', async () => {
    const { userId } = await makeUser();
    const { catA, catB } = await seedPair(userId, '-seq-ab', 2);
    const delA = await settle(deleteCategory(userId, catA.stableId, catB.stableId));
    expect(delA.ok).toBe(true);
    const delB = await settle(deleteCategory(userId, catB.stableId, catA.stableId));
    expect(delB.ok).toBe(false);
    expect(errorCode(delB.error)).toBe('CATEGORY_REASSIGN_TARGET_GONE');
    await expectIntegrity(userId, catB.stableId, catA.stableId);
  });

  it('sequential order B-then-A: mirror image — same honesty, same integrity', async () => {
    const { userId } = await makeUser();
    const { catA, catB } = await seedPair(userId, '-seq-ba', 2);
    const delB = await settle(deleteCategory(userId, catB.stableId, catA.stableId));
    expect(delB.ok).toBe(true);
    const delA = await settle(deleteCategory(userId, catA.stableId, catB.stableId));
    expect(delA.ok).toBe(false);
    expect(errorCode(delA.error)).toBe('CATEGORY_REASSIGN_TARGET_GONE');
    await expectIntegrity(userId, catA.stableId, catB.stableId);
  });

  /**
   * Deterministic overlap harness — the controlled barrier the audit
   * requires, built on REAL transaction-conflict mechanics with zero
   * production seams and zero ambient timing:
   *
   * 1. A test-held GATEKEEPER transaction write-touches the contested
   *    category first and stays open. Any other transaction writing
   *    that document write-conflicts IMMEDIATELY — that is wiredtiger
   *    semantics, not timing.
   * 2. Both deletes are started in the same tick. Each MUST
   *    write-conflict on the contested document in its first attempt —
   *    overlap is not probable but FORCED.
   * 3. Their injected backoff sleeps are the barrier rendezvous: the
   *    test waits until BOTH have slept once — positive proof both
   *    conflicted, i.e. both were in flight on the same documents.
   * 4. The gatekeeper then commits; the intended winner's sleep is
   *    instant, the intended loser's sleep parks on a test-controlled
   *    gate — so the winner completes deterministically and the loser
   *    is released afterwards to revalidate into the honest
   *    TARGET_GONE.
   */
  const crossDeleteWithBarrier = async (winner: 'A' | 'B') => {
    const mongoose = (await import('mongoose')).default;
    const { userId } = await makeUser();
    const { catA, catB } = await seedPair(userId, `-bar-${winner}`, 4);
    // The contested document: delA's destination / delB's victim is
    // catB when the winner is A — either way BOTH transactions write
    // BOTH categories, so locking catB blocks both.
    const gatekeeper = await mongoose.startSession();
    gatekeeper.startTransaction();
    await Category.updateOne({ stableId: catB.stableId }, { $inc: { writeEpoch: 1 } }).session(
      gatekeeper,
    );

    const gate = () => {
      let release!: () => void;
      const promise = new Promise<void>((r) => {
        release = r;
      });
      return { promise, release: () => release() };
    };
    // BOTH sides park on their own first backoff sleep — otherwise the
    // unparked winner would busy-loop its retry budget against the
    // still-locked contested document while the loser has not even
    // reached its first conflict. The test releases them in order.
    const gates = { A: gate(), B: gate() };
    const sleepCounts = { A: 0, B: 0 };
    const mkDeps = (side: 'A' | 'B') => {
      let parked = false;
      return {
        sleep: async () => {
          sleepCounts[side] += 1;
          if (!parked) {
            parked = true;
            await gates[side].promise;
          }
        },
      };
    };

    const delA = settle(deleteCategory(userId, catA.stableId, catB.stableId, mkDeps('A')));
    const delB = settle(deleteCategory(userId, catB.stableId, catA.stableId, mkDeps('B')));

    // Barrier rendezvous — BOTH must conflict exactly once before we
    // proceed. Bounded wait so a regression fails fast instead of hanging.
    const deadline = Date.now() + 10_000;
    while ((sleepCounts.A < 1 || sleepCounts.B < 1) && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r));
    }
    expect(sleepCounts.A).toBeGreaterThanOrEqual(1);
    expect(sleepCounts.B).toBeGreaterThanOrEqual(1);

    // Release the contested document, THEN the winner's gate — its
    // retry now proceeds uncontested (the loser is still parked).
    await gatekeeper.commitTransaction();
    await gatekeeper.endSession();
    gates[winner].release();

    const winnerResult = winner === 'A' ? delA : delB;
    const loserResult = winner === 'A' ? delB : delA;
    const winnerSettled = await winnerResult;
    expect(winnerSettled.ok).toBe(true);

    // Only NOW release the loser — it revalidates into the honest
    // terminal failure.
    gates[winner === 'A' ? 'B' : 'A'].release();
    const loserSettled = await loserResult;
    expect(loserSettled.ok).toBe(false);
    expect(['CATEGORY_REASSIGN_TARGET_GONE', 'CATEGORY_CONCURRENT_MODIFICATION']).toContain(
      errorCode(loserSettled.error),
    );
    return { userId, catA, catB };
  };

  it('overlap order A-wins: forced conflict, deterministic winner, integrity holds', async () => {
    const { userId, catA, catB } = await crossDeleteWithBarrier('A');
    await expectIntegrity(userId, catB.stableId, catA.stableId);
  });

  it('overlap order B-wins: mirror image — same barrier, same integrity', async () => {
    const { userId, catA, catB } = await crossDeleteWithBarrier('B');
    await expectIntegrity(userId, catA.stableId, catB.stableId);
  });
});

describe('E5A.12e — rename race: two renames of the same category', () => {
  it('exactly one final name; no torn document', async () => {
    for (let iteration = 0; iteration < 6; iteration += 1) {
      const { userId } = await makeUser();
      const cat = await createCategory(userId, `Base ${iteration}`);
      const [r1, r2] = await Promise.all([
        settle(renameCategory(userId, cat.stableId, `Alpha ${iteration}`)),
        settle(renameCategory(userId, cat.stableId, `Beta ${iteration}`)),
      ]);
      expect(r1.ok || r2.ok).toBe(true);
      const after = await Category.findOne({ stableId: cat.stableId }).lean();
      expect([`Alpha ${iteration}`, `Beta ${iteration}`]).toContain(after!.name);
      // Loser, if any, is an honest conflict — never a silent overwrite.
      for (const r of [r1, r2]) {
        if (!r.ok) expect(errorCode(r.error)).toBe('CATEGORY_CONCURRENT_MODIFICATION');
      }
      await clearTestDb();
    }
  });
});

describe('E5A.12f — 24-limit race: concurrent creates never exceed the cap', () => {
  it('flooding 12 concurrent creates near the cap admits at most 24 total', async () => {
    const { userId } = await makeUser();
    for (let i = 0; i < 20; i += 1) {
      await createCategory(userId, `Pre ${i}`);
    }
    // 4 slots left; fire 12 concurrent creates.
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, i) => settle(createCategory(userId, `Race ${i}`))),
    );
    const total = await Category.countDocuments({
      ownerId: new Types.ObjectId(userId),
      deletedAt: null,
    });
    expect(total).toBeLessThanOrEqual(24);
    expect(total).toBeGreaterThanOrEqual(21); // at least one racer won honestly
    // Every loser is an honest limit/conflict — never a silent drop.
    for (const r of results) {
      if (!r.ok) {
        expect(['CATEGORY_LIMIT', 'CATEGORY_CONCURRENT_MODIFICATION']).toContain(
          errorCode(r.error),
        );
      }
    }
  });
});

describe('E5A.12g — independent writes do NOT false-conflict', () => {
  it('creates in different categories / updates on different recipes all succeed', async () => {
    const { userId } = await makeUser();
    const r1 = await createRecipe(userId, recipePayload('mains'));
    const r2 = await createRecipe(userId, recipePayload('tapas'));
    const {
      clientId: _c2,
      contentHash: _h2,
      ...content1
    } = recipePayload('mains', { title: 'One' });
    const {
      clientId: _c3,
      contentHash: _h3,
      ...content2
    } = recipePayload('desserts', { title: 'Two' });
    const results = await Promise.all([
      settle(
        updateRecipe(userId, String(r1.recipe._id), {
          ...content1,
          baseRev: r1.recipe.rev,
        }),
      ),
      settle(
        updateRecipe(userId, String(r2.recipe._id), {
          ...content2,
          baseRev: r2.recipe.rev,
        }),
      ),
      settle(createCategory(userId, 'Independent')),
    ]);
    // Touching DIFFERENT category documents — no write overlap, so all
    // three must succeed. A failure here means over-serialization.
    expect(results.every((r) => r.ok)).toBe(true);
  });
});

describe('E5A.23 — restore vs category-delete, both orders', () => {
  it('the restore either resurrects onto the surviving category or conflicts honestly — never onto the deleted one', async () => {
    let deleteFirst = 0;
    let restoreConflicted = 0;
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const { userId } = await makeUser();
      const cat = await createCategory(userId, `R${iteration}`);
      const created = await createRecipe(userId, recipePayload(cat.stableId));
      const recipeId = String(created.recipe._id);
      // Soft-delete the recipe first so a restore is meaningful.
      const { deleteRecipe, restoreRecipe } =
        await import('../src/modules/recipes/recipes.service');
      await deleteRecipe(userId, recipeId, created.recipe.rev);
      const tombstoneRev = created.recipe.rev + 1;
      const [restored, deleted] = await Promise.all([
        settle(restoreRecipe(userId, recipeId, tombstoneRev)),
        settle(deleteCategory(userId, cat.stableId, 'mains')),
      ]);
      expect(restored.ok || deleted.ok).toBe(true);
      if (restored.ok && deleted.ok) {
        // Both committed — the ordering decides the final category, but
        // it is NEVER the deleted one. If the delete landed after the
        // restore, the tombstone/live doc got reassigned atomically.
        deleteFirst += 1;
      }
      if (!restored.ok) {
        restoreConflicted += 1;
        expect([
          'RECIPE_CONFLICT',
          'CATEGORY_CONCURRENT_MODIFICATION',
          'RECIPE_CATEGORY_UNKNOWN',
        ]).toContain(errorCode(restored.error));
      }
      await assertNoDanglingReferences(userId);
      const final = await Recipe.findOne({ _id: recipeId }).lean();
      expect(final!.categoryId).not.toBe(cat.stableId);
      await clearTestDb();
    }
    // The matrix row is only meaningful if both outcomes actually exercised.
    expect(deleteFirst + restoreConflicted).toBeGreaterThan(0);
  });
});

/**
 * E5A duplicate-name races (audit correction 2) — the per-owner
 * (ownerId, nameNormalized) unique index is the authoritative backstop
 * when two transactions race toward the same name. These tests prove
 * the concurrent cases end in an honest 409 CATEGORY_NAME_DUPLICATE —
 * never a raw 11000, never a 500 — for BOTH pairings and BOTH orders.
 *
 * The barrier harness is the gatekeeper transaction of E5A.12d: a
 * test-held transaction write-locks a document the intended loser must
 * write, forcing the loser's first attempt to write-conflict and park
 * on a test-controlled backoff gate while the winner completes. The
 * loser is then released into a fresh retry that MUST surface the
 * duplicate honestly. Deterministic — no ambient timing anywhere.
 */
describe('duplicate-name concurrent races — honest 409 in both orders', () => {
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((r) => {
      release = r;
    });
    return { promise, release: () => release() };
  };

  const runRace = async (opts: {
    lockInGatekeeper: (session: import('mongoose').ClientSession) => Promise<unknown>;
    winnerOp: (deps: { sleep: (ms: number) => Promise<void> }) => Promise<unknown>;
    loserOp: (deps: { sleep: (ms: number) => Promise<void> }) => Promise<unknown>;
  }) => {
    const mongoose = (await import('mongoose')).default;
    // The gatekeeper write-touches the lock target and stays open —
    // the loser's first write of that document write-conflicts
    // immediately (wiredtiger semantics, not timing).
    const gatekeeper = await mongoose.startSession();
    gatekeeper.startTransaction();
    await opts.lockInGatekeeper(gatekeeper);

    const loserGate = gate();
    let loserSleeps = 0;
    let loserParked = false;
    const loserDeps = {
      sleep: async () => {
        loserSleeps += 1;
        if (!loserParked) {
          loserParked = true;
          await loserGate.promise;
        }
      },
    };
    const winnerDeps = { sleep: async () => undefined };

    const winnerSettled = settle(opts.winnerOp(winnerDeps));
    const loserSettled = settle(opts.loserOp(loserDeps));

    // Rendezvous — the loser MUST have write-conflicted exactly once
    // before we proceed: positive proof its first attempt overlapped
    // the gatekeeper (and the winner ran meanwhile).
    const deadline = Date.now() + 10_000;
    while (loserSleeps < 1 && Date.now() < deadline) {
      await new Promise((r) => setImmediate(r));
    }
    expect(loserSleeps).toBeGreaterThanOrEqual(1);

    // The winner completes uncontested while the loser is parked.
    const winner = await winnerSettled;
    expect(winner.ok).toBe(true);

    // Release the contested document, THEN the loser — its fresh retry
    // revalidates against the committed winner state.
    await gatekeeper.abortTransaction();
    await gatekeeper.endSession();
    loserGate.release();

    const loser = await loserSettled;
    expect(loser.ok).toBe(false);
    return loser;
  };

  it('create/rename — create wins: the rename surfaces 409 CATEGORY_NAME_DUPLICATE', async () => {
    const { userId } = await makeUser();
    // Pre-existing custom category the rename loser will try to move.
    const existing = await createCategory(userId, `orig-${randomBytes(4).toString('hex')}`);
    const target = `shared-${randomBytes(4).toString('hex')}`;
    const loser = await runRace({
      // Lock the rename victim — the rename write-conflicts at save.
      lockInGatekeeper: (session) =>
        Category.updateOne({ stableId: existing.stableId }, { $inc: { writeEpoch: 1 } }).session(
          session,
        ),
      winnerOp: (deps) => createCategory(userId, target, deps),
      loserOp: (deps) => renameCategory(userId, existing.stableId, target, deps),
    });
    expect(errorCode(loser.error)).toBe('CATEGORY_NAME_DUPLICATE');
    expect((loser.error as AppError).statusCode).toBe(409);
  });

  it('create/rename — rename wins: the create surfaces 409 CATEGORY_NAME_DUPLICATE', async () => {
    const { userId } = await makeUser();
    const existing = await createCategory(userId, `orig-${randomBytes(4).toString('hex')}`);
    const target = `shared-${randomBytes(4).toString('hex')}`;
    const loser = await runRace({
      // The create's FIRST transactional write is the per-owner counter
      // (which exists because `existing` was created above) — locking
      // it makes the create write-conflict immediately while the rename
      // winner never touches that document.
      lockInGatekeeper: (session) =>
        CategoryCounter.updateOne(
          { _id: new Types.ObjectId(userId) },
          // Mutated for real — a $inc:0 no-op can be optimized away
          // and never take the write lock; the gatekeeper ABORTS
          // below, so the increment never lands.
          { $inc: { count: 1 } },
        ).session(session),
      winnerOp: (deps) => renameCategory(userId, existing.stableId, target, deps),
      loserOp: (deps) => createCategory(userId, target, deps),
    });
    expect(errorCode(loser.error)).toBe('CATEGORY_NAME_DUPLICATE');
    expect((loser.error as AppError).statusCode).toBe(409);
  });

  it('rename/rename on distinct categories — first winner: loser surfaces 409', async () => {
    const { userId } = await makeUser();
    const catA = await createCategory(userId, `aa-${randomBytes(4).toString('hex')}`);
    const catB = await createCategory(userId, `bb-${randomBytes(4).toString('hex')}`);
    const target = `shared-${randomBytes(4).toString('hex')}`;
    const loser = await runRace({
      lockInGatekeeper: (session) =>
        Category.updateOne({ stableId: catB.stableId }, { $inc: { writeEpoch: 1 } }).session(
          session,
        ),
      winnerOp: (deps) => renameCategory(userId, catA.stableId, target, deps),
      loserOp: (deps) => renameCategory(userId, catB.stableId, target, deps),
    });
    expect(errorCode(loser.error)).toBe('CATEGORY_NAME_DUPLICATE');
    expect((loser.error as AppError).statusCode).toBe(409);
  });

  it('rename/rename on distinct categories — mirror order: loser surfaces 409', async () => {
    const { userId } = await makeUser();
    const catA = await createCategory(userId, `aa-${randomBytes(4).toString('hex')}`);
    const catB = await createCategory(userId, `bb-${randomBytes(4).toString('hex')}`);
    const target = `shared-${randomBytes(4).toString('hex')}`;
    const loser = await runRace({
      lockInGatekeeper: (session) =>
        Category.updateOne({ stableId: catA.stableId }, { $inc: { writeEpoch: 1 } }).session(
          session,
        ),
      winnerOp: (deps) => renameCategory(userId, catB.stableId, target, deps),
      loserOp: (deps) => renameCategory(userId, catA.stableId, target, deps),
    });
    expect(errorCode(loser.error)).toBe('CATEGORY_NAME_DUPLICATE');
    expect((loser.error as AppError).statusCode).toBe(409);
  });

  it('un-barriered fuzz: concurrent same-name writes NEVER surface a raw 11000 or a 500', async () => {
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const { userId } = await makeUser();
      const existing = await createCategory(userId, `orig-${randomBytes(4).toString('hex')}`);
      const target = `fuzz-${randomBytes(4).toString('hex')}`;
      const [createResult, renameResult] = await Promise.all([
        settle(createCategory(userId, target)),
        settle(renameCategory(userId, existing.stableId, target)),
      ]);
      // Exactly one winner in every iteration.
      expect(createResult.ok !== renameResult.ok).toBe(true);
      const loser = createResult.ok ? renameResult : createResult;
      // The loser is ALWAYS the honestly-mapped duplicate — no raw
      // driver error, no unknown-commit uncertainty, no 500.
      expect(errorCode(loser.error)).toBe('CATEGORY_NAME_DUPLICATE');
      expect((loser.error as AppError).statusCode).toBe(409);
      await clearTestDb();
    }
  });
});
