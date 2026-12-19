import { AppState } from 'react-native';
import { render, screen, waitFor, act } from '@testing-library/react-native';
import { AppText } from '@/design-system/components';
import {
  ENTRY_KEY,
  PERMIT_KEY,
  SID_A,
  entryOf,
  mkStack,
  refreshBody,
  type Stack,
} from '@/test-utils/auth-harness';
import { AuthProvider, useAuth } from '../AuthProvider';
import { ThemeProvider } from '@/design-system/theme/ThemeProvider';
import { I18nProvider } from '@/i18n';

function Probe() {
  const { status, user, recoveryPending } = useAuth();
  return (
    <AppText>{`${status}|${user?.id ?? 'none'}|${recoveryPending ? 'recovery' : 'clean'}`}</AppText>
  );
}

const seed = (m: Stack) => {
  m.secM.set(ENTRY_KEY, JSON.stringify(entryOf('r0', null, SID_A, 'secA')));
  m.asM.set(PERMIT_KEY, JSON.stringify({ v: 1, rev: 'r0' }));
};
const mount = (m: Stack, hydrate = true) =>
  render(
    <ThemeProvider>
      <I18nProvider>
        <AuthProvider controller={m.controller} hydrate={hydrate}>
          <Probe />
        </AuthProvider>
      </I18nProvider>
    </ThemeProvider>,
  );

describe('AuthProvider', () => {
  it('renders children immediately (guest-first) and restores the session in the background', async () => {
    const m = mkStack();
    seed(m);
    m.api.on('refresh', () => refreshBody(SID_A, 'secA2', 'atA2'));
    await mount(m);
    expect(screen.getByText(/^(loading|connecting|authenticated)\|/)).toBeTruthy(); // never blocked on auth
    await waitFor(() => expect(screen.getByText('authenticated|uA|clean')).toBeTruthy());
  });

  it('an empty vault settles to guest without any network call', async () => {
    const m = mkStack();
    await mount(m);
    await waitFor(() => expect(screen.getByText('guest|none|clean')).toBeTruthy());
    expect(m.api.calls).toHaveLength(0);
  });

  it('hydrate={false} leaves the controller untouched (loading)', async () => {
    const m = mkStack();
    await mount(m, false);
    expect(screen.getByText('loading|none|clean')).toBeTruthy();
    expect(m.sec.ops).toHaveLength(0);
  });

  it('foreground transition reconnects a degraded session; the listener is removed on unmount', async () => {
    const m = mkStack();
    seed(m);
    const handlers: ((s: string) => void)[] = [];
    const remove = jest.fn();
    const spy = jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _t: string,
      h: (s: string) => void,
    ) => {
      handlers.push(h); // I18nProvider registers one too — collect them all
      return { remove };
    }) as never);
    const view = await mount(m);
    await waitFor(() => expect(screen.getByText('degraded|uA|clean')).toBeTruthy()); // offline at launch
    m.api.on('refresh', () => refreshBody(SID_A, 'secA2', 'atA2'));
    await act(async () => {
      handlers.forEach((h) => h('active'));
    });
    await waitFor(() => expect(screen.getByText('authenticated|uA|clean')).toBeTruthy());
    await view.unmount();
    expect(remove).toHaveBeenCalledTimes(handlers.length); // every registered listener cleaned up
    spy.mockRestore();
  });

  it('useAuth outside the provider fails loudly', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(render(<Probe />)).rejects.toThrow(/useAuth must be used within/);
    err.mockRestore();
  });
});
