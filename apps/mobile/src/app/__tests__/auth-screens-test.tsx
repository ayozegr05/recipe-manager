import AsyncStorage from '@react-native-async-storage/async-storage';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { router } from 'expo-router';
import { ApiNetworkError } from '@/lib/api-client';
import { renderWithProviders } from '@/test-utils/renderWithProviders';
import { deferred } from '@/test-utils/mem-store';
import {
  PERMIT_KEY,
  SID_A,
  apiFail,
  loginBody,
  mkStack,
  type Stack,
} from '@/test-utils/auth-harness';
import LoginScreen from '../(auth)/login';
import RegisterScreen from '../(auth)/register';

jest.mock('expo-router', () => ({
  router: {
    push: jest.fn(),
    replace: jest.fn(),
    dismissAll: jest.fn(),
    navigate: jest.fn(),
    canDismiss: jest.fn(() => true),
  },
  Stack: { Screen: () => null },
  useLocalSearchParams: () => ({}),
}));

const LANGUAGE_KEY = '@recipme/language-preference';
const GOOD_PASSWORD = ['correct', 'horse', 'battery'].join('-');

const renderWith = async (ui: React.ReactElement, m: Stack = mkStack()) => {
  await renderWithProviders(ui, { auth: { controller: m.controller, hydrate: false } });
  return m;
};
const type = async (label: string, value: string) =>
  fireEvent.changeText(screen.getByLabelText(label), value);
const press = async (name: string) => fireEvent.press(screen.getByRole('button', { name }));

beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
});

