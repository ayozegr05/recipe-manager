import { Alert } from 'react-native';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import type { SessionInfo, UpdateUserRequest } from '@recipe-manager/shared';
import { ApiTimeoutError } from '@/lib/api-client';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { mkStack, signInA, user, apiFail, type Stack } from '@/test-utils/auth-harness';
import { AccountScreen } from '../AccountScreen';
import * as apiAccountModule from '../api-account';
import type { AccountApi } from '../api-account';

jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn(), navigate: jest.fn() },
  Stack: { Screen: () => null },
}));

const ses = (id: string, current = false, deviceInfo?: string): SessionInfo => ({
  id,
  deviceInfo,
  createdAt: '2027-01-01T00:00:00.000Z',
  rotatedAt: '2027-01-02T00:00:00.000Z',
  expiresAt: '2027-02-01T00:00:00.000Z',
  current,
});

const SID_CUR = 'c'.repeat(24);
const SID_OTH = 'd'.repeat(24);

/** Screen-owned AccountApi double — the controller lane uses m.api instead. */
const mkAccountApi = (
  over: Partial<AccountApi> = {},
): AccountApi & {
  calls: { fn: string; args: unknown[] }[];
} => {
  const calls: { fn: string; args: unknown[] }[] = [];
  return {
    calls,
    getMe: jest.fn(async (bearer: string) => {
      calls.push({ fn: 'getMe', args: [bearer] });
      return user('uA');
    }),
    updateMe: jest.fn(async (_b: string, patch: UpdateUserRequest) => {
      calls.push({ fn: 'updateMe', args: [patch] });
      return user('uA');
    }),
    listSessions: jest.fn(async () => {
      calls.push({ fn: 'listSessions', args: [] });
      return [ses(SID_CUR, true, 'Pixel 8'), ses(SID_OTH, false, 'iPad')];
    }),
    revokeSession: jest.fn(async (_b: string, sid: string) => {
      calls.push({ fn: 'revokeSession', args: [sid] });
    }),
    ...over,
  };
};

const renderScreen = async (api: AccountApi, m: Stack = mkStack()) => {
  await signInA(m);
  await renderWithProviders(<AccountScreen api={api} />, {
    auth: { controller: m.controller, hydrate: false },
  });
  return m;
};

/** Captures Alert.alert and invokes the destructive action deterministically. */
const confirmDestructive = async () => {
  const spy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await fireEvent.press((await screen.findAllByRole('button', { name: 'Sign out' }))[0]!);
  const buttons = spy.mock.calls[0]?.[2] ?? [];
  const destructive = buttons.find((b) => b.style === 'destructive');
  expect(destructive).toBeTruthy();
  await act(async () => destructive!.onPress!());
  spy.mockRestore();
};

describe('AccountScreen — profile section', () => {
  it('loads profile + sessions on mount', async () => {
    const api = mkAccountApi();
    await renderScreen(api);
    expect(await screen.findByText('Profile')).toBeTruthy();
    expect(await screen.findByText('uA@x.test')).toBeTruthy();
    expect(await screen.findByText('iPad')).toBeTruthy();
    expect(api.calls.map((c) => c.fn)).toContain('getMe');
    expect(api.calls.map((c) => c.fn)).toContain('listSessions');
  });

  it('edit → save → the lane applies the echo and shows the saved notice', async () => {
    const m = mkStack();
    const api = mkAccountApi();
    await renderScreen(api, m);
    const base = m.controller.activeEntry!.user;
    m.api.on('updateMe', () => Promise.resolve({ ...base, displayName: 'Ayoze' }));

    await fireEvent.press(await screen.findByRole('button', { name: 'Edit name' }));
    await fireEvent.changeText(screen.getByLabelText('Display name'), 'Ayoze');
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText('Saved')).toBeTruthy();
    expect(m.api.count('updateMe')).toBe(1);
    await waitFor(() => expect(m.controller.getSnapshot().user!.displayName).toBe('Ayoze'));
  });

  it('PATCH timeout → honest unconfirmed copy, never a false "saved"', async () => {
    const m = mkStack();
    const api = mkAccountApi();
    await renderScreen(api, m);
    const base = m.controller.activeEntry!.user;
    m.api.on('updateMe', () => Promise.reject(new ApiTimeoutError(30_000)));
    m.api.on('getMe', () => Promise.resolve(base)); // reconcile reads the OLD value

    await fireEvent.press(await screen.findByRole('button', { name: 'Edit name' }));
    await fireEvent.changeText(screen.getByLabelText('Display name'), 'Maybe');
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));

    expect(await screen.findByText(/couldn't confirm your change/i)).toBeTruthy();
    expect(screen.queryByText('Saved')).toBeNull();
    // a subsequent save attempt is blocked with the explicit override offered
    await fireEvent.changeText(screen.getByLabelText('Display name'), 'Next');
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/previous change is still unconfirmed/i)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Save anyway' })).toBeTruthy();
  });

  it('an invalid display name never reaches the network', async () => {
    const m = mkStack();
    const api = mkAccountApi();
    await renderScreen(api, m);
    await fireEvent.press(await screen.findByRole('button', { name: 'Edit name' }));
    await fireEvent.changeText(screen.getByLabelText('Display name'), '');
    await fireEvent.press(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/couldn't update your profile/i)).toBeTruthy();
    expect(m.api.count('updateMe')).toBe(0);
  });
});

