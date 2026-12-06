jest.mock("postgres", () => jest.fn(), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({ SecretsManagerClient: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn(),
}));
jest.mock("@aws-sdk/client-lambda", () => ({ LambdaClient: jest.fn(), InvokeCommand: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: jest.fn(), ListObjectsV2Command: jest.fn() }), { virtual: true });

const { createReplay } = require("./equivalence/replay");
const { createRoleRequestHandler } = require("../shared/requestPipeline");
const { routeDomains: studentDomains } = require("../student/domains");
const { routeDomains: instructorDomains } = require("../instructor/domains");
let mockAdminSql;
jest.mock("../../adminFunction/routes/router", () => {
  const { adminConfig } = jest.requireActual("../../adminFunction/routes/router");
  return { adminConfig: { ...adminConfig, getDbConnection: async () => mockAdminSql } };
});
const { handler: adminHandler } = require("../../adminFunction/adminFunction");
const { listForRole, voiceOptions } = require("../shared/modelCatalogue");
const { withoutModelFields } = require("../shared/modelFields");

const ids = {
  group: "00000000-0000-4000-8000-000000000001",
  persona: "00000000-0000-4000-8000-000000000002",
  org: "00000000-0000-4000-8000-000000000004",
};
const one = [{ "?column?": 1 }];
const sample = "claude-sonnet-4-6";
const judge = "claude-haiku-5-5";

function setup(role, script) {
  const replay = createReplay(script, []);
  const handler = createRoleRequestHandler({
    role, routeDomains: role === "student" ? studentDomains : instructorDomains,
    getDbConnection: async () => replay.sql,
  });
  return {
    ...replay,
    async call(route, { query = null, body = null } = {}) {
      const [httpMethod, resource] = route.split(" ");
      const res = await handler({
        httpMethod, resource, queryStringParameters: query, body: body === null ? null : JSON.stringify(body),
        headers: { Origin: "https://learner.example.test" },
        requestContext: { authorizer: { email: "learner@example.test", cognitoGroups: "[]" } },
      }, {});
      return { status: res.statusCode, body: JSON.parse(res.body) };
    },
  };
}
const instructor = (...script) => setup("instructor", [[{ roles: ["instructor"] }], ...script]);

async function callAdmin(route, script = [], { query = null, body = null, superAdmin = false } = {}) {
  const replay = createReplay([[{ roles: ["admin"] }], ...script], []);
  mockAdminSql = replay.sql;
  const [httpMethod, resource] = route.split(" ");
  const response = await adminHandler({
    httpMethod, resource, queryStringParameters: query, body: body === null ? null : JSON.stringify(body),
    requestContext: { authorizer: { email: "admin@example.test", cognitoGroups: JSON.stringify(superAdmin ? ["superadmin"] : []) } },
  }, {});
  replay.verify();
  return { status: response.statusCode, body: JSON.parse(response.body), queries: replay.queries };
}

test.each([
  "POST /admin/create_organization", "PUT /admin/update_organization", "DELETE /admin/delete_organization",
  "PUT /admin/user_organization", "GET /admin/system_prompts", "POST /admin/update_system_prompt",
  "POST /admin/restore_system_prompt", "POST /admin/update_all_token_limits",
])("%s rejects an organization admin before the route runs", async (route) => {
  expect(await callAdmin(route)).toMatchObject({ status: 403, body: { error: "Forbidden: super admin required" } });
});

