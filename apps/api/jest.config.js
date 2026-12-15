/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/**/*.test.ts'],
  // mongodb-memory-server spawns a real mongod (plus a one-time binary
  // download, cached afterwards) — integration hooks need headroom.
  testTimeout: 30_000,
  // Jest does not transform node_modules by default; the shared workspace
  // package ships compiled JS in dist/, so no exception is needed.
};
