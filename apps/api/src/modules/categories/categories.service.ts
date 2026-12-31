import { randomUUID } from 'node:crypto';
import { Types, type ClientSession } from 'mongoose';
import { SEED_CATEGORY_IDS } from '@recipe-manager/shared';
import { AppError } from '../../core/errors';
import { Recipe } from '../recipes/recipe.model';
import { RecipeSeqCounter } from '../recipes/counter.model';
import { RecipeEvent } from '../recipes/recipe-event.model';
import { Category, toPublicCategory, type CategoryDocument } from './category.model';
import { CategoryCounter } from './category-counter.model';
import { SEED_NAME_KEYS, normalizeCategoryName } from './seed';
import { RetryableTransactionError, runManualTransaction, type TxRunnerDeps } from './transactions';

/**
 * Categories service (Phase 5.1a, design §3.2/§3.2a). Every mutation
 * runs inside the manual-control transaction runner (§3.2b v5) —
 * logical budget of 5, scheduling deadline, body/commit error
 * separation.
 *
 * Integrity invariant: NO recipe document — alive or soft-deleted —
 * may ever reference a nonexistent category at rest. The invariant is
 * inductive: seeds always exist; creates validate+touch inside the
 * commit transaction; deletes reassign every referencing document
 * (tombstones included) atomically first.
 */

export const CUSTOM_CATEGORY_LIMIT = 24;

const isSeed = (stableId: string): boolean =>
  (SEED_CATEGORY_IDS as readonly string[]).includes(stableId);

const notFound = () => new AppError(404, 'CATEGORY_NOT_FOUND', 'Category not found');

// ─── Reads ──────────────────────────────────────────────────────────

/** Seeds + the caller's customs — one round-trip (design §3.2). */
export async function listCategories(ownerId: string): Promise<CategoryDocument[]> {
  return Category.find({
    deletedAt: null,
    $or: [{ ownerId: null }, { ownerId: new Types.ObjectId(ownerId) }],
  }).sort({ ownerId: 1, name: 1 });
}

/**
 * Reference validation used by recipe writes (design §3.1): a valid
 * reference is a seed stableId or the stableId of a LIVE custom owned
 * by `ownerId`. Inside a transaction the read participates in the
 * snapshot — the caller is responsible for the writeEpoch touch that
 * materializes the conflict.
 */
export async function resolveCategoryReference(
  ownerId: string,
  stableId: string,
  session?: ClientSession,
): Promise<CategoryDocument | null> {
  const query = isSeed(stableId)
    ? Category.findOne({ stableId, ownerId: null, deletedAt: null })
    : Category.findOne({ stableId, ownerId: new Types.ObjectId(ownerId), deletedAt: null });
  if (session) query.session(session);
  return query;
}

/** writeEpoch touch — the write-skew materialization write (§3.2a). */
export async function touchCategory(stableId: string, session: ClientSession): Promise<void> {
  await Category.updateOne({ stableId }, { $inc: { writeEpoch: 1 } }, { session });
}

export const categoryUnknownError = () =>
  new AppError(422, 'RECIPE_CATEGORY_UNKNOWN', 'The referenced category does not exist');

/**
 * Scoped duplicate-key translation (audit correction): ONLY a 11000
 * whose key pattern is the per-owner (ownerId, nameNormalized) unique
 * index becomes CATEGORY_NAME_DUPLICATE. stableId violations or any
 * other collection/index are never reclassified. Under concurrency the
 * snapshot dupe-read can miss a rival that commits first — the index
 * is the authoritative backstop and this is its honest surfacing.
 */
const isNameDuplicateKeyError = (err: unknown): boolean => {
  if (typeof err !== 'object' || err === null) return false;
  const e = err as { code?: number; keyPattern?: Record<string, unknown> };
  return e.code === 11000 && e.keyPattern != null && 'nameNormalized' in e.keyPattern;
};

const duplicateNameError = () =>
  new AppError(409, 'CATEGORY_NAME_DUPLICATE', 'A category with this name already exists');