beforeEach(() => {
  jest.spyOn(console, "log").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

describe("model catalogue routes", () => {
  test("instructors receive the instructor view and admins the admin view", async () => {
    const replay = instructor();
    const result = await replay.call("GET /instructor/model_catalogue");
    expect(result).toEqual({ status: 200, body: listForRole("instructor") });
    expect(result.body.defaults).toEqual(listForRole("admin").defaults);

    const admin = await callAdmin("GET /admin/model_catalogue", [[{ organization_id: ids.org }]]);
    expect(admin).toMatchObject({ status: 200, body: listForRole("admin") });
    expect(admin.body.defaults).toBeDefined();
  });

  test("voice_options serves the catalogue's voice modules to instructors and nothing else", async () => {
    const replay = instructor();
    const result = await replay.call("GET /instructor/voice_options");
    expect(result).toEqual({ status: 200, body: voiceOptions() });
    expect(replay.queries).toHaveLength(1);
    expect(result.body.modules.length).toBeGreaterThan(0);
    expect(JSON.stringify(result.body)).not.toMatch(/default_model_id|parameter|disabled_reason/);
  });
});

describe("persona model and voice fields", () => {
  const groupQuery = { simulation_group_id: ids.group, persona_name: "Morgan", persona_number: "1", persona_age: "40", persona_gender: "f" };
  const editQuery = { simulation_group_id: ids.group, persona_id: ids.persona };
  const editBody = { persona_name: "Morgan", persona_age: 40, persona_gender: "f", persona_prompt: "p" };
  const sonicPair = { voice_module_key: "voice_llm", voice_model_key: "nova-2-sonic" };
  const ttsError = { status: 400, body: { error: "This voice module does not use a speech model; send voice_model_key: null." } };

  test.each([
    ["instructor", "FROM group_instructors"],
    ["admin", "sg.organization_id = u.organization_id"],
  ])("create_patient and view_patients deny an unrelated group for an %s", async (role, authSql) => {
    for (const route of ["POST /instructor/create_patient", "GET /instructor/view_patients"]) {
      const replay = setup("instructor", [[{ roles: [role] }], []]);
      const result = await replay.call(route, { query: groupQuery, body: { persona_prompt: "p" } });
      expect(result).toEqual({ status: 403, body: { error: "Forbidden: you do not own this resource" } });
      expect(replay.queries).toHaveLength(2);
      expect(replay.queries[1].text).toContain(authSql);
      expect(replay.queries[1].params).toContain(ids.group);
    }
  });

  test("create_patient rejects an unknown model before any write", async () => {
    const replay = instructor(one);
    const result = await replay.call("POST /instructor/create_patient", {
      query: groupQuery, body: { persona_prompt: "p", base_model_key: "no-such-model" },
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toEqual(expect.any(String));
    expect(replay.queries).toHaveLength(2);
  });

  test("create_patient rejects non-object voice_settings", async () => {
    const replay = instructor(one);
    const result = await replay.call("POST /instructor/create_patient", {
      query: groupQuery, body: { persona_prompt: "p", voice_settings: ["x"] },
    });
    expect(result).toEqual({ status: 400, body: { error: "voice_settings must be a JSON object or null." } });
  });

  test("create_patient rejects a non-boolean output filter and stores a boolean", async () => {
    const rejected = instructor(one);
    expect(await rejected.call("POST /instructor/create_patient", {
      query: groupQuery, body: { persona_prompt: "p", output_guardrail: "yes" },
    })).toEqual({ status: 400, body: { error: "output_guardrail must be true, false or null." } });
    expect(rejected.queries.some(({ text }) => text.includes("INSERT"))).toBe(false);

    const stored = instructor(one, [], [{ persona_id: ids.persona }], [], []);
    await stored.call("POST /instructor/create_patient", {
      query: { ...groupQuery, voice_id: "tiffany" }, body: { persona_prompt: "p", output_guardrail: false },
    });
    const insert = stored.queries.find(({ text }) => text.includes('INSERT INTO "personas"'));
    expect(insert.text).toContain("output_guardrail");
    expect(insert.params.at(-1)).toBe(false);
  });

  test("create_patient rejects TTS with a speech model before writing", async () => {
    const replay = instructor(one);
    expect(await replay.call("POST /instructor/create_patient", {
      query: groupQuery, body: { persona_prompt: "p", ...sonicPair, voice_module_key: "voice_tts" },
    })).toEqual(ttsError);
    expect(replay.queries).toHaveLength(2);
  });

  test("edit_patient validates selections after the ownership check and before the update", async () => {
    const replay = instructor(one, [sonicPair]);
    const result = await replay.call("PUT /instructor/edit_patient", {
      query: editQuery, body: { ...editBody, voice_model_key: "no-such-model" },
    });
    expect(result).toEqual({ status: 400, body: { error: "Selected model is not recognized." } });
    expect(replay.queries.map(({ text }) => text.split(" ")[0])).toEqual(["SELECT", "SELECT", "SELECT"]);
  });

  test("edit_patient rejects a disabled voice model or an uncatalogued voice module before the update", async () => {
    for (const [fields, error] of [
      [{ voice_model_key: "nova-2-5-sonic" }, "Selected model is disabled."],
      [{ voice_module_key: "voice_removed" }, "Selected voice module is not recognized."],
    ]) {
      const replay = instructor(one, [sonicPair]);
      expect(await replay.call("PUT /instructor/edit_patient", { query: editQuery, body: { ...editBody, ...fields } }))
        .toEqual({ status: 400, body: { error } });
      expect(replay.queries.some(({ text }) => text.includes("UPDATE"))).toBe(false);
    }
  });

  test("edit_patient requires clearing the stored speech model when switching to TTS", async () => {
    const replay = instructor(one, [sonicPair]);
    const body = { ...editBody, voice_module_key: "voice_tts" };
    expect(await replay.call("PUT /instructor/edit_patient", { query: editQuery, body })).toEqual(ttsError);
    expect(replay.queries.map(({ text }) => text.split(" ")[0])).toEqual(["SELECT", "SELECT", "SELECT"]);

    const cleared = instructor(one, [sonicPair], [], [{ persona_id: ids.persona }], []);
    expect((await cleared.call("PUT /instructor/edit_patient", {
      query: editQuery, body: { ...body, voice_model_key: null },
    })).status).toBe(200);
    expect(cleared.queries[4].text).toContain('"voice_module_key" = $8, "voice_model_key" = $9');
    expect(cleared.queries[4].params.slice(7, 9)).toEqual(["voice_tts", null]);
  });
});

describe("group model fields", () => {
  test("create_simulation_group rejects an identical judge and sample", async () => {
    const replay = instructor([{ user_id: "u" }]);
    const result = await replay.call("POST /instructor/create_simulation_group", {
      body: {
        group_name: "G", group_description: "d", group_student_access: true,
        empathy_model_key: sample, empathy_sample_model_key: sample,
      },
    });
    expect(result.status).toBe(400);
    expect(replay.queries.some(({ text }) => text.includes("INSERT"))).toBe(false);
  });

  describe("group_model_settings routes", () => {
    const query = { simulation_group_id: ids.group };
    const updated = [{ simulation_group_id: ids.group, empathy_model_key: judge, empathy_sample_model_key: sample, debrief_model_key: null }];

    test("instructor update merges with stored values, writes only supplied fields and returns the selection", async () => {
      const replay = instructor(one, [{ empathy_model_key: judge, empathy_sample_model_key: null }], updated);
      const result = await replay.call("PUT /instructor/group_model_settings", { query, body: { empathy_sample_model_key: sample } });
      expect(result).toEqual({ status: 200, body: updated[0] });
      const update = replay.queries.at(-1);
      expect(update.text).toMatch(/SET simulation_group_id = simulation_group_id, "empathy_sample_model_key" = \$1 WHERE/);
      expect(update.params).toEqual([sample, ids.group]);
    });

    test("instructor update rejects a judge equal to the stored sample and writes nothing", async () => {
      const replay = instructor(one, [{ empathy_model_key: null, empathy_sample_model_key: sample }]);
      const result = await replay.call("PUT /instructor/group_model_settings", { query, body: { empathy_model_key: sample } });
      expect(result.status).toBe(400);
      expect(replay.queries.some(({ text }) => text.includes("UPDATE"))).toBe(false);
    });

    test("instructor update rejects an effective collision with the organization default or catalogue default", async () => {
      for (const stored of [
        { empathy_model_key: sample, empathy_sample_model_key: null, default_empathy_sample_model_key: null },
        { empathy_model_key: null, empathy_sample_model_key: null, default_empathy_model_key: sample },
      ]) {
        const replay = instructor(one, [stored]);
        const result = await replay.call("PUT /instructor/group_model_settings", { query, body: { debrief_model_key: null } });
        expect(result).toEqual({ status: 400, body: { error: "Empathy judge and sample models must differ." } });
        expect(replay.queries.some(({ text }) => text.includes("UPDATE"))).toBe(false);
      }
    });

    test("instructor update ignores an unchanged stored key that is no longer offered", async () => {
      const replay = instructor(one, [{ empathy_model_key: "retired-model", empathy_sample_model_key: null }], updated);
      const result = await replay.call("PUT /instructor/group_model_settings", { query, body: { debrief_model_key: sample } });
      expect(result.status).toBe(200);
    });

    test("instructor update writes and returns the output filter, and rejects a non-boolean", async () => {
      const stored = { empathy_model_key: null, empathy_sample_model_key: null };
      const replay = instructor(one, [stored], [{ ...updated[0], output_guardrail: false }]);
      const result = await replay.call("PUT /instructor/group_model_settings", { query, body: { output_guardrail: false } });
      expect(result).toMatchObject({ status: 200, body: { output_guardrail: false } });
      expect(replay.queries.at(-1).text).toContain('"output_guardrail" = $');
      expect(replay.queries.at(-1).text).toContain("RETURNING simulation_group_id, empathy_model_key, empathy_sample_model_key, debrief_model_key, output_guardrail");

      const rejected = await instructor(one).call("PUT /instructor/group_model_settings", { query, body: { output_guardrail: 0 } });
      expect(rejected).toEqual({ status: 400, body: { error: "output_guardrail must be true, false or null." } });
    });

    test("instructor update answers 400 for an unknown key or empty body", async () => {
      const unknown = await instructor(one).call("PUT /instructor/group_model_settings", { query, body: { debrief_model_key: "no-such-model" } });
      expect(unknown.status).toBe(400);
      const empty = await instructor(one).call("PUT /instructor/group_model_settings", { query, body: {} });
      expect(empty.status).toBe(400);
    });

    test.each(["unknown", "inaccessible"])("instructor update conceals an %s group with 403", async () => {
      const denied = instructor([]);
      expect((await denied.call("PUT /instructor/group_model_settings", { query, body: { debrief_model_key: null } })).status).toBe(403);
      expect(denied.queries).toHaveLength(2);
    });

    test.each([
      ["before the selection read", [[]], false],
      ["between the selection read and the update", [[{ empathy_model_key: null, empathy_sample_model_key: null }], []], true],
    ])("instructor update answers 404 if an authorized group disappears %s", async (_when, script, writes) => {
      const replay = instructor(one, ...script);
      expect(await replay.call("PUT /instructor/group_model_settings", { query, body: { debrief_model_key: null } }))
        .toEqual({ status: 404, body: { error: "Simulation group not found" } });
      expect(replay.queries.some(({ text }) => text.startsWith("UPDATE"))).toBe(writes);
    });

    test("admin update requires a group in the caller's organization", async () => {
      const script = [[{ organization_id: ids.org }], one, [{ empathy_model_key: null, empathy_sample_model_key: null }], updated];
      const ok = await callAdmin("PUT /admin/group_model_settings", script, {
        query, body: { empathy_model_key: judge, empathy_sample_model_key: sample },
      });
      expect(ok).toMatchObject({ status: 200, body: updated[0] });
      expect(ok.queries[2]).toMatchObject({
        text: expect.stringContaining("AND organization_id = $2"),
        params: [ids.group, ids.org],
      });
    });

    test.each(["unknown", "out-of-organization"])("admin update conceals an %s group with 403", async () => {
      const denied = await callAdmin("PUT /admin/group_model_settings", [[{ organization_id: ids.org }], []], { query, body: { debrief_model_key: null } });
      expect(denied.status).toBe(403);
    });
  });
});

describe("organization defaults", () => {
  const orgPair = (stored = {}) => ({ default_empathy_model_key: null, default_empathy_sample_model_key: null, ...stored });
  const SAMPLE_KEY = sample;
  test("update_organization rejects a sample default that is not an empathy sample model", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_empathy_sample_model_key: judge },
    });
    expect(result.status).toBe(400);
  });

  test("update_organization leaves omitted defaults alone and clears explicit nulls", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [[orgPair()], [{ organization_id: ids.org }]], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_debrief_model_key: null },
    });
    expect(result.status).toBe(200);
    const { text, params } = result.queries[2];
    expect(text).toContain('"default_debrief_model_key" = $8 WHERE');
    expect(text).not.toContain("default_base_model_key");
    expect(params[7]).toBeNull();
  });

  test("update_organization writes the output filter default and rejects a non-boolean", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [[orgPair()], [{ organization_id: ids.org }]], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_output_guardrail: false },
    });
    expect(result.status).toBe(200);
    expect(result.queries[2].text).toContain('"default_output_guardrail" = $8 WHERE');
    expect(result.queries[2].params[7]).toBe(false);

    const rejected = await callAdmin("PUT /admin/update_organization", [], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_output_guardrail: "off" },
    });
    expect(rejected).toMatchObject({ status: 400, body: { error: "default_output_guardrail must be true, false or null." } });
  });

  test("update_organization does not revalidate an unchanged stored key that is no longer offered", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [[orgPair({ default_empathy_model_key: "retired-model" })], [{ organization_id: ids.org }]], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_debrief_model_key: SAMPLE_KEY },
    });
    expect(result.status).toBe(200);
  });

  test("update_organization rejects an effective judge/sample collision with a stored default", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [[orgPair({ default_empathy_sample_model_key: judge })]], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_empathy_model_key: judge },
    });
    expect(result).toMatchObject({ status: 400, body: { error: "Empathy judge and sample models must differ." } });
    expect(result.queries.some(({ text }) => text.startsWith("UPDATE"))).toBe(false);
  });

  test("update_organization rejects an effective collision with the catalogue default", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [[orgPair({ default_empathy_model_key: sample })]], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_debrief_model_key: null },
    });
    expect(result).toMatchObject({ status: 400, body: { error: "Empathy judge and sample models must differ." } });
  });

  test("update_organization names how many groups would end up with identical judge and sample models", async () => {
    const groups = [
      { empathy_model_key: sample, empathy_sample_model_key: null },
      { empathy_model_key: null, empathy_sample_model_key: null },
      { empathy_model_key: sample, empathy_sample_model_key: null },
    ];
    const result = await callAdmin("PUT /admin/update_organization", [[orgPair()], groups], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_empathy_model_key: null },
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/for 2 simulation groups in this organization/);
    expect(JSON.stringify(result.body)).not.toContain(sample);
    expect(result.queries.some(({ text }) => text.startsWith("UPDATE"))).toBe(false);
    expect(result.queries[2].text).toContain("WHERE organization_id = $1");
  });

  test("update_organization answers 404 for an unknown organization when defaults are supplied", async () => {
    const result = await callAdmin("PUT /admin/update_organization", [[]], {
      superAdmin: true, query: { organization_id: ids.org }, body: { default_debrief_model_key: null },
    });
    expect(result.status).toBe(404);
  });

  test("create_organization rejects a judge default equal to what the sample inherits, without inserting", async () => {
    // A catalogue fixture where the sample default is also eligible for the judge purpose.
    const { models } = require("../shared/modelCatalogue.json");
    const original = models[sample].purposes;
    models[sample].purposes = [...original, "empathy_judge"];
    try {
      const result = await callAdmin("POST /admin/create_organization", [], {
        superAdmin: true, body: { name: "Org", default_empathy_model_key: sample },
      });
      expect(result).toMatchObject({ status: 400, body: { error: "Empathy judge and sample models must differ." } });
      expect(result.queries.some(({ text }) => text.includes("INSERT"))).toBe(false);
    } finally {
      models[sample].purposes = original;
    }
  });

  test("create_organization rejects an unknown default", async () => {
    const result = await callAdmin("POST /admin/create_organization", [], {
      superAdmin: true, body: { name: "Org", default_base_model_key: "no-such-model" },
    });
    expect(result.status).toBe(400);
  });
});

