const authz = require("../shared/authz");
const { createReplay } = require("./equivalence/replay");

const email = "caller@example.test";
const groupA = "10000000-0000-4000-8000-000000000001";
const groupB = "10000000-0000-4000-8000-000000000002";
const persona = "10000000-0000-4000-8000-000000000003";
const chat = "10000000-0000-4000-8000-000000000004";

function access(script, overrides = {}) {
  const replay = createReplay(script, []);
  return {
    ...replay,
    ...authz.resourceAccess({ ...authz, sqlConnection: replay.sql, userEmailAttribute: email, ...overrides }),
  };
}

test("staff group ownership and assignments are subject to the caller's current organization", async () => {
  const db = access([[]], { userRoles: ["instructor"] });
  expect(await db.checkInstructorGroupAccess(groupA)).toEqual({ authorized: false });
  db.verify();
  const [{ text, params }] = db.queries;
  expect(params).toEqual([email, groupA, false, false]);
  expect(text).toContain("(sg.organization_id IS NULL OR sg.organization_id = u.organization_id) AND");
  expect(text).toContain("OR sg.created_by = u.user_id");
  expect(text).toContain("e.enrollment_type = 'instructor'");
});

test("staff creator access to organization-less groups does not depend on lacking the admin role", async () => {
  const group = { groupId: groupA, organizationId: null };
  const db = access([[group]], { userRoles: ["instructor", "admin"] });
  expect(await db.checkInstructorGroupAccess(groupA)).toEqual({ ...group, authorized: true });
  db.verify();
  const [{ text, params }] = db.queries;
  expect(params).toEqual([email, groupA, false, true]);
  expect(text).toContain("(sg.organization_id IS NOT NULL AND $4) OR sg.created_by = u.user_id");
});

test("staff persona access binds the persona and supplied group even for super admins", async () => {
  const db = access([[]], { userRoles: [], isSuperAdmin: true });
  expect(await db.checkInstructorPersonaAccess(persona, groupB)).toEqual({ authorized: false });
  db.verify();
  expect(db.queries[0].params).toEqual([email, persona, groupB, groupB, true, false]);
  expect(db.queries[0].text).toContain("AND ($3::uuid IS NULL OR sg.simulation_group_id = $4)");
});

test("a student enrolled in two organizations can access both groups without an organization lookup", async () => {
  const db = access([[{ enrollment_id: "first" }], [{ enrollment_id: "second" }]]);
  expect(await db.checkEnrollmentAccess(groupA)).toEqual({ authorized: true, enrollmentId: "first" });
  expect(await db.checkEnrollmentAccess(groupB)).toEqual({ authorized: true, enrollmentId: "second" });
  db.verify();
  expect(db.queries.map(({ params }) => params)).toEqual([[groupA, email], [groupB, email]]);
  expect(db.queries.every(({ text }) => !text.includes("organization_id"))).toBe(true);
});

test("a student admin without a personal enrollment cannot access a foreign persona", async () => {
  const db = access([[{ groupId: groupB }], [], [{ roles: ["admin"] }], []]);
  expect(await db.checkStudentPersonaAccess(persona)).toEqual({ authorized: false });
  db.verify();
  expect(db.queries.at(-1).params).toEqual([groupB, email]);
  expect(db.queries.at(-1).text).toContain("u.organization_id = sg.organization_id");
});

test("a group that does not match the chat's verified context is denied even for the owner", async () => {
  const db = access([[{ user_id: "owner" }], []]);
  expect(await db.checkSessionContextAccess(chat, groupB, persona)).toEqual({ authorized: false });
  db.verify();
  expect(db.queries.at(-1).params).toEqual([chat, groupB, groupB, persona, persona]);
  expect(db.queries.at(-1).text).toContain("p.simulation_group_id = e.simulation_group_id");
});
