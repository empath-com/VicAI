const { getCorsHeaders } = require("./cors");
const { initializeConnection, initializeAdminConnection } = require("./lib");

function makeResponse(statusCode, body, event) {
  return {
    statusCode,
    headers: getCorsHeaders(event),
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

function freshResponse(event) {
  return makeResponse(200, "", event);
}

async function ensureDbConnection(secret, endpoint, role) {
  const admin = role === "admin";
  const key = admin ? "sqlConnectionTableCreator" : "sqlConnection";
  if (!global[key]) {
    await (admin ? initializeAdminConnection : initializeConnection)(secret, endpoint);
  }
  return global[key];
}

module.exports = { makeResponse, freshResponse, ensureDbConnection };
