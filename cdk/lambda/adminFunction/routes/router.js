const { initializeAdminConnection } = require("../../lib/shared/lib");
const logger = require("../../lib/shared/logger");
const { routeDomains } = require("./domains");

const { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT } = process.env;

// The admin Lambda maintains its own warm connection pool.
let sqlConnectionTableCreator = global.sqlConnectionTableCreator;

async function getDbConnection() {
  // Initialize the database connection if not already initialized
  if (!sqlConnectionTableCreator) {
    logger.info("Initializing database connection");
    await initializeAdminConnection(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT);
    sqlConnectionTableCreator = global.sqlConnectionTableCreator;
    logger.info("Database connection initialized");
  }
  return sqlConnectionTableCreator;
}

const adminConfig = { role: "admin", routeDomains, getDbConnection };
module.exports = { adminConfig };
