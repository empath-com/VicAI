jest.mock("postgres", () => jest.fn(), { virtual: true });
jest.mock("@aws-sdk/client-secrets-manager", () => ({ SecretsManagerClient: jest.fn() }), { virtual: true });
jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn(),
}), { virtual: true });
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

function setup(role, script) {
  const replay = createReplay(script, []);
  replay.sql.begin = jest.fn(async (callback) => callback(replay.sql));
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

describe("student routes", () => {
  const sessionQuery = { simulation_group_id: ids.group, session_id: ids.chat };

  test("empathy_summary clamps the latest evaluation and scopes SQL", async () => {
    const replay = setup("student", [
      [{ enrollment_id: ids.enrollment }], one,
      [{ empathy_evaluation: { evaluation_tool: "PRISM", prepare: 9, recognise: 0, interact: 4 } }],
    ]);
    const { status, body } = await replay.call("GET /student/empathy_summary", { query: sessionQuery });
    expect(status).toBe(200);
    expect(body).toMatchObject({ empathy_tool: "PRISM", prepare: 5, recognise: 1, interact: 4, self_assess: 3 });
    const { text, params } = replay.queries[2];
    expect(text).toContain("e.enrollment_type <> 'preview'");
    expect(text).toContain("u.organization_id = sg.organization_id");
    expect(params).toContain(ids.enrollment);
  });

  test("empathy_summary denies a student who is not enrolled", async () => {
    const replay = setup("student", [denied]);
    expect((await replay.call("GET /student/empathy_summary", { query: sessionQuery })).status).toBe(403);
  });

  test("empathy_summary denies a chat owned by someone else", async () => {
    const replay = setup("student", [[{ enrollment_id: ids.enrollment }], denied]);
    expect((await replay.call("GET /student/empathy_summary", { query: sessionQuery })).status).toBe(403);
  });

  test("empathy_enabled uses the organization default when the group has no override", async () => {
    const replay = setup("student", [
      [{ roles: ["student"] }], [{ enrollment_id: ids.enrollment }],
      [{ organization_id: ids.org, empathy_enabled: true, empathy_tool_override: null, empathy_prompt_override: null }],
      [{ empathy_tool: "NURSE_RELAXED" }],
    ]);
    expect(await replay.call("GET /student/empathy_enabled", { query: { simulation_group_id: ids.group } }))
      .toEqual({ status: 200, body: { empathy_enabled: true, empathy_tool: "NURSE_RELAXED", use_global_empathy_defaults: true } });
  });

  test("empathy_enabled denies a non-enrolled student", async () => {
    const replay = setup("student", [[{ roles: ["student"] }], denied]);
    expect((await replay.call("GET /student/empathy_enabled", { query: { simulation_group_id: ids.group } })).status)
      .toBe(403);
  });

  test("record_session_activity adds validated seconds to an owned active chat", async () => {
    const replay = setup("student", [one, [{ session_id: ids.chat, active_duration_seconds: 45 }]]);
    const result = await replay.call("POST /student/record_session_activity", { query: sessionQuery, body: { active_seconds: 30 } });
    expect(result).toEqual({ status: 200, body: { session_id: ids.chat, active_duration_seconds: 45 } });
    expect(replay.queries[1].params).toEqual([30, ids.chat, "learner@example.test", ids.group]);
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
  });

  test("update_chat_name renames an owned chat and accepts EC's session_name", async () => {
    const replay = setup("student", [[{ roles: ["student"] }], one, [{ chat_id: ids.chat, chat_name: "Visit 2" }]]);
    const result = await replay.call("PUT /student/update_chat_name", { query: { session_id: ids.chat }, body: { session_name: " Visit 2 " } });
    expect(result.status).toBe(200);
    expect(replay.queries[2].params).toEqual(["Visit 2", ids.chat]);
  });

  test("update_chat_name denies a chat the student does not own", async () => {
    const replay = setup("student", [[{ roles: ["student"] }], denied]);
    expect((await replay.call("PUT /student/update_chat_name", { query: { session_id: ids.chat }, body: { chat_name: "x" } })).status)
      .toBe(403);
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
    const replay = instructor([], [{ persona_prompt: "old text", voice_persona_prompt: null }], [], [], []);
    expect((await replay.call("PUT /instructor/edit_patient", { query: editQuery, body: editBody })).status).toBe(200);
    expect(replay.queries[4].params).toEqual([ids.persona, "text", "old text", "learner@example.test"]);

    const unchanged = instructor([], [{ persona_prompt: "new text", voice_persona_prompt: null }], [], []);
    expect((await unchanged.call("PUT /instructor/edit_patient", { query: editQuery, body: editBody })).status).toBe(200);
    expect(unchanged.queries.some(({ text }) => text.includes("persona_prompt_history"))).toBe(false);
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
  };
  const file = {
    filetype: "pdf", filename: "history.pdf", filepath: `${ids.group}/${ids.persona}/documents/history.pdf`,
    metadata: null, file_number: 1, display_name: "History", s3_bucket_reference: "ingestion-bucket",
  };
  const profile = { ...file, filetype: "png", filename: `${ids.persona}_profile_pic.png`,
    filepath: `${ids.group}/${ids.persona}/profile_picture/${ids.persona}_profile_pic.png` };
  const created = { ...source, persona_id: ids.newPersona, simulation_group_id: ids.destination, persona_name: "Copy 2 of Morgan" };

  // Lookups, then the transaction: persona, one row per file, media, 3 assignments, interactions, log.
  const script = (files, names = [{ persona_name: "Copy of Morgan" }]) => [
    one, one, [source], [{ organization_id: ids.org }], names, files, [{ next_persona_number: 3 }],
    [created], ...files.map(() => []), [], [], [], [], [], [],
  ];

  test("copies the persona, data rows, assets and assignments across groups", async () => {
    mockS3
      .mockResolvedValueOnce({ Contents: [{ Key: file.filepath }, { Key: profile.filepath }] })
      .mockResolvedValue({});
    const replay = instructor(...script([file, profile]));
    const result = await replay.call("POST /instructor/duplicate_patient", { query });
    expect(result).toMatchObject({ status: 201, body: { persona_id: ids.newPersona, persona_name: "Copy 2 of Morgan" } });

    const insert = replay.queries[8];
    expect(insert.params).toEqual(expect.arrayContaining([ids.destination, "Copy 2 of Morgan", 3, "tiffany", "voice"]));
    const dataInsert = replay.queries.find(({ text }) => text.includes('INTO "persona_data"'));
    expect(dataInsert.params).toContain(`${ids.destination}/${ids.newPersona}/documents/history.pdf`);
    expect(replay.queries.map(({ text }) => text).join("\n")).toEqual(expect.stringContaining('INTO "persona_media"'));

    const copies = mockS3.mock.calls.filter(([{ type }]) => type === "copy").map(([{ input }]) => input.Key);
    expect(copies).toEqual([
      `${ids.destination}/${ids.newPersona}/documents/history.pdf`,
      `${ids.destination}/${ids.newPersona}/profile_picture/${ids.newPersona}_profile_pic.png`,
    ]);
  });

  test("denies an unowned destination before any insert or S3 call", async () => {
    const replay = instructor(one, denied);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(403);
    expect(replay.sql.begin).not.toHaveBeenCalled();
    expect(mockS3).not.toHaveBeenCalled();
  });

  test("denies a destination in another organization", async () => {
    const replay = instructor(one, one, [source], [{ organization_id: "other-org" }]);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(403);
    expect(replay.sql.begin).not.toHaveBeenCalled();
  });

  test("removes copied objects and the new persona when the S3 copy fails", async () => {
    mockS3
      .mockResolvedValueOnce({ Contents: [{ Key: file.filepath }, { Key: profile.filepath }] })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("copy failed"))
      .mockResolvedValue({});
    const replay = instructor(...script([file, profile]), []);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(500);
    const deleted = mockS3.mock.calls.find(([{ type }]) => type === "delete")[0].input.Delete.Objects;
    expect(deleted).toEqual([{ Key: `${ids.destination}/${ids.newPersona}/documents/history.pdf` }]);
    expect(replay.queries.at(-1).text).toContain('DELETE FROM "personas"');
  });

  test("fails closed before writing when the asset bucket is unknown", async () => {
    delete process.env.DATA_INGESTION_BUCKET;
    const replay = instructor(one, one, [source], [{ organization_id: ids.org }], [], [{ ...file, s3_bucket_reference: null }]);
    expect((await replay.call("POST /instructor/duplicate_patient", { query })).status).toBe(500);
    expect(replay.sql.begin).not.toHaveBeenCalled();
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
    expect(replay.queries[2].text).toContain("u.organization_id = sg.organization_id");
    expect(replay.queries[2].text).toContain("e.enrollment_type = 'student'");
  });

  test("empathy_summary denies an unowned group and 404s an unknown student", async () => {
    expect((await instructor(denied).call("GET /instructor/empathy_summary", { query: summaryQuery })).status).toBe(403);
    expect((await instructor(one, []).call("GET /instructor/empathy_summary", { query: summaryQuery })).status).toBe(404);
  });

  test("conversation_analytics reads organization-scoped, non-preview data only", async () => {
    const group = [{ simulation_group_id: ids.group, group_name: "G" }];
    const replay = instructor(group, [], [], [{ total_attempts: "3", completed_attempts: "1" }], [{ topic_key: "t", count: "2" }],
      [], [{ attempt_number: "1", communication_score: null }], [{ persona_id: ids.persona, completion_rate: "50.0" }], [], []);
    const { status, body } = await replay.call("GET /instructor/conversation_analytics", { query: { simulation_group_id: ids.group } });
    expect(status).toBe(200);
    expect(body.coverage).toMatchObject({ total_attempts: 3, completed_attempts: 1 });
    expect(body.recommendations).toEqual([{ topic_key: "t", count: 2 }]);
    expect(body.engagement_distribution[0].communication_score).toBeNull();
    expect(body.completion_by_case[0].completion_rate).toBe(50);
    for (const { text } of replay.queries.slice(1)) {
      expect(text).not.toMatch(/\bINSERT\b|\bUPDATE\b|\bDELETE\b/);
      expect(text).toContain("cu.organization_id = og.organization_id");
    }
    expect(replay.queries.slice(2).every(({ text }) => !text.includes("preview") || text.includes("enrollment_type = 'student'")))
      .toBe(true);
  });

  test("conversation_analytics denies a group outside the caller's scope", async () => {
    const replay = instructor([{ simulation_group_id: ids.destination, group_name: "Other" }]);
    expect((await replay.call("GET /instructor/conversation_analytics", { query: { simulation_group_id: ids.group } })).status)
      .toBe(403);
  });
});
