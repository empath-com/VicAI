// Cognito runs the UserMigration trigger only for USER_PASSWORD_AUTH, never for the
// default SRP flow. When SRP fails because the user may not be migrated yet, retry once
// with USER_PASSWORD_AUTH. Pools without the migration trigger just fail the retry the
// same way, and the caller always sees the original SRP error.

const RETRYABLE = new Set(['UserNotFoundException', 'NotAuthorizedException']);
// Retrying a locked or disabled account would only add a failed attempt.
const NOT_RETRYABLE_MESSAGE = /attempts exceeded|disabled/i;

function errorInfo(error: unknown): { name?: string; message?: string } {
  return typeof error === 'object' && error !== null ? (error as { name?: string; message?: string }) : {};
}

export function shouldRetryWithPasswordFlow(error: unknown): boolean {
  const { name, message } = errorInfo(error);
  return !!name && RETRYABLE.has(name) && !NOT_RETRYABLE_MESSAGE.test(message ?? '');
}

export async function signInWithMigrationFallback<T>(
  srpSignIn: () => Promise<T>,
  passwordSignIn: () => Promise<T>,
): Promise<T> {
  try {
    return await srpSignIn();
  } catch (srpError) {
    if (!shouldRetryWithPasswordFlow(srpError)) throw srpError;
    try {
      return await passwordSignIn();
    } catch {
      // Includes InvalidParameterException when USER_PASSWORD_AUTH is not enabled on the client.
      throw srpError;
    }
  }
}
