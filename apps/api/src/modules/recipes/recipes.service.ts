import { createHash } from 'node:crypto';
import mongoose, { Types, type ClientSession } from 'mongoose';
import type {
  CreateRecipeRequest,
  Recipe as PublicRecipe,
  UpdateRecipeRequest,
} from '@recipe-manager/shared';
import { AppError } from '../../core/errors';
import {
  categoryUnknownError,
  resolveCategoryReference,
  touchCategory,
} from '../categories/categories.service';
import { runManualTransaction, type TxRunnerDeps } from '../categories/transactions';
import { RecipeSeqCounter } from './counter.model';
import { RecipeEvent, type RecipeEventKind } from './recipe-event.model';
import { Recipe, toPublicRecipe, type RecipeDocument } from './recipe.model';

/**
 * Recipe service (Phase 4A, design §3). The commit unit for EVERY
 * mutating operation is one transaction: conditional atomic write →
 * per-owner seq allocation → changeSeq stamp → feed event. Visibility
 * is all-or-nothing, which is what makes `?since=` pulls unable to
 * skip a late commit and lets a failed conditional write leave no
 * trace (no burned seq, no phantom event).
 */

export const RECIPE_LIST_DEFAULT_LIMIT = 50;
export const RECIPE_LIST_MAX_LIMIT = 100;
export const RECIPE_FEED_DEFAULT_LIMIT = 100;
export const RECIPE_FEED_MAX_LIMIT = 500;

const gone = () => new AppError(410, 'RECIPE_GONE', 'Recipe was deleted');

// ─── Content hash ───────────────────────────────────────────────────

/** Recursive key-sorted serialization — a semantic, order-independent canonical form. */
function canonicalize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.keys(value as Record<string, unknown>)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalize((value as Record<string, unknown>)[k])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

interface RecipeContentLike {
  title: string;
  description?: string | undefined;
  categoryId: string;
  prepMinutes: number;
  cookMinutes?: number | undefined;
  minutes: number;
  difficulty: string;
  servings: number;
  ingredients: {
    id: string;
    ingredientId?: string | undefined;
    customName?: string | undefined;
    quantity?: number | undefined;
    unit?: string | undefined;
    toTaste?: boolean | undefined;
    note?: string | undefined;
  }[];
  steps: { id: string; heading?: string | undefined; text: string }[];
  favorite?: boolean | undefined;
  tags?: string[] | undefined;
  source?: { type: string; url?: string | undefined } | undefined;
}

/**
 * Normalize the user-authored record into its canonical content —
 * identical extraction for a request payload and a stored document,
 * so the hash comparison is semantic (absent optionals, mongoose
 * internals and server fields never affect it).
 */
function contentOf(src: RecipeContentLike): Record<string, unknown> {
  return {
    title: src.title,
    description: src.description ?? null,
    categoryId: src.categoryId,
    prepMinutes: src.prepMinutes,
    cookMinutes: src.cookMinutes ?? null,
    minutes: src.minutes,
    difficulty: src.difficulty,
    servings: src.servings,
    favorite: src.favorite ?? false,
    tags: src.tags ?? [],
    ingredients: src.ingredients.map((i) => ({
      id: i.id,
      ingredientId: i.ingredientId ?? null,
      customName: i.customName ?? null,
      quantity: i.quantity ?? null,
      unit: i.unit ?? null,
      toTaste: i.toTaste === true,
      note: i.note ?? null,
    })),
    steps: src.steps.map((s) => ({ id: s.id, heading: s.heading ?? null, text: s.text })),
    source: src.source
      ? { type: src.source.type, url: src.source.url ?? null }
      : { type: 'manual', url: null },
  };
}

/** Server-recomputed SHA-256 of the canonicalized content — the replay key. */
export function recipeContentHash(content: RecipeContentLike): string {
  return createHash('sha256')
    .update(canonicalize(contentOf(content)))
    .digest('hex');
}

// ─── Commit unit ────────────────────────────────────────────────────

interface CommitResult {
  recipe: RecipeDocument;
  seq: number;
}

/**
 * Runs the recipe commit transaction. `write` performs the conditional
 * atomic update; a null result aborts the whole tx — no counter burned,
 * no event, no gap in the feed.
 */
