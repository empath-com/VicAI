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

function lookupRoles(sql, email) {
  return sql`
    SELECT roles FROM "users" WHERE user_email = ${email};
  `;
}

function createRoleRequestHandler({
  getDbConnection,
  routeDomains,
  role = "unknown",
  service = "lambda-api",
  context = {},
}) {
  if (!Object.hasOwn(ownedQueryParamsByRole, role)) throw new Error(`Unknown role: "${role}"`);
  const routeMap = buildRouteMap(routeDomains);
  return async (event, lambdaContext) => {
    moduleLogger.init(event, lambdaContext);
    const startTime = Date.now();
    const route = `${event.httpMethod} ${event.resource}`;
    const admin = role === "admin";
    const instructor = role === "instructor";
    const logger = admin || instructor ? moduleLogger : moduleLogger.createLogger({
      service, component: "request-pipeline", role, route,
      requestId: lambdaContext?.awsRequestId || event.requestContext?.requestId ||
        event.headers?.["x-amzn-requestid"] || event.headers?.["x-request-id"] || "unknown",
      sessionId: event.queryStringParameters?.session_id ?? event.queryStringParameters?.sessionId ?? null,
    });
    if (admin) logger.info("Admin handler invoked", { queryStringParameters: event.queryStringParameters });
    else if (instructor) logger.info("Instructor handler invoked", { queryStringParameters: event.queryStringParameters });
    else logger.info("Lambda request received", { event: "lambda_request_received" });

    // This preamble is deliberately outside the route error boundary.
    const owned = ownedQueryParamsByRole[role];
    const authorizer = role === "admin" ? undefined : event.requestContext.authorizer;
    const userEmailAttribute = role === "student" ? authorizer.email || null
      : instructor ? authorizer.email : authorizer?.email;
    const query = event.queryStringParameters || {};
    if (owned.some((key) => query[key] && query[key] !== userEmailAttribute)) {
      if (instructor) {
        const { email: queryEmail, instructor_email: instructorEmail } = query;
        logger.warn("Unauthorized access attempt", { queryEmail, instructorEmail, userEmailAttribute });
      } else {
        logger.warn("Unauthorized access attempt", { userEmailAttribute });
      }
      return makeResponse(401, { error: "Unauthorized" }, event);
    }
    const response = freshResponse(event);
    const sqlConnection = await getDbConnection();
    const callerEmail = role === "admin" ? event.requestContext.authorizer.email : userEmailAttribute;
    let userRoles;
    const cognitoGroups = JSON.parse(event.requestContext.authorizer.cognitoGroups || "[]");
    const isSuperAdmin = Array.isArray(cognitoGroups) && cognitoGroups.includes("superadmin");
    if (admin || instructor) {
      // Admin access is granted if the user has 'admin' in EITHER:
      //   1. The Cognito 'admin' group (cognito:groups claim in the JWT), OR
      //   2. The database roles array.
      // This allows fresh deployers to bootstrap admin access via Cognito group
      // without needing direct DB access.
      const rows = await lookupRoles(sqlConnection, callerEmail);
      userRoles = rows[0]?.roles || [];
      const allowed = instructor
        ? isSuperAdmin || userRoles.includes("instructor") || userRoles.includes("admin")
        : isSuperAdmin || (Array.isArray(cognitoGroups) && cognitoGroups.includes("admin")) || userRoles.includes("admin");
      if (!allowed) {
        if (admin) logger.warn("Forbidden: user lacks admin role", { adminEmail: callerEmail, userRoles, cognitoGroups });
        else logger.warn("Forbidden: user lacks instructor/admin role", { userEmailAttribute, userRoles });
        return makeResponse(403, { error: "Forbidden: insufficient role" }, event);
      }
    }

    try {
      const handlerContext = {
        ...context, ...authz, event, sqlConnection, response, userEmailAttribute: callerEmail, userRoles, isSuperAdmin, logger,
      };
      if (!admin && isSuperAdmin) {
        const allow = async () => ({ authorized: true });
        for (const key of ["verifyGroupInCallerOrganization", "verifyPersonaInCallerOrganization", "verifyChatInCallerOrganization"]) {
          handlerContext[key] = allow;
        }
        if (instructor) handlerContext.userRoles = [...new Set([...userRoles, "admin"])];
      }
      if (!admin) {
        Object.assign(handlerContext, authz.resourceAccess(handlerContext));
      }

      const definition = routeMap[route];
      if (!definition) throw new Error(`Unsupported route: "${route}"`);
      const result = await definition.handler(handlerContext);
      if (response.body === "" && result !== undefined) response.body = JSON.stringify(result);
      if (!admin && !instructor) logger.info("Lambda request completed", {
        event: "lambda_request_completed", statusCode: response.statusCode,
        durationMs: Date.now() - startTime, domain: definition.domain,
      });
    } catch (error) {
      if (admin || instructor) {
        response.statusCode = 400;
        logger.error("Unhandled route error", { error: error.message, stack: error.stack });
        response.body = JSON.stringify(error.message);
      } else {
        const operationalError = toOperationalError(error);
        response.statusCode = operationalError.statusCode;
        response.body = makeErrorBody(operationalError);
        logger.error("Lambda request failed", {
          event: "lambda_request_error", statusCode: response.statusCode,
          errorCode: operationalError.code, durationMs: Date.now() - startTime,
          error: operationalError.message, stack: error?.stack,
        });
      }
    }
    if (admin || instructor) logger.logResponse(response);
    return response;
  };
}

module.exports = { createRouteDefinition, createDomainRoutes, buildRouteMap, createRoleRequestHandler };
