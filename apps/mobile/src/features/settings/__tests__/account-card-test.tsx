import AsyncStorage from '@react-native-async-storage/async-storage';
import { Alert } from 'react-native';
import { fireEvent, screen, waitFor, act } from '@testing-library/react-native';
import { router } from 'expo-router';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import {
  ENTRY_KEY,
  PERMIT_KEY,
  SID_A,
  apiFail,
  entryOf,
  loginBody,
  mkStack,
  signInA,
  supersedeDuringReconcile,
  type Stack,
} from '@/test-utils/auth-harness';
import { AccountCard } from '../AccountCard';

jest.mock('expo-router', () => ({
  router: { push: jest.fn(), replace: jest.fn(), dismissAll: jest.fn() },
}));

const bothFail = (m: Stack) => {
  m.as.failNext('del');
  m.sec.failNext('del');
};
const show = async (m: Stack) => {
  await renderWithProviders(<AccountCard />, {
    auth: { controller: m.controller, hydrate: false },
  });
};
const hydrated = async (m: Stack) => {
  await act(async () => {
    await m.controller.hydrate();
  });
};

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
});

describe('AccountCard — guest', () => {
  it('shows honest guest copy and routes to sign-in', async () => {
    const m = mkStack();
    await show(m);
    await hydrated(m);
    expect(screen.getByText(/Recipes and photos stay on this device/)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Sign in / Create account' }));
    expect(router.push).toHaveBeenCalledWith('/login');
  });

  it('shows a neutral loading state until hydration settles (never blocks the app)', async () => {
    const m = mkStack();
    await show(m);
    expect(screen.getByText('Loading…')).toBeTruthy();
    await hydrated(m);
    expect(screen.queryByText('Loading…')).toBeNull();
  });
});

describe('AccountCard — signed in', () => {
  it('authenticated: identity + initials + sign-out confirmation that never promises deletion', async () => {
    const m = mkStack();
    await signInA(m);
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    await show(m);
    expect(screen.getByText('uA')).toBeTruthy();
    expect(screen.getByText('uA@x.test')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Sign out' }));
    expect(alert).toHaveBeenCalledTimes(1);
    const [title, body, buttons] = alert.mock.calls[0]!;
    expect(title).toBe('Sign out?');
    expect(String(body)).toContain('never deletes them');
    expect(String(body)).toContain('server session may remain active');
    expect(m.api.count('logout')).toBe(0); // nothing happens until confirmed
    const confirm = buttons!.find((b) => b.style === 'destructive')!;
    await act(async () => {
      confirm.onPress?.();
    });
    await waitFor(() => expect(m.api.count('logout')).toBe(1));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Sign in / Create account' })).toBeTruthy(),
    );
    alert.mockRestore();
  });

  it('degraded: keeps the profile, shows the Offline badge and the honest hint', async () => {
    const m = mkStack();
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'secA')));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
    await show(m);
    await hydrated(m); // refresh handler absent → offline
    expect(screen.getByText('Offline')).toBeTruthy();
    expect(
      screen.getByText('No connection — your session is kept. Everything works offline.'),
    ).toBeTruthy();
    expect(screen.getByText('uA@x.test')).toBeTruthy();
  });
});

describe('AccountCard — honest notices', () => {
  it('expired session: dismissable notice with safe-data copy; guest CTA remains', async () => {
    const m = mkStack();
    m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'secA')));
    m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
    m.api.on('refresh', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    await show(m);
    await hydrated(m);
    expect(screen.getByText('Session expired.')).toBeTruthy();
    expect(screen.getByText(/Your recipes are safe on this device/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Retry sign-out cleanup' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByText('Session expired.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in / Create account' })).toBeTruthy();
  });

  it('local-only sign-out discloses that the server session may remain active', async () => {
    const m = mkStack();
    await signInA(m);
    m.api.on('logout', () => {
      throw apiFail(503, 'SERVICE_UNAVAILABLE');
    });
    await show(m);
    await act(async () => {
      await m.controller.signOut();
    });
    expect(screen.getByText('Signed out on this device.')).toBeTruthy();
    expect(screen.getByText(/server session may remain active/)).toBeTruthy();
  });

  it('incomplete sign-out: warning is NOT dismissable; visible Retry clears it only after verified cleanup', async () => {
    const m = mkStack();
    await signInA(m);
    bothFail(m);
    await show(m);
    await act(async () => {
      await m.controller.signOut();
    });
    expect(screen.getByText("Couldn't finish signing out.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    // persistent failure → retry fails honestly and the warning stays
    bothFail(m);
    await fireEvent.press(screen.getByRole('button', { name: 'Retry sign-out cleanup' }));
    await waitFor(() =>
      expect(screen.getByText("Cleanup isn't complete yet. You can try again.")).toBeTruthy(),
    );
    expect(screen.getByText("Couldn't finish signing out.")).toBeTruthy();
    expect((await m.restart()).kind).toBe('valid'); // honestly still restorable
    // healthy storage → verified outcome → warning cleared
    await fireEvent.press(screen.getByRole('button', { name: 'Retry sign-out cleanup' }));
    await waitFor(() => expect(screen.queryByText("Couldn't finish signing out.")).toBeNull());
    expect(screen.queryByRole('button', { name: 'Retry sign-out cleanup' })).toBeNull();
    expect((await m.restart()).kind).toBe('absent');
  });

  it('a compensation obligation (no notice) still exposes the Retry path without publishing stale auth state', async () => {
    const m = mkStack();
    await show(m);
    await hydrated(m);
    const r = await act(async () =>
      supersedeDuringReconcile(m, {
        afterHold: () => bothFail(m),
      }),
    );
    expect(r.kind).toBe('superseded-uncertain');
    expect(screen.getByText('Some sign-in data on this device is not cleared yet.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in / Create account' })).toBeTruthy(); // still guest
    await fireEvent.press(screen.getByRole('button', { name: 'Retry sign-out cleanup' }));
    await waitFor(() =>
      expect(screen.queryByText('Some sign-in data on this device is not cleared yet.')).toBeNull(),
    );
    expect((await m.restart()).kind).toBe('absent');
  });

  it('renders every account state in Spanish', async () => {
    await AsyncStorage.setItem('@recipme/language-preference', 'es');
    const m = mkStack();
    m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
    await show(m);
    await hydrated(m);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Iniciar sesión / Crear cuenta' })).toBeTruthy(),
    );
    await act(async () => {
      await m.controller.signIn('a@x.test', 'pw');
    });
    expect(screen.getByRole('button', { name: 'Cerrar sesión' })).toBeTruthy();
  });
});
