// Authentication service using AWS Amplify (Cognito)
// Provider-agnostic interface — swap provider by changing this file
// Roles are fetched from the database via GET /student/me, not from JWT claims
// See: cdk/lambda/jwtAuthorizer/jwtAuthorizer.js for backend auth implementation

import { signIn, signUp, signOut, fetchAuthSession, confirmSignUp, confirmSignIn, resetPassword, confirmResetPassword, resendSignUpCode } from 'aws-amplify/auth';
import { appConfig } from '@/config/aws-config';
import { signInWithMigrationFallback } from '@/lib/sign-in-fallback';
import { isSuperAdminFromClaims } from '@/lib/adminAccess';

export interface AuthTokens {
  idToken: string;
  accessToken: string;
}

export interface AuthUser {
  /** Database user ID, available after the profile loads. */
  userId?: string;
  username: string;
  email: string;
  groups: string[];
  /** From the ID token `cognito:groups` claim; for display gating only. */
  isSuperAdmin?: boolean;
}

export interface SignUpParams {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
}

export interface AuthResult {
  user: AuthUser;
  tokens: AuthTokens;
  needsConfirmation?: boolean;
  needsNewPassword?: boolean;
}

/** Response shape from GET /student/me */
interface UserProfileResponse {
  user_id?: string;
  user_email: string;
  first_name: string;
  last_name: string;
  roles: string[];
  organization_id: string | null;
}

class AuthService {
  // Session-level cache for user profile from /student/me
  private cachedUser: AuthUser | null = null;
  // Session-level cache for the ID token so we don't call fetchAuthSession()
  // on every API request. Refreshed automatically as it nears expiry.
  private cachedToken: string | null = null;
  private cachedTokenExp = 0; // token expiry, epoch seconds

  // Sign in with email and password
  async signIn(email: string, password: string): Promise<AuthResult> {
    // Clear cached profile and token on new sign-in
    this.cachedUser = null;
    this.cachedToken = null;
    this.cachedTokenExp = 0;

    // During the EC user migration window only (VITE_EC_MIGRATION_SIGNIN=true, set in the
    // Amplify console), a failed SRP sign-in is retried once with the password flow so the
    // Cognito migration trigger can run. Otherwise sign-in is unchanged.
    const srpSignIn = () => signIn({ username: email, password });
    const result = import.meta.env.VITE_EC_MIGRATION_SIGNIN === 'true'
      ? await signInWithMigrationFallback(
          srpSignIn,
          () => signIn({ username: email, password, options: { authFlowType: 'USER_PASSWORD_AUTH' } }),
        )
      : await srpSignIn();

    if (result.nextStep?.signInStep === 'CONFIRM_SIGN_UP') {
      return {
        user: { username: email, email, groups: [] },
        tokens: { idToken: '', accessToken: '' },
        needsConfirmation: true,
      };
    }

    if (result.nextStep?.signInStep === 'CONFIRM_SIGN_IN_WITH_NEW_PASSWORD_REQUIRED') {
      return {
        user: { username: email, email, groups: [] },
        tokens: { idToken: '', accessToken: '' },
        needsNewPassword: true,
      };
    }

    return this.buildAuthResult();
  }

  // Sign up with email, password, and name
  async signUp(params: SignUpParams): Promise<{ needsConfirmation: boolean }> {
    const result = await signUp({
      username: params.email,
      password: params.password,
      options: {
        userAttributes: {
          email: params.email,
          given_name: params.firstName,
          family_name: params.lastName,
        },
      },
    });

    return {
      needsConfirmation: result.nextStep?.signUpStep === 'CONFIRM_SIGN_UP',
    };
  }

  // Confirm sign up with verification code
  async confirmSignUp(email: string, code: string): Promise<void> {
    await confirmSignUp({ username: email, confirmationCode: code });
  }

  // Resend sign up verification code
  async resendSignUpCode(email: string): Promise<void> {
    await resendSignUpCode({ username: email });
  }

  // Complete new password challenge (for admin-created users with temporary passwords)
  async completeNewPassword(newPassword: string): Promise<AuthResult> {
    await confirmSignIn({ challengeResponse: newPassword });
    return this.buildAuthResult();
  }

  // Initiate forgot password flow — sends a verification code to the user's email
  async forgotPassword(email: string): Promise<void> {
    await resetPassword({ username: email });
  }

  // Confirm forgot password with verification code and new password
  async confirmForgotPassword(email: string, code: string, newPassword: string): Promise<void> {
    await confirmResetPassword({ username: email, confirmationCode: code, newPassword });
  }

  // Sign out and clear cached profile.
  // Uses global sign-out to revoke all refresh tokens server-side,
  // preventing stolen tokens from being used after the user logs out.
  async signOut(): Promise<void> {
    this.cachedUser = null;
    this.cachedToken = null;
    this.cachedTokenExp = 0;
    await signOut({ global: true });
  }

