jest.mock("postgres", () => jest.fn(), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({ SecretsManagerClient: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn(),
}));
jest.mock("@aws-sdk/client-lambda", () => ({ LambdaClient: jest.fn(), InvokeCommand: jest.fn() }), { virtual: true });

const mockS3 = jest.fn();
jest.mock("@aws-sdk/client-s3", () => {
  const command = (type) => jest.fn((input) => ({ type, input }));
  return {
    S3Client: jest.fn(() => ({ send: mockS3 })),
    ListObjectsV2Command: command("list"),
    CopyObjectCommand: command("copy"),
    DeleteObjectsCommand: command("delete"),
  };
}, { virtual: true });

const mockPolly = jest.fn();
jest.mock("@aws-sdk/client-polly", () => {
  const command = (type) => jest.fn((input) => ({ type, input }));
  return {
    PollyClient: jest.fn(() => ({ send: mockPolly })),
    DescribeVoicesCommand: command("describe"),
    SynthesizeSpeechCommand: command("synthesize"),
  };
}, { virtual: true });

const { createReplay } = require("./equivalence/replay");
const { createRoleRequestHandler } = require("../shared/requestPipeline");
const { routeDomains: studentDomains } = require("../student/domains");
const { routeDomains: instructorDomains } = require("../instructor/domains");

const ids = {
  group: "00000000-0000-4000-8000-000000000001",
  persona: "00000000-0000-4000-8000-000000000002",
  chat: "00000000-0000-4000-8000-000000000003",
  org: "00000000-0000-4000-8000-000000000004",
  destination: "00000000-0000-4000-8000-000000000005",
  newPersona: "00000000-0000-4000-8000-000000000006",
  enrollment: "00000000-0000-4000-8000-000000000007",
};
const one = [{ "?column?": 1 }];
const denied = [];
const sessionContext = [{
  groupId: ids.group, personaId: ids.persona, interactionId: "interaction", enrollmentId: ids.enrollment, userId: "owner",
}];

function setup(role, script) {
  const replay = createReplay(script, []);
  replay.sql.begin = jest.fn(async (callback) => callback(replay.sql));
  const handler = createRoleRequestHandler({
    role, routeDomains: role === "student" ? studentDomains : instructorDomains,
    getDbConnection: async () => replay.sql,
  });
  return {
    ...replay,
    async call(route, { query = null, body = null, groups = [] } = {}) {
      const [httpMethod, resource] = route.split(" ");
      const res = await handler({
        httpMethod, resource, queryStringParameters: query, body: body === null ? null : JSON.stringify(body),
        headers: { Origin: "https://learner.example.test" },
        requestContext: { authorizer: { email: "learner@example.test", cognitoGroups: JSON.stringify(groups) } },
      }, {});
      replay.verify();
      return { status: res.statusCode, body: JSON.parse(res.body) };
    },
  };
}
const instructor = (...script) => setup("instructor", [[{ roles: ["instructor"] }], ...script]);

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockS3.mockReset();
  mockPolly.mockReset();
  process.env.DATA_INGESTION_BUCKET = "ingestion-bucket";
});
afterEach(() => jest.restoreAllMocks());

describe("EC heartbeat and conversation analytics accounting", () => {
  const analyticsRoute = "GET /instructor/conversation_analytics";
  const groups = [{ simulation_group_id: ids.group, group_name: "G" }];
  const admin = [{ roles: ["admin"] }];
  const groupAccess = [{ groupId: ids.group, organizationId: ids.org }];

  test("the heartbeat update anchors the first report and caps concurrent or replayed credit", async () => {
    const firstHeartbeat = {
      session_id: ids.chat, active_duration_seconds: 0, last_activity_at: "2026-03-16T15:00:00.000Z",
    };
    const replay = setup("student", [sessionContext, [firstHeartbeat]]);
    expect(await replay.call("POST /student/record_session_activity", {
      query: { simulation_group_id: ids.group, session_id: ids.chat },
      body: { active_seconds: 120 },
    })).toEqual({ status: 200, body: firstHeartbeat });

    const { text, params } = replay.queries[1];
    expect(params).toEqual([120, ids.chat, "interaction", ids.group]);
    expect(text).toContain('UPDATE "chats" c SET active_duration_seconds = c.active_duration_seconds + LEAST(');
    expect(text).toContain("$1::integer, 120, GREATEST(0, COALESCE(FLOOR(EXTRACT(EPOCH FROM (CURRENT_TIMESTAMP - c.last_activity_at))), 0))");
    expect(text).toContain("last_activity_at = GREATEST(c.last_activity_at, CURRENT_TIMESTAMP)");
  });

  test("case objective rates use scored student attempts and return the denominator", async () => {
    const completion = [
      { persona_id: ids.persona, total_attempts: "4", objective_evaluated_attempts: "2", objective_achievement_rate: "50.0" },
      { persona_id: ids.newPersona, total_attempts: "1", objective_evaluated_attempts: "0", objective_achievement_rate: null },
    ];
    const replay = instructor(groups, [], [], [], [], [], [], completion, [], []);
    const { status, body } = await replay.call(analyticsRoute);
    expect(status).toBe(200);
    expect(body.completion_by_case).toMatchObject([
      { total_attempts: 4, objective_evaluated_attempts: 2, objective_achievement_rate: 50 },
      { total_attempts: 1, objective_evaluated_attempts: 0, objective_achievement_rate: 0 },
    ]);
    const { text } = replay.queries.find(({ text }) => text.includes("AS objective_achievement_rate"));
    expect(text).toContain("sg.organization_id IS NULL OR sg.organization_id = u.organization_id");
    expect(text).toContain("sg.created_by = u.user_id");
    expect(text).toContain("e.enrollment_type = 'student'");
    expect(text).toContain('LEFT JOIN "chats" c ON c.student_interaction_id = si.student_interaction_id AND e.enrollment_id IS NOT NULL');
    expect(text).toContain("COUNT(cas.objective_achieved) AS objective_evaluated_attempts");
    expect(text).toContain("AVG(cas.objective_achieved::integer)");
  });

  test("an admin can read groups in their organization without an instructor assignment", async () => {
    const replay = setup("instructor", [admin, groupAccess, groups, [], [], [], [], [], [], [], [], []]);
    const { status, body } = await replay.call(analyticsRoute, { query: { simulation_group_id: ids.group } });
    expect(status).toBe(200);
    expect(body.filters.groups).toEqual(groups);
    for (const { text, params } of replay.queries.slice(2)) {
      expect(text).toContain("sg.organization_id = u.organization_id");
      expect(params).toContain("learner@example.test");
    }
  });

  test("an admin cannot read a group outside their organization", async () => {
    const replay = setup("instructor", [admin, denied]);
    expect((await replay.call(analyticsRoute, { query: { simulation_group_id: ids.destination } })).status).toBe(403);
  });

  test("a Cognito superadmin without staff roles can read group analytics without an organization", async () => {
    const replay = setup("instructor", [[], groups, [], [], [], [], [], [], [], [], []]);
    const reply = await replay.call(analyticsRoute, { groups: ["superadmin"] });
    expect(reply.status).toBe(200);
    expect(reply.body.filters.groups).toEqual(groups);
    expect(replay.queries[1].text).toContain("IN ( SELECT sg.simulation_group_id FROM simulation_groups sg");
    expect(replay.queries[1].params).toContain(true);
  });

  test("an admin without an organization can list only personally owned or assigned organization-less groups", async () => {
    const replay = setup("instructor", [admin, groups, [], [], [], [], [], [], [], [], []]);
    expect(await replay.call(analyticsRoute)).toMatchObject({ status: 200, body: { filters: { groups } } });
    expect(replay.queries[1].text).toContain("sg.organization_id IS NOT NULL AND");
    expect(replay.queries[1].text).toContain("OR sg.created_by = u.user_id");
  });
});

