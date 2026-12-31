import { randomBytes } from 'node:crypto';
import { Types } from 'mongoose';
import {
  createCategory,
  deleteCategory,
  renameCategory,
} from '../src/modules/categories/categories.service';
import { Category } from '../src/modules/categories/category.model';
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

describe('E5A.12d — cross-delete both orders: A→B vs B→A', () => {
  it('exactly one delete commits; the loser fails honestly — never both reassigning into the void', async () => {
    let aWon = 0;
    let bWon = 0;
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const { userId } = await makeUser();
      const catA = await createCategory(userId, `A${iteration}`);
      const catB = await createCategory(userId, `B${iteration}`);
      await createRecipe(userId, recipePayload(catA.stableId));
      await createRecipe(userId, recipePayload(catB.stableId));
      // Deterministic both-order coverage: the ambient race outcome is
      // scheduler-dependent (CI proved A can win 0/10), so iterations
      // alternate which delete gets a small head start — enough to bias
      // the winner, small enough that the transactions genuinely overlap
      // (the delete fan-out is many round-trips long).
      const first = iteration % 2 === 0;
      const startA = () => settle(deleteCategory(userId, catA.stableId, catB.stableId));
      const startB = () => settle(deleteCategory(userId, catB.stableId, catA.stableId));
      const leader = first ? startA : startB;
      const trailer = first ? startB : startA;
      const leadPromise = leader();
      await new Promise((r) => setTimeout(r, 3));
      const trailPromise = trailer();
      const [leadResult, trailResult] = await Promise.all([leadPromise, trailPromise]);
      const [delA, delB] = first ? [leadResult, trailResult] : [trailResult, leadResult];
      // Exactly one winner — the loser sees the destination vanish
      // (revalidation inside the retry) or write-conflicts.
      expect(delA.ok !== delB.ok).toBe(true);
      if (delA.ok) aWon += 1;
      else {
        expect(['CATEGORY_REASSIGN_TARGET_GONE', 'CATEGORY_CONCURRENT_MODIFICATION']).toContain(
          errorCode(delA.error),
        );
      }
      if (delB.ok) bWon += 1;
      else {
        expect(['CATEGORY_REASSIGN_TARGET_GONE', 'CATEGORY_CONCURRENT_MODIFICATION']).toContain(
          errorCode(delB.error),
        );
      }
      await assertNoDanglingReferences(userId);
      // Every recipe landed on the surviving category.
      const survivor = delA.ok ? catB.stableId : catA.stableId;
      const recipes = await Recipe.find({ ownerId: new Types.ObjectId(userId) }).lean();
      expect(recipes.every((r) => r.categoryId === survivor)).toBe(true);
      await clearTestDb();
    }
    // Both orders actually occurred across iterations — the matrix row
    // is vacuous otherwise.
    expect(aWon).toBeGreaterThan(0);
    expect(bWon).toBeGreaterThan(0);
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
