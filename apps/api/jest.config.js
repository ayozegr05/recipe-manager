/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['<rootDir>/tests/**/*.test.ts'],
  // Jest does not transform node_modules by default; the shared workspace
  // package ships compiled JS in dist/, so no exception is needed.
};