describe("student routes", () => {
  const sessionQuery = { simulation_group_id: ids.group, session_id: ids.chat };

  test("empathy_summary clamps the latest evaluation and scopes SQL", async () => {
    const replay = setup("student", [
      one, sessionContext,
      [{ empathy_evaluation: { evaluation_tool: "PRISM", prepare: 9, recognise: 0, interact: 4 } }],
    ]);
    const { status, body } = await replay.call("GET /student/empathy_summary", { query: sessionQuery });
    expect(status).toBe(200);
    expect(body).toMatchObject({ empathy_tool: "PRISM", prepare: 5, recognise: 1, interact: 4, self_assess: 3 });
    const { text, params } = replay.queries[2];
    expect(text).toContain("e.enrollment_type = 'student'");
    expect(text).not.toContain("u.organization_id = sg.organization_id");
    expect(params).toEqual([ids.group, ids.enrollment, ids.enrollment, ids.chat, ids.chat, ids.persona, ids.persona]);
  });

  test("empathy_summary denies a student who is not enrolled", async () => {
    const replay = setup("student", [denied, [{ roles: ["student"] }]]);
    expect((await replay.call("GET /student/empathy_summary", { query: sessionQuery })).status).toBe(403);
  });

  test("empathy_summary denies a chat owned by someone else", async () => {
    const replay = setup("student", [denied, [{ roles: ["student"] }]]);
    expect((await replay.call("GET /student/empathy_summary", { query: sessionQuery })).status).toBe(403);
  });

  test("empathy_enabled uses the organization default when the group has no override", async () => {
    const replay = setup("student", [
      [{ enrollment_id: ids.enrollment }],
      [{ organization_id: ids.org, empathy_enabled: true, empathy_tool_override: null, empathy_prompt_override: null }],
      [{ empathy_tool: "NURSE_RELAXED" }],
    ]);
    expect(await replay.call("GET /student/empathy_enabled", { query: { simulation_group_id: ids.group } }))
      .toEqual({ status: 200, body: { empathy_enabled: true, empathy_tool: "NURSE_RELAXED", use_global_empathy_defaults: true } });
  });

  test("empathy_enabled denies a non-enrolled student", async () => {
    const replay = setup("student", [denied, [{ roles: ["student"] }]]);
    expect((await replay.call("GET /student/empathy_enabled", { query: { simulation_group_id: ids.group } })).status)
      .toBe(403);
  });

  test("record_session_activity adds validated seconds to an owned active chat", async () => {
    const replay = setup("student", [sessionContext, [{ session_id: ids.chat, active_duration_seconds: 45 }]]);
    const result = await replay.call("POST /student/record_session_activity", { query: sessionQuery, body: { active_seconds: 30 } });
    expect(result).toEqual({ status: 200, body: { session_id: ids.chat, active_duration_seconds: 45 } });
    expect(replay.queries[1].params).toEqual([30, ids.chat, "interaction", ids.group]);
    expect(replay.queries[1].text).toContain("c.status = 'active'");
  });

  test.each([0, 121, 1.5, "abc"])("record_session_activity rejects active_seconds %p before SQL", async (value) => {
    const replay = setup("student", []);
    expect((await replay.call("POST /student/record_session_activity", { query: sessionQuery, body: { active_seconds: value } })).status)
      .toBe(400);
  });

  test("record_session_activity denies another student's chat", async () => {
    const replay = setup("student", [denied]);
    expect((await replay.call("POST /student/record_session_activity", { query: sessionQuery, body: { active_seconds: 30 } })).status)
      .toBe(403);
    expect(replay.queries[0].text).toContain("u.user_email =");
  });

  test.each([["same-organization admin", []], ["super admin", ["superadmin"]]])(
    "record_session_activity gives a %s no duration-write bypass", async (_label, groups) => {
      const replay = setup("student", [denied]);
      const result = await replay.call("POST /student/record_session_activity",
        { query: sessionQuery, body: { active_seconds: 30 }, groups });
      expect(result).toEqual({ status: 403, body: { error: "Forbidden" } });
      expect(replay.queries).toHaveLength(1);
      expect(replay.queries[0].text).not.toMatch(/UPDATE/);
      expect(replay.queries[0].params).toEqual(expect.arrayContaining([ids.group, "learner@example.test"]));
    });

  test("update_chat_name renames an owned chat and accepts EC's session_name", async () => {
    const replay = setup("student", [one, [{ chat_id: ids.chat, chat_name: "Visit 2" }]]);
    const result = await replay.call("PUT /student/update_chat_name", { query: { session_id: ids.chat }, body: { session_name: " Visit 2 " } });
    expect(result.status).toBe(200);
    expect(replay.queries[1].params).toEqual(["Visit 2", ids.chat]);
  });

  test("update_chat_name denies a chat the student does not own", async () => {
    const replay = setup("student", [denied, [{ roles: ["student"] }]]);
    expect((await replay.call("PUT /student/update_chat_name", { query: { session_id: ids.chat }, body: { chat_name: "x" } })).status)
      .toBe(403);
  });

  test.each([
    ["PUT /student/update_chat_name", { session_id: ids.chat }, { chat_name: "Visit" }, ids.chat],
    ["GET /student/empathy_enabled", { simulation_group_id: ids.group }, null, ids.group],
    ["GET /student/empathy_summary", sessionQuery, null, ids.chat],
  ])("%s denies admins without an organization match", async (route, query, body, resourceId) => {
    const replay = setup("student", [denied, [{ roles: ["admin"] }], denied]);
    expect(await replay.call(route, { query, body })).toEqual({ status: 403, body: { error: "Forbidden" } });
    expect(replay.queries[2]).toMatchObject({
      text: expect.stringContaining("JOIN users u ON u.organization_id = sg.organization_id"),
      params: [resourceId, "learner@example.test"],
    });
  });

  test("empathy_summary denies a cross-organization chat even for an in-organization group", async () => {
    const replay = setup("student", [one, denied]);
    expect((await replay.call("GET /student/empathy_summary", { query: sessionQuery })).status).toBe(403);
    expect(replay.queries[1].params).toEqual([ids.chat, ids.group, ids.group, null, null]);
  });

  test("update_chat_name lets an admin rename an in-organization chat", async () => {
    const replay = setup("student", [denied, [{ roles: ["admin"] }], one, [{ chat_id: ids.chat, chat_name: "Visit" }]]);
    expect((await replay.call("PUT /student/update_chat_name", {
      query: { session_id: ids.chat }, body: { chat_name: "Visit" },
    })).status).toBe(200);
  });
});

