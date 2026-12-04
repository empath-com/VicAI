jest.mock("@aws-sdk/client-cognito-identity-provider", () => ({
  CognitoIdentityProviderClient: jest.fn(() => ({ send: jest.fn() })),
  AdminGetUserCommand: jest.fn(),
}));
jest.mock("@aws-sdk/client-s3", () => ({ S3Client: jest.fn() }), { virtual: true });

const users = require("../../adminFunction/routes/userRoutes");
const groups = require("../../adminFunction/routes/groupRoutes");
const { createReplay } = require("./equivalence/replay");
const orgA = "00000000-0000-4000-8000-000000000001";
const orgB = "00000000-0000-4000-8000-000000000002";
const staff = { user_id: "staff", roles: ["instructor"], organization_id: orgA };
const email = "staff@example.test";
const superScope = { superAdmin: true, organizationId: null };
const orgScope = { superAdmin: false, organizationId: orgA };
const move = "PUT /admin/user_organization";
const enroll = "POST /admin/enroll_instructor";
const remove = "DELETE /admin/delete_instructor_enrolments";
const create = "POST /admin/create_simulation_group";

async function call(route, script, { scope = superScope, body, raw, transaction = false } = {}) {
  const replay = createReplay(script, []);
  const db = transaction ? Object.assign(jest.fn(() => { throw Error("Query outside transaction"); }), {
    begin: jest.fn(async work => work(replay.sql)),
  }) : replay.sql;
  const event = { body: raw ?? JSON.stringify(body), queryStringParameters: { simulation_group_id: "group" } };
  const response = { statusCode: 200 };
  const data = await (users[route] || groups[route])({
    sqlConnection: db, scope, event, response, logger: { error: jest.fn(), info: jest.fn() },
  });
  replay.verify();
  if (transaction) expect(db.begin).toHaveBeenCalledTimes(1);
  return { status: response.statusCode, data: data ?? JSON.parse(response.body), queries: replay.queries };
}

test.each([orgB, null])("moves staff to %s and removes only foreign instructor memberships atomically", async dest => {
  const assignment = { user_email: email, organization_id: dest };
  const result = await call(move, [[staff], ...(dest ? [[{}]] : []), [assignment], [{ removed_instructor_enrollments: 2 }]], {
    body: assignment, transaction: true,
  });
  expect(result.data).toEqual({ ...assignment, removed_instructor_enrollments: 2 });
  expect(result.queries[0].text).toContain("FOR UPDATE");
  const cleanup = result.queries.at(-1);
  expect(cleanup.params).toEqual([dest, staff.user_id, staff.user_id]);
  expect(cleanup.text).toContain("organization_id IS NOT NULL AND organization_id IS DISTINCT FROM $1::uuid");
  expect(cleanup.text).toContain("AND enrollment_type = 'instructor'");
  expect(cleanup.text).toContain("DELETE FROM group_instructors USING foreign_groups");
  expect(cleanup.text).toContain("AS removed_instructor_enrollments FROM removed");
});

test.each(["{", JSON.stringify({ user_email: email, organization_id: "bad-id" })])(
  "rejects malformed assignment input with an error object before database access", async raw => {
    expect(await call(move, [], { raw })).toMatchObject({ status: 400, data: { error: expect.any(String) } });
  }
);
test("assignment cleanup failure rejects the transaction and hides database errors", async () => {
  const assignment = { user_email: email, organization_id: null };
  expect(await call(move, [[staff], [assignment], { reject: "SQL details" }], {
    body: assignment, transaction: true,
  })).toMatchObject({ status: 500, data: { error: "Internal server error" } });
});

describe.each([superScope, orgScope])("enrollment (superAdmin: $superAdmin)", scope => {
  test.each([
    [{ ...staff, roles: ["student"] }, "Target must be an instructor or admin"],
    [{ ...staff, organization_id: orgB }, "Instructor must belong to the group's organization"],
    [{ ...staff, organization_id: null }, "Instructor must belong to the group's organization"],
  ])("rejects ineligible staff %j before writing", async (target, error) => {
    expect(await call(enroll, [[{ organization_id: orgA }], [target]], {
      scope, body: { instructor_email: email }, transaction: true,
    })).toMatchObject({ status: 400, data: { error } });
  });
});

test("a super admin may enroll staff in a group with no organization", async () => {
  const result = await call(enroll, [[{ organization_id: null }], [staff], [{ enrollment_id: "enrolled" }], []], {
    body: { instructor_email: email }, transaction: true,
  });
  expect(result.status).toBe(200);
  expect(result.queries.slice(0, 2).every(q => q.text.includes("FOR SHARE"))).toBe(true);
});

test.each(["elevate_instructor", "elevate_admin"])("%s cannot claim student-only rows assigned elsewhere", async action => {
  expect(await call(`POST /admin/${action}`, [[{ roles: ["student"], organization_id: orgB }]], {
    scope: orgScope, body: { email },
  })).toMatchObject({ status: 403 });
});

test.each([
  ["lower_instructor", ["instructor"], true],
  ["lower_instructor", ["admin", "instructor"], false],
  ["lower_admin", ["admin"], false],
])("%s clears the organization only on loss of the last staff role: %j", async (action, roles, clear) => {
  const result = await call(`POST /admin/${action}`, [[{ ...staff, roles }], [staff], ...(action === "lower_instructor" ? [[]] : [])], {
    scope: orgScope, body: { email },
  });
  expect(result.status).toBe(200);
  expect(result.queries[1].text.includes("organization_id = NULL")).toBe(clear);
});

test("deletion requires target staff in the caller organization and cannot enumerate other accounts", async () => {
  const opts = { scope: orgScope, body: { instructor_email: email }, transaction: true };
  const denied = await call(remove, [[]], opts);
  expect(denied.status).toBe(403);
  expect(denied.queries[0].params).toEqual([email, orgA]);
  expect(denied.queries[0].text).toContain("AND roles && ARRAY['instructor', 'admin']::varchar[] FOR SHARE");
  const allowed = await call(remove, [[staff], []], opts);
  expect(allowed.status).toBe(200);
  expect(allowed.queries[1].params).toEqual([staff.user_id, orgA]);
  expect(allowed.queries[1].text).toContain("FROM simulation_groups WHERE organization_id = $2");
});

test.each([null, ""])("group creation treats organization_id %j as omitted", async organization_id => {
  const body = { group_name: "Practice", group_description: "Example", group_student_access: true, organization_id };
  const allowed = await call(create, [[{ organization_id: orgA }]], { scope: orgScope, body });
  expect(allowed.status).toBe(200);
  expect(allowed.queries[0].params[0]).toBe(orgA);
  expect(await call(create, [], { body })).toMatchObject({ status: 400, data: { error: "organization_id is required" } });
});
