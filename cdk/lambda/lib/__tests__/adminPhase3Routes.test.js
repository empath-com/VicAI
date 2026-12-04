jest.mock("postgres", () => jest.fn(), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({ SecretsManagerClient: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn(),
}));

const mockSsm = jest.fn();
const mockBedrock = jest.fn();
const mockInvoke = jest.fn();
jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: mockInvoke })),
  InvokeCommand: jest.fn((input) => input),
}), { virtual: true });
jest.mock("@aws-sdk/client-ssm", () => ({
  SSMClient: jest.fn(() => ({ send: mockSsm })),
  GetParameterCommand: jest.fn((input) => input),
}), { virtual: true });
jest.mock("@aws-sdk/client-bedrock-runtime", () => ({
  BedrockRuntimeClient: jest.fn(() => ({ send: mockBedrock })),
  ConverseCommand: jest.fn((input) => input),
}), { virtual: true });

const { createReplay } = require("./equivalence/replay");
const { createRoleRequestHandler } = require("../shared/requestPipeline");
const { routeDomains } = require("../../adminFunction/routes/domains");
const { validateAndNormalizeSql } = require("../../adminFunction/analytics/scopedAnalytics");

const orgId = "00000000-0000-4000-8000-000000000001";
const groupId = "00000000-0000-4000-8000-000000000002";
const org = [{ organization_id: orgId }];
const otherOrgId = "00000000-0000-4000-8000-000000000033";
const admin = [{ roles: ["admin"] }];
const student = [{ roles: ["student"] }];
const stats = [
  ["active_students_count", "active_students", "u.last_sign_in"],
  ["completed_exercises_count", "completed_students", "si.last_accessed"],
  ["active_students_trend", null, "u.last_sign_in"],
  ["completed_exercises_trend", null, "si.last_accessed"],
];
const analytics = "POST /admin/ai_analytics_query";
const backfill = "POST /admin/backfill_conversation_analytics";
const backfillStatus = "GET /admin/conversation_analytics_backfill_status";
const question = { question: "How many chats are there?" };

function setup(script) {
  const replay = createReplay(script, []);
  replay.sql.begin = jest.fn(async (...args) => args.at(-1)(replay.sql));
  const handler = createRoleRequestHandler({ role: "admin", routeDomains, getDbConnection: async () => replay.sql });
  return {
    ...replay,
    async call(route, { query = null, body = null, groups = [] } = {}) {
      const [httpMethod, resource] = route.split(" ");
      const res = await handler({
        httpMethod, resource, queryStringParameters: query, body: JSON.stringify(body),
        headers: { Origin: "https://learner.example.test" },
        requestContext: { authorizer: { email: "admin@example.test", cognitoGroups: JSON.stringify(groups) } },
      }, {});
      replay.verify();
      return { status: res.statusCode, body: JSON.parse(res.body) };
    },
  };
}

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockSsm.mockReset();
  mockBedrock.mockReset();
  mockInvoke.mockReset();
});
afterEach(() => jest.restoreAllMocks());

test("Cognito superadmin needs neither a DB role nor organization membership", async () => {
  const rows = [...org, { organization_id: otherOrgId }];
  const replay = setup([[], rows]);
  expect(await replay.call("GET /admin/organizations", { groups: ["superadmin"] }))
    .toEqual({ status: 200, body: rows });
  expect(replay.queries[1].params).toEqual([]);
});

test("organization lists and explicit organization targets stay within the caller's organization", async () => {
  const own = setup([admin, org, org]);
  expect(await own.call("GET /admin/organizations")).toEqual({ status: 200, body: org });
  expect(own.queries[2].params).toEqual([orgId]);
  const outside = setup([admin, org]);
  expect((await outside.call("GET /admin/organization", { query: { organization_id: otherOrgId } })).status).toBe(403);
});

test("organization admins cannot assign organizations or access global settings", async () => {
  for (const route of ["PUT /admin/user_organization", "GET /admin/system_prompts", "POST /admin/update_all_token_limits"]) {
    const replay = setup([admin]);
    expect(await replay.call(route)).toEqual({ status: 403, body: { error: "Forbidden: super admin required" } });
  }
});