describe("student route organization boundaries", () => {
  const persona = [{ groupId: ids.group }];
  const admin = [{ roles: ["admin"] }];
  const scopeDenial = [denied, admin, denied];
  const group = { simulation_group_id: ids.group };
  const patient = { ...group, patient_id: ids.persona };
  const session = { ...patient, session_id: ids.chat };
  const feedback = { ...group, persona_id: ids.persona, chat_id: ids.chat };
  const sameEmail = "learner@example.test";
  const cases = [
    ["GET /student/simulation_group_page", group],
    ["GET /student/group_patient_stats", group],
    ["GET /student/patient", patient, null, persona],
    ["GET /student/patient_voice_id", patient, null, persona],
    ["GET /student/patient_context", patient, null, persona],
    ["POST /student/create_session", { ...patient, session_name: "Visit" }, null, persona],
    ["DELETE /student/delete_session", session],
    ["GET /student/get_messages", session],
    ["GET /session/messages", session],
    ["PUT /student/update_chat_name", session, { chat_name: "Visit" }],
    ["POST /student/create_message", session, { message_content: "test" }],
    ["POST /student/create_ai_message", session, { message_content: "test" }],
    ["GET /student/get_notes", session],
    ["PUT /student/update_notes", session, { notes: "test" }],
    ["POST /student/update_persona_score", { ...patient, student_email: sameEmail, llm_verdict: "true" }, null, persona],
    ["GET /student/get_completion_status", { ...group, student_email: sameEmail }],
    ["POST /student/conclude_interaction", session, {}],
    ["GET /student/get_debrief", session],
    ["GET /student/persona_media", { persona_id: ids.persona }, null, persona],
    ["POST /student/debrief_feedback", null, { ...feedback, is_helpful: true }],
    ["POST /student/issue_report", null, { ...feedback, issue_categories: ["other"] }],
    ["GET /student/voice_enabled", group],
    ["GET /student/empathy_enabled", group],
    ["GET /student/empathy_summary", session],
  ];
  // record_session_activity is owner-only, with no admin path to scope; it has its own denial tests.
  const nonTenantRoutes = new Set([
      "POST /student/create_user", "GET /student/get_user_roles", "GET /student/get_name",
      "GET /student/me", "GET /student/simulation_group", "POST /student/enroll_student",
      "POST /student/record_session_activity",
  ]);
  test("covers every mapped student route that targets an existing tenant resource", () => {
      const scoped = studentDomains.flatMap(({ routes }) => routes.map(({ key }) => key))
        .filter((key) => !nonTenantRoutes.has(key));
      expect(cases.map(([route]) => route).sort()).toEqual(scoped.sort());
  });

  test.each(cases.map(([route, query, body, lookup = []]) => ({ route, query, body, lookup })))(
    "$route denies a resource outside the admin's organization without accessing its data", async ({ route, query, body, lookup }) => {
        const replay = setup("student", [...(lookup.length ? [lookup] : []), ...scopeDenial]);
        expect(await replay.call(route, { query, body })).toMatchObject({
          status: 403, body: { error: expect.stringMatching(/^Forbidden/) },
        });
        expect(replay.queries.at(-1).text).toContain("u.organization_id = sg.organization_id");
  });

  test("claim-only super admins can read a concluded debrief and persona media", async () => {
    const groups = ["superadmin"];
    const debrief = setup("student", [denied, sessionContext, [{ status: "concluded" }], [{ generated_text: { summary: "ok" } }]]);
    expect(await debrief.call("GET /student/get_debrief", { query: session, groups })).toMatchObject({
      status: 200, body: { status: "complete", generated_text: { summary: "ok" } },
    });
    const mediaRow = { persona_id: ids.persona, media_id: "media" };
    const media = setup("student", [persona, denied, one, [mediaRow]]);
    expect(await media.call("GET /student/persona_media", { query: { persona_id: ids.persona }, groups }))
      .toEqual({ status: 200, body: [mediaRow] });
  });

  test.each([
    [ids.group, ids.org, ids.enrollment],
    [ids.destination, "other-organization", "other-enrollment"],
  ])("the same student can read an enrolled group's settings (%s)", async (groupId, organizationId, enrollmentId) => {
    const replay = setup("student", [[{ enrollment_id: enrollmentId }],
      [{ organization_id: organizationId, empathy_enabled: true, empathy_tool_override: "CARE" }]]);
    expect(await replay.call("GET /student/empathy_enabled", { query: { simulation_group_id: groupId } }))
      .toMatchObject({ status: 200, body: { empathy_enabled: true, empathy_tool: "CARE" } });
    expect(replay.queries[0].params).toEqual([groupId, sameEmail]);
  });
});

