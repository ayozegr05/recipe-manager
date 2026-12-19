import { displayNameSchema, emailSchema, passwordSchema } from '@recipe-manager/shared';
import type { MessageKey } from '@/i18n/locales/en';
import type { AuthenticateResult } from './auth-controller';

/** A message key (+ params) and the field it belongs under. */
export interface FormMessage {
  key: MessageKey;
  params?: Record<string, string | number>;
  field: 'email' | 'password' | 'displayName' | 'confirmPassword' | 'form';
}

export const emailError = (email: string): FormMessage | null =>
  emailSchema.safeParse(email).success ? null : { key: 'auth.error.emailInvalid', field: 'email' };

/** 10–128 characters per the approved security spec (shared contract). */
export const passwordError = (password: string): FormMessage | null =>
  passwordSchema.safeParse(password).success
    ? null
    : { key: 'auth.error.passwordLength', field: 'password' };

export const displayNameError = (name: string): FormMessage | null =>
  displayNameSchema.safeParse(name).success
    ? null
    : { key: 'auth.error.displayNameInvalid', field: 'displayName' };

export const confirmError = (password: string, confirm: string): FormMessage | null =>
  password === confirm ? null : { key: 'auth.error.passwordMismatch', field: 'confirmPassword' };

/**
 * Maps an authentication outcome to honest user-facing copy. Returns null
 * for outcomes that need no message (success, or a stale/ignored attempt).
 * Response bodies never reach the UI — only status + envelope code do.
 */
export function messageForResult(result: AuthenticateResult): FormMessage | null {
  switch (result.kind) {
    case 'ok':
    case 'superseded':
    case 'already-authenticated':
      return null;
    case 'rejected': {
      const { status, code, retryAfterSec } = result.failure;
      if (status === 401) return { key: 'auth.error.invalidCredentials', field: 'password' };
      if (status === 409 && code === 'EMAIL_TAKEN')
        return { key: 'auth.error.emailTaken', field: 'email' };
      if (status === 429) {
        return retryAfterSec != null && retryAfterSec > 0
          ? {
              key: 'auth.error.rateLimitedIn',
              params: { seconds: Math.ceil(retryAfterSec) },
              field: 'form',
            }
          : { key: 'auth.error.rateLimited', field: 'form' };
      }
      if (status === 'network' || status === 'timeout')
        return { key: 'auth.error.offline', field: 'form' };
      return { key: 'auth.error.server', field: 'form' };
    }
    case 'write-failed':
    case 'vault-unavailable':
    case 'entropy-unavailable':
      return { key: 'auth.error.storage', field: 'form' };
    case 'write-uncertain':
    case 'superseded-uncertain':
      return { key: 'auth.error.storageUncertain', field: 'form' };
  }
}
