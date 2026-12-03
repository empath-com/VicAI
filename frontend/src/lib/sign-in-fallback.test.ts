import { describe, expect, it, vi } from 'vitest';
import { shouldRetryWithPasswordFlow, signInWithMigrationFallback } from './sign-in-fallback';

const err = (name: string, message = name) => Object.assign(new Error(message), { name });

describe('signInWithMigrationFallback', () => {
  it('does not retry when SRP succeeds', async () => {
    const password = vi.fn();
    await expect(signInWithMigrationFallback(async () => 'srp', password)).resolves.toBe('srp');
    expect(password).not.toHaveBeenCalled();
  });

  it.each(['UserNotFoundException', 'NotAuthorizedException'])('retries once with the password flow after %s', async (name) => {
    const password = vi.fn(async () => 'migrated');
    const srp = vi.fn(async () => { throw err(name); });
    await expect(signInWithMigrationFallback(srp, password)).resolves.toBe('migrated');
    expect(srp).toHaveBeenCalledTimes(1);
    expect(password).toHaveBeenCalledTimes(1);
  });

  it('surfaces the original error when the password flow is not enabled', async () => {
    const original = err('NotAuthorizedException', 'Incorrect username or password.');
    await expect(
      signInWithMigrationFallback(
        async () => { throw original; },
        async () => { throw err('InvalidParameterException', 'USER_PASSWORD_AUTH flow not enabled'); },
      ),
    ).rejects.toBe(original);
  });

  it.each([
    err('NetworkError'),
    err('UserNotConfirmedException'),
    err('NotAuthorizedException', 'Password attempts exceeded'),
    err('NotAuthorizedException', 'User is disabled.'),
  ])('does not retry for $name / $message', async (error) => {
    const password = vi.fn();
    await expect(signInWithMigrationFallback(async () => { throw error; }, password)).rejects.toBe(error);
    expect(password).not.toHaveBeenCalled();
  });

  it('classifies non-error values safely', () => {
    expect(shouldRetryWithPasswordFlow(undefined)).toBe(false);
    expect(shouldRetryWithPasswordFlow('x')).toBe(false);
  });
});