describe("instructor route organization boundaries", () => {
  const nonTenantRoutes = new Set([
    "GET /instructor/student_group", "GET /instructor/groups",
    "GET /instructor/get_default_debrief_prompt", "GET /instructor/get_default_system_prompt",
    "GET /instructor/get_default_persona_prompt", "GET /instructor/model_catalogue", "GET /instructor/voice_options", "GET /instructor/polly_voices",
    "POST /instructor/voice_sample",
  ]);
  const defaults = require("./equivalence/instructor.cases");
  const fixtures = new Map(defaults.filter(({ happy }) => happy !== false).map((testCase) => [testCase.route, testCase]));
  const group = { simulation_group_id: ids.group };
  const overrides = {
    "POST /instructor/create_simulation_group": { body: { group_name: "New group", organization_id: ids.destination } },
    "GET /instructor/persona_prompt_history": { query: { persona_id: ids.persona } },
    "POST /instructor/duplicate_patient": { query: { source_persona_id: ids.persona, destination_simulation_group_id: ids.destination } },
    "GET /instructor/empathy_summary": { query: { ...group, student_email: "student@example.test" } },
    "GET /instructor/conversation_analytics": { query: group },
    "PUT /instructor/group_model_settings": { query: group, body: { debrief_model_key: null } },
  };
  const routes = instructorDomains.flatMap(({ routes }) => routes.map(({ key }) => key))
    .filter((key) => !nonTenantRoutes.has(key));
  const foreignGroup = [{ simulation_group_id: ids.destination }];
  const existingResource = {
    "PUT /instructor/toggle_completion": foreignGroup,
    "PUT /instructor/persona_media": [{ persona_id: ids.persona }],
    "DELETE /instructor/persona_media": [{ persona_id: ids.persona }],
    "PUT /instructor/simulation_group_questions": foreignGroup,
    "DELETE /instructor/simulation_group_questions": foreignGroup,
    "DELETE /instructor/simulation_group_dtps": foreignGroup,
    "DELETE /instructor/simulation_group_recommendations": foreignGroup,
  };

  test.each(routes)("%s denies a resource outside the admin's organization without accessing its data", async (route) => {
    const request = overrides[route] ?? fixtures.get(route);
    expect(request).toBeDefined();
    const bank = /_bank$/.test(route);
    const createInOrg = (bank && route.startsWith("POST ")) || route === "POST /instructor/create_simulation_group";
    const mutateBank = bank && /^(PUT|DELETE) /.test(route);
    const lookup = existingResource[route];
    const replay = setup("instructor", [[{ roles: ["admin"] }], ...(lookup ? [lookup] : []),
      createInOrg ? [{ user_id: "staff", organization_id: ids.org }] : denied]);
    expect(await replay.call(route, { query: request.query, body: request.body })).toMatchObject({
      status: 403, body: { error: expect.stringMatching(mutateBank ? /Forbidden|permission to delete/ : /^Forbidden/) },
    });
    if (mutateBank) {
      expect(replay.queries[1].text).toContain("u.organization_id = bank.organization_id");
    } else {
      expect(replay.queries.every(({ text }) => /^\s*SELECT\b/.test(text))).toBe(true);
    }
    expect(mockS3).not.toHaveBeenCalled();
  });

  test.each([
    ["moved instructor", ["instructor"], denied, 403],
    ["DB admin who created an organization-less group", ["instructor", "admin"], [{ groupId: ids.group, organizationId: null }], 200],
  ])("get_access_code applies the same staff rule to a %s", async (_label, roles, access, status) => {
    const replay = setup("instructor", [[{ roles }], access, ...(status === 200 ? [[{ group_access_code: "CODE" }]] : [])]);
    expect((await replay.call("GET /instructor/get_access_code", { query: group })).status).toBe(status);
    expect(replay.queries[1].text).toContain("sg.organization_id IS NULL OR sg.organization_id = u.organization_id");
    expect(replay.queries[1].text).toContain("sg.created_by = u.user_id");
  });
});

describe("create_simulation_group organization rules", () => {
  const route = "POST /instructor/create_simulation_group";
  const created = [{ simulation_group_id: ids.group }];
  const superAdmin = ["superadmin"];

  test("a super admin in another organization can create a group in an existing organization", async () => {
    const replay = instructor([{ user_id: "staff", organization_id: ids.org }], [{ organization_id: ids.destination }], created, []);
    const result = await replay.call(route, { body: { group_name: "G", organization_id: ids.destination }, groups: superAdmin });
    expect(result.status).toBe(201);
    expect(replay.queries[3].params[0]).toBe(ids.destination);
    expect(replay.queries[3].params).toContain("staff");
  });

  test.each([
    ["a missing organization", ids.destination, [[]]],
    ["a malformed organization ID", "not-a-uuid", []],
  ])("a super admin naming %s gets 404", async (_label, organizationId, lookup) => {
    const replay = instructor([{ user_id: "staff", organization_id: null }], ...lookup);
    const result = await replay.call(route, { body: { group_name: "G", organization_id: organizationId }, groups: superAdmin });
    expect(result).toEqual({ status: 404, body: { error: "Organization not found" } });
    expect(replay.queries.every(({ text }) => /^\s*SELECT\b/.test(text))).toBe(true);
  });

  test("a claim-only super admin without a users row creates a group with no creator or enrollment", async () => {
    const replay = instructor([], [{ organization_id: ids.destination }], created);
    const result = await replay.call(route, { body: { group_name: "G", organization_id: ids.destination }, groups: superAdmin });
    expect(result.status).toBe(201);
    expect(replay.queries).toHaveLength(4);
    expect(replay.queries[3].params).toContain(null);
    expect(replay.queries[3].params).not.toContain("staff");
  });

  test("a claim-only super admin may create an organization-less group", async () => {
    const replay = instructor([], created);
    expect((await replay.call(route, { body: { group_name: "G" }, groups: superAdmin })).status).toBe(201);
    expect(replay.queries[2].params[0]).toBeNull();
  });

  test.each([
    ["another organization", ids.destination, 403],
    ["their own organization", ids.org, 201],
  ])("an instructor requesting %s", async (_label, organizationId, status) => {
    const replay = instructor([{ user_id: "staff", organization_id: ids.org }], ...(status === 201 ? [created, []] : []));
    const result = await replay.call(route, { body: { group_name: "G", organization_id: organizationId } });
    expect(result.status).toBe(status);
    if (status === 201) expect(replay.queries[2].params[0]).toBe(ids.org);
  });

  test("an instructor with no users row is still rejected", async () => {
    expect((await instructor([]).call(route, { body: { group_name: "G" } })).status).toBe(404);
  });
});

describe("instructor empathy summary organization scope", () => {
  const query = { simulation_group_id: ids.group, student_email: "student@example.test" };

  test("denies admins without an organization match", async () => {
    const replay = setup("instructor", [[{ roles: ["admin"] }], denied]);
    expect((await replay.call("GET /instructor/empathy_summary", { query })).status).toBe(403);
    expect(replay.queries[1]).toMatchObject({
      text: expect.stringContaining("sg.organization_id = u.organization_id"),
      params: ["learner@example.test", ids.group, false, true],
    });

  });

  test("returns the summary for an admin in the group's organization", async () => {
    const replay = setup("instructor", [[{ roles: ["admin"] }], one,
      [{ enrollment_id: ids.enrollment, organization_id: ids.org, empathy_tool_override: "CARE" }], []]);
    expect((await replay.call("GET /instructor/empathy_summary", { query })).status).toBe(200);
  });
});

