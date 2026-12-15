import os from 'node:os';
import mongoose from 'mongoose';
import { logger } from './logger';

/**
 * MongoDB lifecycle (Phase 3A). The server bootstrap awaits
 * `connectDatabase()` + `ensureIndexes()` before accepting traffic —
 * auth-critical indexes (unique email, session lookups) must exist
 * before they can be relied upon.
 */

const SERVER_SELECTION_TIMEOUT_MS = 10_000;

export class DatabaseConfigError extends Error {
  override name = 'DatabaseConfigError';
}

/**
 * Strips credentials from mongodb:// URIs inside log/error text.
 * Greedy up to the last `@` before `/` — userinfo itself may contain
 * `@` (e.g. `mongodb://admin:p@ss@host/db`).
 */
const URI_CREDENTIALS = /(mongodb(?:\+srv)?):\/\/[^/\s]*@/g;

export function redactCredentials(text: string): string {
  return text.replace(URI_CREDENTIALS, '$1://<redacted>@');
}

/**
 * Driver errors can echo the connection string (invalid-URI and
 * parse-time failures). Credentials must never reach log output, so
 * the error is scrubbed in place — preserving type, code and stack.
 */
export function sanitizeMongoError(err: unknown): unknown {
  if (err instanceof Error) {
    err.message = redactCredentials(err.message);
    if (err.stack) err.stack = redactCredentials(err.stack);
  }
  return err;
}

export async function connectDatabase(uri: string | undefined): Promise<typeof mongoose> {
  if (!uri) {
    throw new DatabaseConfigError(
      'MONGODB_URI is not set — refusing to start without a database connection string',
    );
  }
  mongoose.set('strictQuery', true);
  try {
    const conn = await mongoose.connect(uri, {
      serverSelectionTimeoutMS: SERVER_SELECTION_TIMEOUT_MS,
      autoIndex: false, // indexes are created explicitly via ensureIndexes()
      // The driver's default os-adapter resolution uses a dynamic import()
      // which throws inside jest's VM sandbox (mongodb Jira NODE-7832 —
      // tracked in docs/follow-ups.md for removal); an explicit adapter
      // is a no-op under plain node and keeps handshake metadata intact
      // (mongod ≥8.3 rejects a client document missing 'driver').
      runtimeAdapters: { os },
    });
    logger.info({ host: conn.connection.host, name: conn.connection.name }, 'mongodb connected');
    return conn;
  } catch (err) {
    throw sanitizeMongoError(err);
  }
}

/** Structural model interface — avoids Model<T> generic variance issues. */
export interface IndexableModel {
  readonly modelName: string;
  createIndexes(): Promise<unknown>;
}

/**
 * Creates every declared index in the given models. Called at boot
 * before the server starts listening — a unique-index race must not be
 * discoverable by live traffic.
 */
export async function ensureIndexes(models: IndexableModel[]): Promise<void> {
  await Promise.all(models.map((m) => m.createIndexes()));
  const names = models.map((m) => m.modelName).join(', ');
  logger.info({ models: names }, 'mongodb indexes synchronized');
}

export async function disconnectDatabase(): Promise<void> {
  if (mongoose.connection.readyState !== mongoose.ConnectionStates.disconnected) {
    await mongoose.disconnect();
    logger.info('mongodb disconnected');
  }
}

export function isDbConnected(): boolean {
  return mongoose.connection.readyState === mongoose.ConnectionStates.connected;
}
