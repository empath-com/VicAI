const { allows, forbidden, enrolledStudentId } = require("./accessChecks");

module.exports = {
  "GET /instructor/get_completion_status": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      (event.queryStringParameters.student_id || event.queryStringParameters.student_email) &&
      event.queryStringParameters.simulation_group_id
    ) {
      const studentId = event.queryStringParameters.student_id;
      const student_email = event.queryStringParameters.student_email;
      const { simulation_group_id } = event.queryStringParameters;

      try {
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        const userId = await enrolledStudentId(sqlConnection, simulation_group_id, studentId, student_email);
        if (!userId) return forbidden(response);

        // Fetch all interactions with completion status for the specified simulation group
        const completionStatus = await sqlConnection`
              SELECT si.student_interaction_id, si.is_completed, p.persona_name
              FROM "student_interactions" si
              JOIN "personas" p ON si.persona_id = p.persona_id
              JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
              WHERE e.user_id = ${userId} AND e.simulation_group_id = ${simulation_group_id}
                AND p.simulation_group_id = e.simulation_group_id AND e.enrollment_type = 'student'
              ORDER BY p.persona_name;
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(completionStatus);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "student_id (or student_email) and simulation_group_id are required",
      });
    }
  },

  "PUT /instructor/toggle_completion": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.student_interaction_id
    ) {
      const { student_interaction_id } = event.queryStringParameters;

      try {
        const [scope] = await sqlConnection`
          SELECT e.simulation_group_id
          FROM "student_interactions" si
          JOIN "enrollments" e ON e.enrollment_id = si.enrollment_id
          JOIN "personas" p ON p.persona_id = si.persona_id AND p.simulation_group_id = e.simulation_group_id
          WHERE si.student_interaction_id = ${student_interaction_id};
        `;
        if (!scope) return forbidden(response);
        if (!(await allows(response, checkInstructorGroupAccess(scope.simulation_group_id)))) return;
        // Get the current completion status
        const result = await sqlConnection`
              SELECT is_completed FROM "student_interactions" WHERE student_interaction_id = ${student_interaction_id};
            `;

        if (result.length > 0) {
          const newStatus = !result[0].is_completed;

          // Update the status to the opposite value
          await sqlConnection`
                UPDATE "student_interactions"
                SET is_completed = ${newStatus}
                WHERE student_interaction_id = ${student_interaction_id};
              `;

          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "Completion status updated",
            is_completed: newStatus,
          });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Interaction not found",
          });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "student_interaction_id is required",
      });
    }
  },

  "PUT /instructor/toggle_llm_completion": async ({ event, sqlConnection, response, logger, checkInstructorPersonaAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.persona_id
    ) {
      const { persona_id } = event.queryStringParameters;

      try {
        if (!(await allows(response, checkInstructorPersonaAccess(persona_id)))) return;
        // Retrieve the current llm_completion status for the patient
        const result = await sqlConnection`
                    SELECT llm_completion FROM "personas" WHERE persona_id = ${persona_id};
                `;

        if (result.length > 0) {
          // Toggle the llm_completion value
          const newStatus = !result[0].llm_completion;

          // Update the status to the opposite value in the database
          await sqlConnection`
                        UPDATE "personas"
                        SET llm_completion = ${newStatus}
                        WHERE persona_id = ${persona_id};
                    `;

          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "LLM completion status updated",
            llm_completion: newStatus,
          });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Patient not found" });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "persona_id is required" });
    }
  },

  "GET /instructor/ingestion_status": async ({ event, sqlConnection, response, logger, checkInstructorPersonaAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.persona_id &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { persona_id, simulation_group_id } =
        event.queryStringParameters;

      try {
        if (!(await allows(response, checkInstructorPersonaAccess(persona_id, simulation_group_id)))) return;
        // Fetch ingestion status for every embeddable folder (documents, info,
        // answer_key). filepath format: {group}/{persona}/{folder}/{name}.{ext}
        const ingestionStatusData = await sqlConnection`
                    SELECT filename, filetype, ingestion_status, filepath
                    FROM "persona_data"
                    WHERE persona_id = ${persona_id}
                    AND filepath LIKE ${simulation_group_id + "/" + persona_id + "/%"};
                `;

        // Group by folder type so filenames can't collide across sections.
        // Also keep a flat map for backward compatibility (documents only).
        const byFolder = { documents: {}, info: {}, answer_key: {} };
        const ingestionStatusMap = {};
        ingestionStatusData.forEach((row) => {
          const key = row.filename + "." + row.filetype;
          // filepath: group/persona/folder/file — folder is the 3rd segment
          const folder = (row.filepath || "").split("/")[2];
          if (byFolder[folder]) {
            byFolder[folder][key] = row.ingestion_status;
          }
          if (folder === "documents") {
            ingestionStatusMap[key] = row.ingestion_status;
          }
        });

        response.statusCode = 200;
        response.body = JSON.stringify({
          ...ingestionStatusMap,
          byFolder,
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "persona_id and simulation_group_id are required",
      });
    }
  },

  "GET /instructor/completed_sessions": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;

      try {
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        const completedSessions = await sqlConnection`
              SELECT c.chat_id, c.chat_name, c.last_accessed,
                     u.first_name, u.last_name,
                     p.persona_name, p.persona_id
              FROM "chats" c
              JOIN "student_interactions" si ON c.student_interaction_id = si.student_interaction_id
              JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
              JOIN "users" u ON e.user_id = u.user_id
              JOIN "personas" p ON si.persona_id = p.persona_id
              WHERE e.simulation_group_id = ${simulation_group_id}
                AND p.simulation_group_id = e.simulation_group_id
                AND si.is_completed = true
              ORDER BY c.last_accessed DESC
              LIMIT 50;
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(completedSessions);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },
};