describe("organization-scoped admin fallback", () => {
  const email = "learner@example.test";
  const admin = [{ roles: ["student", "admin"] }];
  const query = { simulation_group_id: ids.group, session_id: ids.chat, patient_id: ids.persona,
    persona_id: ids.persona, student_email: email, llm_verdict: "true" };
  const body = { message_content: "test", notes: "test", prompt: "test" };

  test.each([
    ["DELETE /student/delete_session", ids.chat],
    ["GET /student/get_messages", ids.chat],
    ["GET /student/get_notes", ids.chat],
    ["PUT /student/update_notes", ids.chat],
    ["POST /student/create_message", ids.chat],
    ["POST /student/create_ai_message", ids.chat],
    ["POST /student/update_persona_score", ids.group],
    ["GET /student/patient_context", ids.group],
  ])("%s denies an org A admin without personal access to the org B resource", async (route, id) => {
    const personaRoute = route === "POST /student/update_persona_score" || route === "GET /student/patient_context";
    const replay = setup("student", [...(personaRoute ? [[{ groupId: ids.group }]] : []), denied, admin, denied]);
    expect((await replay.call(route, { query, body })).status).toBe(403);
    expect(replay.queries.at(-1)).toMatchObject({
      text: expect.stringContaining("JOIN users u ON u.organization_id = sg.organization_id"), params: [id, email],
    });
  });

  test.each([
    ["DELETE /instructor/delete_patient", ids.persona],
    ["GET /instructor/get_access_code", ids.group],
    ["PUT /instructor/prompt", ids.group],
  ])("%s denies an org A admin an org B resource, even with stale staff ownership", async (route, id) => {
    const replay = setup("instructor", [admin, denied]);
    expect((await replay.call(route, { query, body })).status).toBe(403);
    expect(replay.queries[1].text).toContain("sg.organization_id = u.organization_id");
    expect(replay.queries[1].params).toEqual(expect.arrayContaining([id, email]));
  });

  test.each(["question_bank", "dtp_bank", "recommendations_bank"])("%s reads match bank writes for members and super admins", async (bank) => {
    const route = `GET /instructor/${bank}`;
    const options = { query: { organization_id: ids.org } };
    const inside = setup("instructor", [[{ roles: ["instructor"] }], one, []]);
    expect((await inside.call(route, options)).status).toBe(200);
    expect(inside.queries[1]).toMatchObject({
      text: expect.stringContaining("WHERE u.user_email = $1 AND u.organization_id = $2"), params: [email, ids.org],
    });
    expect(inside.queries[1].text).not.toContain("enrollments");
    expect((await setup("instructor", [admin, one, []]).call(route, options)).status).toBe(200);
    expect((await setup("instructor", [admin, denied]).call(route, options)).status).toBe(403);
    expect((await setup("instructor", [[], []]).call(route, { ...options, groups: ["superadmin"] })).status).toBe(200);
  });

  test("a superadmin without DB roles can read student group and session data", async () => {
    const replay = setup("student", [denied, sessionContext, sessionContext, []]);
    expect((await replay.call("GET /student/empathy_summary", { query, groups: ["superadmin"] })).status).toBe(200);
    expect(replay.queries[3].params).toEqual([ids.group, ids.enrollment, ids.enrollment, ids.chat, ids.chat, ids.persona, ids.persona]);
  });

  test("an admin enrolled in a different organization reads their own summary without an org check", async () => {
    const replay = setup("student", [[{ enrollment_id: ids.enrollment }], []]);
    expect((await replay.call("GET /student/empathy_summary", {
      query: { simulation_group_id: ids.group }, groups: ["admin"],
    })).status).toBe(200);
    expect(replay.queries[1].params).toEqual([ids.group, ids.enrollment, ids.enrollment, null, null, null, null]);
  });

  test("session deletion succeeds for an in-organization admin with no student enrollment", async () => {
    const replay = setup("student", [denied, admin, one, sessionContext, [{ chat_id: ids.chat }], [], []]);
    expect(await replay.call("DELETE /student/delete_session", { query })).toEqual({
      status: 200, body: { success: "Session deleted" },
    });
    expect(replay.queries.at(-1).params).toEqual([ids.group, ids.persona, ids.enrollment, "owner", email]);
  });

  test.each(["POST /student/create_message", "POST /student/create_ai_message", "DELETE /student/delete_session"])(
    "%s rejects mismatched chat/group/persona IDs before writing", async (route) => {
      const replay = setup("student", [one, denied]);
      expect((await replay.call(route, { query, body })).status).toBe(403);
      expect(replay.queries[1].params).toEqual([ids.chat, ids.group, ids.group, ids.persona, ids.persona]);
    });
});

