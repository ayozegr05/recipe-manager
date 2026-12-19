import {
  confirmError,
  displayNameError,
  emailError,
  messageForResult,
  passwordError,
} from '../auth-form';

describe('shared-contract field validation', () => {
  it('email: trimmed/lowercased contract; invalid addresses rejected', () => {
    expect(emailError('  Ana@Example.COM ')).toBeNull();
    expect(emailError('nope')).toMatchObject({ key: 'auth.error.emailInvalid', field: 'email' });
    expect(emailError('')).not.toBeNull();
  });

  it('password: 10–128 characters (approved security spec)', () => {
    expect(passwordError('x'.repeat(9))).not.toBeNull();
    expect(passwordError('x'.repeat(10))).toBeNull();
    expect(passwordError('x'.repeat(128))).toBeNull();
    expect(passwordError('x'.repeat(129))).not.toBeNull();
  });

  it('display name: 1–80 characters after trimming', () => {
    expect(displayNameError('  ')).not.toBeNull();
    expect(displayNameError('Chef Ana')).toBeNull();
    expect(displayNameError('x'.repeat(81))).not.toBeNull();
  });

  it('confirmation must match exactly', () => {
    expect(confirmError('abc', 'abc')).toBeNull();
    expect(confirmError('abc', 'abd')).toMatchObject({ field: 'confirmPassword' });
  });
});

describe('messageForResult — honest, body-free copy', () => {
  const rejected = (
    status: number | 'network' | 'timeout' | 'config',
    code?: string,
    retryAfterSec?: number,
  ) => messageForResult({ kind: 'rejected', failure: { status, code, retryAfterSec } });

  it('no message for success / stale / already-authenticated outcomes', () => {
    for (const kind of ['ok', 'superseded', 'already-authenticated'] as const) {
      expect(messageForResult({ kind })).toBeNull();
    }
  });

  it('maps statuses to localized keys under the right field', () => {
    expect(rejected(401, 'INVALID_CREDENTIALS')).toMatchObject({
      key: 'auth.error.invalidCredentials',
      field: 'password',
    });
    expect(rejected(409, 'EMAIL_TAKEN')).toMatchObject({
      key: 'auth.error.emailTaken',
      field: 'email',
    });
    expect(rejected(409, 'SOMETHING_ELSE')).toMatchObject({ key: 'auth.error.server' });
    expect(rejected(429)).toMatchObject({ key: 'auth.error.rateLimited' });
    expect(rejected(429, 'RATE_LIMITED', 4.2)).toMatchObject({
      key: 'auth.error.rateLimitedIn',
      params: { seconds: 5 },
    });
    expect(rejected('network')).toMatchObject({ key: 'auth.error.offline' });
    expect(rejected('timeout')).toMatchObject({ key: 'auth.error.offline' });
    expect(rejected(503)).toMatchObject({ key: 'auth.error.server' });
    expect(rejected('config')).toMatchObject({ key: 'auth.error.server' });
  });

  it('storage outcomes are explicit — never reported as success', () => {
    expect(messageForResult({ kind: 'write-failed', priorRemains: false })).toMatchObject({
      key: 'auth.error.storage',
    });
    expect(messageForResult({ kind: 'vault-unavailable' })).toMatchObject({
      key: 'auth.error.storage',
    });
    expect(messageForResult({ kind: 'write-uncertain' })).toMatchObject({
      key: 'auth.error.storageUncertain',
    });
    expect(messageForResult({ kind: 'superseded-uncertain' })).toMatchObject({
      key: 'auth.error.storageUncertain',
    });
  });
});