  // Force a Cognito session refresh and return the new ID token. Used by the
  // voice client to send a new token to the socket server before the old one expires.
  async refreshIdToken(): Promise<string | null> {
    try {
      const session = await fetchAuthSession({ forceRefresh: true });
      const idToken = session.tokens?.idToken;
      const token = idToken?.toString() || null;
      this.cachedToken = token;
      const exp = idToken?.payload?.exp;
      this.cachedTokenExp = typeof exp === 'number' ? exp : 0;
      return token;
    } catch {
      return null;
    }
  }

  // Get current ID token for API requests.
  // Returns the cached token while it's still valid (with a 60s safety buffer)
  // to avoid a fetchAuthSession() call on every request.
  async getIdToken(): Promise<string | null> {
    const nowSec = Math.floor(Date.now() / 1000);
    if (this.cachedToken && nowSec < this.cachedTokenExp - 60) {
      return this.cachedToken;
    }
    try {
      const session = await fetchAuthSession();
      const idToken = session.tokens?.idToken;
      const token = idToken?.toString() || null;
      this.cachedToken = token;
      const exp = idToken?.payload?.exp;
      this.cachedTokenExp = typeof exp === 'number' ? exp : 0;
      return token;
    } catch {
      this.cachedToken = null;
      this.cachedTokenExp = 0;
      return null;
    }
  }

  // Fetch user profile from GET /student/me using the ID token
  private async fetchUserProfile(idToken: string, isSuperAdmin = false): Promise<AuthUser | null> {
    const endpoint = appConfig.api.endpoint.replace(/\/+$/, '');
    const url = `${endpoint}/student/me`;

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': idToken,
      },
    });

    if (response.status === 404) {
      // No user record in database — treat as unauthenticated
      return null;
    }

    if (!response.ok) {
      throw new Error(`/student/me returned ${response.status}`);
    }

    const profile: UserProfileResponse = await response.json();

    return {
      userId: profile.user_id,
      username: profile.user_email,
      email: profile.user_email,
      // Super admins (Cognito group) get the admin screens even without the database admin role.
      groups: isSuperAdmin ? [...new Set([...(profile.roles || []), 'admin'])] : profile.roles || [],
      isSuperAdmin,
    };
  }

  // Get current authenticated user with roles from the database
  async getCurrentUser(): Promise<AuthUser | null> {
    // Return cached user if available
    if (this.cachedUser) {
      return this.cachedUser;
    }

    try {
      const session = await fetchAuthSession();
      const idToken = session.tokens?.idToken;
      if (!idToken) {
        console.log('No idToken found');
        return null;
      }

      const tokenString = idToken.toString();

      try {
        const user = await this.fetchUserProfile(tokenString, isSuperAdminFromClaims(idToken.payload));
        if (user) {
          this.cachedUser = user;
        }
        return user;
      } catch (error) {
        // Network error — return cached user if available, otherwise null
        console.error('Error fetching user profile from /student/me:', error);
        if (this.cachedUser) {
          return this.cachedUser;
        }
        return null;
      }
    } catch (error) {
      console.error('Error getting current user:', error);
      return null;
    }
  }

  // Clear the cached user profile (useful when roles may have changed)
  clearUserCache(): void {
    this.cachedUser = null;
  }

  // Check if user is authenticated
  async isAuthenticated(): Promise<boolean> {
    try {
      const session = await fetchAuthSession();
      return !!session.tokens?.idToken;
    } catch {
      return false;
    }
  }

  // Check if user has a specific role using cached user profile
  async hasRole(role: 'student' | 'instructor' | 'admin'): Promise<boolean> {
    const user = await this.getCurrentUser();
    return user?.groups.includes(role) || false;
  }

  // Build auth result from current session
  private async buildAuthResult(): Promise<AuthResult> {
    const session = await fetchAuthSession();

    if (!session.tokens) {
      throw new Error('Failed to get user session after sign in');
    }

    const idToken = session.tokens.idToken;
    const payload = idToken?.payload;

    // Try to get full user profile from /student/me
    let user = await this.getCurrentUser();

    // Fallback: if /student/me fails, build a minimal user from the JWT payload
    // so sign-in still succeeds. Roles will be fetched on the next getCurrentUser() call.
    if (!user && payload) {
      user = {
        username: (payload.email as string) || (payload.sub as string) || '',
        email: (payload.email as string) || '',
        groups: isSuperAdminFromClaims(payload) ? ['admin'] : [], // roles will be populated when /student/me becomes available
        isSuperAdmin: isSuperAdminFromClaims(payload),
      };
      console.warn('Using fallback user from JWT — /student/me was unavailable');
    }

    if (!user) {
      throw new Error('Failed to get user session after sign in');
    }

    return {
      user,
      tokens: {
        idToken: session.tokens.idToken?.toString() || '',
        accessToken: session.tokens.accessToken?.toString() || '',
      },
    };
  }
}

export const authService = new AuthService();
