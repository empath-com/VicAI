const {
  CognitoIdentityProviderClient,
  InitiateAuthCommand,
  AdminGetUserCommand,
} = require("@aws-sdk/client-cognito-identity-provider");
const { STSClient, AssumeRoleCommand } = require("@aws-sdk/client-sts");

// Cognito shows the caller a generic failure for any error thrown here. The
// message is constant per trigger so wrong password, unknown user and disabled
// user cannot be told apart.
const AUTH_FAILURE = "Bad password";
const FORGOT_FAILURE = "User does not exist";

// Cognito gives a trigger 5 s. All SDK calls share one deadline below that.
const DEADLINE_MS = 4000;
const SDK_CONFIG = { maxAttempts: 2, requestHandler: { requestTimeout: 3500, connectionTimeout: 1500 } };
const CREDENTIAL_REFRESH_MARGIN_MS = 60_000;

// Errors that mean "this user or password is not valid", as opposed to a fault in
// our configuration, permissions, network or the EC pool. Anything else is logged as infrastructure.
const USER_ERRORS = new Set([
  "NotAuthorizedException",
  "UserNotFoundException",
  "PasswordResetRequiredException",
  "UserNotConfirmedException",
]);
// A username that exists in the EC pool only in a different case answers like an unknown user.
const RETRY_WITH_LOWERCASE = new Set(["NotAuthorizedException", "UserNotFoundException"]);

let publicClient;
let adminClient;
let adminClientExpiry = 0;
let stsClient;

function getPublicClient() {
  publicClient ??= new CognitoIdentityProviderClient({ region: process.env.EC_USER_POOL_REGION, ...SDK_CONFIG });
  return publicClient;
}

// With EC_MIGRATION_ROLE_ARN the EC pool lives in another account: AdminGetUser is
// signed with credentials assumed from that role, cached until shortly before expiry.
async function getAdminClient(signal) {
  const roleArn = process.env.EC_MIGRATION_ROLE_ARN;
  if (!roleArn) return getPublicClient();
  if (adminClient && Date.now() < adminClientExpiry) return adminClient;
  stsClient ??= new STSClient({ region: process.env.EC_USER_POOL_REGION, ...SDK_CONFIG });
  const { Credentials } = await stsClient.send(
    new AssumeRoleCommand({ RoleArn: roleArn, RoleSessionName: "vicai-user-migration", DurationSeconds: 900 }),
    { abortSignal: signal }
  );
  if (!Credentials?.AccessKeyId || !Credentials.SecretAccessKey || !Credentials.SessionToken) {
    throw Object.assign(new Error("AssumeRole returned no credentials"), { name: "AssumeRoleFailure" });
  }
  const expiresAt = Credentials.Expiration ? new Date(Credentials.Expiration).getTime() : Date.now() + 900_000;
  adminClient = new CognitoIdentityProviderClient({
    region: process.env.EC_USER_POOL_REGION,
    ...SDK_CONFIG,
    credentials: {
      accessKeyId: Credentials.AccessKeyId,
      secretAccessKey: Credentials.SecretAccessKey,
      sessionToken: Credentials.SessionToken,
      expiration: new Date(expiresAt),
    },
  });
  adminClientExpiry = expiresAt - CREDENTIAL_REFRESH_MARGIN_MS;
  return adminClient;
}

function canonicalEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function isEmail(value) {
  return /^[^\s@]+@[^\s@]+$/.test(value);
}

function attributesFor(email) {
  return { email, email_verified: "true" };
}

// Identifier exactly as typed first (EC usernames are case-sensitive), then the lower-cased form.
function candidates(raw) {
  const canonical = canonicalEmail(raw);
  return raw === canonical ? [raw] : [raw, canonical];
}

function report(err) {
  const reason = err?.name ?? "Error";
  const infra = !USER_ERRORS.has(reason);
  // Only the error name is logged; never the request, password, tokens or the user's identifier.
  console[infra ? "error" : "warn"](
    JSON.stringify({
      level: infra ? "ERROR" : "WARN",
      category: infra ? "infrastructure" : "user",
      message: infra ? "EC pool call failed" : "EC credentials rejected",
      reason,
    })
  );
}

async function authenticate(raw, password, signal) {
  let lastError;
  for (const username of candidates(raw)) {
    try {
      const result = await getPublicClient().send(
        new InitiateAuthCommand({
          AuthFlow: "USER_PASSWORD_AUTH",
          ClientId: process.env.EC_USER_POOL_CLIENT_ID,
          AuthParameters: { USERNAME: username, PASSWORD: password },
        }),
        { abortSignal: signal }
      );
      // Any challenge (NEW_PASSWORD_REQUIRED, MFA, ...) is not a completed login.
      return Boolean(result.AuthenticationResult?.AccessToken);
    } catch (err) {
      lastError = err;
      if (!RETRY_WITH_LOWERCASE.has(err?.name)) break;
    }
  }
  throw lastError;
}

async function lookup(raw, signal) {
  let lastError;
  for (const username of candidates(raw)) {
    try {
      const client = await getAdminClient(signal);
      const user = await client.send(
        new AdminGetUserCommand({ UserPoolId: process.env.EC_USER_POOL_ID, Username: username }),
        { abortSignal: signal }
      );
      if (user.Enabled === false) return null;
      if (!["CONFIRMED", "RESET_REQUIRED"].includes(user.UserStatus)) return null;
      const attr = (user.UserAttributes ?? []).find((a) => a.Name === "email");
      return canonicalEmail(attr?.Value) || canonicalEmail(raw);
    } catch (err) {
      lastError = err;
      if (err?.name !== "UserNotFoundException") break;
    }
  }
  throw lastError;
}

exports.handler = async (event) => {
  const source = event.triggerSource;
  if (!process.env.EC_USER_POOL_ID || !process.env.EC_USER_POOL_CLIENT_ID || !process.env.EC_USER_POOL_REGION) {
    console.error(JSON.stringify({ level: "ERROR", category: "infrastructure", message: "EC user pool is not configured" }));
    throw new Error(AUTH_FAILURE);
  }

  const raw = typeof event.userName === "string" ? event.userName : "";
  const canonical = canonicalEmail(raw);
  const signal = AbortSignal.timeout(DEADLINE_MS);

  if (source === "UserMigration_Authentication") {
    let ok = false;
    try {
      const password = event.request?.password;
      if (isEmail(canonical) && typeof password === "string" && password) {
        ok = await authenticate(raw, password, signal);
      }
    } catch (err) {
      report(err);
    }
    if (!ok) throw new Error(AUTH_FAILURE);
    event.response.userAttributes = attributesFor(canonical);
    event.response.finalUserStatus = "CONFIRMED";
    event.response.messageAction = "SUPPRESS";
    return event;
  }

  if (source === "UserMigration_ForgotPassword") {
    let email = null;
    try {
      if (isEmail(canonical)) email = await lookup(raw, signal);
    } catch (err) {
      report(err);
    }
    if (!email) throw new Error(FORGOT_FAILURE);
    event.response.userAttributes = attributesFor(email);
    event.response.desiredDeliveryMediums = ["EMAIL"];
    return event;
  }

  console.warn(JSON.stringify({ level: "WARN", message: "Unsupported trigger source", source }));
  throw new Error(AUTH_FAILURE);
};