test.each([
  ["unknown user", [[]], 404],
  ["student-only target", [student], 400],
  ["unknown destination", [admin, []], 404],
])("the super-admin assignment route rejects %s without writing", async (_, script, status) => {
  const replay = setup([[], ...script]);
  const result = await replay.call("PUT /admin/user_organization", {
    groups: ["superadmin"],
    body: { user_email: "staff@example.test", organization_id: orgId },
  });
  expect(result.status).toBe(status);
  expect(replay.queries[1].text).toContain("FOR UPDATE");
});

test("two organization admins can see the same enrolled student but only their own group's stats", async () => {
  const learner = { user_id: "student-id", user_email: "student@example.test", roles: ["student"] };
  const organizations = [[orgId, groupId], [otherOrgId, "00000000-0000-4000-8000-000000000044"]];
  for (const [index, [organizationId, ownGroup]] of organizations.entries()) {
    const membership = [{ organization_id: organizationId }];
    const users = setup([admin, membership, [learner]]);
    expect(await users.call("GET /admin/users")).toEqual({ status: 200, body: [learner] });
    expect(users.queries[2].text).toContain("JOIN simulation_groups sg USING (simulation_group_id)");
    expect(users.queries[2].params).toEqual([organizationId, organizationId]);

    const own = setup([admin, membership, [{ simulation_group_id: ownGroup }], [{ count: 1 }]]);
    expect((await own.call("GET /admin/active_students_count", { query: { simulation_group_id: ownGroup } })).body)
      .toEqual({ active_students: 1 });
    const outside = setup([admin, membership, []]);
    expect((await outside.call("GET /admin/active_students_count", {
      query: { simulation_group_id: organizations[1 - index][1] },
    })).status).toBe(403);
  }
});

test("elevation attaches an unassigned instructor in the same update and denies a foreign instructor", async () => {
  const body = { email: "staff@example.test" };
  const route = "POST /admin/elevate_admin";
  const promote = setup([admin, org, [{ roles: ["instructor"], organization_id: null }], [{ user_id: "staff-id" }]]);
  expect((await promote.call(route, { body })).status).toBe(200);
  expect(promote.queries[3].text).toContain('UPDATE "users" SET roles = $1, organization_id = $2');
  expect(promote.queries[3].params.slice(0, 3)).toEqual([["admin"], orgId, body.email]);
  const outside = setup([admin, org, [{ roles: ["instructor"], organization_id: otherOrgId }]]);
  expect((await outside.call(route, { body })).status).toBe(403);
});

test("preview chat access is guarded before reading chats or messages", async () => {
  const query = { simulation_group_id: groupId, instructor_id: groupId };
  const route = "GET /admin/instructorPreviewChats";
  const own = setup([admin, org, [{ simulation_group_id: groupId }], []]);
  expect(await own.call(route, { query })).toEqual({ status: 200, body: [] });
  const outside = setup([admin, org, []]);
  expect((await outside.call(route, { query })).status).toBe(403);
  const superAdmin = setup([[], []]);
  expect((await superAdmin.call(route, { query, groups: ["superadmin"] })).status).toBe(200);
});

test.each(stats)("%s counts distinct students from scoped student enrollments", async (name, field, date) => {
  const rows = field ? [{ count: 2 }] : [{ day: "2026-02-01", count: 2 }];
  const replay = setup([admin, org, [{ simulation_group_id: groupId }], rows]);
  expect(await replay.call(`GET /admin/${name}`, { query: { days: "7", simulation_group_id: groupId } }))
    .toEqual({ status: 200, body: field ? { [field]: 2 } : rows });
  const query = replay.queries[3];
  expect(query.params).toEqual([false, orgId, 6, groupId]);
  expect(query.text).toContain("($1 OR sg.organization_id = $2) AND e.enrollment_type = 'student'");
  expect(query.text).not.toContain("u.organization_id");
  expect(query.text).toContain(`AND ${date} >= CURRENT_DATE`);
  expect(query.text).toContain("AND e.simulation_group_id = $4");
  expect(query.text).toContain("COUNT(DISTINCT u.user_id)");
  if (!field) expect(query.text).toContain("GROUP BY day ORDER BY day");
  if (name.startsWith("completed")) expect(query.text).toContain("AND si.is_completed = TRUE");
});

