const { freshResponse, makeResponse } = require("./runtime");
const moduleLogger = require("./logger");
const authz = require("./authz");
const { toOperationalError, makeErrorBody } = require("./errors");

function createRouteDefinition({ key, domain, handler, description = "" }) {
  return { key, domain, handler, description };
}

// Keep validation in the route: legacy responses vary in both format and wording.
function createDomainRoutes(domain, routes) {
  return Object.entries(routes).map(([key, handler]) =>
    createRouteDefinition({ key, domain, handler })
  );
}

function buildRouteMap(domainDefinitions) {
  const routeMap = Object.create(null);
  for (const { routes } of domainDefinitions) {
    for (const route of routes) {
      if (routeMap[route.key]) throw new Error(`Duplicate route: "${route.key}"`);
      routeMap[route.key] = route;
    }
  }
  return routeMap;
}

const ownedQueryParamsByRole = {
  student: ["email", "student_email", "user_email"],
  instructor: ["email", "instructor_email"],
  admin: [],
};

function createRoleRequestHandler({
  getDbConnection,
  routeDomains,
  role = "unknown",
  service = "lambda-api",
  context = {},
}) {
  const routeMap = buildRouteMap(routeDomains);
  return async (event, lambdaContext) => {
    moduleLogger.init(event, lambdaContext);
    const startTime = Date.now();
    const route = `${event.httpMethod} ${event.resource}`;
    const logger = moduleLogger.createLogger({
      service, component: "request-pipeline", role, route,
      requestId: lambdaContext?.awsRequestId || event.requestContext?.requestId ||
        event.headers?.["x-amzn-requestid"] || event.headers?.["x-request-id"] || "unknown",
      sessionId: event.queryStringParameters?.session_id ?? event.queryStringParameters?.sessionId ?? null,
    });
    logger.info("Lambda request received", { event: "lambda_request_received" });

    // This preamble is deliberately outside the route error boundary.
    const owned = ownedQueryParamsByRole[role] ?? [];
    const authorizer = role === "admin" ? undefined : event.requestContext.authorizer;
    const userEmailAttribute = role === "student" ? authorizer.email || null : authorizer?.email;
    const query = event.queryStringParameters || {};
    if (owned.some((key) => query[key] && query[key] !== userEmailAttribute)) {
      logger.warn("Unauthorized access attempt", { userEmailAttribute });
      return makeResponse(401, { error: "Unauthorized" }, event);
    }
    const response = freshResponse(event);
    const sqlConnection = await getDbConnection();
    const callerEmail = role === "admin" ? event.requestContext.authorizer.email : userEmailAttribute;
    if (role === "admin" || role === "instructor") {
      const cognitoGroups = role === "admin"
        ? JSON.parse(event.requestContext.authorizer.cognitoGroups || "[]") : [];
      const rows = await sqlConnection`
        SELECT roles FROM "users" WHERE user_email = ${callerEmail};
      `;
      const userRoles = rows[0]?.roles || [];
      if (!cognitoGroups.includes("admin") && !userRoles.includes("admin") &&
          !(role === "instructor" && userRoles.includes("instructor"))) {
        logger.warn("Forbidden: insufficient role", { userRoles, cognitoGroups });
        return makeResponse(403, { error: "Forbidden: insufficient role" }, event);
      }
    }

    try {
      const handlerContext = {
        ...context, ...authz, event, sqlConnection, response, userEmailAttribute: callerEmail, logger,
      };

      const definition = routeMap[route];
      if (!definition) throw new Error(`Unsupported route: "${route}"`);
      const result = await definition.handler(handlerContext);
      if (response.body === "" && result !== undefined) response.body = JSON.stringify(result);
      logger.info("Lambda request completed", {
        event: "lambda_request_completed", statusCode: response.statusCode,
        durationMs: Date.now() - startTime, domain: definition.domain,
      });
    } catch (error) {
      const operationalError = toOperationalError(error);
      response.statusCode = operationalError.statusCode;
      response.body = makeErrorBody(operationalError);
      logger.error("Lambda request failed", {
        event: "lambda_request_error", statusCode: response.statusCode,
        errorCode: operationalError.code, durationMs: Date.now() - startTime,
        error: operationalError.message, stack: error?.stack,
      });
    }
    return response;
  };
}

module.exports = { createRouteDefinition, createDomainRoutes, buildRouteMap, createRoleRequestHandler };