/** Rethrows name-index duplicate keys as honest 409s; anything else passes through. */
const translateNameDuplicate = (err: unknown): never => {
  if (isNameDuplicateKeyError(err)) throw duplicateNameError();
  throw err;
};

// ─── Create ─────────────────────────────────────────────────────────

export async function createCategory(
  ownerId: string,
  rawName: string,
  deps: TxRunnerDeps = {},
): Promise<CategoryDocument> {
  const { name, nameNormalized } = normalizeCategoryName(rawName);
  if (SEED_NAME_KEYS.has(nameNormalized)) {
    throw new AppError(409, 'CATEGORY_NAME_DUPLICATE', 'A category with this name already exists');
  }

  return runManualTransaction(async (session) => {
    // The 24-limit is enforced on a per-owner counter document INSIDE
    // the transaction — concurrent creates write-conflict on it, which
    // is exactly the serialization needed; abortion rolls the increment
    // back so the count can never drift (design §3.2a point 4).
    const counter = await CategoryCounter.findOneAndUpdate(
      { _id: new Types.ObjectId(ownerId) },
      { $inc: { count: 1 } },
      { returnDocument: 'after', upsert: true, session },
    );
    if (counter!.count > CUSTOM_CATEGORY_LIMIT) {
      throw new AppError(
        403,
        'CATEGORY_LIMIT',
        `Custom category limit reached (${CUSTOM_CATEGORY_LIMIT})`,
      );
    }

    // Duplicate check inside the snapshot — the unique partial index is
    // the authoritative backstop under races; the read gives the honest
    // 409 classification without depending on index error parsing.
    const dupe = await Category.findOne(
      { ownerId: new Types.ObjectId(ownerId), nameNormalized, deletedAt: null },
      null,
      { session },
    );
    if (dupe) {
      throw new AppError(
        409,
        'CATEGORY_NAME_DUPLICATE',
        'A category with this name already exists',
      );
    }

    const stableId = randomUUID();
    try {
      const [doc] = await Category.create(
        [
          {
            stableId,
            ownerId: new Types.ObjectId(ownerId),
            name,
            nameNormalized,
            writeEpoch: 0,
            deletedAt: null,
          },
        ],
        { session },
      );
      return doc!;
    } catch (err) {
      return translateNameDuplicate(err);
    }
  }, deps);
}

// ─── Rename ─────────────────────────────────────────────────────────

export async function renameCategory(
  ownerId: string,
  stableId: string,
  rawName: string,
  deps: TxRunnerDeps = {},
): Promise<CategoryDocument> {
  const { name, nameNormalized } = normalizeCategoryName(rawName);
  if (SEED_NAME_KEYS.has(nameNormalized)) {
    throw new AppError(409, 'CATEGORY_NAME_DUPLICATE', 'A category with this name already exists');
  }

  return runManualTransaction(async (session) => {
    const doc = await Category.findOne(
      { stableId, ownerId: new Types.ObjectId(ownerId), deletedAt: null },
      null,
      { session },
    );
    if (!doc) throw notFound();
    const dupe = await Category.findOne(
      {
        ownerId: new Types.ObjectId(ownerId),
        nameNormalized,
        deletedAt: null,
        stableId: { $ne: stableId },
      },
      null,
      { session },
    );
    if (dupe) {
      throw new AppError(
        409,
        'CATEGORY_NAME_DUPLICATE',
        'A category with this name already exists',
      );
    }
    doc.name = name;
    doc.nameNormalized = nameNormalized;
    // The write itself is what serializes rename against validating
    // recipe writes — the id is immutable, only the label moves.
    try {
      await doc.save({ session });
    } catch (err) {
      return translateNameDuplicate(err);
    }
    return doc;
  }, deps);
}

// ─── Delete with atomic reassignment ────────────────────────────────

export interface DeleteCategoryResult {
  reassigned: number;
}