test.each([...stats.map(([name]) => `GET /admin/${name}`), analytics, backfill, backfillStatus])("%s rejects non-admins", async (route) => {
  const replay = setup([student]);
  expect(await replay.call(route, { body: question })).toEqual({
    status: 403, body: { error: "Forbidden: insufficient role" },
  });
  expect(mockSsm).not.toHaveBeenCalled();
});

test("backfill denies a group outside the caller's organization before enqueue or invoke", async () => {
  const replay = setup([admin, org, []]);
  expect((await replay.call(backfill, { body: { simulation_group_id: groupId } })).status).toBe(403);
  expect(replay.queries[2]).toMatchObject({
    text: expect.stringContaining("simulation_group_id = $1 AND organization_id = $2"),
    params: [groupId, orgId],
  });
  expect(mockInvoke).not.toHaveBeenCalled();
});

test("backfill bounds selection and reports partial async dispatch", async () => {
  const prev = process.env.TEXT_GEN_FUNCTION_NAME;
  process.env.TEXT_GEN_FUNCTION_NAME = "test-worker";
  try {
    const jobs = [{ chat_id: "chat-1" }, { chat_id: "chat-2" }];
    const replay = setup([admin, org, [{ simulation_group_id: groupId }], jobs]);
    mockInvoke.mockResolvedValueOnce({ StatusCode: 202 }).mockRejectedValueOnce(new Error("invoke unavailable"));
    expect(await replay.call(backfill, { body: { simulation_group_id: groupId } })).toMatchObject({
      status: 202, body: { queued: 2, dispatched: 1 },
    });
    const selection = replay.queries[3];
    expect(selection.params).toEqual([false, orgId, groupId, groupId, 3, 25, 3]);
    expect(selection.text).toContain("g.organization_id = $2");
    expect(selection.text).toContain("g.analytics_enabled AND e.enrollment_type = 'student' AND c.status = 'concluded'");
    expect(selection.text).toContain("j.attempts < $5");
    expect(selection.text).toContain("j.status IN ('pending', 'processing') AND j.updated_at < clock_timestamp() - interval '6 minutes'");
    expect(selection.text).toContain("ORDER BY (j.chat_id IS NOT NULL), COALESCE(j.updated_at, c.ended_at), c.chat_id LIMIT $6");
    expect(selection.text).toContain("conversation_analytics_jobs.attempts < $7");
    expect(mockInvoke.mock.calls.map(([input]) => input)).toEqual(jobs.map(({ chat_id }) => ({
      FunctionName: "test-worker", InvocationType: "Event",
      Payload: JSON.stringify({ conversationAnalytics: true, chat_id }),
    })));
  } finally {
    if (prev === undefined) delete process.env.TEXT_GEN_FUNCTION_NAME;
    else process.env.TEXT_GEN_FUNCTION_NAME = prev;
  }
});

test("backfill status scopes both counts and recent failures to the caller's organization", async () => {
  const failures = [{ chat_id: "chat-1", attempts: 2, updated_at: "2026-01-02T03:04:05.000Z" }];
  const replay = setup([admin, org, [{ status: "failed", count: "1" }, { status: "not_queued", count: "2" }], failures]);
  expect(await replay.call(backfillStatus)).toEqual({ status: 200, body: { counts: { failed: 1, not_queued: 2 }, failures } });
  for (const query of replay.queries.slice(2)) {
    expect(query.text).toContain("g.organization_id = $2");
    expect(query.text).toContain("e.enrollment_type = 'student' AND g.analytics_enabled AND c.status = 'concluded'");
    expect(query.params).toEqual([false, orgId]);
  }
});

test.each([
  ...stats.map(([name]) => `GET /admin/${name}`),
  analytics,
  "GET /admin/empathy_prompts", "POST /admin/update_empathy_prompt", "POST /admin/restore_empathy_prompt",
])("%s denies Cognito bootstrap admins without organization membership", async (route) => {
  const replay = setup([[], []]);
  expect(await replay.call(route, { body: { ...question, prompt_content: "Prompt {patient_context} {user_text}" }, groups: ["admin"] })).toEqual({
    status: 403, body: { error: "Forbidden: organization membership required" },
  });
  expect(mockSsm).not.toHaveBeenCalled();
});

