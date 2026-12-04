const { ModelSelectionError, resolveSelectionSql, pinSnapshot } = require("../shared/modelCatalogue");
const { withoutModelFields } = require("../shared/modelFields");

const routes = {
  "POST /student/create_session": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.patient_id &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.session_name
    ) {
      const patientId = event.queryStringParameters.patient_id;
      const studentEmail = userEmailAttribute || event.queryStringParameters.email;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;
      const sessionName = event.queryStringParameters.session_name;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "Invalid value" });
        return;
      }

      try {
        // Step 1: Get the user ID using the student_email
        const userResult = await sqlConnection`
                SELECT user_id
                FROM "users"
                WHERE user_email = ${studentEmail}
                LIMIT 1;
            `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Student not found." });
          return;
        }

        const userId = userResult[0].user_id;

        // Step 2: Get the student_interaction_id for the specific student and patient
        const studentPatientData = await sqlConnection`
                SELECT student_interaction_id
                FROM "student_interactions"
                WHERE persona_id = ${patientId}
                  AND enrollment_id = (
                    SELECT enrollment_id
                    FROM "enrollments"
                    WHERE user_id = ${userId} AND simulation_group_id = ${simulationGroupId}
                );
            `;

        const studentPatientId =
          studentPatientData[0]?.student_interaction_id;

        if (!studentPatientId) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Student patient not found.",
          });
          return;
        }

        // Resolve the persona -> group -> organization -> catalogue selection before any write,
        // so a stored key that is no longer usable never produces an unpinnable chat.
        let snapshot;
        try {
          snapshot = pinSnapshot(await resolveSelectionSql(sqlConnection, {
            persona_id: patientId, group_id: simulationGroupId,
          }));
        } catch (error) {
          if (!(error instanceof ModelSelectionError)) throw error;
          response.statusCode = 409;
          response.body = JSON.stringify({ error: `Cannot start this session: ${error.message}` });
          return;
        }

        // Step 3: Update the last_accessed timestamp for the student_interaction entry
        await sqlConnection`
                UPDATE "student_interactions"
                SET last_accessed = CURRENT_TIMESTAMP
                WHERE student_interaction_id = ${studentPatientId};
            `;

        // Step 4: Insert a new session with the session_name, pinned to the resolved configuration
        const sessionData = await sqlConnection`
                INSERT INTO "chats" (
                    chat_id, student_interaction_id, chat_name, chat_context_embeddings, started_at, last_accessed, status, notes,
                    config_snapshot, catalogue_version
                )
                VALUES (
                    uuid_generate_v4(),
                    ${studentPatientId},
                    ${sessionName},
                    ARRAY[]::float[],
                    CURRENT_TIMESTAMP,
                    CURRENT_TIMESTAMP,
                    'active',
                    NULL,
                    jsonb_build_object('resolved', ${sqlConnection.json(snapshot)}),
                    ${snapshot.catalogue_version}
                )
                RETURNING *;
            `;

        // Step 5: Log the session creation in the User Engagement Log
        const enrollmentData = await sqlConnection`
                SELECT enrollment_id
                FROM "enrollments"
                WHERE user_id = ${userId} AND simulation_group_id = ${simulationGroupId};
            `;

        const enrollmentId = enrollmentData[0]?.enrollment_id;

        if (enrollmentId) {
          await sqlConnection`
                    INSERT INTO "user_engagement_log" (
                        log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type
                    ) VALUES (
                        uuid_generate_v4(),
                        ${userId},
                        ${simulationGroupId},
                        ${patientId},
                        ${enrollmentId},
                        CURRENT_TIMESTAMP,
                        'session creation'
                    );
                `;
        }

        response.body = JSON.stringify(withoutModelFields(sessionData));
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Invalid value" });
    }
  },

  "DELETE /student/delete_session": async ({ event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.patient_id
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const studentEmail = userEmailAttribute || event.queryStringParameters.email;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;
      const patientId = event.queryStringParameters.patient_id;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error:
            "session_id, email, simulation_group_id, and patient_id are required",
        });
        return;
      }

      try {
        // Authorization: verify session ownership (admins bypass)
        const isAdminUser = await isAdmin(sqlConnection, userEmailAttribute);
        if (!isAdminUser) {
          const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
          if (!ownership.authorized) {
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden" });
            return;
          }
        }

        // Step 1: Get the user ID using the student_email
        const userResult = await sqlConnection`
                SELECT user_id
                FROM "users"
                WHERE user_email = ${studentEmail}
                LIMIT 1;
            `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Student not found." });
          return;
        }

        const userId = userResult[0].user_id;

        // Step 2: Update last_accessed for the corresponding student_interaction entry
        await sqlConnection`
                UPDATE "student_interactions"
                SET last_accessed = CURRENT_TIMESTAMP
                WHERE student_interaction_id = (
                    SELECT student_interaction_id
                    FROM "chats"
                    WHERE chat_id = ${sessionId}
                );
            `;

        // Step 3: Delete the session and get the result
        const deleteResult = await sqlConnection`
                DELETE FROM "chats"
                WHERE chat_id = ${sessionId}
                RETURNING *;
            `;

        if (!deleteResult.length) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Session not found." });
          return;
        }

        // Step 4: Get the enrollment ID using user_id and simulation_group_id
        const enrollmentData = await sqlConnection`
                SELECT enrollment_id
                FROM "enrollments"
                WHERE user_id = ${userId} AND simulation_group_id = ${simulationGroupId};
            `;

        if (!enrollmentData.length) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Enrollment not found." });
          return;
        }

        const enrollmentId = enrollmentData[0].enrollment_id;

        // Step 5: Insert an entry into the User_Engagement_Log
        await sqlConnection`
                INSERT INTO "user_engagement_log" (
                    log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type
                ) VALUES (
                    uuid_generate_v4(),
                    ${userId},
                    ${simulationGroupId},
                    ${patientId},
                    ${enrollmentId},
                    CURRENT_TIMESTAMP,
                    'session deletion'
                );
            `;

        response.body = JSON.stringify({ success: "Session deleted" });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "session_id, email, simulation_group_id, and patient_id are required",
      });
    }
  },

  "GET /student/get_messages": async ({ event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id
    ) {
      try {
        const sessionId = event.queryStringParameters.session_id;

        // Authorization: verify session ownership (admins bypass)
        const isAdminUser = await isAdmin(sqlConnection, userEmailAttribute);
        if (!isAdminUser) {
          const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
          if (!ownership.authorized) {
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden" });
            return;
          }
        }

        // Query to get all messages in the given session, sorted by time_sent in ascending order (oldest to newest)
        const data = await sqlConnection`
                  SELECT *
                  FROM "messages"
                  WHERE chat_id = ${sessionId}
                  ORDER BY sent_at ASC;
              `;

        response.body = JSON.stringify(data);
        response.statusCode = 200;
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "session_id is required" });
    }
  },

  "GET /session/messages": async ({ event, sqlConnection, response, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id
    ) {
      try {
        const sessionId = event.queryStringParameters.session_id;

        // Fetch all messages in the specified session
        const messages = await sqlConnection`
                  SELECT *
                  FROM "messages"
                  WHERE "chat_id" = ${sessionId}
                  ORDER BY "sent_at" ASC;
              `;

        response.body = JSON.stringify(messages);
      } catch (err) {
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.statusCode = 500;
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "session_id query parameter is required",
      });
    }
  },

  "PUT /student/update_chat_name": async ({
    event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership, verifyChatInCallerOrganization,
  }) => {
    const sessionId = event.queryStringParameters?.session_id;
    if (!sessionId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "session_id query parameter is required" });
      return;
    }

    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Request body must be valid JSON" });
      return;
    }
    // session_name is EC's field name for the same value.
    const rawName = body.chat_name ?? body.session_name;
    const chatName = typeof rawName === "string" ? rawName.trim() : "";
    if (!chatName) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "chat_name is required" });
      return;
    }

    try {
      const verifyAccess = await isAdmin(sqlConnection, userEmailAttribute)
        ? verifyChatInCallerOrganization : verifySessionOwnership;
      if (!(await verifyAccess(sqlConnection, sessionId, userEmailAttribute)).authorized) {
        response.statusCode = 403;
        response.body = JSON.stringify({ error: "Forbidden" });
        return;
      }

      const updated = await sqlConnection`
        UPDATE "chats"
        SET chat_name = ${chatName}
        WHERE chat_id = ${sessionId}
        RETURNING chat_id, student_interaction_id, chat_name, last_accessed, status;
      `;
      if (!updated.length) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "Session not found" });
        return;
      }
      response.statusCode = 200;
      response.body = JSON.stringify(updated[0]);
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};

module.exports = routes;
