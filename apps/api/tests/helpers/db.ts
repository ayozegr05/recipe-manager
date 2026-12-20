import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { connectDatabase, disconnectDatabase } from '../../src/core/db';

/**
 * Isolated MongoDB for integration tests — a disposable in-memory
 * mongod, never a real/production database. The binary is downloaded
 * by mongodb-memory-server on first use (its install-time postinstall
 * is deliberately not approved; lazy download is equivalent).
 *
 * Single-node REPLICA SET: the Phase 4A recipe commit unit is a
 * multi-document transaction, which standalone mongod rejects —
 * a one-node replSet supports tx semantics without extra processes.
 */

let replSet: MongoMemoryReplSet | undefined;

export async function startTestDb(): Promise<string> {
  replSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  const uri = replSet.getUri('recipme-test');
  await connectDatabase(uri);
  return uri;
}

export async function stopTestDb(): Promise<void> {
  await disconnectDatabase();
  if (replSet) {
    await replSet.stop();
    replSet = undefined;
  }
}

export async function clearTestDb(): Promise<void> {
  const collections = await mongoose.connection.db?.collections();
  await Promise.all((collections ?? []).map((c) => c.deleteMany({})));
}
