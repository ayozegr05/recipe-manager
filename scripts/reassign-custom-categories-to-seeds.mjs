#!/usr/bin/env node
/**
 * Rollback runbook tool (Phase 5.1a, design §3.3a — "the rollback unit
 * is the data"). Before reverting the server to a pre-5.1a build, every
 * recipe referencing a custom category must be reassigned to a seed —
 * otherwise the narrowed pre-5.1a zod validation would reject those
 * documents in every client.
 *
 * Usage:
 *   node scripts/reassign-custom-categories-to-seeds.mjs <MONGODB_URI> [--seed mains] [--dry-run]
 *
 * What it does, per recipe referencing a non-seed category:
 *   - rewrites categoryId to the chosen seed (default: mains)
 *   - increments rev (honest mutation — never a silent rewrite)
 *   - preserves deletedAt verbatim (tombstones included, never resurrected)
 *   - does NOT touch changeSeq/events — this is a disaster-recovery
 *     rewrite outside the replication contract, and the runbook says so:
 *     clients will observe the new rev with the reassigned category on
 *     their next full resync (sync-window expiry is the honest fallback).
 *
 * Idempotent: recipes already on seeds are skipped. Safe to re-run.
 */
import { MongoClient, ObjectId } from 'mongodb';

const SEED_IDS = new Set(['mains', 'tapas', 'soups-salads', 'desserts']);

const args = process.argv.slice(2);
const uri = args[0];
const seedIndex = args.indexOf('--seed');
const targetSeed = seedIndex >= 0 ? args[seedIndex + 1] : 'mains';
const dryRun = args.includes('--dry-run');

if (!uri) {
  console.error(
    'usage: node scripts/reassign-custom-categories-to-seeds.mjs <MONGODB_URI> [--seed mains] [--dry-run]',
  );
  process.exit(2);
}
if (!SEED_IDS.has(targetSeed)) {
  console.error(`--seed must be one of: ${[...SEED_IDS].join(', ')}`);
  process.exit(2);
}

const client = new MongoClient(uri);
try {
  await client.connect();
  const db = client.db();
  const customs = await db
    .collection('categories')
    .find({ ownerId: { $type: 'objectId' } }, { projection: { stableId: 1 } })
    .toArray();
  const customIds = customs.map((c) => c.stableId);
  // Also catch recipes referencing categories whose documents no longer
  // exist at all (partial states) — anything not a seed is reassigned.
  const filter = { categoryId: { $nin: [...SEED_IDS] } };
  const total = await db.collection('recipes').countDocuments(filter);
  console.log(`custom categories in collection: ${customIds.length}`);
  console.log(`recipes to reassign → ${targetSeed}: ${total}${dryRun ? ' (dry run)' : ''}`);
  if (dryRun || total === 0) {
    process.exit(0);
  }
  const batchSize = 200;
  let reassigned = 0;
  const cursor = db.collection('recipes').find(filter, { projection: { _id: 1, rev: 1 } });
  let batch = [];
  const flush = async () => {
    if (batch.length === 0) return;
    await db.collection('recipes').bulkWrite(
      batch.map((doc) => ({
        updateOne: {
          // Conditional on the observed rev — a concurrent live write
          // during the runbook is NOT overwritten silently; the rerun
          // (idempotent) picks it up.
          filter: { _id: new ObjectId(doc._id), rev: doc.rev },
          update: { $set: { categoryId: targetSeed }, $inc: { rev: 1 } },
        },
      })),
      { ordered: false },
    );
    reassigned += batch.length;
    batch = [];
  };
  for await (const doc of cursor) {
    batch.push(doc);
    if (batch.length >= batchSize) await flush();
  }
  await flush();
  const remaining = await db.collection('recipes').countDocuments(filter);
  console.log(`reassigned: ${reassigned}; remaining non-seed references: ${remaining}`);
  if (remaining > 0) {
    console.log('some recipes raced the rewrite — re-run the script (it is idempotent)');
  }
} finally {
  await client.close();
}
