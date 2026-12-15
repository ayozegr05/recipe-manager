import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase, isDbConnected } from '../src/core/db';
import { startTestDb, stopTestDb } from './helpers/db';

describe('database lifecycle', () => {
  let uri: string;

  beforeAll(async () => {
    uri = await startTestDb(); // connects mongoose for the suite
  });

  afterAll(async () => {
    await stopTestDb();
  });

  it('refuses to connect without MONGODB_URI', async () => {
    await expect(connectDatabase(undefined)).rejects.toThrow(/MONGODB_URI is not set/);
    expect(isDbConnected()).toBe(true); // suite connection untouched
  });

  it('connects, reports readiness and disconnects cleanly', async () => {
    expect(isDbConnected()).toBe(true);
    expect(mongoose.connection.host).toBeDefined();
    await disconnectDatabase();
    expect(isDbConnected()).toBe(false);
    // Explicit connect path used by server bootstrap:
    await connectDatabase(uri);
    expect(isDbConnected()).toBe(true);
  });
});