describe("session pinning and student responses", () => {
  const student = (...script) => setup("student", script);
  const query = { patient_id: ids.persona, simulation_group_id: ids.group, session_name: "S" };

  test("create_session pins the resolved selection with the chat insert", async () => {
    const replay = student([{ groupId: ids.group }], [{ enrollment_id: "e" }],
      [{ user_id: "u" }], [{ student_interaction_id: "si" }], [{}], [], [{
      chat_id: "c", config_snapshot: { resolved: {} }, catalogue_version: "v",
    }], [{ enrollment_id: "e" }], []);
    const result = await replay.call("POST /student/create_session", { query });
    expect(result.status).toBe(200);
    expect(result.body).toEqual([{ chat_id: "c" }]);
    const insert = replay.queries.find(({ text }) => text.startsWith('INSERT INTO "chats"'));
    expect(insert.text).toContain("jsonb_build_object('resolved', $3)");
    expect(insert.params[2].__sqlJson.models).toEqual(expect.objectContaining({ base: expect.any(String) }));
    expect(insert.params[3]).toBe(insert.params[2].__sqlJson.catalogue_version);
  });

  test("create_session answers 409 and writes nothing when the stored selection is unusable", async () => {
    const replay = student([{ groupId: ids.group }], [{ enrollment_id: "e" }],
      [{ user_id: "u" }], [{ student_interaction_id: "si" }], [{ base_model_key: "retired-model" }]);
    const result = await replay.call("POST /student/create_session", { query });
    expect(result.status).toBe(409);
    expect(replay.queries.some(({ text }) => /^(UPDATE|INSERT)/.test(text))).toBe(false);
  });

  test("model keys never reach students", () => {
    expect(withoutModelFields([{
      chat_id: "c", base_model_key: "x", voice_settings: {}, empathy_model_key: "y", default_debrief_model_key: "z",
      config_snapshot: {}, catalogue_version: "v", group_name: "G", output_guardrail: true, default_output_guardrail: false,
    }])).toEqual([{ chat_id: "c", group_name: "G" }]);
  });
});