/**
 * Atomic delete-with-reassignment (design §3.2a point 2, D4). ONE
 * bounded transaction: destination validated → both the deleted AND
 * the destination category writeEpoch-touched (the destination touch
 * closes the mirror-image cross-delete interleaving) → every
 * referencing recipe — INCLUDING soft-deleted tombstones, whose
 * `deletedAt` is preserved verbatim (reassignment NEVER resurrects) —
 * reassigned with its own conditional fence, rev+1, one seq each from
 * the owner's counter inside the transaction, one `updated` event
 * each → the category document deleted last. The whole operation
 * retries as a unit inside the runner.
 */
export async function deleteCategory(
  ownerId: string,
  stableId: string,
  reassignTo: string,
  deps: TxRunnerDeps = {},
): Promise<DeleteCategoryResult> {
  if (reassignTo === stableId) {
    throw new AppError(400, 'CATEGORY_REASSIGN_INVALID', 'Cannot reassign a category to itself');
  }
  if (!reassignTo || reassignTo.trim() === '') {
    throw new AppError(400, 'CATEGORY_REASSIGN_INVALID', 'reassignTo is required');
  }

  return runManualTransaction(async (session) => {
    const oid = new Types.ObjectId(ownerId);
    const victim = await Category.findOne({ stableId, ownerId: oid, deletedAt: null }, null, {
      session,
    });
    if (!victim) throw notFound();

    // Destination must be a valid reference for this owner — revalidated
    // fresh on every attempt (a concurrent cross-delete may have removed
    // it: honest CATEGORY_REASSIGN_TARGET_GONE, design §3.2a case (a)).
    const destination = await resolveCategoryReference(ownerId, reassignTo, session);
    if (!destination) {
      throw new AppError(
        409,
        'CATEGORY_REASSIGN_TARGET_GONE',
        'The reassignment destination no longer exists — pick another category',
      );
    }

    // Write-skew materialization on BOTH ends: concurrent reference-
    // introducing writes conflict on the victim; concurrent deletes
    // of the destination conflict on the destination (§3.2a).
    await touchCategory(stableId, session);
    await touchCategory(reassignTo, session);

    // Fan-out — tombstones included, deletedAt preserved verbatim.
    const referencing = await Recipe.find({ ownerId: oid, categoryId: stableId }, null, {
      session,
    });
    let reassigned = 0;
    for (const recipe of referencing) {
      const counter = await RecipeSeqCounter.findOneAndUpdate(
        { _id: oid },
        { $inc: { seq: 1 } },
        { returnDocument: 'after', upsert: true, session },
      );
      const seq = counter!.seq;
      const updated = await Recipe.findOneAndUpdate(
        // Fence on the rev OBSERVED IN THE SCAN (audit correction): a
        // concurrent live write that keeps the category but moves rev
        // (text edit, photo op) must also miss — the scan basis is
        // stale and the whole unit retries with a fresh one. Without
        // this the reassignment would silently apply on top of a
        // document version we never saw.
        { _id: recipe._id, ownerId: oid, categoryId: stableId, rev: recipe.rev },
        { $set: { categoryId: reassignTo, changeSeq: seq }, $inc: { rev: 1 } },
        { returnDocument: 'after', session },
      );
      if (!updated) {
        // The reference moved concurrently without a write conflict —
        // the scan is stale inside our own snapshot; aborting retries
        // the whole unit with a fresh scan. Force exactly that.
        throw new RetryableTransactionError('reassignment scan raced a concurrent recipe write');
      }
      reassigned += 1;
      await RecipeEvent.create(
        [
          {
            ownerId: oid,
            seq,
            recipeId: updated._id,
            kind: 'updated',
            rev: updated.rev,
            at: new Date(),
          },
        ],
        { session },
      );
    }

    await Category.deleteOne({ _id: victim._id }, { session });

    // The 24-counter decrements inside the same transaction.
    await CategoryCounter.updateOne({ _id: oid }, { $inc: { count: -1 } }, { session });

    return { reassigned };
  }, deps);
}

// ─── Public-shape helpers ───────────────────────────────────────────

export { toPublicCategory };
