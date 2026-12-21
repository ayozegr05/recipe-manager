import { act } from '@testing-library/react-native';
import { router } from 'expo-router';
import { fireEvent, renderRouter, screen, testRouter, waitFor } from 'expo-router/testing-library';
import { dismissAuthFlow } from '@/features/auth/auth-modal';
import * as RootLayoutModule from '../_layout';
import * as TabsLayoutModule from '../(tabs)/_layout';
import * as TabsIndexModule from '../(tabs)/index';
import * as AuthLayoutModule from '../(auth)/_layout';
import * as LoginModule from '../(auth)/login';
import * as RegisterModule from '../(auth)/register';

/**
 * D-P1 regression — the auth modal must never be the only route. The root
 * stack anchors on `(tabs)`, so cold starts land on the guest recipe
 * collection, deep-linked auth screens always have the tabs underneath, and
 * closing the modal (X, Android Back, successful auth) returns to them.
 *
 * The auth provider is faked: these tests cover navigation, not the auth
 * controller (which has its own suites).
 */
jest.mock('@/features/auth/AuthProvider', () => {
  const state = {
    status: 'guest',
    user: null,
    notice: null,
    recoveryPending: false,
    signIn: jest.fn(async () => ({ kind: 'ok' })),
    signUp: jest.fn(async () => ({ kind: 'ok' })),
    signOut: jest.fn(async () => ({ outcome: 'LOGGED_OUT', remote: 200 })),
    retrySignOutCleanup: jest.fn(async () => ({ kind: 'noop' })),
    dismissNotice: jest.fn(),
    reconnect: jest.fn(),
    authedRequest: jest.fn(),
  };
  return {
    AuthProvider: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
    useAuth: () => state,
    // Guest state ⇒ ownerContext(): null — recipes resolve the local store.
    useAuthOptional: () => ({ ...state, ownerContext: () => null }),
    __mock: state,
  };
});

const stub = () => null;

const appTree = {
  _layout: RootLayoutModule,
  '(tabs)/_layout': TabsLayoutModule,
  '(tabs)/index': TabsIndexModule,
  '(tabs)/categories': { default: stub },
  '(tabs)/add': { default: stub },
  '(tabs)/favorites': { default: stub },
  '(tabs)/settings': { default: stub },
  '(auth)/_layout': AuthLayoutModule,
  '(auth)/login': LoginModule,
  '(auth)/register': RegisterModule,
  credits: { default: stub },
  'recipe/[id]': { default: stub },
  'recipe/form': { default: stub },
  'recipe/preview': { default: stub },
  'dev/design-system': { default: stub },
};

const guestHome = () => screen.getByText('Smart recipe manager');

describe('auth navigation (D-P1)', () => {
  it('cold start at the root URL lands on the guest tab collection, never on auth', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/' });
    expect(guestHome()).toBeTruthy();
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('a bare Expo Go URL with no route path still opens guest home, not the modal', async () => {
    const r = await renderRouter(appTree, { initialUrl: 'exp://127.0.0.1:8081' });
    expect(guestHome()).toBeTruthy();
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('a direct /login deep link keeps the tabs anchor underneath and closes back to guest home', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/login' });
    expect(screen.getByText('Email *')).toBeTruthy();
    // The anchor renders (tabs) below the modal: closing leaves the app on the collection.
    await fireEvent.press(screen.getByLabelText('Close'));
    await waitFor(() => expect(guestHome()).toBeTruthy());
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('a direct /register deep link also anchors on the tabs', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/register' });
    expect(screen.getByText(/Confirm password/)).toBeTruthy();
    await fireEvent.press(screen.getByLabelText('Close'));
    await waitFor(() => expect(guestHome()).toBeTruthy());
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('Settings-style push with withAnchor: Back from the modal lands on the tabs', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/' });
    expect(guestHome()).toBeTruthy();
    // Mirrors AccountCard's "Sign in / Create account" action.
    await act(async () => {
      router.push('/login', { withAnchor: true });
    });
    await waitFor(() => expect(screen.getByText('Email *')).toBeTruthy());
    // Android Back: the anchor keeps (tabs) underneath, so Back pops the modal
    // to the collection instead of exiting the app.
    await testRouter.back();
    expect(guestHome()).toBeTruthy();
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('successful sign-in dismisses the modal and lands on the tabs', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/login' });
    await fireEvent.changeText(screen.getByLabelText('Email'), 'a@example.test');
    await fireEvent.changeText(screen.getByLabelText('Password'), 'correct-horse-battery');
    await fireEvent.press(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(guestHome()).toBeTruthy());
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('closing the modal never dispatches POP_TO_TOP against an empty stack', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/login' });
    expect(router.canDismiss()).toBe(true);
    await testRouter.dismissAll();
    await waitFor(() => expect(guestHome()).toBeTruthy());
    expect(r.getSegments()).toEqual(['(tabs)']);
  });

  it('the nothing-dismissible fallback replaces the stack — Back cannot return to auth', async () => {
    const r = await renderRouter(appTree, { initialUrl: '/login' });
    // Force the modal-only condition D-P1 produced before the anchor: with no
    // dismissible route, dismissAll would dispatch POP_TO_TOP, and a plain
    // navigate would leave the modal reachable via Back.
    const spy = jest.spyOn(router, 'canDismiss').mockReturnValue(false);
    try {
      await act(async () => dismissAuthFlow());
    } finally {
      spy.mockRestore();
    }
    await waitFor(() => expect(guestHome()).toBeTruthy());
    expect(r.getSegments()).toEqual(['(tabs)']);
    await testRouter.back();
    expect(r.getSegments()).toEqual(['(tabs)']);
  });
});