describe("instructor prompt history, edit_patient and voices", () => {
  const editQuery = { persona_id: ids.persona, simulation_group_id: ids.group };
  const editBody = { persona_name: "Morgan", persona_age: 60, persona_gender: "female", persona_prompt: "new text" };

  test("persona_prompt_history lists one prompt kind for an owned persona", async () => {
    const history = [{ history_id: "h1", prompt_kind: "voice", prompt_content: "old", modified_by: null }];
    const replay = instructor(one, history);
    expect(await replay.call("GET /instructor/persona_prompt_history", { query: { persona_id: ids.persona, prompt_kind: "voice" } }))
      .toEqual({ status: 200, body: history });
    expect(replay.queries[2].params).toEqual([ids.persona, "voice"]);
  });

  test("persona_prompt_history denies an unowned persona and rejects bad kinds", async () => {
    expect((await instructor(denied).call("GET /instructor/persona_prompt_history", { query: { persona_id: ids.persona } })).status)
      .toBe(403);
    expect((await instructor().call("GET /instructor/persona_prompt_history", { query: { persona_id: ids.persona, prompt_kind: "x" } })).status)
      .toBe(400);
  });

  test("edit_patient records the replaced text prompt only when it changes", async () => {
    const replay = instructor(one, [{ persona_prompt: "old text", voice_persona_prompt: null }], [],
      [{ persona_id: ids.persona }], [], []);
    expect((await replay.call("PUT /instructor/edit_patient", { query: editQuery, body: editBody })).status).toBe(200);
    expect(replay.queries[4].text).toContain("WHERE persona_id = $8 AND simulation_group_id = $9");
    expect(replay.queries[5].params).toEqual([ids.persona, "text", "old text", "learner@example.test"]);

    const unchanged = instructor(one, [{ persona_prompt: "new text", voice_persona_prompt: null }], [],
      [{ persona_id: ids.persona }], []);
    expect((await unchanged.call("PUT /instructor/edit_patient", { query: editQuery, body: editBody })).status).toBe(200);
    expect(unchanged.queries.some(({ text }) => text.includes("persona_prompt_history"))).toBe(false);
  });

  test.each([
    ["an instructor who does not own the group", "instructor", [denied]],
    ["an instructor editing a persona outside the owned group", "instructor", [denied]],
    ["an admin outside the group's organization", "admin", [denied]],
  ])("edit_patient denies %s without writing", async (_reason, role, script) => {
    const replay = setup("instructor", [[{ roles: [role] }], ...script]);
    expect(await replay.call("PUT /instructor/edit_patient", { query: editQuery, body: editBody }))
      .toEqual({ status: 403, body: { error: "Forbidden: you do not own this resource" } });
    expect(replay.queries.some(({ text }) => text.startsWith("UPDATE"))).toBe(false);
    if (role === "admin") {
      expect(replay.queries[1].text).toContain("sg.organization_id = u.organization_id");
    }
  });

  test.each([
    ["an instructor who does not own the group", "instructor", "sg.created_by = u.user_id"],
    ["an admin outside the group's organization", "admin", "sg.organization_id = u.organization_id"],
  ])("generate_access_code denies %s without writing", async (_reason, role, checkSql) => {
    const replay = setup("instructor", [[{ roles: [role] }], denied]);
    expect(await replay.call("PUT /instructor/generate_access_code", { query: { simulation_group_id: ids.group } }))
      .toEqual({ status: 403, body: { error: "Forbidden: you do not own this resource" } });
    expect(replay.queries[1].text).toContain(checkSql);
    expect(replay.queries.some(({ text }) => text.startsWith("UPDATE"))).toBe(false);
  });

  test("polly_voices returns sorted voices and voice_sample returns base64 audio", async () => {
    mockPolly.mockResolvedValueOnce({
      Voices: [
        { Id: "Joanna", Name: "Joanna", Gender: "Female", LanguageCode: "en-US", LanguageName: "US English", SupportedEngines: ["standard", "neural"] },
        { Id: "Ruth", Name: "Ruth", Gender: "Female", LanguageCode: "en-US", LanguageName: "US English", SupportedEngines: ["generative"] },
      ],
    });
    const listed = await instructor().call("GET /instructor/polly_voices");
    expect(listed.body.voices.map(({ id }) => id)).toEqual(["Ruth", "Joanna"]);

    mockPolly
      .mockResolvedValueOnce({ Voices: [{ Id: "Joanna", SupportedEngines: ["neural"] }] })
      .mockResolvedValueOnce({ AudioStream: { transformToByteArray: async () => Uint8Array.from([1, 2, 3]) } });
    const sample = await instructor().call("POST /instructor/voice_sample", { body: { voice_id: "Joanna" } });
    expect(sample).toEqual({ status: 200, body: { audio: Buffer.from([1, 2, 3]).toString("base64") } });
    expect(mockPolly.mock.calls[2][0].input).toMatchObject({ VoiceId: "Joanna", Engine: "neural", OutputFormat: "mp3" });
  });

  test("voice_sample rejects voices Polly does not list", async () => {
    mockPolly.mockResolvedValueOnce({ Voices: [] });
    expect((await instructor().call("POST /instructor/voice_sample", { body: { voice_id: "Nobody" } })).status).toBe(400);
    expect(mockPolly).toHaveBeenCalledTimes(1);
  });
});

