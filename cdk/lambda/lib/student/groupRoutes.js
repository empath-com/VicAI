const { withoutModelFields } = require("../shared/modelFields");
const routes = {
  "GET /student/simulation_group": async ({ sqlConnection, response, userEmailAttribute: user_email, logger }) => {
    if (user_email) {
      try {
        // Retrieve the user ID using the user_email
        const userResult = await sqlConnection`
          SELECT user_id FROM "users" WHERE user_email = ${user_email};
        `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
          return;
        }

        const user_id = userResult[0].user_id;

        // Query to get simulation groups for the user
        const data = await sqlConnection`
          SELECT "simulation_groups".*
          FROM "enrollments"
          JOIN "simulation_groups" ON "simulation_groups".simulation_group_id = "enrollments".simulation_group_id
          WHERE "enrollments".user_id = ${user_id}
          AND "simulation_groups".group_student_access = TRUE
          ORDER BY "simulation_groups".group_name, "simulation_groups".simulation_group_id;
        `;
        response.body = JSON.stringify(withoutModelFields(data));
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "Invalid value";
    }
  },

  "GET /student/simulation_group_page": async ({ event, sqlConnection, response, userEmailAttribute, checkEnrollmentAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const studentEmail = userEmailAttribute;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = "Invalid value";
        return;
      }

      try {
        if (!(await checkEnrollmentAccess(simulationGroupId)).authorized) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
        }
        // Retrieve the user ID using the user_email
        const userResult = await sqlConnection`
            SELECT user_id FROM "users" WHERE user_email = ${studentEmail};
          `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
          return;
        }

        const userId = userResult[0].user_id;

        // Fetch patient data associated with the simulation group
        const data = await sqlConnection`
            WITH StudentEnrollment AS (
              SELECT 
                enrollment_id
              FROM 
                "enrollments"
              WHERE 
                user_id = ${userId}
                AND simulation_group_id = ${simulationGroupId}
              LIMIT 1
            )
            SELECT
              p.persona_id,
              p.persona_name,
              p.persona_age,
              p.persona_gender,
              p.persona_number,
              p.llm_completion,
              p.voice_enabled,
              sp.student_interaction_id,
              sp.persona_score,
              sp.last_accessed,
              sp.persona_context_embedding,
              sp.is_completed,
              (SELECT max_messages_per_chat FROM "simulation_groups" WHERE simulation_group_id = ${simulationGroupId}) AS max_messages_per_chat,
              (SELECT COUNT(*) > 0 FROM simulation_group_dtps sgd
                WHERE sgd.simulation_group_id = ${simulationGroupId}
                AND (sgd.persona_id = p.persona_id OR sgd.persona_id IS NULL)) AS has_dtps,
              (SELECT COUNT(*) > 0 FROM simulation_group_recommendations sgr
                WHERE sgr.simulation_group_id = ${simulationGroupId}
                AND (sgr.persona_id = p.persona_id OR sgr.persona_id IS NULL)) AS has_recommendations,
              (SELECT COUNT(*) > 0 FROM simulation_group_questions sgq
                WHERE sgq.simulation_group_id = ${simulationGroupId}
                AND (sgq.persona_id = p.persona_id OR sgq.persona_id IS NULL)) AS has_questions
            FROM
              "personas" p
            LEFT JOIN
              "student_interactions" sp ON sp.persona_id = p.persona_id
            JOIN
              StudentEnrollment se ON sp.enrollment_id = se.enrollment_id
            WHERE
              p.simulation_group_id = ${simulationGroupId}
            ORDER BY
              p.persona_number;
          `;

        const enrollmentId = data[0]?.enrollment_id;

        if (enrollmentId) {
          await sqlConnection`
              INSERT INTO "user_engagement_log" (
                log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type
              ) VALUES (
                uuid_generate_v4(), ${userId}, ${simulationGroupId}, null, ${enrollmentId}, CURRENT_TIMESTAMP, 'group access'
              );
            `;
        }
        // Enrich each persona with the computed mode
        const enrichedData = data.map(persona => ({
          ...persona,
          mode: (!persona.has_dtps && !persona.has_recommendations && !persona.has_questions)
            ? 'conversation_only'
            : (!persona.has_dtps && !persona.has_recommendations)
              ? 'interview_practice'
              : 'full_assessment',
        }));

        response.body = JSON.stringify(enrichedData);
      } catch (err) {
        response.statusCode = 500;
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "Invalid value";
    }
  },

  "GET /student/group_patient_stats": async ({ event, sqlConnection, response, userEmailAttribute, logger, checkEnrollmentAccess }) => {
    // Batch endpoint: returns chat stats (attempt_count, best_coverage,
    // has_active_chat, last_chat_accessed) for ALL patients in a group
    // in a single SQL query. Replaces the N per-patient calls the
    // frontend previously made.
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const studentEmail = userEmailAttribute;
      const simulationGroupId = event.queryStringParameters.simulation_group_id;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "Invalid value" });
        return;
      }

      try {
        if (!(await checkEnrollmentAccess(simulationGroupId)).authorized) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
        }
        const userResult = await sqlConnection`
          SELECT user_id FROM "users" WHERE user_email = ${studentEmail} LIMIT 1;
        `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
          return;
        }

        const userId = userResult[0].user_id;

        // Single query: join enrollments → student_interactions → chats → debriefs
        // to aggregate per-persona stats.
        const stats = await sqlConnection`
          SELECT
            si.persona_id,
            COUNT(c.chat_id)::int AS attempt_count,
            MAX(CASE WHEN c.status = 'concluded' THEN d.overall_score ELSE NULL END) AS best_coverage,
            bool_or(c.status IS NOT NULL AND c.status <> 'concluded') AS has_active_chat,
            MAX(c.last_accessed) AS last_chat_accessed
          FROM "enrollments" e
          JOIN "student_interactions" si ON si.enrollment_id = e.enrollment_id
          JOIN "personas" p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
          LEFT JOIN "chats" c ON c.student_interaction_id = si.student_interaction_id
          LEFT JOIN "debriefs" d ON d.chat_id = c.chat_id
          WHERE e.user_id = ${userId}
            AND e.simulation_group_id = ${simulationGroupId}
          GROUP BY si.persona_id;
        `;

        // Return as a map keyed by persona_id for O(1) lookup on the frontend
        const statsMap = {};
        for (const row of stats) {
          statsMap[row.persona_id] = {
            attempt_count: row.attempt_count || 0,
            best_coverage: row.best_coverage != null ? Number(row.best_coverage) : null,
            has_active_chat: row.has_active_chat || false,
            last_chat_accessed: row.last_chat_accessed || null,
          };
        }

        response.body = JSON.stringify(statsMap);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
    }
  },
};

module.exports = routes;
