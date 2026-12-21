import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
  type PropsWithChildren,
} from 'react';
import { AppState } from 'react-native';
import { getDefaultVault, type Vault } from '@/lib/secure-vault';
import { createAuthApi, type AuthApi } from './api-auth';
import type { PublicUser, UpdateUserRequest } from '@recipe-manager/shared';
import {
  AuthController,
  type AuthSnapshot,
  type AuthenticateResult,
  type OwnerContext,
  type RemoteApplySource,
  type RequestOptions,
  type RetryResult,
  type SignOutOutcome,
  type UpdateProfileResult,
} from './auth-controller';

export interface AuthContextValue extends AuthSnapshot {
  signIn(email: string, password: string): Promise<AuthenticateResult>;
  signUp(displayName: string, email: string, password: string): Promise<AuthenticateResult>;
  signOut(): Promise<{ outcome: SignOutOutcome; remote: number | string }>;
  /** Retries every unresolved cleanup obligation; clears warnings only on verified outcomes. */
  retrySignOutCleanup(): Promise<RetryResult>;
  dismissNotice(id: number): void;
  reconnect(): Promise<void>;
  /** Generation-bound authenticated request (see AuthController.authedRequest). */
  authedRequest<T>(run: (bearer: string) => Promise<T>, options?: RequestOptions): Promise<T>;
  /**
   * Mints the originating `{gen,sid,userId,opSeq}` binding for a remote
   * profile read — capture BEFORE dispatching the request (Phase 3E).
   */
  ownerContext(): OwnerContext | null;
  /** Applies a remote profile document under the originating binding + ordering rules. */
  applyRemoteUser(
    user: PublicUser,
    ctx: OwnerContext,
    source: RemoteApplySource,
  ): Promise<'applied' | 'dropped'>;
  /**
   * Serialized profile-mutation lane — one PATCH in flight per owner;
   * unresolved writes block later edits unless `force` is set (qualified,
   * non-final result).
   */
  updateRemoteProfile(
    patch: UpdateUserRequest,
    o?: { signal?: AbortSignal; force?: boolean },
  ): Promise<UpdateProfileResult>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export interface AuthProviderProps extends PropsWithChildren {
  /** Test seams — production uses the native vault and the default API client. */
  vault?: Vault;
  api?: AuthApi;
  controller?: AuthController;
  /** Skip startup hydration (tests that drive the controller directly). */
  hydrate?: boolean;
}

/**
 * Guest-first auth state. Never blocks first paint: the app renders for
 * guests immediately while the session restores in the background.
 */
export function AuthProvider({
  children,
  vault,
  api,
  controller: injected,
  hydrate = true,
}: AuthProviderProps) {
  const [controller] = useState(
    () =>
      injected ??
      new AuthController({ vault: vault ?? getDefaultVault(), api: api ?? createAuthApi() }),
  );
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  );

  useEffect(() => {
    if (hydrate) void controller.hydrate();
  }, [controller, hydrate]);

  // Offline → online recovery: retry the refresh whenever the app returns to the foreground while degraded.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') void controller.reconnect();
    });
    return () => sub.remove();
  }, [controller]);

  const value = useMemo<AuthContextValue>(
    () => ({
      ...snapshot,
      signIn: (email, password) => controller.signIn(email, password),
      signUp: (displayName, email, password) => controller.signUp(displayName, email, password),
      signOut: () => controller.signOut(),
      retrySignOutCleanup: () => controller.retrySignOutCleanup(),
      dismissNotice: (id) => controller.dismissNotice(id),
      reconnect: () => controller.reconnect(),
      authedRequest: (run, options) => controller.authedRequest(run, options),
      ownerContext: () => controller.ownerContext(),
      applyRemoteUser: (u, ctx, source) => controller.applyRemoteUser(u, ctx, source),
      updateRemoteProfile: (patch, o) => controller.updateRemoteProfile(patch, o),
    }),
    [controller, snapshot],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within <AuthProvider>');
  return ctx;
}

/**
 * Non-throwing variant — returns null when no AuthProvider is mounted.
 * Used by downstream providers that must degrade to guest semantics in
 * test trees without a full auth stack.
 */
export function useAuthOptional(): AuthContextValue | null {
  return useContext(AuthContext);
}