describe('AccountScreen — sessions section', () => {
  it('individual revoke → confirm → DELETE dispatched, list refetched', async () => {
    const api = mkAccountApi();
    await renderScreen(api);
    await screen.findByText('iPad');
    await confirmDestructive();
    await waitFor(() => expect(api.calls.filter((c) => c.fn === 'revokeSession')).toHaveLength(1));
    expect(api.calls.find((c) => c.fn === 'revokeSession')!.args).toEqual([SID_OTH]);
    expect(await screen.findByText(/session was signed out/i)).toBeTruthy();
  });

  it('DELETE timeout with the sid STILL listed → unconfirmed, never "failed" (E3.13)', async () => {
    const api = mkAccountApi({
      revokeSession: jest.fn(() => Promise.reject(new ApiTimeoutError(30_000))),
      listSessions: jest.fn(async () => [
        ses(SID_CUR, true, 'Pixel 8'),
        ses(SID_OTH, false, 'iPad'),
      ]),
    });
    await renderScreen(api);
    await screen.findByText('iPad');
    await confirmDestructive();
    expect(await screen.findByText(/the sign-out may still complete/i)).toBeTruthy();
    expect(screen.queryByText(/couldn't sign out that session/i)).toBeNull();
  });

  it('DELETE timeout with the sid GONE → reported as signed out (observed state)', async () => {
    // The mount list includes the row to revoke; the reconcile refetch
    // observes it gone.
    let n = 0;
    const api = mkAccountApi({
      revokeSession: jest.fn(() => Promise.reject(new ApiTimeoutError(30_000))),
      listSessions: jest.fn(async () => {
        n += 1;
        return n === 1
          ? [ses(SID_CUR, true, 'Pixel 8'), ses(SID_OTH, false, 'iPad')]
          : [ses(SID_CUR, true, 'Pixel 8')];
      }),
    });
    await renderScreen(api);
    await screen.findByText('iPad');
    await confirmDestructive();
    expect(await screen.findByText(/session was signed out/i)).toBeTruthy();
  });

  it('bulk sign-out: shared revoking guard skips none; summary is honest', async () => {
    const api = mkAccountApi({
      listSessions: jest.fn(async () => [
        ses(SID_CUR, true, 'Pixel 8'),
        ses(SID_OTH, false, 'iPad'),
        ses('e'.repeat(24), false, 'Web'),
      ]),
      revokeSession: jest.fn(async (_b: string, sid: string) => {
        if (sid === 'e'.repeat(24)) throw apiFail(500, 'INTERNAL_ERROR');
      }),
    });
    await renderScreen(api);
    const spy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await fireEvent.press(await screen.findByRole('button', { name: 'Sign out other devices' }));
    const buttons = spy.mock.calls[0]?.[2] ?? [];
    spy.mockRestore();
    await act(async () => buttons.find((b) => b.style === 'destructive')!.onPress!());
    await waitFor(() => expect((api.revokeSession as jest.Mock).mock.calls.length).toBe(2));
    expect(await screen.findByText(/1 signed out — 1 could not be confirmed/i)).toBeTruthy();
  });
});

describe('AccountScreen — default api instance', () => {
  it('is created ONCE for the real default path — re-renders never refetch (P2)', async () => {
    const fakes: ReturnType<typeof mkAccountApi>[] = [];
    const spy = jest.spyOn(apiAccountModule, 'createAccountApi').mockImplementation(() => {
      const fake = mkAccountApi();
      fakes.push(fake);
      return fake;
    });
    try {
      const m = mkStack();
      await signInA(m);
      await renderWithProviders(<AccountScreen />, {
        auth: { controller: m.controller, hydrate: false },
      });
      expect(spy).toHaveBeenCalledTimes(1);
      const fake = fakes[0]!;
      await screen.findByText('uA@x.test');
      await screen.findByText('iPad');
      // drive re-renders — callbacks must stay stable, no extra GETs
      await fireEvent.press(await screen.findByRole('button', { name: 'Edit name' }));
      await fireEvent.changeText(screen.getByLabelText('Display name'), 'Ayoze');
      await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
      expect(spy).toHaveBeenCalledTimes(1); // one instance for the whole mount
      expect(fake.calls.filter((c) => c.fn === 'getMe')).toHaveLength(1);
      expect(fake.calls.filter((c) => c.fn === 'listSessions')).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('AccountScreen — guest', () => {
  it('shows the guest hint and sign-in CTA without calling the network', async () => {
    const api = mkAccountApi();
    const m = mkStack();
    await m.controller.hydrate(); // empty vault → guest
    await renderWithProviders(<AccountScreen api={api} />, {
      auth: { controller: m.controller, hydrate: false },
    });
    expect(await screen.findByText(/sign in to your recipme account/i)).toBeTruthy();
    expect(api.calls).toHaveLength(0);
  });
});
