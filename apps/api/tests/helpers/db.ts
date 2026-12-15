import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { connectDatabase, disconnectDatabase } from '../../src/core/db';

/**
 * Isolated MongoDB for integration tests — a disposable in-memory
 * mongod, never a real/production database. The binary is downloaded
 * by mongodb-memory-server on first use (its install-time postinstall
 * is deliberately not approved; lazy download is equivalent).
 */

let mongod: MongoMemoryServer | undefined;

export async function startTestDb(): Promise<string> {
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri('recipme-test');
  await connectDatabase(uri);
  return uri;
}

export async function stopTestDb(): Promise<void> {
  await disconnectDatabase();
  if (mongod) {
    await mongod.stop();
    mongod = undefined;
  }
}

export async function clearTestDb(): Promise<void> {
  const collections = await mongoose.connection.db?.collections();
  await Promise.all((collections ?? []).map((c) => c.deleteMany({})));
}
