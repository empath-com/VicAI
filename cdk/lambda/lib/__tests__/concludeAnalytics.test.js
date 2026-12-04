const mockSend = jest.fn();
jest.mock("@aws-sdk/client-lambda", () => ({
  LambdaClient: jest.fn(() => ({ send: mockSend })),
  InvokeCommand: jest.fn((input) => input),
}), { virtual: true });

const { createReplay } = require("./equivalence/replay");
const authz = require("../shared/authz");
const conclude = require("../student/concludeRoutes")["POST /student/conclude_interaction"];
const email = "student@example.test";
const chat = { chat_id: "chat", student_interaction_id: "interaction" };
const context = { groupId: "group", personaId: "patient", interactionId: "interaction", enrollmentId: "enrollment", userId: "owner" };
const priorWorker = process.env.TEXT_GEN_FUNCTION_NAME;

beforeEach(() => {
  process.env.TEXT_GEN_FUNCTION_NAME = "worker:live";
  mockSend.mockReset().mockResolvedValue({ StatusCode: 202 });
});
afterEach(() => {
  if (priorWorker === undefined) delete process.env.TEXT_GEN_FUNCTION_NAME;
  else process.env.TEXT_GEN_FUNCTION_NAME = priorWorker;
});

test.each([
  ["enabled", [chat], false],
  ["disabled", [], false],
  ["preview", [], false],
  ["assigned instructor in Student View", [], false],
  ["invoke failure", [chat], true],
])("conclude: %s", async (_label, queuedJobs, reject) => {
  const db = createReplay([[{ user_id: context.userId }], [context],
    [{ count: 0 }], [{ count: 0 }], [{ count: 0 }], [chat], [], [], queuedJobs], []);
  if (reject) mockSend.mockResolvedValueOnce({ StatusCode: 202 }).mockRejectedValueOnce(new Error("offline"));
  const response = {};
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
  await conclude({
    ...authz.resourceAccess({ ...authz, sqlConnection: db.sql, userEmailAttribute: email }),
    event: { queryStringParameters: { session_id: "chat", simulation_group_id: "group", patient_id: "patient" } },
    sqlConnection: db.sql, response, logger, userEmailAttribute: email,
  });
  db.verify();
  const enqueue = db.queries.at(-1);
  expect(enqueue.params).toEqual(["chat", "interaction", "patient", "enrollment", "group"]);
  expect(enqueue.text).toContain("e.enrollment_type = 'student' AND g.analytics_enabled");
  expect(enqueue.text).toContain("ON CONFLICT (chat_id) DO UPDATE SET status = 'pending'");
  expect(enqueue.text).toContain("attempts < 3");
  expect(enqueue.text).toContain("status IN ('pending', 'processing') AND conversation_analytics_jobs.updated_at < clock_timestamp() - interval '6 minutes'");
  expect(response.statusCode).toBe(200);
  expect(mockSend).toHaveBeenCalledTimes(1 + queuedJobs.length);
  expect(mockSend.mock.calls[0][0].FunctionName).toBe("worker:live");
  expect(JSON.parse(mockSend.mock.calls[0][0].Payload).queryStringParameters.mode).toBe("debrief");
  if (queuedJobs.length) {
    expect(mockSend).toHaveBeenNthCalledWith(2, {
      FunctionName: "worker:live", InvocationType: "Event",
      Payload: JSON.stringify({ conversationAnalytics: true, chat_id: "chat" }),
    });
  }
  if (reject) expect(logger.error).toHaveBeenCalledWith(
    "Could not queue or dispatch conversation analytics", { sessionId: "chat", code: "Error" },
  );
});

test.each([
  ["organization admin outside the group", false, [[], [{ roles: ["admin"] }], []], 403],
  ["claim-only super admin", true, [[], [context], [context],
    [{ count: 0 }], [{ count: 0 }], [{ count: 0 }], [chat], [], [], []], 200],
])("conclude authorization: %s", async (_label, isSuperAdmin, script, status) => {
  const db = createReplay(script, []);
  const response = {};
  const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
  await conclude({
    ...authz.resourceAccess({ ...authz, sqlConnection: db.sql, userEmailAttribute: email, isSuperAdmin }),
    event: { queryStringParameters: { session_id: "chat", simulation_group_id: "group", patient_id: "patient" } },
    sqlConnection: db.sql, response, logger,
  });
  db.verify();
  expect(response.statusCode).toBe(status);
  if (status === 403) {
    expect(JSON.parse(response.body)).toEqual({ error: "Forbidden" });
    expect(mockSend).not.toHaveBeenCalled();
  } else {
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(db.queries.find(({ text }) => text.startsWith('UPDATE "chats"')).params.slice(-5))
      .toEqual(["chat", "interaction", "enrollment", "group", "patient"]);
  }
});
