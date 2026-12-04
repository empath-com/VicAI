const fs = require("node:fs");
const path = require("node:path");
const { createReplay } = require("./replay");

const roles = [
  { role: "student", file: "lib/studentFunction.js", count: 27 },
  { role: "instructor", file: "lib/instructorFunction.js", count: 68 },
  { role: "admin", file: "adminFunction/adminFunction.js", count: 49 },
];
const packages = {
  "cognito-identity-provider": ["CognitoIdentityProviderClient", "AdminGetUserCommand"],
  lambda: ["LambdaClient", "InvokeCommand"],
  s3: ["S3Client", "ListObjectsV2Command", "DeleteObjectsCommand"],
  "secrets-manager": ["SecretsManagerClient", "GetSecretValueCommand"],
};

function installMocks(replay, connect) {
  jest.doMock("postgres", () => jest.fn(connect), { virtual: true });
  for (const [service, [client, ...commands]] of Object.entries(packages)) {
    // Cognito is installed in cdk/. A virtual mock can miss if a prior suite
    // cached the router import under the package's real path in Jest's resolver.
    const virtual = service !== "cognito-identity-provider";
    jest.doMock(`@aws-sdk/client-${service}`, () => ({
      [client]: jest.fn(() => ({
        send: jest.fn(async ({ command, input }) => replay.sdk(service, command, input)),
      })),
      ...Object.fromEntries(commands.map((command) => [command, jest.fn((input) => ({ command, input }))])),
    }), { virtual });
  }
}

function makeEvent(testCase) {
  const [httpMethod, resource] = testCase.route.split(" ");
  const authorizer = {
    userId: "test-sub",
    email: "learner@example.test",
    cognitoGroups: JSON.stringify(testCase.cognitoGroups ?? []),
    ...testCase.authorizer,
  };
  const origin = Object.hasOwn(testCase, "origin") ? testCase.origin : "https://learner.example.test";
  return {
    httpMethod,
    resource,
    queryStringParameters: structuredClone(testCase.query ?? null),
    body: Object.hasOwn(testCase, "requestBody") ? testCase.requestBody
      : testCase.body === undefined ? null : JSON.stringify(testCase.body),
    headers: { ...(origin == null ? {} : { Origin: origin }), "Content-Type": "application/json" },
    requestContext: {
      requestId: "equivalence-request",
      authorizer: Object.fromEntries(Object.entries(authorizer).filter(([, value]) => value !== undefined)),
    },
  };
}

const secret = { port: 5432, username: "test-user", password: "fake-password", dbname: "test-db" };
const endpoint = "proxy.example.test";
const secretId = (role) => role === "admin" ? "test-table-creator-secret" : "test-user-secret";
const connectionKeys = ["sqlConnection", "sqlConnectionTableCreator"];

function assertConnection(role, sql, initialized) {
  const key = role === "admin" ? "sqlConnectionTableCreator" : "sqlConnection";
  for (const name of connectionKeys) {
    expect(global[name]).toBe(initialized && name === key ? sql : undefined);
  }
}

async function run(file, role, invocations) {
  for (const key of connectionKeys) delete global[key];
  process.env.SM_DB_CREDENTIALS = secretId(role);
  const script = invocations.flatMap((testCase) => {
    if (role === "student" || testCase.skipRoleCheck || testCase.dbFailure) {
      return testCase.sql ?? [];
    }
    return [testCase.roleError ? { reject: testCase.roleError } : [{ roles: testCase.roles ?? [role] }],
      ...(testCase.sql ?? [])];
  });
  let initialized = false;
  const expectations = invocations.map((testCase) => {
    const queryMismatch = testCase.status === 401 && (role === "student" || testCase.skipRoleCheck);
    const init = !initialized && !queryMismatch;
    if (init && !testCase.dbFailure) initialized = true;
    const step = {
      command: "GetSecretValueCommand",
      ...(testCase.dbFailure ? { reject: "Secrets Manager unavailable" }
        : { result: { SecretString: JSON.stringify(secret) } }),
    };
    return { init, initialized, sdk: [...(init ? [step] : []), ...(testCase.sdk ?? [])] };
  });
  const replay = createReplay(script, expectations.flatMap(({ sdk }) => sdk));
  const connect = jest.fn(() => {
    expect(replay.queries).toEqual([]);
    expect(replay.calls.at(-1)?.command).toBe("GetSecretValueCommand");
    return replay.sql;
  });
  jest.resetModules();
  installMocks(replay, connect);
  const { handler } = require(file);
  assertConnection(role, replay.sql, false);
  expect(connect).not.toHaveBeenCalled();
  expect(replay.calls).toEqual([]);
  expect(replay.queries).toEqual([]);

  const results = [];
  for (const [index, testCase] of invocations.entries()) {
    const { init, initialized, sdk } = expectations[index];
    const sdkStart = replay.calls.length;
    const sqlStart = replay.queries.length;
    let result;
    let failure;
    try {
      result = await handler(makeEvent(testCase), { awsRequestId: `equivalence-lambda-${index}` });
    } catch (error) {
      failure = { name: error.name, message: error.message };
    }
    const calls = replay.calls.slice(sdkStart);
    expect(calls).toHaveLength(sdk.length);
    if (init) {
      expect(calls[0]).toEqual({
        module: "secrets-manager", command: "GetSecretValueCommand", input: { SecretId: secretId(role) },
      });
    }
    expect(connect).toHaveBeenCalledTimes(initialized ? 1 : 0);
    if (initialized) {
      expect(connect).toHaveBeenCalledWith({
        host: endpoint, port: secret.port, username: secret.username, password: secret.password,
        database: secret.dbname, ssl: { rejectUnauthorized: true },
      });
    }
    assertConnection(role, replay.sql, initialized);
    const trace = { sql: replay.queries.slice(sqlStart), sdk: calls };
    if (failure) {
      results.push({ failure, ...trace });
    } else {
      const { statusCode, body, headers } = result;
      results.push({
        statusCode, body: body === "" || testCase.rawBody ? body : JSON.parse(body), headers, ...trace,
      });
    }
  }
  replay.verify();
  return results;
}

