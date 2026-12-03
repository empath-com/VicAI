const { initializeConnection } = require("../shared/lib");
const logger = require("../shared/logger");
const { routeDomains } = require("./domains");

const { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT } = process.env;
let sqlConnection = global.sqlConnection;

async function getDbConnection() {
  // Initialize the database connection if not already initialized.
  if (!sqlConnection) {
    logger.info("Initializing database connection");
    await initializeConnection(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT);
    sqlConnection = global.sqlConnection;
    logger.info("Database connection initialized");
  }
  return sqlConnection;
}

module.exports = { role: "instructor", getDbConnection, routeDomains };
