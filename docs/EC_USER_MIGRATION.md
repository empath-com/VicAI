# EC user migration trigger (Phase 2)

Lets EC users sign in to VicAI with their existing EC password. Cognito calls a Lambda on first sign-in (or first password reset) of an unknown user, the Lambda checks the credentials against the EC user pool, and Cognito then creates the user in the VicAI pool.

**Status: built and tested locally only. Nothing has been deployed, enabled or run against any EC or VicAI pool, and no users have been migrated.** The trigger is off unless explicitly configured.

## How it works

- `cdk/lambda/userMigration/index.js` handles two Cognito sources:
  - `UserMigration_Authentication`: calls `InitiateAuth` with `USER_PASSWORD_AUTH` against the EC app client. On success it returns `email` (lower-cased) and `email_verified=true`, `finalUserStatus=CONFIRMED` and `messageAction=SUPPRESS`. A challenge response (NEW_PASSWORD_REQUIRED, MFA) is treated as a failure.
  - `UserMigration_ForgotPassword`: calls `AdminGetUser` on the EC pool; for an enabled, `CONFIRMED` or `RESET_REQUIRED` user it returns the same attributes so the user can reset the password in VicAI.
- Failures throw one constant message per trigger (`Bad password` / `User does not exist`) whatever the cause (wrong password, unknown, disabled, EC outage), so the caller cannot tell them apart. Passwords and tokens are never logged; only the AWS error name is.
- Case: EC usernames are case-sensitive, so the identifier is sent to EC exactly as typed; if EC answers not-found/not-authorised and the lower-cased form differs, it retries once with that. Only the VicAI attributes and the DB match use the lower-cased, trimmed email (the canonical form of `public.users.user_email`).
- `UserMigration_ForgotPassword` sets `desiredDeliveryMediums: ["EMAIL"]`.
- Deadline: Cognito gives a trigger 5 s. Both Lambdas have a 5 s timeout and a ~4 s internal deadline (SDK `AbortSignal`, request timeouts, `maxAttempts: 2`; Postgres `connect_timeout` 3 s and `statement_timeout` 3 s).
- Logging: infrastructure faults (timeouts, AccessDenied, AssumeRole failure, `InvalidParameterException` such as the client not allowing `USER_PASSWORD_AUTH`) are logged at ERROR with `category: "infrastructure"` and the error name; rejected credentials are WARN `category: "user"`. Cognito still receives only the constant message. No email, password or token is logged.
- Auth flow: the EC app client (`legacy/ec/cdk/lib/constructs/cognito-auth.ts`) enables `userPassword`, `userSrp` and `custom`, not `adminUserPassword`, so `USER_PASSWORD_AUTH` is used. It has no client secret.
- `cognito_sub`: UserMigration does not fire PostConfirmation, so the existing `addStudentOnSignUp` Lambda never runs for a migrated user and the ETL-imported row (same email, `cognito_sub` NULL) would stay NULL. When the trigger is enabled a second Lambda, `cdk/lambda/postAuthBackfill/`, is attached as the pool's PostAuthentication trigger. It runs `UPDATE users SET cognito_sub = <sub> WHERE LOWER(user_email) = <email> AND cognito_sub IS NULL`: it never inserts, never overwrites an existing sub and never fails a login. It never fails or delays a login beyond its ~4 s budget: on timeout or error it logs `emailHash` (a truncated SHA-256 of the email), returns the event unchanged and discards its connection; subs already handled by a warm container skip the database. It has its own role (VPC access/logs and `GetSecretValue` on the application read/write secret only, the secret other request Lambdas use). It is a separate Lambda, so `lambda/lib` (and the existing templates) are untouched and normal sign-ups behave as before. Forgot-password migrations also fire PostConfirmation (`ConfirmForgotPassword`), which uses the existing upsert and already sets the sub.

## Prerequisites

