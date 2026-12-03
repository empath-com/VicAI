const routes = {
  "POST /student/create_message": async ({ event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.patient_id &&
      event.body
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const { message_content } = JSON.parse(event.body);
      const studentEmail = userEmailAttribute || event.queryStringParameters.email;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;
      const patientId = event.queryStringParameters.patient_id;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "session_id and message_content are required",
        });
        return;
      }

      try {
        // Authorization: verify session ownership (admins bypass)
        const isAdminUserMsg = await isAdmin(sqlConnection, userEmailAttribute);
        if (!isAdminUserMsg) {
          const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
          if (!ownership.authorized) {
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden" });
            return;
          }
        }

        // Check message limit for this simulation group
        const groupSettings = await sqlConnection`
          SELECT max_messages_per_chat FROM "simulation_groups"
          WHERE simulation_group_id = ${simulationGroupId};
        `;
        const maxMessages = groupSettings[0]?.max_messages_per_chat;

        if (maxMessages != null) {
          const messageCount = await sqlConnection`
            SELECT COUNT(*)::int AS count FROM "messages"
            WHERE chat_id = ${sessionId} AND sender_type = 'student';
          `;
          if (messageCount[0].count >= maxMessages) {
            response.statusCode = 403;
            response.body = JSON.stringify({
              error: "Message limit reached",
              message: `You have reached the maximum of ${maxMessages} messages for this conversation.`,
              max_messages: maxMessages,
            });
            return;
          }
        }

        // Insert the new message into the Messages table with a generated UUID for message_id
        const messageData = await sqlConnection`
                  INSERT INTO "messages" (message_id, chat_id, user_id, sender_type, message_content, sent_at)
                  VALUES (uuid_generate_v4(), ${sessionId}, (SELECT user_id FROM "users" WHERE user_email = ${studentEmail}), 'student', ${message_content}, CURRENT_TIMESTAMP)
                  RETURNING *;
              `;

        // Update the last_accessed field in the Sessions table
        await sqlConnection`
                  UPDATE "chats"
                  SET last_accessed = CURRENT_TIMESTAMP
                  WHERE chat_id = ${sessionId};
              `;

        // Retrieve user_id based on studentEmail
        const userData = await sqlConnection`
                  SELECT user_id
                  FROM "users"
                  WHERE user_email = ${studentEmail};
              `;

        const userId = userData[0]?.user_id;

        if (userId) {
          // Retrieve the enrollment ID using user_id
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
                          )
                          VALUES (
                              uuid_generate_v4(), 
                              ${userId}, 
                              ${simulationGroupId}, 
                              ${patientId}, 
                              ${enrollmentId}, 
                              CURRENT_TIMESTAMP, 
                              'message creation'
                          );
                      `;
          }
        }

        response.body = JSON.stringify(messageData);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "session_id and message_content are required",
      });
    }
  },

  "POST /student/create_ai_message": async ({ event, sqlConnection, response, userEmailAttribute, logger, isAdmin, verifySessionOwnership }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.patient_id &&
      event.body
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const { message_content } = JSON.parse(event.body);
      const studentEmail = userEmailAttribute || event.queryStringParameters.email;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;
      const patientId = event.queryStringParameters.patient_id;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "session_id and message_content are required",
        });
        return;
      }

      try {
        // Authorization: verify session ownership (admins bypass)
        const isAdminUserAi = await isAdmin(sqlConnection, userEmailAttribute);
        if (!isAdminUserAi) {
          const ownership = await verifySessionOwnership(sqlConnection, sessionId, userEmailAttribute);
          if (!ownership.authorized) {
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden" });
            return;
          }
        }

        // Insert the new AI message into the Messages table with a generated UUID for message_id
        const messageData = await sqlConnection`
                  INSERT INTO "messages" (message_id, chat_id, user_id, sender_type, message_content, sent_at)
                  VALUES (uuid_generate_v4(), ${sessionId}, ${patientId}, 'ai', ${message_content}, CURRENT_TIMESTAMP)
                  RETURNING *;
              `;

        // Update the last_accessed field in the Sessions table
        await sqlConnection`
                  UPDATE "chats"
                  SET last_accessed = CURRENT_TIMESTAMP
                  WHERE chat_id = ${sessionId};
              `;

        // Retrieve user_id based on studentEmail
        const userData = await sqlConnection`
                  SELECT user_id
                  FROM "users"
                  WHERE user_email = ${studentEmail};
              `;

        const userId = userData[0]?.user_id;

        if (userId) {
          // Retrieve the enrollment ID using user_id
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
                          )
                          VALUES (
                              uuid_generate_v4(), 
                              ${userId}, 
                              ${simulationGroupId}, 
                              ${patientId}, 
                              ${enrollmentId}, 
                              CURRENT_TIMESTAMP, 
                              'AI message creation'
                          );
                      `;
          }
        }

        response.body = JSON.stringify(messageData);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "session_id and message_content are required",
      });
    }
  },
};

module.exports = routes;
