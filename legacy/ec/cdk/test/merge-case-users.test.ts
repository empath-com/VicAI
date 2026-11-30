const { mergeCaseUsers } = require("../lambda/db_setup/merge-case-users");

const keepId = "00000000-0000-4000-8000-000000000001";
const mergeId = "00000000-0000-4000-8000-000000000002";
const groupId = "00000000-0000-4000-8000-000000000003";

function createClient({ disjoint = false, extraReference = false } = {}) {
  const query = jest.fn(async (statement: string) => {
    if (statement.startsWith("SELECT user_id, user_email")) {
      return { rows: [
        { user_id: keepId, user_email: "Student@Example.com", roles: ["student"] },
        { user_id: mergeId, user_email: "student@example.com", roles: ["student"] },
      ] };
    }
    if (statement.startsWith("SELECT enrolment_id")) {
      return { rows: [
        { enrolment_id: "keep-enrollment", user_id: keepId, simulation_group_id: groupId, enrolment_type: "student" },
        { enrolment_id: "merge-enrollment", user_id: mergeId, simulation_group_id: disjoint ? "00000000-0000-4000-8000-000000000004" : groupId, enrolment_type: "student" },
      ] };
    }
    if (statement.includes("SELECT child.relname") && extraReference) {
      return { rows: [{ parent_table: "users", child_table: "unknown_history" }] };
    }
    if (statement.startsWith("SELECT student_interaction_id")) {
      return { rows: [
        { student_interaction_id: "keep-interaction", enrolment_id: "keep-enrollment", patient_id: "patient", patient_score: 20, is_completed: false },
        { student_interaction_id: "merge-interaction", enrolment_id: "merge-enrollment", patient_id: "patient", patient_score: 80, is_completed: true },
      ] };
    }
    if (statement.startsWith("SELECT count(*)::int AS remaining")) return { rows: [{ remaining: 0 }] };
    if (statement.includes("AS interactions,") && statement.includes("AS logs")) {
      return { rows: [{ interactions: 0, logs: 0 }] };
    }
    if (statement.includes("AS enrolments,") && statement.includes("AS logs")) {
      return { rows: [{ enrolments: 0, logs: 0 }] };
    }
    return { rows: [] };
  });
  return { query };
}

describe("case-colliding student account merge", () => {
  it("previews overlapping enrollments without writing", async () => {
    const client = createClient();
    await expect(mergeCaseUsers(client, keepId, mergeId)).resolves.toEqual({
      keepId, mergeId, sourceEnrollments: 1, overlappingGroups: [groupId],
      overlappingPatients: [{ groupId, patientId: "patient", keepScore: 20, mergeScore: 80, keepCompleted: false, mergeCompleted: true }],
    });
    expect(client.query.mock.calls.map(([statement]) => statement)).toEqual([
      "BEGIN",
      expect.stringContaining("SELECT user_id, user_email"),
      expect.stringContaining("SELECT user_id FROM users WHERE lower"),
      expect.stringContaining("SELECT child.relname"),
      expect.stringContaining("SELECT enrolment_id"),
      expect.stringContaining("SELECT student_interaction_id"),
      "ROLLBACK",
    ]);
  });

  it("reparents sessions and logs before removing overlapping patient and enrollment rows", async () => {
    const client = createClient();
    await mergeCaseUsers(client, keepId, mergeId, true);
    const statements = client.query.mock.calls.map(([statement]) => statement.trim());
    const position = (prefix: string) => statements.findIndex((statement) => statement.startsWith(prefix));

    expect(position("UPDATE sessions")).toBeLessThan(position("DELETE FROM student_interactions"));
    expect(position("UPDATE user_engagement_log SET enrolment_id")).toBeLessThan(position("DELETE FROM enrolments"));
    expect(position("UPDATE user_engagement_log SET user_id")).toBeLessThan(position("DELETE FROM users"));
    expect(statements[statements.length - 1]).toBe("COMMIT");
  });

  it("rolls back if a write fails before removing the duplicate user", async () => {
    const client = createClient();
    const query = client.query;
    client.query = jest.fn(async (statement: string) => {
      if (statement.startsWith("UPDATE sessions")) throw new Error("Cannot move sessions");
      return query(statement);
    });

    await expect(mergeCaseUsers(client, keepId, mergeId, true)).rejects.toThrow("Cannot move sessions");
    const statements = client.query.mock.calls.map(([statement]) => statement);
    expect(statements[statements.length - 1]).toBe("ROLLBACK");
    expect(statements).not.toContain(expect.stringContaining("DELETE FROM users"));
  });

  it("refuses to delete an interaction with sessions still attached", async () => {
    const client = createClient();
    const query = client.query;
    client.query = jest.fn(async (statement: string) => {
      if (statement.startsWith("SELECT count(*)::int AS remaining")) return { rows: [{ remaining: 1 }] };
      return query(statement);
    });

    await expect(mergeCaseUsers(client, keepId, mergeId, true)).rejects.toThrow("Session references remain");
    expect(client.query.mock.calls.map(([statement]) => statement)).not.toContain(
      expect.stringContaining("DELETE FROM student_interactions")
    );
  });

  it("moves non-overlapping enrollments without deleting their interactions", async () => {
    const client = createClient({ disjoint: true });

    const summary = await mergeCaseUsers(client, keepId, mergeId, true);
    expect(summary.overlappingGroups).toEqual([]);
    const statements = client.query.mock.calls.map(([statement]) => statement);
    expect(statements).toContain("UPDATE enrolments SET user_id = $1 WHERE enrolment_id = $2");
    expect(statements).not.toContain(expect.stringContaining("DELETE FROM enrolments"));
  });

  it("rejects an unrecognized foreign key before moving data", async () => {
    const client = createClient({ extraReference: true });

    await expect(mergeCaseUsers(client, keepId, mergeId, true)).rejects.toThrow("Unrecognized");
    const statements = client.query.mock.calls.map(([statement]) => statement);
    expect(statements[statements.length - 1]).toBe("ROLLBACK");
    expect(statements).not.toContain(expect.stringContaining("UPDATE enrolments"));
  });

  it("rejects identical user IDs before starting a transaction", async () => {
    const client = createClient();
    await expect(mergeCaseUsers(client, keepId.toUpperCase(), keepId)).rejects.toThrow("distinct user UUIDs");
    expect(client.query).not.toHaveBeenCalled();
  });
});