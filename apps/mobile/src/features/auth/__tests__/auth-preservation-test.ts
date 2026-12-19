import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import type { MemStore } from '@/test-utils/mem-store';
import { getDefaultVault, PERMIT_KEY } from '@/lib/secure-vault';
import { LOCAL_RECIPES_STORAGE_KEY } from '@/features/recipes/lib/local-recipe-store';
import { SID_A, apiFail, loginBody, mkApi, refreshBody, tok } from '@/test-utils/auth-harness';
import { AuthController } from '../auth-controller';

/**
 * Local data isolation — signing in/out/expiring must never read, write,
 * delete, migrate or upload recipes, photos, favorites or preferences.
 * Runs the real vault over the jest SecureStore + AsyncStorage mocks.
 */
const secureStore = (SecureStore as unknown as { __store: MemStore }).__store;

const RECIPE_CANARY = 'CANARY-RECIPE-TITLE-Abuela-Paella';
const PHOTO_CANARY = 'file:///data/user/0/photos/CANARY-PHOTO-0001.jpg';
const SEEDS: Record<string, string> = {
  [LOCAL_RECIPES_STORAGE_KEY]: JSON.stringify({
    version: 1,
    recipes: [{ id: 'local-1', title: RECIPE_CANARY, photos: [{ uri: PHOTO_CANARY }] }],
  }),
  '@recipme/demo-favorites': JSON.stringify(['local-1', 'demo-3']),
  '@recipme/appearance-preference': 'dark',
  '@recipme/language-preference': 'es',
};

async function digest(): Promise<string> {
  const keys = (await AsyncStorage.getAllKeys()).filter((k) => k !== PERMIT_KEY).sort();
  const entries = await AsyncStorage.multiGet(keys);
  return JSON.stringify(entries);
}

beforeEach(async () => {
  await AsyncStorage.clear();
  secureStore.map.clear();
  for (const [k, v] of Object.entries(SEEDS)) await AsyncStorage.setItem(k, v);
  jest.clearAllMocks();
});

it('the full auth lifecycle leaves every non-permit AsyncStorage value byte-identical and uploads nothing local', async () => {
  const before = await digest();
  const api = mkApi();
  api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
  api.on('refresh', () => refreshBody(SID_A, 'secA2', 'atA2'));
  api.on('logout', () => ({}));
  const c = new AuthController({ vault: getDefaultVault(), api });

  expect((await c.signIn('a@x.test', 'PASSWORD-CANARY-9999')).kind).toBe('ok');
  expect(await digest()).toBe(before);

  // 401 → rotation → retry
  await c.authedRequest(async (b) => {
    if (b === 'atA') throw apiFail(401, 'TOKEN_EXPIRED');
    return 'ok';
  });
  expect(await digest()).toBe(before);

  expect((await c.signOut()).outcome).toBe('LOGGED_OUT');
  expect(await digest()).toBe(before);

  // incomplete sign-out + retry
  expect((await c.signIn('a@x.test', 'PASSWORD-CANARY-9999')).kind).toBe('ok');
  secureStore.failNext('del');
  const failedPermitDelete = jest
    .spyOn(AsyncStorage, 'removeItem')
    .mockRejectedValueOnce(new Error('injected'));
  expect((await c.signOut()).outcome).toBe('SIGN_OUT_INCOMPLETE');
  failedPermitDelete.mockRestore();
  expect((await c.retrySignOutCleanup()).kind).toBe('ok');
  expect(await digest()).toBe(before);

  // definitive expiry
  api.on('refresh', () => {
    throw apiFail(401, 'INVALID_CREDENTIALS');
  });
  await c.signIn('a@x.test', 'PASSWORD-CANARY-9999');
  await c
    .authedRequest(async () => {
      throw apiFail(401, 'TOKEN_EXPIRED');
    })
    .catch(() => {});
  expect(await digest()).toBe(before);
  expect(await getDefaultVault().read()).toEqual({ kind: 'absent' });

  // nothing local ever reached the network layer
  const sent = JSON.stringify(api.calls);
  for (const canary of [RECIPE_CANARY, PHOTO_CANARY, 'local-1', 'demo-3'])
    expect(sent).not.toContain(canary);
});

it('auth-driven AsyncStorage writes touch ONLY the restoration permit key', async () => {
  const api = mkApi();
  api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
  api.on('logout', () => ({}));
  const c = new AuthController({ vault: getDefaultVault(), api });
  const set = jest.spyOn(AsyncStorage, 'setItem');
  const remove = jest.spyOn(AsyncStorage, 'removeItem');
  const multiSet = jest.spyOn(AsyncStorage, 'multiSet'); // the official mock routes setItem through it
  const multiRemove = jest.spyOn(AsyncStorage, 'multiRemove');
  const forbidden = [jest.spyOn(AsyncStorage, 'clear'), jest.spyOn(AsyncStorage, 'mergeItem')];
  await c.signIn('a@x.test', 'pw-pw-pw-pw');
  await c.signOut();
  await c.signIn('a@x.test', 'pw-pw-pw-pw');
  for (const call of [...set.mock.calls, ...remove.mock.calls]) expect(call[0]).toBe(PERMIT_KEY);
  expect(set.mock.calls.length + remove.mock.calls.length).toBeGreaterThan(0);
  for (const [pairs] of multiSet.mock.calls)
    for (const [key] of pairs) expect(key).toBe(PERMIT_KEY);
  for (const [keys] of multiRemove.mock.calls) for (const key of keys) expect(key).toBe(PERMIT_KEY);
  for (const spy of forbidden) expect(spy).not.toHaveBeenCalled();
});

it('credential canaries appear only where expected: password in login, refresh token in refresh/logout', async () => {
  const api = mkApi();
  api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
  api.on('logout', () => ({}));
  const c = new AuthController({ vault: getDefaultVault(), api });
  await c.signIn('a@x.test', 'PASSWORD-CANARY-9999');
  await c.signOut();
  for (const call of api.calls) {
    const body = JSON.stringify(call.arg);
    if (call.fn === 'login') expect(body).toContain('PASSWORD-CANARY-9999');
    else expect(body).not.toContain('PASSWORD-CANARY-9999');
  }
  expect(api.args('logout')).toEqual([tok(SID_A, 'secA')]);
  // the persisted state never contains the password or any access token
  const dump = JSON.stringify([
    ...secureStore.map.entries(),
    ...(await AsyncStorage.multiGet(await AsyncStorage.getAllKeys())),
  ]);
  expect(dump).not.toContain('PASSWORD-CANARY-9999');
  expect(dump).not.toContain('atA');
});