/**
 * Shared commit-body: conditional write → seq allocation inside the
 * commit → changeSeq stamp → feed event. Byte-identical guarantees in
 * both execution variants (strictly monotone seq, no gaps from aborted
 * attempts, exactly one event per commit).
 */
async function commitBody(
  opts: {
    ownerId: string;
    kind: RecipeEventKind;
    write: (session: ClientSession) => Promise<RecipeDocument | null>;
  },
  session: ClientSession,
): Promise<CommitResult | null> {
  const recipe = await opts.write(session);
  if (!recipe) return null;
  // Seq allocation INSIDE the commit — strictly monotone per owner,
  // handed out only to writes that actually commit.
  const counter = await RecipeSeqCounter.findOneAndUpdate(
    { _id: new Types.ObjectId(opts.ownerId) },
    { $inc: { seq: 1 } },
    { returnDocument: 'after', upsert: true, session },
  );
  const seq = counter!.seq;
  recipe.changeSeq = seq;
  await recipe.save({ session });
  await RecipeEvent.create(
    [
      {
        ownerId: recipe.ownerId,
        seq,
        recipeId: recipe._id,
        kind: opts.kind,
        rev: recipe.rev,
        at: new Date(),
      },
    ],
    { session },
  );
  return { recipe, seq };
}

export async function commitRecipeWrite(opts: {
  ownerId: string;
  kind: RecipeEventKind;
  write: (session: ClientSession) => Promise<RecipeDocument | null>;
  /**
   * Phase 5.1a (design §3.2a/§3.2b v5): when present, the write
   * INTRODUCES or REINTRODUCES a reference to this category — the
   * commit runs on the manual-control transaction runner, validates
   * the reference inside the transaction and writeEpoch-touches the
   * category document (write-skew materialization). When absent, the
   * CLASSIC path is byte-identical to the pre-5.1a behavior:
   * `withTransaction`, no validation, no touch, no application retry.
   */
  categoryRef?: string;
  /** Test seam — deterministic clock/sleep/jitter for the runner. */
  txDeps?: TxRunnerDeps;
}): Promise<CommitResult | null> {
  if (opts.categoryRef == null) {
    const session = await mongoose.startSession();
    try {
      return await session.withTransaction(async () => commitBody(opts, session));
    } finally {
      await session.endSession();
    }
  }
  const categoryRef = opts.categoryRef;
  return runManualTransaction(async (session) => {
    // Reference validation + touch BEFORE the write — both roll back
    // if the conditional write misses. Ordering discipline: category
    // document first, recipe document second, everywhere (the delete
    // fan-out follows the same order).
    const category = await resolveCategoryReference(opts.ownerId, categoryRef, session);
    if (!category) throw categoryUnknownError();
    await touchCategory(categoryRef, session);
    return commitBody(opts, session);
  }, opts.txDeps);
}

const isDuplicateKey = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: number }).code === 11000;

// ─── Miss classification ────────────────────────────────────────────

/** Re-reads the record to turn a failed conditional write into 404/409/410. */
export async function classifyActiveMiss(ownerId: string, id: string): Promise<never> {
  const doc = await Recipe.findOne({ _id: id, ownerId });
  if (!doc) throw new AppError(404, 'RECIPE_NOT_FOUND', 'Recipe not found');
  if (doc.deletedAt != null) throw gone();
  throw new AppError(409, 'RECIPE_VERSION_CONFLICT', 'Recipe was modified concurrently', {
    recipe: toPublicRecipe(doc),
  });
}

/** Restore misses on a tombstone with a stale baseRev are conflicts, not 410. */
async function classifyRestoreMiss(ownerId: string, id: string): Promise<never> {
  const doc = await Recipe.findOne({ _id: id, ownerId });
  if (!doc) throw new AppError(404, 'RECIPE_NOT_FOUND', 'Recipe not found');
  throw new AppError(409, 'RECIPE_VERSION_CONFLICT', 'Recipe state changed concurrently', {
    recipe: toPublicRecipe(doc),
  });
}

// ─── Writes ─────────────────────────────────────────────────────────

export interface CreateResult {
  recipe: RecipeDocument;
  replayed: boolean;
}