- The EC app client must keep `USER_PASSWORD_AUTH` enabled (EC has `userPassword: true`).
- The EC user pool must remain until the migration window ends; users not migrated by then cannot be migrated.
- Same-account EC pool: `AdminGetUser` is granted by IAM identity policy on the EC pool ARN. Cross-account pool: set `EC_MIGRATION_ROLE_ARN` (see below). `InitiateAuth` is a public-client call and needs no IAM permission either way.
- Browser sign-in: the frontend signs in with SRP, which never triggers the migration. Only when the frontend is built with `VITE_EC_MIGRATION_SIGNIN=true` (set it in the Amplify console for the migration window, then remove it and rebuild; CDK does not manage it because the Amplify app is protected by a stack policy), `frontend/src/lib/sign-in-fallback.ts` retries once with `USER_PASSWORD_AUTH` when SRP fails with `UserNotFoundException` or `NotAuthorizedException` (not for locked/disabled accounts). If the retry fails for any reason, for example the flow is not enabled on the client (`InvalidParameterException`), the original SRP error is shown. The GENRx2 app client already enables `USER_PASSWORD_AUTH`. While the flag is on, each failed sign-in also makes one password-flow attempt, so Cognito's failed-attempt lockout is reached after fewer typed passwords.
- Run the ETL first so each EC user already has a `public.users` row.

## Enabling

Set all three keys in the deployment environment file (`cdk/.env.example` lists them) or as CDK context. Setting only some fails synthesis (and `scripts/deploy.mjs` validation) with a clear error.

| Env key | CDK context |
|---|---|
| `EC_USER_POOL_ID` | `ecUserPoolId` (for example `ca-central-1_AbC123dEf`) |
| `EC_USER_POOL_CLIENT_ID` | `ecUserPoolClientId` |
| `EC_USER_POOL_REGION` | `ecUserPoolRegion` (must match the pool ID prefix) |
| `EC_MIGRATION_ROLE_ARN` (optional) | `ecMigrationRoleArn` |

### Cross-account EC pool

Optional `EC_MIGRATION_ROLE_ARN` (context `ecMigrationRoleArn`) is an IAM role in the EC account. Requires the three pool keys. The EC account ID is taken from the role ARN, so no separate account key is needed; the role ARN is validated. When set, the Lambda assumes the role through STS (credentials cached until one minute before expiry) for `AdminGetUser` only; CDK grants `sts:AssumeRole` on exactly that role ARN and omits the direct `AdminGetUser` grant (kept only if the role is in the VicAI stack account).

The migration Lambda has its own role, `<StackPrefix>-Api-userMigrationRole-<region>` (ARN also a stack output, `UserMigrationRoleArn`). The owner must create the role in the EC account (not done by this repo):

- Trust policy: principal is exactly that VicAI migration Lambda execution-role ARN (not the account root), action `sts:AssumeRole`.
- Permissions: `cognito-idp:AdminGetUser` on the EC pool ARN (`arn:aws:cognito-idp:<ec-region>:<ec-account>:userpool/<ec-pool-id>`) only.

Deploy order: deploy VicAI with the keys set (creating the role), read the role ARN, create the EC-account role trusting it, then forgot-password migration works. A role that does not exist yet makes lookups fail (logged as infrastructure, caller sees the generic message).

With the keys unset the synthesized templates are identical to the previous baseline. With them set, the API stack adds the `userMigration` and `postAuthBackfill` Lambdas, the `UserMigration` and `PostAuthentication` triggers, their dedicated roles, and either one IAM statement allowing only `cognito-idp:AdminGetUser` on that EC pool ARN or (with a role) `sts:AssumeRole` on that role. Disable by removing the keys and redeploying (owner-run).

## Order

1. Run the ETL (users imported into `public.users`, `cognito_sub` NULL).
2. Set the three keys and deploy (owner-run).
3. Users sign in with their EC email and password.
4. After the window closes, remove the keys.

## Verify

After an owner-run deployment, with a test EC user:

1. Sign in to VicAI as that user with the EC password; it should succeed and not send a welcome email.
2. `SELECT cognito_sub FROM users WHERE user_email = '<email>'` is now the new pool user's `sub`.
3. A wrong password and an unknown email both fail with the generic sign-in error.
4. Use "Forgot password" for another unmigrated EC user and complete the reset.
5. Check CloudWatch logs for `<StackPrefix>-userMigration` contain no passwords or tokens.

Manual browser test (after an owner-run deployment): sign in with an EC email in mixed case and the EC password; it should succeed through the password-flow retry. Also check a wrong password and a normal VicAI user still show the usual error and sign in.

Local checks: `cd cdk && npm run build && npx jest test/user-migration test/deploy-script test/lambda-bundle-integrity`; `cd frontend && npx vitest --run src/lib/sign-in-fallback.test.ts`.
