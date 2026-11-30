const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function mergeCaseUsers(client, keepId, mergeId, apply = false) {
  if (!UUID.test(keepId) || !UUID.test(mergeId) || keepId.toLowerCase() === mergeId.toLowerCase()) {
    throw new Error("Provide two distinct user UUIDs with --keep and --merge");
  }
  keepId = keepId.toLowerCase();
  mergeId = mergeId.toLowerCase();

  await client.query("BEGIN");
  try {
    const { rows: users } = await client.query(
      "SELECT user_id, user_email, roles FROM users WHERE user_id IN ($1, $2) ORDER BY user_id FOR UPDATE",
      [keepId, mergeId]
    );
    if (users.length !== 2 || users.some((user) =>
      user.roles?.length !== 1 || user.roles[0] !== "student"
    )) {
      throw new Error("Both accounts must exist and have only the student role");
    }
    if (!users[0].user_email ||
        users[0].user_email.toLowerCase() !== users[1].user_email?.toLowerCase()) {
      throw new Error("The two accounts must have the same email ignoring case");
    }
    const { rows: otherUsers } = await client.query(
      "SELECT user_id FROM users WHERE lower(user_email::text) = $1 AND user_id NOT IN ($2, $3)",
      [users[0].user_email.toLowerCase(), keepId, mergeId]
    );
    if (otherUsers.length) throw new Error("Additional accounts share this email; review them before merging");

    const { rows: references } = await client.query(`
      SELECT child.relname AS child_table, parent.relname AS parent_table
      FROM pg_constraint AS fk
      JOIN pg_class AS child ON child.oid = fk.conrelid
      JOIN pg_class AS parent ON parent.oid = fk.confrelid
      WHERE fk.contype = 'f'
        AND fk.confrelid IN ('users'::regclass, 'enrolments'::regclass, 'student_interactions'::regclass)
    `);
    const expectedReferences = new Set([
      "users:enrolments", "users:user_engagement_log",
      "enrolments:student_interactions", "enrolments:user_engagement_log",
      "student_interactions:sessions",
    ]);
    if (references.some((reference) => !expectedReferences.has(`${reference.parent_table}:${reference.child_table}`))) {
      throw new Error("Unrecognized user or enrollment references; inspect the schema before merging");
    }

    const { rows: enrolments } = await client.query(
      "SELECT enrolment_id, user_id, simulation_group_id, enrolment_type, group_completion_percentage, time_enroled FROM enrolments WHERE user_id IN ($1, $2) ORDER BY simulation_group_id, user_id FOR UPDATE",
      [keepId, mergeId]
    );
    if (enrolments.some((enrolment) => enrolment.enrolment_type !== "student")) {
      throw new Error("Only student enrollments can be merged");
    }

    const keepEnrolments = new Map(enrolments.filter((row) => row.user_id === keepId)
      .map((row) => [row.simulation_group_id, row]));
    const sourceEnrolments = enrolments.filter((row) => row.user_id === mergeId);
    const overlappingGroups = sourceEnrolments.filter((row) => keepEnrolments.has(row.simulation_group_id));
    const { rows: interactions } = await client.query(
      "SELECT student_interaction_id, enrolment_id, patient_id, patient_score, last_accessed, patient_context_embedding, is_completed FROM student_interactions WHERE enrolment_id IN (SELECT enrolment_id FROM enrolments WHERE user_id IN ($1, $2)) ORDER BY enrolment_id, patient_id FOR UPDATE",
      [keepId, mergeId]
    );
    const interactionByEnrollment = new Map();
    for (const interaction of interactions) {
      if (!interaction.patient_id) throw new Error("An interaction has no patient; review it before merging");
      if (!interactionByEnrollment.has(interaction.enrolment_id)) {
        interactionByEnrollment.set(interaction.enrolment_id, new Map());
      }
      const byPatient = interactionByEnrollment.get(interaction.enrolment_id);
      if (byPatient.has(interaction.patient_id)) {
        throw new Error("An enrollment has multiple interactions for one patient; review them before merging");
      }
      byPatient.set(interaction.patient_id, interaction);
    }
    const summary = {
      keepId,
      mergeId,
      sourceEnrollments: sourceEnrolments.length,
      overlappingGroups: overlappingGroups.map((row) => row.simulation_group_id),
      overlappingPatients: overlappingGroups.flatMap((source) => {
        const target = keepEnrolments.get(source.simulation_group_id);
        const targetPatients = interactionByEnrollment.get(target.enrolment_id) || new Map();
        return [...(interactionByEnrollment.get(source.enrolment_id)?.values() || [])]
          .filter((interaction) => targetPatients.has(interaction.patient_id))
          .map((interaction) => ({
            groupId: source.simulation_group_id,
            patientId: interaction.patient_id,
            keepScore: targetPatients.get(interaction.patient_id).patient_score,
            mergeScore: interaction.patient_score,
            keepCompleted: targetPatients.get(interaction.patient_id).is_completed,
            mergeCompleted: interaction.is_completed,
          }));
      }),
    };

    if (apply) {
      for (const source of sourceEnrolments) {
        const target = keepEnrolments.get(source.simulation_group_id);
        if (!target) {
          await client.query("UPDATE enrolments SET user_id = $1 WHERE enrolment_id = $2", [keepId, source.enrolment_id]);
          continue;
        }

        const targetPatients = interactionByEnrollment.get(target.enrolment_id) || new Map();
        for (const interaction of interactionByEnrollment.get(source.enrolment_id)?.values() || []) {
          const existing = targetPatients.get(interaction.patient_id);
          if (!existing) {
            await client.query("UPDATE student_interactions SET enrolment_id = $1 WHERE student_interaction_id = $2", [target.enrolment_id, interaction.student_interaction_id]);
            continue;
          }
          await client.query("UPDATE sessions SET student_interaction_id = $1 WHERE student_interaction_id = $2", [existing.student_interaction_id, interaction.student_interaction_id]);
          await client.query(`
            UPDATE student_interactions
            SET patient_score = GREATEST(patient_score, $2),
                is_completed = COALESCE(is_completed, false) OR COALESCE($3, false),
                last_accessed = GREATEST(last_accessed, $4),
                patient_context_embedding = COALESCE(patient_context_embedding, $5)
            WHERE student_interaction_id = $1
          `, [existing.student_interaction_id, interaction.patient_score, interaction.is_completed,
            interaction.last_accessed, interaction.patient_context_embedding]);
          const { rows: sessionReferences } = await client.query(
            "SELECT count(*)::int AS remaining FROM sessions WHERE student_interaction_id = $1",
            [interaction.student_interaction_id]
          );
          if (sessionReferences[0].remaining) throw new Error("Session references remain on the duplicate interaction");
          await client.query("DELETE FROM student_interactions WHERE student_interaction_id = $1", [interaction.student_interaction_id]);
        }
        await client.query("UPDATE user_engagement_log SET enrolment_id = $1 WHERE enrolment_id = $2", [target.enrolment_id, source.enrolment_id]);
        await client.query(`
          UPDATE enrolments
          SET group_completion_percentage = GREATEST(group_completion_percentage, $2),
              time_enroled = LEAST(time_enroled, $3)
          WHERE enrolment_id = $1
        `, [target.enrolment_id, source.group_completion_percentage, source.time_enroled]);
        const { rows: enrolmentReferences } = await client.query(`
          SELECT (SELECT count(*)::int FROM student_interactions WHERE enrolment_id = $1) AS interactions,
                 (SELECT count(*)::int FROM user_engagement_log WHERE enrolment_id = $1) AS logs
        `, [source.enrolment_id]);
        if (enrolmentReferences[0].interactions || enrolmentReferences[0].logs) {
          throw new Error("References remain on the duplicate enrollment");
        }
        await client.query("DELETE FROM enrolments WHERE enrolment_id = $1", [source.enrolment_id]);
      }
      await client.query("UPDATE user_engagement_log SET user_id = $1 WHERE user_id = $2", [keepId, mergeId]);
      const { rows: userReferences } = await client.query(`
        SELECT (SELECT count(*)::int FROM enrolments WHERE user_id = $1) AS enrolments,
               (SELECT count(*)::int FROM user_engagement_log WHERE user_id = $1) AS logs
      `, [mergeId]);
      if (userReferences[0].enrolments || userReferences[0].logs) {
        throw new Error("References remain on the duplicate user");
      }
      await client.query("DELETE FROM users WHERE user_id = $1", [mergeId]);
      await client.query("COMMIT");
    } else {
      await client.query("ROLLBACK");
    }
    return summary;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

module.exports = { mergeCaseUsers };

if (require.main === module) {
  const args = process.argv.slice(2);
  if ((args.length !== 4 && args.length !== 6) || args[0] !== "--keep" ||
      args[2] !== "--merge" || (args.length === 6 && (args[4] !== "--apply" || args[5] !== "--cognito-reviewed"))) {
    console.error("Usage: node merge-case-users.js --keep <user-uuid> --merge <user-uuid> [--apply --cognito-reviewed]");
    process.exitCode = 1;
  } else if (!process.env.DATABASE_URL && (!process.env.PGHOST || !process.env.PGDATABASE)) {
    console.error("Set DATABASE_URL or PGHOST and PGDATABASE before running the script");
    process.exitCode = 1;
  } else {
    const { Client } = require("pg");
    const client = new Client(process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : {});
    (async () => {
      try {
        await client.connect();
        const summary = await mergeCaseUsers(client, args[1], args[3], args[4] === "--apply");
        console.log(JSON.stringify({ mode: args[4] === "--apply" ? "applied" : "dry-run", ...summary }, null, 2));
      } finally {
        await client.end();
      }
    })().catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}