beforeEach(() => {
  jest.useFakeTimers({ now: new Date("2026-01-02T03:04:05.000Z") });
  jest.spyOn(Math, "random").mockReturnValue(0.5);
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.replaceProperty(process, "env", {
    ...process.env,
    ALLOWED_ORIGINS: "https://*.example.test",
    USER_POOL_ID: "test-pool",
    DATA_INGESTION_BUCKET: "test-ingestion",
    EMBEDDING_STORAGE_BUCKET: "test-embeddings",
    TEXT_GEN_FUNCTION_NAME: "test-text-gen",
    RDS_PROXY_ENDPOINT: endpoint,
  });
});

afterEach(() => {
  delete global.sqlConnection;
  delete global.sqlConnectionTableCreator;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("SQL replay distinguishes typed inputs and fragments from plain values and SQL", async () => {
  const replay = createReplay([[], []], []);
  const { sql } = replay;
  const value = ["one"];
  await sql`SELECT ${sql.json(value)}, ${JSON.stringify(value)}, ${sql.array(value, 25)}, ${value}`;
  await sql`INSERT INTO ${sql("schema.records")} ${sql({ value: "one" }, "value")} ${sql.unsafe("RETURNING value")}`;
  expect(replay.queries[0].params).toEqual([
    { __sqlJson: value }, '["one"]', { __sqlArray: value, type: 25 }, value,
  ]);
  expect(replay.queries[1].helpers).toEqual([
    { __sqlIdentifier: "schema.records" },
    { __sqlBuilder: { input: { value: "one" }, columns: ["value"] } },
    { __sqlUnsafe: "RETURNING value" },
  ]);
  replay.verify();
});

describe.each(roles)("$role equivalence", ({ role, file, count }) => {
  const legacy = path.join(__dirname, "legacy", file);
  const live = path.resolve(__dirname, "../../..", file);
  const cases = require(`./${role}.cases`);
  const source = fs.readFileSync(legacy, "utf8");
  const labels = [...source.matchAll(/^\s*case "([A-Z]+ \/[^"]+)":/gm)];
  const routes = labels.map(([, route]) => route);

  test(`covers all ${count} frozen routes with happy paths`, () => {
    expect(new Set(routes).size).toBe(count);
    expect(routes).toHaveLength(count);
    const happyRoutes = new Set(cases.filter(({ happy }) => happy !== false).map(({ route }) => route));
    expect([...happyRoutes].sort()).toEqual([...routes].sort());
  });

  test("covers case-local and handler-wide authorization denials", () => {
    const uncovered = labels.flatMap(([label, route], index) => {
      const block = source.slice(labels[index].index + label.length, labels[index + 1]?.index ?? source.length);
      const localCheck = /\b(?:verify\w+|isAdmin)\s*\(|\b(?:401|403)\b/.test(block);
      const routeCases = cases.filter((entry) => entry.route === route && entry.kind === "denial");
      const deniesLocally = routeCases.some((entry) => !entry.skipRoleCheck &&
        (entry.status === 403 || (entry.status === 401 && role !== "student")) &&
        (entry.roles === undefined || entry.roles.includes(role) ||
        entry.roles.includes("admin") || (role === "admin" && entry.cognitoGroups?.includes("admin"))));
      const deniesAtGate = role === "student"
        ? routeCases.some(({ status }) => status === 401)
        : routeCases.some((entry) => entry.status === 403 && entry.roles && !entry.roles.includes(role) &&
          !entry.roles.includes("admin") && !entry.cognitoGroups?.includes("admin"));
      return [
        ...(localCheck && !deniesLocally ? [`${route} (local)`] : []),
        ...(!deniesAtGate ? [`${route} (handler gate)`] : []),
      ];
    });
    expect(uncovered).toEqual([]);
  });

  test.each(cases.map((testCase) => ({ name: "happy path", ...testCase })))("$route $name", async (testCase) => {
    const [expected] = await run(legacy, role, [testCase]);
    expect(expected.statusCode).toBe(testCase.status ?? 200);
    const { intentionalChange } = testCase;
    const liveCase = intentionalChange ? {
      ...testCase, sql: intentionalChange.sql, sdk: [...(testCase.sdk ?? []), ...(intentionalChange.extraSdk ?? [])],
    } : testCase;
    const legacyAdmin = role === "admin" && !testCase.organizationScoped &&
      ((testCase.roles ?? ["admin"]).includes("admin") || testCase.cognitoGroups?.includes("admin"));
    const [actual] = await run(live, role, [legacyAdmin ? {
      ...liveCase, cognitoGroups: [...(liveCase.cognitoGroups ?? []), "superadmin"],
    } : liveCase]);
    if (!intentionalChange) {
      expect(actual).toStrictEqual(expected);
    } else {
      const {
        body = expected.body, statusCode = expected.statusCode, queries, rewriteSql, rewriteSdk,
        prependedQueries = [], appendedQueries = [], appendedCalls = [],
      } = intentionalChange;
      const trace = (entries) => entries.map(([text, params]) => structuredClone({ text, params, helpers: [] }));
      // rewriteSql edits the legacy trace for changes that only add columns, values or one lookup.
      const expectedSql = rewriteSql ? rewriteSql(structuredClone(expected.sql)).map((query) => structuredClone(query)) : expected.sql;
      expect(actual).toStrictEqual({
        ...expected, body, statusCode,
        sql: [
          ...expectedSql.slice(0, 1), // Handler-wide authentication precedes route queries.
          ...trace(prependedQueries),
          ...(queries ? trace(queries) : expectedSql.slice(1)),
          ...trace(appendedQueries),
        ],
        sdk: [
          ...(rewriteSdk ? rewriteSdk(expected.sdk).map((call) => ({ ...call, input: structuredClone(call.input) })) : expected.sdk),
          ...appendedCalls.map((call) => ({ ...call, input: structuredClone(call.input) })),
        ],
      });
    }
  });

  const unknown = { route: `GET /${role}/unknown`, status: 400 };
  test("uses the expected secret and connection slot on cold start only", async () => {
    const invocations = [unknown, { ...unknown, origin: "https://disallowed.invalid" }];
    const expected = await run(legacy, role, invocations);
    expect(expected.map(({ statusCode, sdk }) => [statusCode, sdk.length])).toEqual([[400, 1], [400, 0]]);
    expect(await run(live, role, invocations)).toStrictEqual(expected);
  });

  const failures = [
    { name: "DB-init failure", overrides: { dbFailure: true }, message: "Failed to initialize database connection" },
    ...(role === "student" ? [] : [
      { name: "throwing role lookup", overrides: { roleError: "Role database unavailable",
        ...(role === "admin" ? { cognitoGroups: ["admin"] } : {}) }, message: "Role database unavailable" },
      { name: "missing email at the role lookup", overrides: {
        authorizer: { email: undefined, roles: "admin" }, roleError: "UNDEFINED_VALUE: Undefined values are not allowed",
      }, message: "UNDEFINED_VALUE: Undefined values are not allowed" },
    ]),
  ];
  test.each(failures)("$name rejects the Lambda invocation", async ({ overrides, message }) => {
    const invocations = [{ ...unknown, ...overrides }];
    const expected = await run(legacy, role, invocations);
    expect(expected[0].failure).toEqual({ name: "Error", message });
    if (Object.hasOwn(overrides, "authorizer")) expect(expected[0].sql[0].params).toEqual([undefined]);
    expect(await run(live, role, invocations)).toStrictEqual(expected);
  });

  if (role === "student") {
    test("missing email reaches route validation without a Cognito lookup", async () => {
      const invocations = [{
        route: "GET /student/get_user_roles", authorizer: { email: undefined }, status: 400,
      }];
      const expected = await run(legacy, role, invocations);
      expect(expected[0]).toMatchObject({
        statusCode: 400, body: { error: "User email is required" }, sql: [],
      });
      expect(await run(live, role, invocations)).toStrictEqual(expected);
    });
  }
});
