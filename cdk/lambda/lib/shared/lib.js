const postgres = require("postgres");
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");

// Create a Secrets Manager client
const secretsManager = new SecretsManagerClient();

async function connect(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT, globalKey, admin = false) {
  const qualifier = admin ? "admin " : "";
  try {
    console.log(JSON.stringify({ level: "INFO", message: `Initializing ${qualifier}database connection` }));
    // Retrieve the secret from AWS Secrets Manager
    const getSecretValueCommand = new GetSecretValueCommand({ SecretId: SM_DB_CREDENTIALS });
    const secretResponse = await secretsManager.send(getSecretValueCommand);

    const credentials = JSON.parse(secretResponse.SecretString);

    const connectionConfig = {
      host: RDS_PROXY_ENDPOINT,
      port: credentials.port,
      username: credentials.username,
      password: credentials.password,
      database: credentials.dbname,
      ssl: { rejectUnauthorized: true },
    };

    global[globalKey] = postgres(connectionConfig);
    console.log(JSON.stringify({ level: "INFO", message: admin
      ? "Admin database connection initialized successfully"
      : "Database connection initialized successfully" }));
  } catch (error) {
    console.error(JSON.stringify({ level: "ERROR", message: `Error initializing ${qualifier}database connection`, error: error.message, stack: error.stack }));
    throw new Error("Failed to initialize database connection");
  }
}

const initializeConnection = (secret, endpoint) => connect(secret, endpoint, "sqlConnection");
const initializeAdminConnection = (secret, endpoint) => connect(secret, endpoint, "sqlConnectionTableCreator", true);

module.exports = { initializeConnection, initializeAdminConnection };
