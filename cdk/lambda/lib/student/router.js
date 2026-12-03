const { ensureDbConnection } = require("../shared/runtime.js");
const { createRoleRequestHandler } = require("../shared/requestPipeline");
const { routeDomains } = require("./domains");

const { SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT } = process.env;

exports.handler = createRoleRequestHandler({
  routeDomains,
  role: "student",
  service: "student-lambda",
  getDbConnection: () => ensureDbConnection(SM_DB_CREDENTIALS, RDS_PROXY_ENDPOINT, "student"),
});