/**
 * clientId-keyed create: absent → commit rev=1; active + same content →
 * idempotent replay; active + different content → 409 protocol violation;
 * tombstoned → 410 (create replay NEVER resurrects — restore is explicit).
 */
export async function createRecipe(
  ownerId: string,
  payload: CreateRecipeRequest,
): Promise<CreateResult> {
  const contentHash = recipeContentHash(payload);

  const existing = await Recipe.findOne({ ownerId, clientId: payload.clientId });
  if (existing) {
    if (existing.deletedAt != null) throw gone();
    // Replay compares the immutable create-intent hash — edits made
    // since do NOT change the identity of the original operation, so
    // a replayed CREATE returns the current record without clobbering
    // them; a different original intent still conflicts.
    if (existing.createHash === contentHash) return { recipe: existing, replayed: true };
    throw new AppError(
      409,
      'RECIPE_CLIENTID_CONFLICT',
      'clientId is already bound to a different recipe',
      { recipe: toPublicRecipe(existing) },
    );
  }

  const fields = {
    ownerId: new Types.ObjectId(ownerId),
    clientId: payload.clientId,
    title: payload.title,
    ...(payload.description ? { description: payload.description } : {}),
    categoryId: payload.categoryId,
    prepMinutes: payload.prepMinutes,
    ...(payload.cookMinutes != null ? { cookMinutes: payload.cookMinutes } : {}),
    minutes: payload.minutes,
    difficulty: payload.difficulty,
    servings: payload.servings,
    ingredients: payload.ingredients,
    steps: payload.steps,
    favorite: payload.favorite,
    tags: payload.tags,
    source: payload.source
      ? { type: payload.source.type, ...(payload.source.url ? { url: payload.source.url } : {}) }
      : { type: 'manual' as const },
    createHash: contentHash,
    rev: 1,
  };

  let committed: CommitResult | null;
  try {
    committed = await commitRecipeWrite({
      ownerId,
      kind: 'created',
      // A create INTRODUCES the reference — validate + writeEpoch touch
      // inside the commit transaction (design §3.2a).
      categoryRef: payload.categoryId,
      write: async (session) => (await Recipe.create([fields], { session }))[0] ?? null,
    });
  } catch (err) {
    // Unique {ownerId,clientId} race — the loser classifies against the
    // winner's document (same replay rules, never an overwrite).
    if (!isDuplicateKey(err)) throw err;
    const raced = await Recipe.findOne({ ownerId, clientId: payload.clientId });
    if (!raced) throw err;
    if (raced.deletedAt != null) throw gone();
    if (raced.createHash === contentHash) return { recipe: raced, replayed: true };
    throw new AppError(
      409,
      'RECIPE_CLIENTID_CONFLICT',
      'clientId is already bound to a different recipe',
      { recipe: toPublicRecipe(raced) },
    );
  }
  return { recipe: committed!.recipe, replayed: false };
}

export async function updateRecipe(
  ownerId: string,
  id: string,
  payload: UpdateRecipeRequest,
): Promise<RecipeDocument> {
  const { baseRev, ...content } = payload;
  // Full-record semantics: the submitted record REPLACES the stored
  // one. Optional fields absent from the payload must not linger in
  // the document (an omitted description/cookMinutes means "removed"),
  // and `source` normalizes back to its default — the public shape
  // always carries it. `createHash` is never touched: it pins the
  // original create intent, not current content.
  const $set: Record<string, unknown> = {
    title: content.title,
    categoryId: content.categoryId,
    prepMinutes: content.prepMinutes,
    minutes: content.minutes,
    difficulty: content.difficulty,
    servings: content.servings,
    ingredients: content.ingredients,
    steps: content.steps,
    favorite: content.favorite,
    tags: content.tags,
    source: content.source
      ? { type: content.source.type, ...(content.source.url ? { url: content.source.url } : {}) }
      : { type: 'manual' },
  };
  if (content.description !== undefined) $set.description = content.description;
  if (content.cookMinutes !== undefined) $set.cookMinutes = content.cookMinutes;
  const $unset: Record<string, ''> = {
    ...(content.description === undefined ? { description: '' } : {}),
    ...(content.cookMinutes === undefined ? { cookMinutes: '' } : {}),
  };
  // Phase 5.1a: validation+touch only when the reference CHANGES.
  // The pre-transaction read is sound because the write fence pins
  // `rev: baseRev` — if the stored category moved, rev moved too, the
  // write misses and nothing commits; a COMMITTING write therefore
  // always implies the comparison was exact.
  const prior = await Recipe.findOne({ _id: id, ownerId, rev: baseRev, deletedAt: null }).lean();
  const referenceChanges = prior != null && prior.categoryId !== content.categoryId;
  const committed = await commitRecipeWrite({
    ownerId,
    kind: 'updated',
    ...(referenceChanges ? { categoryRef: content.categoryId as string } : {}),
    write: (session) =>
      Recipe.findOneAndUpdate(
        { _id: id, ownerId, rev: baseRev, deletedAt: null },
        { $set, ...(Object.keys($unset).length ? { $unset } : {}), $inc: { rev: 1 } },
        { returnDocument: 'after', session },
      ),
  });
  if (!committed) return classifyActiveMiss(ownerId, id);
  return committed.recipe;
}