describe('LoginScreen', () => {
  it('renders the fields, the separate eye toggle and the honest local-data note', async () => {
    await renderWith(<LoginScreen />);
    expect(screen.getByLabelText('Email')).toBeTruthy();
    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(true);
    expect(screen.getByText(/signing in never deletes or uploads them/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Create account' })).toBeTruthy();
  });

  it('the eye IconButton toggles visibility and announces the opposite action', async () => {
    await renderWith(<LoginScreen />);
    await fireEvent.press(screen.getByLabelText('Show password'));
    expect(screen.getByLabelText('Password').props.secureTextEntry).toBe(false);
    expect(screen.getByLabelText('Hide password')).toBeTruthy();
  });

  it('validates with the shared contract and never calls the API for invalid input', async () => {
    const m = await renderWith(<LoginScreen />);
    await type('Email', 'not-an-email');
    await type('Password', 'short');
    await press('Sign in');
    expect(screen.getByText('Enter a valid email address')).toBeTruthy();
    expect(screen.getByText('Password must be between 10 and 128 characters')).toBeTruthy();
    expect(m.api.count('login')).toBe(0);
  });

  it('success: normalizes the email, commits the session, dismisses the modal', async () => {
    const m = mkStack();
    m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
    await renderWith(<LoginScreen />, m);
    await type('Email', '  Ana@Example.COM ');
    await type('Password', GOOD_PASSWORD);
    await press('Sign in');
    await waitFor(() => expect(router.dismissAll).toHaveBeenCalledTimes(1));
    expect(m.api.args('login')).toEqual([{ email: 'ana@example.com', password: GOOD_PASSWORD }]);
    expect((await m.restart()).kind).toBe('valid');
  });

  it('401 → "Incorrect email or password" under the password field; form usable again', async () => {
    const m = mkStack();
    m.api.on('login', () => {
      throw apiFail(401, 'INVALID_CREDENTIALS');
    });
    await renderWith(<LoginScreen />, m);
    await type('Email', 'ana@example.com');
    await type('Password', GOOD_PASSWORD);
    await press('Sign in');
    await waitFor(() => expect(screen.getByText('Incorrect email or password')).toBeTruthy());
    expect(router.dismissAll).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Sign in' }).props.accessibilityState.disabled).toBe(
      false,
    );
  });

  it('429 with Retry-After → rate-limit copy with the wait; offline → connectivity copy', async () => {
    const m = mkStack();
    m.api.on('login', () => {
      throw Object.assign(apiFail(429, 'RATE_LIMITED'), { retryAfterSec: 17 });
    });
    await renderWith(<LoginScreen />, m);
    await type('Email', 'ana@example.com');
    await type('Password', GOOD_PASSWORD);
    await press('Sign in');
    await waitFor(() =>
      expect(screen.getByText('Too many attempts. Try again in 17 s.')).toBeTruthy(),
    );
    m.api.on('login', () => {
      throw new ApiNetworkError();
    });
    await press('Sign in');
    await waitFor(() =>
      expect(
        screen.getByText("Can't reach the server. Check your connection and try again."),
      ).toBeTruthy(),
    );
  });

  it('a vault write failure is reported honestly and leaves nothing restorable', async () => {
    const m = mkStack();
    m.api.on('login', () => loginBody('uA', SID_A, 'secA', 'atA'));
    m.sec.failNext('set');
    await renderWith(<LoginScreen />, m);
    await type('Email', 'ana@example.com');
    await type('Password', GOOD_PASSWORD);
    await press('Sign in');
    await waitFor(() =>
      expect(
        screen.getByText("Couldn't save your session securely on this device. Please try again."),
      ).toBeTruthy(),
    );
    expect(router.dismissAll).not.toHaveBeenCalled();
    expect((await m.restart()).kind).not.toBe('valid');
  });

  it('double-tap sends exactly one request', async () => {
    const m = mkStack();
    const gate = deferred<ReturnType<typeof loginBody>>();
    m.api.on('login', () => gate.promise);
    await renderWith(<LoginScreen />, m);
    await type('Email', 'ana@example.com');
    await type('Password', GOOD_PASSWORD);
    const submit = screen.getByLabelText('Password').props.onSubmitEditing as () => Promise<void>;
    const first = submit();
    const second = submit(); // second tap while the first is in flight → ignored
    await waitFor(() => expect(m.api.count('login')).toBe(1));
    gate.resolve(loginBody('uA', SID_A, 'secA', 'atA'));
    await Promise.all([first, second]);
    await waitFor(() => expect(router.dismissAll).toHaveBeenCalledTimes(1));
    expect(m.api.count('login')).toBe(1);
  });

  it('"Create account" navigates to registration', async () => {
    await renderWith(<LoginScreen />);
    await press('Create account');
    expect(router.replace).toHaveBeenCalledWith('/register');
  });

  it('renders in Spanish when the language preference is es', async () => {
    await AsyncStorage.setItem(LANGUAGE_KEY, 'es');
    await renderWith(<LoginScreen />);
    await waitFor(() => expect(screen.getByLabelText('Correo electrónico')).toBeTruthy());
    expect(screen.getByLabelText('Contraseña')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Crear cuenta' })).toBeTruthy();
    expect(screen.getByLabelText('Mostrar contraseña')).toBeTruthy();
  });

  it('closing mid-submit does not crash and a late success still lands in the vault', async () => {
    const m = mkStack();
    const gate = deferred<ReturnType<typeof loginBody>>();
    m.api.on('login', () => gate.promise);
    const view = await renderWith(<LoginScreen />, m);
    await type('Email', 'ana@example.com');
    await type('Password', GOOD_PASSWORD);
    void fireEvent.press(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(m.api.count('login')).toBe(1));
    screen.unmount();
    gate.resolve(loginBody('uA', SID_A, 'secA', 'atA'));
    await waitFor(async () => expect((await view.restart()).kind).toBe('valid'));
  });
});

describe('RegisterScreen', () => {
  const fill = async (over: Partial<Record<string, string>> = {}) => {
    await type('Display name', over.name ?? '  Chef Ana ');
    await type('Email', over.email ?? 'Ana@Example.com');
    await type('Password', over.password ?? GOOD_PASSWORD);
    await type('Confirm password', over.confirm ?? GOOD_PASSWORD);
  };

  it('mismatched passwords block submission with an inline message', async () => {
    const m = await renderWith(<RegisterScreen />);
    await fill({ confirm: `${GOOD_PASSWORD}-x` });
    await press('Create account');
    expect(screen.getByText("Passwords don't match")).toBeTruthy();
    expect(m.api.count('register')).toBe(0);
  });

  it('empty display name is rejected by the shared contract', async () => {
    const m = await renderWith(<RegisterScreen />);
    await fill({ name: '   ' });
    await press('Create account');
    expect(screen.getByText('Enter a display name (up to 80 characters)')).toBeTruthy();
    expect(m.api.count('register')).toBe(0);
  });

  it('success trims/normalizes input and dismisses', async () => {
    const m = mkStack();
    m.api.on('register', () => loginBody('uA', SID_A, 'secA', 'atA'));
    await renderWith(<RegisterScreen />, m);
    await fill();
    await press('Create account');
    await waitFor(() => expect(router.dismissAll).toHaveBeenCalledTimes(1));
    expect(m.api.args('register')).toEqual([
      { displayName: 'Chef Ana', email: 'ana@example.com', password: GOOD_PASSWORD },
    ]);
  });

  it('409 EMAIL_TAKEN is shown under the email field', async () => {
    const m = mkStack();
    m.api.on('register', () => {
      throw apiFail(409, 'EMAIL_TAKEN');
    });
    await renderWith(<RegisterScreen />, m);
    await fill();
    await press('Create account');
    await waitFor(() =>
      expect(screen.getByText('An account with this email already exists')).toBeTruthy(),
    );
    expect(router.dismissAll).not.toHaveBeenCalled();
  });

  it('"I already have an account" navigates back to sign-in', async () => {
    await renderWith(<RegisterScreen />);
    await press('I already have an account');
    expect(router.replace).toHaveBeenCalledWith('/login');
  });

  it('never writes anything outside the permit key to AsyncStorage', async () => {
    const m = mkStack();
    m.api.on('register', () => loginBody('uA', SID_A, 'secA', 'atA'));
    await AsyncStorage.setItem('@recipme/sentinel', 'keep');
    await renderWith(<RegisterScreen />, m);
    await fill();
    await press('Create account');
    await waitFor(() => expect(router.dismissAll).toHaveBeenCalled());
    expect(await AsyncStorage.getItem('@recipme/sentinel')).toBe('keep');
    expect(
      m.as.ops
        .filter((o) => o.startsWith('set:') || o.startsWith('del:'))
        .every((o) => o.endsWith(PERMIT_KEY)),
    ).toBe(true);
  });
});
