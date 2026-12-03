jest.mock("postgres", () => jest.fn(), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({
  SecretsManagerClient: jest.fn(), GetSecretValueCommand: jest.fn(),
}), { virtual: true });
const email = "learner@example.test";
const route = "GET /student/example";
let pipeline;
let authz;
let moduleLogger;

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.replaceProperty(process, "env", {
    ...process.env, ALLOWED_ORIGINS: "https://primary.example.test, https://*.sandbox.example.test",
  });
  jest.isolateModules(() => {
    pipeline = require("../shared/requestPipeline");
    authz = require("../shared/authz");
    moduleLogger = require("../logger");
  });
});

afterEach(() => jest.restoreAllMocks());

function event(overrides = {}) {
  return {
    httpMethod: "GET",
    resource: "/student/example",
    headers: { Origin: "https://one.sandbox.example.test" },
    requestContext: { requestId: "api-request", authorizer: { userId: "test-sub", email, cognitoGroups: "[]" } },
    ...overrides,
  };
}

function setup(options = {}) {
  const sql = jest.fn().mockResolvedValue([{ roles: [options.role || "student"] }]);
  const getDbConnection = jest.fn().mockResolvedValue(sql);
  const handler = options.handler || jest.fn(({ userEmailAttribute }) => ({ email: userEmailAttribute }));
  const run = pipeline.createRoleRequestHandler({
    role: options.role || "student",
    getDbConnection,
    routeDomains: [{
      routes: pipeline.createDomainRoutes("example", { [route]: handler, "POST /student/example": handler }),
    }],
  });
  return { sql, run, getDbConnection, handler };
}

test.each([undefined, "unknown", "toString"])("rejects unknown role %p at construction", (role) => {
  expect(() => pipeline.createRoleRequestHandler({ role, routeDomains: [] })).toThrow("Unknown role");
});

test("uses authorizer email and exposes SQL, authz helpers and request logging", async () => {
  const handler = jest.fn(({ userEmailAttribute }) => {
    moduleLogger.info("Route module message");
    return { email: userEmailAttribute };
  });
  const { run, sql } = setup({ handler });
  const response = await run(event(), { awsRequestId: "lambda-request" });
  expect(handler).toHaveBeenCalledWith(expect.objectContaining({ ...authz, sqlConnection: sql, userEmailAttribute: email }));
  expect(response).toMatchObject({
    statusCode: 200, body: JSON.stringify({ email }),
    headers: { "Access-Control-Allow-Origin": "https://one.sandbox.example.test" },
  });
  const next = await run(event({ headers: { origin: "https://other.invalid" }, httpMethod: "POST" }));
  expect(next.headers["Access-Control-Allow-Origin"]).toBe("https://primary.example.test");
  expect(JSON.parse(console.log.mock.calls[0][0])).toMatchObject({
    timestamp: expect.any(String), level: "INFO", requestId: "lambda-request", route,
    message: "Lambda request received",
  });
  const logs = console.log.mock.calls.map(([line]) => JSON.parse(line));
  expect(logs).toContainEqual(expect.objectContaining({
    requestId: "lambda-request", route, message: "Route module message",
  }));
  expect(logs).toContainEqual(expect.objectContaining({
    requestId: "api-request", route: "POST /student/example", message: "Route module message",
  }));
});

test("passes null student email to the route without a lookup", async () => {
  const { run, sql } = setup();
  const input = event({ requestContext: { authorizer: { userId: "test-sub" } } });
  expect(await run(input)).toMatchObject({ statusCode: 200, body: '{"email":null}' });
  expect(sql).not.toHaveBeenCalled();
  expect(await run({ ...input, queryStringParameters: { email } })).toMatchObject({
    statusCode: 401, body: '{"error":"Unauthorized"}',
  });
});

test.each([
  ["student", "email"], ["student", "student_email"], ["student", "user_email"],
  ["instructor", "email"], ["instructor", "instructor_email"],
])("%s rejects a case-only mismatch in %s before touching SQL", async (role, key) => {
  const { run, getDbConnection } = setup({ role });
  const response = await run(event({ queryStringParameters: { [key]: email.toUpperCase() } }));
  expect(response).toMatchObject({
    statusCode: 401, body: '{"error":"Unauthorized"}',
    headers: { "Access-Control-Allow-Origin": "https://one.sandbox.example.test" },
  });
  expect(getDbConnection).not.toHaveBeenCalled();
});

test("does not mistake an admin's target email for its caller identity", async () => {
  const { run, sql, handler } = setup({ role: "admin" });
  sql.mockResolvedValue([]);
  const input = event({ queryStringParameters: { email: "target@example.test" } });
  expect(await run(input)).toMatchObject({ statusCode: 403, body: '{"error":"Forbidden: insufficient role"}' });
  expect(sql).toHaveBeenCalledWith(expect.any(Array), email);
  expect(handler).not.toHaveBeenCalled();
  input.requestContext.authorizer.cognitoGroups = '["admin"]';
  expect(await run(input)).toMatchObject({ statusCode: 200, body: JSON.stringify({ email }) });
  expect(sql).toHaveBeenCalledTimes(2);
});

test("keeps unknown-route errors and delegates validation to the route", async () => {
  const { run, handler } = setup({ handler: jest.fn(({ response }) => {
    response.statusCode = 400;
    response.body = "group_id is required";
  }) });
  expect(await run(event({ resource: "/student/missing" }))).toMatchObject({
    statusCode: 400, body: JSON.stringify('Unsupported route: "GET /student/missing"'),
  });
  expect(handler).not.toHaveBeenCalled();
  expect(await run(event())).toMatchObject({
    statusCode: 400, body: "group_id is required",
  });
});

test.each(["instructor", "admin"])("%s DB initialization and role lookup errors escape the handler", async (role) => {
  const { run, getDbConnection, sql, handler } = setup({ role });
  const initError = new Error("Failed to initialize database connection");
  getDbConnection.mockRejectedValueOnce(initError);
  await expect(run(event())).rejects.toBe(initError);
  expect(sql).not.toHaveBeenCalled();
  const roleError = new Error("Role lookup failed");
  sql.mockRejectedValueOnce(roleError);
  await expect(run(event({ requestContext: { authorizer: { cognitoGroups: '["admin"]' } } }))).rejects.toBe(roleError);
  expect(sql).toHaveBeenCalledWith(expect.any(Array), undefined);
  expect(handler).not.toHaveBeenCalled();
});