export async function deleteRecipe(ownerId: string, id: string, baseRev: number): Promise<void> {
  const committed = await commitRecipeWrite({
    ownerId,
    kind: 'deleted',
    write: (session) =>
      Recipe.findOneAndUpdate(
        { _id: id, ownerId, rev: baseRev, deletedAt: null },
        { $set: { deletedAt: new Date() }, $inc: { rev: 1 } },
        { returnDocument: 'after', session },
      ),
  });
  if (!committed) await classifyActiveMiss(ownerId, id);
}

export async function restoreRecipe(
  ownerId: string,
  id: string,
  baseRev: number,
): Promise<RecipeDocument> {
  // Phase 5.1a (P1-Codex): a restore REINTRODUCES a live reference to
  // whatever category the tombstone carries — the stored categoryId is
  // revalidated inside the commit transaction (historical/dangling
  // references reject honestly) and writeEpoch-touched, closing the
  // restore-vs-delete interleaving in both orders.
  const tombstone = await Recipe.findOne({ _id: id, ownerId, rev: baseRev }).lean();
  const committed = await commitRecipeWrite({
    ownerId,
    kind: 'restored',
    ...(tombstone?.categoryId ? { categoryRef: tombstone.categoryId as string } : {}),
    write: (session) =>
      Recipe.findOneAndUpdate(
        { _id: id, ownerId, rev: baseRev, deletedAt: { $ne: null } },
        { $set: { deletedAt: null }, $inc: { rev: 1 } },
        { returnDocument: 'after', session },
      ),
  });
  if (!committed) return classifyRestoreMiss(ownerId, id);
  return committed.recipe;
}

// ─── Reads ──────────────────────────────────────────────────────────

export async function getRecipe(ownerId: string, id: string): Promise<RecipeDocument> {
  const doc = await Recipe.findOne({ _id: id, ownerId });
  if (!doc) throw new AppError(404, 'RECIPE_NOT_FOUND', 'Recipe not found');
  if (doc.deletedAt != null) throw gone();
  return doc;
}

export interface ListParams {
  limit: number;
  cursor?: string | undefined;
  q?: string | undefined;
  favorite?: boolean | undefined;
  category?: string | undefined;
}

interface ListCursor {
  u: string;
  i: string;
}

const encodeCursor = (c: ListCursor): string =>
  Buffer.from(JSON.stringify(c), 'utf8').toString('base64url');

function decodeCursor(raw: string): ListCursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
  } catch {
    throw new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid cursor');
  }
  const c = parsed as ListCursor;
  if (
    typeof c?.u !== 'string' ||
    Number.isNaN(Date.parse(c.u)) ||
    typeof c?.i !== 'string' ||
    !/^[0-9a-f]{24}$/i.test(c.i)
  ) {
    throw new AppError(422, 'RECIPE_VALIDATION_FAILED', 'Invalid cursor');
  }
  return c;
}

/**
 * Deterministic `(updatedAt:-1, _id:-1)` cursor pagination — a mid-scroll
 * insert lands ahead of the cursor and can never duplicate a boundary.
 */
