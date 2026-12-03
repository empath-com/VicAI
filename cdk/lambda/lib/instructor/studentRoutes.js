module.exports = {
  "GET /instructor/view_students": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;

      try {
        // Query to get all students enrolled in the given simulation group
        const enrolledStudents = await sqlConnection`
              SELECT u.user_id, u.user_email, u.username, u.first_name, u.last_name
              FROM "enrollments" e
              JOIN "users" u ON e.user_id = u.user_id
              WHERE e.simulation_group_id = ${simulation_group_id}
                AND e.enrollment_type = 'student';
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(enrolledStudents);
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

  "DELETE /instructor/delete_student": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;
      const body = event.body ? JSON.parse(event.body) : {};
      const user_email = body.user_email || event.queryStringParameters.user_email;

      if (!user_email) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error:
            "simulation_group_id and user_email are required",
        });
        return;
      }

      try {
        // Step 1: Get the user ID from the user email
        const userResult = await sqlConnection`
              SELECT user_id
              FROM "users"
              WHERE user_email = ${user_email}
              LIMIT 1;
            `;

        const userId = userResult[0]?.user_id;

        if (!userId) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "User not found",
          });
          return;
        }

        // Step 2: Delete the student from the simulation group enrolments
        const deleteResult = await sqlConnection`
              DELETE FROM "enrollments"
              WHERE simulation_group_id = ${simulation_group_id}
                AND user_id = ${userId}
                AND enrollment_type = 'student'
              RETURNING *;
            `;

        if (deleteResult.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify(deleteResult[0]);

          // Step 3: Insert into User Engagement Log
          await sqlConnection`
                INSERT INTO "user_engagement_log" (
                  log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type
                )
                VALUES (
                  uuid_generate_v4(), ${userId}, ${simulation_group_id}, null, null, 
                  CURRENT_TIMESTAMP, 'instructor_deleted_student'
                );
              `;
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Student not found in the simulation group",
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
        error:
          "simulation_group_id is required",
      });
    }
  },

  "GET /instructor/view_student_messages": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      (event.queryStringParameters.student_id || event.queryStringParameters.student_email) &&
      event.queryStringParameters.simulation_group_id
    ) {
      const studentId = event.queryStringParameters.student_id;
      const studentEmail = event.queryStringParameters.student_email;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;

      try {
        let userId = studentId;

        // If student_id not provided, fall back to email lookup for backwards compatibility
        if (!userId && studentEmail) {
          const userResult = await sqlConnection`
                SELECT user_id
                FROM "users"
                WHERE user_email = ${studentEmail}
                LIMIT 1;
              `;
          userId = userResult[0]?.user_id;
        }

        if (!userId) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
          return;
        }

        // Query to get the student's messages for a specific simulation group
        const messages = await sqlConnection`
              SELECT m.message_content, m.sent_at, m.sender_type
              FROM "messages" m
              JOIN "chats" c ON m.chat_id = c.chat_id
              JOIN "student_interactions" sp ON c.student_interaction_id = sp.student_interaction_id
              JOIN "enrollments" e ON sp.enrollment_id = e.enrollment_id
              WHERE e.user_id = ${userId}
              AND e.simulation_group_id = ${simulationGroupId}
              ORDER BY m.sent_at;
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(messages);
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

  "GET /instructor/student_patients_messages": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      (event.queryStringParameters.student_id || event.queryStringParameters.student_email) &&
      event.queryStringParameters.simulation_group_id
    ) {
      const studentId = event.queryStringParameters.student_id;
      const studentEmail = event.queryStringParameters.student_email;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;

      try {
        let userId = studentId;

        // If student_id not provided, fall back to email lookup for backwards compatibility
        if (!userId && studentEmail) {
          const userResult = await sqlConnection`
                    SELECT user_id
                    FROM "users"
                    WHERE user_email = ${studentEmail}
                    LIMIT 1;
                `;
          userId = userResult[0]?.user_id;
        }

        if (!userId) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Student not found",
          });
          return;
        }

        // Step 2: Get all patients linked to the student under the given simulation group
        const studentPatients = await sqlConnection`
                    SELECT p.persona_id, p.persona_name, p.persona_number
                    FROM "student_interactions" si
                    JOIN "personas" p ON si.persona_id = p.persona_id
                    JOIN "enrollments" e ON si.enrollment_id = e.enrollment_id
                    WHERE e.user_id = ${userId} AND e.simulation_group_id = ${simulationGroupId}
                    ORDER BY p.persona_number;
                `;

        const result = {};

        // Step 3: Iterate through the patients and get chats for each patient
        for (const patient of studentPatients) {
          const chats = await sqlConnection`
                        SELECT c.chat_id, c.chat_name, c.notes, c.status,
                               c.dtp_submission, c.recommendation_submission
                        FROM "chats" c
                        WHERE c.student_interaction_id IN (
                            SELECT student_interaction_id
                            FROM "student_interactions"
                            WHERE persona_id = ${patient.persona_id} AND enrollment_id IN (
                                SELECT enrollment_id
                                FROM "enrollments"
                                WHERE user_id = ${userId} AND simulation_group_id = ${simulationGroupId}
                            )
                        );
                    `;

          result[patient.persona_name] = [];

          // Step 4: For each chat, retrieve the messages and notes
          for (const chat of chats) {
            const messages = await sqlConnection`
                            SELECT sender_type, message_content, sent_at
                            FROM "messages"
                            WHERE chat_id = ${chat.chat_id}
                            ORDER BY sent_at ASC;
                        `;

            result[patient.persona_name].push({
              chatId: chat.chat_id,
              chatName: chat.chat_name,
              notes: chat.notes || "No notes available.",
              status: chat.status || "active",
              dtpSubmission: (() => { const v = chat.dtp_submission; if (!v) return null; if (Array.isArray(v)) return v; try { const p = JSON.parse(v); return Array.isArray(p) ? p : null; } catch { return null; } })(),
              recommendationSubmission: (() => { const v = chat.recommendation_submission; if (!v) return null; if (Array.isArray(v)) return v; try { const p = JSON.parse(v); return Array.isArray(p) ? p : null; } catch { return null; } })(),
              messages: messages.map((msg) => ({
                sender_type: msg.sender_type,
                message_content: msg.message_content,
                sent_at: msg.sent_at,
              })),
            });
          }
        }

        // Step 5: Return the response
        response.body = JSON.stringify(result);
      } catch (err) {
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.statusCode = 500;
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "student_id (or student_email) and simulation_group_id are required",
      });
    }
  },
};
