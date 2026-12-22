// Shared Jest setup for the mobile workspace.

// AsyncStorage: official in-memory mock — preference persistence tests
// exercise the real API surface without native code.
jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);

// expo-localization: deterministic device locale (English) for tests;
// individual suites can override per-test.
jest.mock('expo-localization', () => ({
  getLocales: jest.fn(() => [{ languageCode: 'en', languageTag: 'en-US' }]),
}));

// lucide-react-native: ESM-only package, not transformed by jest-expo.
// Icons are decorative in tests — stub every icon as a plain View.
jest.mock('lucide-react-native', () => {
  const React = require('react');
  const { View } = require('react-native');
  const stub = (name) => {
    const Icon = (props) => React.createElement(View, { ...props, testID: `icon-${name}` });
    Icon.displayName = name;
    return Icon;
  };
  return new Proxy({}, { get: (_target, prop) => stub(String(prop)) });
});

// expo-crypto: the jest-expo native-module auto-mock makes
// getRandomValues a no-op, which would silently yield all-zero buffers
// (colliding revision nonces). Back ONLY the byte generators with Node's
// real CSPRNG so commit identities stay unique; every other export keeps
// the preset's behavior.
jest.mock('expo-crypto', () => {
  const actual = jest.requireActual('expo-crypto');
  const { createHash, randomFillSync } = require('crypto');
  const fill = (n) => {
    const b = new Uint8Array(n);
    randomFillSync(b);
    return b;
  };
  return {
    ...actual,
    getRandomBytes: (n) => fill(n),
    getRandomBytesAsync: async (n) => fill(n),
    // Real digests (the preset leaves digestStringAsync unbacked →
    // undefined): content hashes must be real strings so persisted
    // create intents validate exactly as on device. Algorithm names
    // follow CryptoDigestAlgorithm ('SHA-256' → 'sha256'); HEX default.
    digestStringAsync: async (algorithm, data, options) =>
      createHash(String(algorithm).replace('-', '').toLowerCase())
        .update(data)
        .digest(options?.encoding === 'base64' ? 'base64' : 'hex'),
  };
});

// expo-secure-store: in-memory double enforcing the REAL key predicate
// (`/^[\w.-]+$/`, verified against the published 58.0.4 JS). Tests reach
// the backing store through `__store` to inject failures / inspect state.
jest.mock('expo-secure-store', () => {
  const { MemStore } = require('./src/test-utils/mem-store');
  const store = new MemStore(new Map(), { keyCheck: true });
  return {
    getItemAsync: store.getItemAsync,
    setItemAsync: store.setItemAsync,
    deleteItemAsync: store.deleteItemAsync,
    isAvailableAsync: store.isAvailableAsync,
    WHEN_UNLOCKED: 5,
    __store: store,
  };
});