export async function listRecipes(
  ownerId: string,
  params: ListParams,
): Promise<{ items: PublicRecipe[]; nextCursor?: string }> {
  const filter: Record<string, unknown> = { ownerId, deletedAt: null };
  if (params.favorite !== undefined) filter.favorite = params.favorite;
  if (params.category) filter.categoryId = params.category;
  if (params.q) filter.$text = { $search: params.q };
  if (params.cursor) {
    const c = decodeCursor(params.cursor);
    filter.$or = [
      { updatedAt: { $lt: new Date(c.u) } },
      { updatedAt: new Date(c.u), _id: { $lt: new Types.ObjectId(c.i) } },
    ];
  }

  const docs = await Recipe.find(filter)
    .sort({ updatedAt: -1, _id: -1 })
    .limit(params.limit + 1);

  const page = docs.slice(0, params.limit);
  const items = page.map(toPublicRecipe);
  if (docs.length <= params.limit || page.length === 0) return { items };
  const last = page[page.length - 1]!;
  return {
    items,
    nextCursor: encodeCursor({ u: last.updatedAt.toISOString(), i: last._id.toString() }),
  };
}

/** Committed watermark — captured BEFORE a client's initial scan (§3.4.1). */
export async function getSyncHead(ownerId: string): Promise<{ seq: number }> {
  const counter = await RecipeSeqCounter.findById(ownerId).lean();
  return { seq: counter?.seq ?? 0 };
}

export interface ChangesPage {
  items: PublicRecipe[];
  deleted: string[];
  nextSince: number;
}

/**
 * Incremental feed pull. Events are commit-visible ⇒ `seq > since` is
 * ordered; the query is bounded to the captured head and the page must
 * prove continuity+completeness through `min(since+limit, head)` —
 * `nextSince` is the last delivered seq, never an unverified head. A
 * `since` whose window is not fully retained → SYNC_WINDOW_EXPIRED
 * (full re-pull required — a partial feed is never delivered as
 * complete).
 */
export async function getChanges(
  ownerId: string,
  since: number,
  limit: number,
): Promise<ChangesPage> {
  const counter = await RecipeSeqCounter.findById(ownerId).lean();
  const head = counter?.seq ?? 0;
  if (since >= head) return { items: [], deleted: [], nextSince: head };

  // Bounded to the CAPTURED head: a commit landing between the
  // counter read and this fetch is excluded — it belongs to the next
  // pull (which captures a fresh head). Reading beyond head could
  // deliver an event while nextSince advanced past it.
  const events = await RecipeEvent.find({ ownerId, seq: { $gt: since, $lte: head } })
    .sort({ seq: 1 })
    .limit(limit + 1)
    .lean();

  // Continuity AND completeness through the expected page boundary,
  // validated on the fetched data itself — a separate "oldest
  // retained" read first would race retention deletion (finding P1),
  // and advancing nextSince to head on a short page would permanently
  // skip a TTL-deleted tail event. Commit seqs are strictly
  // contiguous (failed writes burn none), so the page must cover
  // exactly since+1 … min(since+limit, head).
  const pageEnd = Math.min(since + limit, head);
  const needed = pageEnd - since;
  if (events.length < needed || events.some((e, i) => e.seq !== since + i + 1)) {
    throw new AppError(
      409,
      'SYNC_WINDOW_EXPIRED',
      'Sync window expired — a full re-sync is required',
    );
  }
  const page = events.slice(0, limit);
  const nextSince = page[page.length - 1]!.seq;

  // One outcome per recipe: the page's LAST event for the id decides,
  // then the CURRENT document resolves it — an id whose doc is already
  // gone lands in deleted[] even if its page event predates the tombstone.
  const lastById = new Map<string, (typeof page)[number]>();
  for (const e of page) lastById.set(e.recipeId.toString(), e);
  const ordered = [...lastById.entries()].sort((a, b) => a[1].seq - b[1].seq);

  const docs = await Recipe.find({
    _id: { $in: ordered.map(([id]) => new Types.ObjectId(id)) },
    ownerId,
  });
  const byId = new Map(docs.map((d) => [d._id.toString(), d]));

  const items: PublicRecipe[] = [];
  const deleted: string[] = [];
  for (const [id, event] of ordered) {
    const doc = byId.get(id);
    if (event.kind === 'deleted' || !doc || doc.deletedAt != null) deleted.push(id);
    else items.push(toPublicRecipe(doc));
  }
  return { items, deleted, nextSince };
}