test("body-based empathy restore defaults an unrecognized tool to the CARE snapshot", async () => {
  const prompt = "Prompt {patient_context} {user_text}";
  const replay = setup([admin, org, []]);
  expect(await replay.call("POST /admin/restore_empathy_prompt", {
    body: { prompt_content: prompt, empathy_tool: "unsupported" },
  })).toEqual({ status: 200, body: { message: "Empathy prompt restored successfully" } });
  expect(replay.queries[2].params).toEqual([orgId, prompt, "CARE", "submit_empathy_evaluation", "strict", "2"]);
});

const prompt = "Prompt {patient_context} {user_text}";
test.each([
  ["update", {}], ["restore", {}], ["restore", { history_id: groupId }],
])("%s rejects an explicit global destination from an org admin (%j)", async (action, query) => {
  const replay = setup([admin, org]);
  expect((await replay.call(`POST /admin/${action}_empathy_prompt`, {
    body: { organization_id: null, prompt_content: prompt }, query: { ...query, organization_id: orgId },
  })).status).toBe(403);
});

test.each([
  [[], orgId], [["superadmin"], orgId], [["superadmin"], null],
])("restore copies global history to the explicit body destination (%j, %s)", async (groups, destination) => {
  const replay = setup([admin, ...(groups.length ? [] : [org]), [{ prompt_content: prompt, organization_id: null }], []]);
  expect((await replay.call("POST /admin/restore_empathy_prompt", {
    groups, query: { history_id: groupId, organization_id: otherOrgId }, body: { organization_id: destination },
  })).status).toBe(200);
  expect(replay.queries.at(-2)).toMatchObject({
    text: expect.stringContaining("AND (organization_id = $2 OR organization_id IS NULL)"),
    params: [groupId, destination],
  });
  expect(replay.queries.at(-1).params[0]).toBe(destination);
});

test.each([
  ["DELETE /admin/question_bank", "question_id"], ["PUT /admin/dtp_bank", "dtp_id"],
  ["DELETE /admin/recommendations_bank", "recommendation_id"], ["GET /admin/question_bank", "organization_id"],
])("%s rejects an invalid %s before the bank lookup", async (route, key) => {
  const replay = setup([admin, org]);
  expect(await replay.call(route, { query: { [key]: "not-a-uuid" } }))
    .toEqual({ status: 400, body: { error: `${key} must be a UUID` } });
});

test("bank item scope lookup failures do not expose database error messages", async () => {
  const replay = setup([admin, org, { reject: "database detail" }]);
  expect(await replay.call("DELETE /admin/question_bank", { query: { question_id: groupId } }))
    .toEqual({ status: 500, body: { error: "Internal server error" } });
});

test.each([
  ["update", { body: { prompt_content: "Prompt {user_text}" } }, [admin, org]],
  ["restore", { body: { prompt_content: "Prompt {patient_context}" } }, [admin, org]],
  ["restore", { query: { history_id: groupId } }, [admin, org, [{ prompt_content: "Legacy prompt" }]]],
])("empathy prompt %s rejects a rubric missing a required placeholder", async (action, input, rows) => {
  const replay = setup(rows);
  expect((await replay.call(`POST /admin/${action}_empathy_prompt`, input)).status).toBe(400);
  expect(replay.queries.some(({ text }) => text.includes("INSERT INTO"))).toBe(false);
});