describe("instructor duplicate_patient", () => {
  const query = { source_persona_id: ids.persona, destination_simulation_group_id: ids.destination };
  const source = {
    persona_id: ids.persona, simulation_group_id: ids.group, organization_id: ids.org, persona_name: "Morgan",
    persona_age: 60, persona_gender: "female", persona_prompt: "text", voice_id: "tiffany", voice_enabled: true,
    voice_persona_prompt: "voice", interaction_mode: "text", llm_completion: false,
    base_model_key: "claude-sonnet-4-6", voice_module_key: "voice_llm", voice_model_key: "nova-2-sonic",
    voice_settings: { speed: 1 }, output_guardrail: false,
  };
  const file = {
    filetype: "pdf", filename: "history.pdf", filepath: `${ids.group}/${ids.persona}/documents/history.pdf`,
    metadata: null, file_number: 1, display_name: "History", s3_bucket_reference: "wrong-bucket",
  };
  const profile = `${ids.group}/${ids.persona}/profile_picture/${ids.persona}_profile_pic.png`;
  const sourcePrefix = `${ids.group}/${ids.persona}/`;
  const destinationPrefix = `${ids.destination}/${ids.newPersona}/`;
  const created = { ...source, persona_id: ids.newPersona, simulation_group_id: ids.destination, persona_name: "Copy 2 of Morgan" };

  // Lookups, then the transaction: persona, one row per file, media, 3 assignments, interactions, log.
  const destination = [{ simulation_group_id: ids.destination, organization_id: ids.org }];
  const script = (files, names = [{ persona_name: "Copy of Morgan" }], original = source) => [
    one, one, [original], destination, names, files,
    [{ next_persona_number: 3 }],
    [created], ...files.map(() => []), [], [], [], [], [], [],
  ];

  test("copies the persona, data rows, assets and assignments across groups", async () => {
    mockS3
      .mockResolvedValueOnce({
        Contents: [{ Key: file.filepath }], IsTruncated: true, NextContinuationToken: "page2",
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ Contents: [{ Key: profile }, { Key: `${sourcePrefix}info/notes + tips.pdf` }] })
      .mockResolvedValue({});
    const replay = instructor(...script([file]));
    const result = await replay.call("POST /instructor/duplicate_patient", { query });
    expect(result).toMatchObject({ status: 201, body: { persona_id: ids.newPersona, persona_name: "Copy 2 of Morgan" } });

    const insert = replay.queries[8];
    expect(insert.params).toEqual(expect.arrayContaining([ids.destination, "Copy 2 of Morgan", 3, "tiffany", "voice"]));
    expect(insert.params).toEqual(expect.arrayContaining(["claude-sonnet-4-6", "voice_llm", "nova-2-sonic", { __sqlJson: { speed: 1 } }, false]));
    const dataInsert = replay.queries.find(({ text }) => text.includes('INTO "persona_data"'));
    expect(dataInsert.params).toEqual(expect.arrayContaining([`${destinationPrefix}documents/history.pdf`, "ingestion-bucket"]));
    expect(dataInsert.params).not.toContain("wrong-bucket");
    expect(replay.queries.map(({ text }) => text).join("\n")).toEqual(expect.stringContaining('INTO "persona_media"'));

    const commands = mockS3.mock.calls.map(([command]) => command);
    expect(commands.every(({ input }) => input.Bucket === "ingestion-bucket")).toBe(true);
    expect(commands.filter(({ type }) => type === "list").map(({ input }) => input)).toEqual([
      { Bucket: "ingestion-bucket", Prefix: sourcePrefix, ContinuationToken: undefined },
      { Bucket: "ingestion-bucket", Prefix: sourcePrefix, ContinuationToken: "page2" },
    ]);
    expect(commands.filter(({ type }) => type === "copy").map(({ input }) => input.Key)).toEqual([
      `${destinationPrefix}documents/history.pdf`,
      `${destinationPrefix}profile_picture/${ids.newPersona}_profile_pic.png`,
      `${destinationPrefix}info/notes + tips.pdf`,
    ]);
    expect(commands.at(-1).input.CopySource).toBe(`ingestion-bucket/${sourcePrefix}info/notes%20%2B%20tips.pdf`);
  });

  test("denies an unowned destination before any insert or S3 call", async () => {
    const replay = instructor(one, denied);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(403);
    expect(replay.sql.begin).not.toHaveBeenCalled();
    expect(mockS3).not.toHaveBeenCalled();
  });

  test.each([
    [{ base_model_key: "nova-2-lite" }, "Selected model is disabled."],
    [{ voice_module_key: "voice_tts" }, "send voice_model_key: null."],
  ])("rejects an invalid source selection (%j) without writes or S3 calls", async (selection, message) => {
    const replay = instructor(one, one, [{ ...source, ...selection }], destination);
    const result = await replay.call("POST /instructor/duplicate_patient", { query });
    expect(result).toEqual({
      status: 409,
      body: { error: expect.stringContaining("Update the source persona's model and voice selections before retrying.") },
    });
    expect(result.body.error).toContain(message);
    expect(replay.queries.every(({ text }) => text.startsWith("SELECT"))).toBe(true);
    expect(replay.sql.begin).not.toHaveBeenCalled();
    expect(mockS3).not.toHaveBeenCalled();
  });

  test("preserves inherited selections as NULL when duplicating", async () => {
    mockS3.mockResolvedValue({});
    const inherited = { base_model_key: null, voice_module_key: null, voice_model_key: null, voice_settings: null, output_guardrail: null };
    const replay = instructor(...script([], [], { ...source, ...inherited }));
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(201);
    expect(replay.queries[8].params.slice(-5)).toEqual([null, null, null, null, null]);
  });

  test("denies a destination in another organization", async () => {
    const replay = instructor(one, one, [source], [{ organization_id: "other-org" }]);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(403);
    expect(replay.sql.begin).not.toHaveBeenCalled();
  });

  test.each(["failed request", "per-object error", "database failure"])("attempts both cleanups after a copy error (%s)", async (failure) => {
    mockS3
      .mockResolvedValueOnce({ Contents: [{ Key: file.filepath }, { Key: profile }] })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("copy failed"));
    const partialErrors = [{ Key: `${destinationPrefix}documents/history.pdf`, Code: "AccessDenied" }];
    if (failure === "failed request") mockS3.mockRejectedValueOnce(new Error("delete failed"));
    else mockS3.mockResolvedValueOnce(failure === "per-object error" ? { Errors: partialErrors } : {});
    const replay = instructor(...script([file]), [], failure === "database failure" ? { reject: "database offline" } : []);

    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(500);
    const deleted = mockS3.mock.calls.find(([{ type }]) => type === "delete")[0].input.Delete.Objects;
    expect(deleted).toEqual([
      { Key: `${destinationPrefix}documents/history.pdf` },
      { Key: `${destinationPrefix}profile_picture/${ids.newPersona}_profile_pic.png` },
    ]);
    expect(replay.queries.at(-1).text).toContain('DELETE FROM "personas"');
    expect(replay.queries.at(-1).params).toEqual([ids.newPersona]);
    const logs = console.error.mock.calls.flat().join(" ");
    const loggedFailure = {
      "failed request": "delete failed",
      "per-object error": "AccessDenied",
      "database failure": "database offline",
    };
    expect(logs).toContain(loggedFailure[failure]);
  });

  test("logs cleanup initialization errors without masking the original copy error", async () => {
    const { S3Client } = require("@aws-sdk/client-s3");
    S3Client.mockImplementationOnce(() => ({ send: mockS3 })).mockImplementationOnce(() => {
      throw new Error("cleanup initialization failed");
    });
    mockS3
      .mockResolvedValueOnce({ Contents: [{ Key: file.filepath }] })
      .mockRejectedValueOnce(new Error("copy failed"));
    const replay = instructor(...script([file]), [], []);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(500);
    expect(replay.queries.at(-1).text).toContain('DELETE FROM "personas"');
    const errors = console.error.mock.calls.map(([log]) => JSON.parse(log));
    expect(errors).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: "Duplicate S3 cleanup failed", error: "cleanup initialization failed" }),
      expect.objectContaining({ message: "Operation failed", error: "copy failed" }),
    ]));
  });

  test.each([
    `${ids.destination}/${ids.persona}/documents/history.pdf`,
    `${sourcePrefix}documents/../history.pdf`,
    `${sourcePrefix}documents/..\\history.pdf`,
  ])("rejects a listed asset outside its expected path: %s", async (Key) => {
    mockS3.mockResolvedValueOnce({ Contents: [{ Key }] });
    const replay = instructor(...script([]), [], []);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(500);
    expect(replay.queries.at(-1).params).toEqual([ids.newPersona]);
    expect(mockS3).toHaveBeenCalledTimes(1);
  });

  test("fails closed before writing when the asset bucket is unknown", async () => {
    delete process.env.DATA_INGESTION_BUCKET;
    try {
      const replay = instructor(one, one, [source], [{ simulation_group_id: ids.destination, organization_id: ids.org }], []);
      expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(500);
      expect(replay.sql.begin).not.toHaveBeenCalled();
      expect(mockS3).not.toHaveBeenCalled();
    } finally {
      process.env.DATA_INGESTION_BUCKET = "ingestion-bucket";
    }
  });
});

