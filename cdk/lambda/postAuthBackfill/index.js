// Cognito PostAuthentication trigger, wired only when the EC user migration is enabled.
// UserMigration does not fire PostConfirmation, so a migrated user's pre-imported
// public.users row (cognito_sub NULL) would never receive its sub. Set it at the
// first login. This updates only; it never inserts, and it never fails or
// meaningfully delays a login: everything is bounded by DEADLINE_MS and errors are logged.
const crypto = require("node:crypto");
const postgres = require("postgres");
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");

const { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT } = process.env;
const DEADLINE_MS = 4000;
const STATEMENT_TIMEOUT_MS = 3000;
const MAX_REMEMBERED = 1000;

const secretsManager = new SecretsManagerClient({
  maxAttempts: 2,
  requestHandler: { requestTimeout: 2500, connectionTimeout: 1500 },
});
let sql;
// Subs whose backfill already ran in this container; later logins skip the database.
const done = new Set();

function connect(credentials) {
  return postgres({
    host: RDS_PROXY_ENDPOINT,
    port: credentials.port,
    username: credentials.username,
    password: credentials.password,
    database: credentials.dbname,
    ssl: { rejectUnauthorized: true },
    max: 1,
    connect_timeout: 3,
    idle_timeout: 20,
    connection: { statement_timeout: STATEMENT_TIMEOUT_MS },
  });
}

async function backfill(email, sub, signal) {
  if (!sql) {
    const secret = await secretsManager.send(new GetSecretValueCommand({ SecretId: SM_DB_CREDENTIALS }), {
      abortSignal: signal,
    });
    sql = connect(JSON.parse(secret.SecretString));
  }
  await sql`
    UPDATE "users" SET cognito_sub = ${sub}
    WHERE LOWER(user_email) = ${email} AND cognito_sub IS NULL
  `;
  if (done.size >= MAX_REMEMBERED) done.clear();
  done.add(sub);
}

function redacted(email) {
  return crypto.createHash("sha256").update(email).digest("hex").slice(0, 12);
}

exports.handler = async (event) => {
  const attrs = event.request?.userAttributes ?? {};
  const email = (attrs.email || "").trim().toLowerCase();
  if (!email || !attrs.sub || done.has(attrs.sub)) return event;

  let timer;
  try {
    const controller = new AbortController();
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(Object.assign(new Error("deadline exceeded"), { name: "DeadlineExceeded" }));
      }, DEADLINE_MS);
    });
    await Promise.race([backfill(email, attrs.sub, controller.signal), deadline]);
  } catch (err) {
    // A stuck connection must not be reused by the next login.
    const stale = sql;
    sql = undefined;
    Promise.resolve(stale?.end?.({ timeout: 0 })).catch(() => undefined);
    console.error(
      JSON.stringify({
        level: "ERROR",
        message: "cognito_sub backfill failed",
        reason: err?.name ?? "Error",
        emailHash: redacted(email),
      })
    );
  } finally {
    clearTimeout(timer);
  }
  return event;
};