describe("GET /admin/empathy_prompts", () => {
  const route = "GET /admin/empathy_prompts";

  test("returns the latest global seed as current only when organization history is empty", async () => {
    const replay = setup([admin, org, [], [{ prompt_content: "Seed prompt", empathy_tool: "PRISM" }]]);
    expect(await replay.call(route)).toEqual({
      status: 200, body: { current_prompt: "Seed prompt", current_empathy_tool: "PRISM", history: [] },
    });
    expect(replay.queries[2]).toMatchObject({ params: [orgId] });
    expect(replay.queries[2].text).toContain("WHERE organization_id = $1");
    expect(replay.queries[3].text).toContain("WHERE organization_id IS NULL ORDER BY created_at DESC NULLS LAST, history_id DESC LIMIT 1");
  });

  test("uses organization prompts without querying the seed when organization history exists", async () => {
    const previous = { history_id: "previous", prompt_content: "Earlier prompt", empathy_tool: "CARE" };
    const replay = setup([admin, org, [{ prompt_content: "Organization prompt", empathy_tool: "NURSE" }, previous]]);
    expect(await replay.call(route)).toEqual({
      status: 200, body: { current_prompt: "Organization prompt", current_empathy_tool: "NURSE", history: [previous] },
    });
  });

  test("preserves the empty response when no global seed exists either", async () => {
    const replay = setup([admin, org, [], []]);
    expect(await replay.call(route)).toEqual({
      status: 200, body: { current_prompt: "", current_empathy_tool: "CARE", history: [] },
    });
  });
});

test.each([
  "DELETE FROM users",
  "WITH a_data AS (UPDATE users SET user_id = 'x' RETURNING *) SELECT * FROM a_data",
  "SELECT * INTO a_copy FROM users",
  "CREATE TABLE a_copy (a_id int)",
  "SELECT 1; SELECT 2", "SELECT 1;",
  "/* explanatory */ SELECT 1", "SELECT * FROM users -- ignore", "SELECT 1 /* nested */",
  "SELECT * FROM public.users", "SELECT user_email FROM users", "SELECT pg_sleep(30)",
  "SELECT * FROM pg_catalog.pg_roles", "SELECT * FROM users) OFFSET (1",
])("rejects unsafe model SQL: %s", (text) => {
  expect(() => validateAndNormalizeSql(text)).toThrow();
});

test("uses the deployment model and applies the cap outside the model's limit", async () => {
  jest.replaceProperty(process, "env", {
    ...process.env, BEDROCK_LLM_PARAM: "/Example/BedrockLLMId", ANALYTICS_BEDROCK_REGION: "us-east-1",
  });
  mockSsm.mockResolvedValue({ Parameter: { Value: "deployment-model" } });
  mockBedrock.mockResolvedValue({ output: { message: { content: [{ text: JSON.stringify({
    sql: "WITH a_counts AS (SELECT COUNT(*) AS a_count FROM chats GROUP BY status) SELECT * FROM a_counts LIMIT 500",
    chartType: "table",
  }) }] } } });
  const rows = Array.from({ length: 500 }, (_, i) => ({ a_count: i }));
  const replay = setup([admin, org, [], [], [], rows]);
  const reply = await replay.call(analytics, { body: { ...question, modelId: "ignored" } });
  expect(mockSsm).toHaveBeenCalledWith({ Name: "/Example/BedrockLLMId" });
  expect(require("@aws-sdk/client-bedrock-runtime").BedrockRuntimeClient).toHaveBeenCalledWith({ region: "us-east-1" });
  expect(mockBedrock).toHaveBeenCalledWith(expect.objectContaining({ modelId: "deployment-model" }));
  const schema = mockBedrock.mock.calls[0][0].system[0].text;
  expect(schema).toContain("conversation_metric_counts (chat_id, metric_key, metric_count)");
  expect(schema).not.toMatch(/access_code|token_limit|user_email|analysis_payload/);
  expect(replay.sql.begin).toHaveBeenCalledWith("read only", expect.any(Function));
  expect(replay.queries[2].text).toBe("SET LOCAL statement_timeout = '3000ms'");
  expect(replay.queries[3].text).toBe("SET LOCAL search_path = pg_catalog, pg_temp");
  const executed = replay.queries.at(-1);
  expect(executed.text).toContain("e.enrollment_type = 'student'");
  expect(executed.text).toContain('limit 500) AS scoped_result LIMIT $3');
  expect(executed.text).not.toContain("u.organization_id");
  expect(executed.params).toEqual([orgId, orgId, 200]);
  expect(reply.status).toBe(200);
  expect(reply.body.question).toBe(question.question);
  expect(reply.body.rows).toEqual(rows.slice(0, 200));
});