describe("instructor empathy_summary and conversation_analytics", () => {
  const summaryQuery = { student_email: "student@example.test", simulation_group_id: ids.group };
  const evaluation = (score) => ({ empathy_evaluation: { making_feel_at_ease: score } });

  test("empathy_summary aggregates scoped student evaluations", async () => {
    const replay = instructor(one,
      [{ enrollment_id: ids.enrollment, organization_id: ids.org, empathy_tool_override: null }],
      [{ empathy_tool: "CARE_RELAXED" }], [evaluation(5), evaluation(1)]);
    const { status, body } = await replay.call("GET /instructor/empathy_summary", { query: summaryQuery });
    expect(status).toBe(200);
    expect(body).toMatchObject({ empathy_tool: "CARE", total_interactions: 2, empathy_interactions: 2, making_feel_at_ease: 1 });
    expect(replay.queries[2].text).not.toContain("u.organization_id = sg.organization_id");
    expect(replay.queries[2].text).toContain("e.enrollment_type = 'student'");
  });

  test("empathy_summary denies an unowned group and an unenrolled student", async () => {
    expect((await instructor(denied).call("GET /instructor/empathy_summary", { query: summaryQuery })).status).toBe(403);
    expect((await instructor(one, []).call("GET /instructor/empathy_summary", { query: summaryQuery })).status).toBe(403);
  });

  test("conversation_analytics reads organization-scoped, non-preview data only", async () => {
    const group = [{ simulation_group_id: ids.group, group_name: "G" }];
    const replay = instructor(one, group, [], [], [{ total_attempts: "3", completed_attempts: "1" }], [{ topic_key: "t", count: "2" }],
      [], [{ attempt_number: "1", communication_score: null }], [{ persona_id: ids.persona, completion_rate: "50.0" }], [], []);
    const { status, body } = await replay.call("GET /instructor/conversation_analytics", { query: { simulation_group_id: ids.group } });
    expect(status).toBe(200);
    expect(body.coverage).toMatchObject({ total_attempts: 3, completed_attempts: 1 });
    expect(body.recommendations).toEqual([{ topic_key: "t", count: 2 }]);
    expect(body.engagement_distribution[0].communication_score).toBeNull();
    expect(body.completion_by_case[0].completion_rate).toBe(50);
    for (const { text } of replay.queries.slice(1)) {
      expect(text).not.toMatch(/\bINSERT\b|\bUPDATE\b|\bDELETE\b/);
      expect(text).toContain("sg.organization_id IS NULL OR sg.organization_id = u.organization_id");
    }
    expect(replay.queries.slice(2).every(({ text }) => !text.includes("preview") || text.includes("enrollment_type = 'student'")))
      .toBe(true);
  });

  test("conversation_analytics denies a group outside the caller's scope", async () => {
    const replay = instructor(denied);
    expect((await replay.call("GET /instructor/conversation_analytics", { query: { simulation_group_id: ids.group } })).status)
      .toBe(403);
  });
});

describe("admin organization scope on instructor persona routes", () => {
  const admin = (...script) => setup("instructor", [[{ roles: ["admin"] }], ...script]);
  const historyQuery = { persona_id: ids.persona };
  const duplicateQuery = { source_persona_id: ids.persona, destination_simulation_group_id: ids.destination };

  function expectOrganizationQuery(query, targetId) {
    expect(query.text).toContain("sg.organization_id = u.organization_id");
    expect(query.params).toEqual(expect.arrayContaining([targetId, "learner@example.test", false, true]));
  }

  test.each([
    ["an out-of-organization persona or an admin without an organization", denied],
    ["a failed organization lookup", { reject: "database offline" }],
  ])("prompt history denies %s", async (_, result) => {
    const replay = admin(result);
    expect(await replay.call("GET /instructor/persona_prompt_history", { query: historyQuery }))
      .toEqual({ status: 403, body: { error: "Forbidden: you do not own this resource" } });
    expectOrganizationQuery(replay.queries[1], ids.persona);
  });

  test("prompt history allows a persona in the admin's organization without an ownership check", async () => {
    const history = [{ history_id: "h1", prompt_kind: "text", prompt_content: "old" }];
    const replay = admin(one, history);
    expect(await replay.call("GET /instructor/persona_prompt_history", { query: historyQuery }))
      .toEqual({ status: 200, body: history });
    expectOrganizationQuery(replay.queries[1], ids.persona);
  });

  test.each([
    ["source", [denied]],
    ["destination", [one, denied]],
  ])("duplication denies an out-of-organization %s before writing", async (_, script) => {
    const replay = admin(...script);
    expect(await replay.call("POST /instructor/duplicate_patient", { query: duplicateQuery }))
      .toEqual({ status: 403, body: { error: "Forbidden: you do not own this resource" } });
    expectOrganizationQuery(replay.queries[1], ids.persona);
    if (script.length > 1) expectOrganizationQuery(replay.queries[2], ids.destination);
    expect(replay.sql.begin).not.toHaveBeenCalled();
    expect(mockS3).not.toHaveBeenCalled();
  });

  test("duplication allows an in-organization source and destination and lists assets even without rows", async () => {
    const source = {
      persona_id: ids.persona, simulation_group_id: ids.group, organization_id: ids.org, persona_name: "Morgan",
    };
    const destination = { simulation_group_id: ids.destination, organization_id: ids.org };
    const duplicate = { persona_id: ids.newPersona, simulation_group_id: ids.destination, persona_name: "Copy of Morgan" };
    const replay = admin(
      one, one, [source], [destination], [], [], [{ next_persona_number: 1 }],
      [duplicate], [], [], [], [], [], [],
    );
    const key = `${ids.group}/${ids.persona}/profile_picture/${ids.persona}_profile_pic.png`;
    mockS3.mockResolvedValueOnce({ Contents: [{ Key: key }] }).mockResolvedValueOnce({});
    expect(await replay.call("POST /instructor/duplicate_patient", { query: duplicateQuery }))
      .toEqual({ status: 201, body: duplicate });
    expectOrganizationQuery(replay.queries[1], ids.persona);
    expectOrganizationQuery(replay.queries[2], ids.destination);
    expect(mockS3).toHaveBeenLastCalledWith({
      type: "copy", input: {
        Bucket: "ingestion-bucket", CopySource: `ingestion-bucket/${key}`,
        Key: `${ids.destination}/${ids.newPersona}/profile_picture/${ids.newPersona}_profile_pic.png`,
      },
    });
  });
});
