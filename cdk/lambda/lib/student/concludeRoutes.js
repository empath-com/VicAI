const { withoutModelFields } = require("../shared/modelFields");
const routes = {
  "POST /student/conclude_interaction": async ({ event, sqlConnection, response, logger, userEmailAttribute }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.patient_id
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const simulationGroupId = event.queryStringParameters.simulation_group_id;
      const patientId = event.queryStringParameters.patient_id;
      const body = event.body ? JSON.parse(event.body) : {};
      const recommendation = body.recommendation || null;
      const dtpSubmission = body.dtpSubmission || null;
      const recommendationSubmission = body.recommendationSubmission || null;

      try {
        // Step 0: Determine patient mode by checking DTP/Recommendation assignments.
        //a person with zero DTPS, recommendations, and questions is treated as 
        // "conversation_only" — the student only chats and gets key question feedback.
        // A persona with zero DTPs AND zero recommendations assigned is treated as
        // "interview_practice" — the student only chats and gets key question feedback.
        // Any DTP or recommendation assignment makes it "full_assessment" — the student
        // must submit structured DTPs + recommendations at conclude time, which get
        // matched against the instructor's expected items during debrief generation.
        const [dtpCount] = await sqlConnection`
          SELECT COUNT(*)::int AS count FROM simulation_group_dtps
          WHERE simulation_group_id = ${simulationGroupId}
            AND (persona_id = ${patientId} OR persona_id IS NULL);
        `;
        const [recCount] = await sqlConnection`
          SELECT COUNT(*)::int AS count FROM simulation_group_recommendations
          WHERE simulation_group_id = ${simulationGroupId}
            AND (persona_id = ${patientId} OR persona_id IS NULL);
        `;
        const [quesCount] = await sqlConnection`
          SELECT COUNT(*)::int AS count FROM simulation_group_questions
          WHERE simulation_group_id = ${simulationGroupId}
            AND (persona_id = ${patientId} OR persona_id IS NULL);
        `;
        const patientMode = (quesCount.count === 0 && dtpCount.count === 0 && recCount.count === 0)
          ? 'conversation_only'
          : (quesCount.count > 0 || dtpCount.count > 0 || recCount.count > 0)
            ? 'full_assessment'
            : 'interview_practice';

        // Validate: full_assessment patients require a recommendation
        if (patientMode === 'full_assessment' && (!recommendation || !recommendation.trim())) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "recommendation is required in the request body" });
          return;
        }

        // Step 1: Save recommendation + submissions and mark the chat as ended.
        // dtp_submission and recommendation_submission are null for interview_practice
        // patients (no modal step). For full_assessment patients, they contain the
        // structured entries the debrief Lambda will match against instructor items.
        const updatedChat = await sqlConnection`
          UPDATE "chats"
          SET recommendation = ${recommendation},
              dtp_submission = ${dtpSubmission ? sqlConnection.json(dtpSubmission.entries || []) : null},
              recommendation_submission = ${recommendationSubmission ? sqlConnection.json(recommendationSubmission.entries || []) : null},
              ended_at = CURRENT_TIMESTAMP,
              status = 'concluded',
              last_accessed = CURRENT_TIMESTAMP
          WHERE chat_id = ${sessionId}
          RETURNING *;
        `;

        if (updatedChat.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Session not found." });
          return;
        }

        // Step 2: Get the student_interaction_id from the chat
        const studentInteractionId = updatedChat[0].student_interaction_id;

        // Step 3: Mark the student_interaction as completed
        await sqlConnection`
          UPDATE "student_interactions"
          SET is_completed = TRUE,
              last_accessed = CURRENT_TIMESTAMP
          WHERE student_interaction_id = ${studentInteractionId};
        `;

        // Step 4: Get user_id from the authorizer for engagement logging
        const userResult = await sqlConnection`
          SELECT user_id FROM "users"
          WHERE user_id = (
            SELECT user_id FROM "enrollments"
            WHERE enrollment_id = (
              SELECT enrollment_id FROM "student_interactions"
              WHERE student_interaction_id = ${studentInteractionId}
            )
          );
        `;

        const dbUserId = userResult[0]?.user_id;

        if (dbUserId) {
          const enrollmentData = await sqlConnection`
            SELECT enrollment_id FROM "enrollments"
            WHERE user_id = ${dbUserId} AND simulation_group_id = ${simulationGroupId};
          `;

          const enrollmentId = enrollmentData[0]?.enrollment_id;

          if (enrollmentId) {
            await sqlConnection`
              INSERT INTO "user_engagement_log" (
                log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type
              ) VALUES (
                uuid_generate_v4(),
                ${dbUserId},
                ${simulationGroupId},
                ${patientId},
                ${enrollmentId},
                CURRENT_TIMESTAMP,
                'chat_concluded'
              );
            `;
          }
        }

        // Step 5: Invoke the text generation Lambda asynchronously for debrief generation
        // The text gen Lambda will read the chat messages + recommendation from the DB
        const { LambdaClient, InvokeCommand } = require("@aws-sdk/client-lambda");
        const lambdaClient = new LambdaClient();

        const textGenFunctionName = process.env.TEXT_GEN_FUNCTION_NAME;

        if (textGenFunctionName) {
          const debriefPayload = {
            queryStringParameters: {
              simulation_group_id: simulationGroupId,
              session_id: sessionId,
              patient_id: patientId,
              mode: "debrief",
              patient_mode: patientMode,
            },
            headers: event.headers,
            requestContext: event.requestContext,
            body: JSON.stringify({ recommendation }),
          };

          const invokeCommand = new InvokeCommand({
            FunctionName: textGenFunctionName,
            InvocationType: "Event", // Async invocation — fire and forget
            Payload: JSON.stringify(debriefPayload),
          });

          try {
            await lambdaClient.send(invokeCommand);
            logger.info("Debrief generation Lambda invoked asynchronously", {
              sessionId,
              textGenFunctionName,
              patientMode,
            });
          } catch (invokeErr) {
            // Log but don't fail the conclude request — debrief can be retried
            logger.error("Failed to invoke debrief generation Lambda", {
              error: invokeErr.message,
              stack: invokeErr.stack,
            });
          }
        } else {
          logger.warn("TEXT_GEN_FUNCTION_NAME not set — skipping debrief generation");
        }

        try {
          const [job] = await sqlConnection`
            INSERT INTO conversation_analytics_jobs (chat_id, status)
            SELECT c.chat_id, 'pending'
            FROM chats c
            JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
            JOIN enrollments e ON e.enrollment_id = si.enrollment_id
            JOIN users u ON u.user_id = e.user_id
            JOIN simulation_groups g ON g.simulation_group_id = e.simulation_group_id
            WHERE c.chat_id = ${sessionId} AND c.status = 'concluded'
              AND u.user_email = ${userEmailAttribute}
              AND e.enrollment_type = 'student' AND g.analytics_enabled
            ON CONFLICT (chat_id) DO UPDATE SET
              status = 'pending', last_error = NULL, updated_at = clock_timestamp()
            WHERE conversation_analytics_jobs.attempts < 3 AND
              ((conversation_analytics_jobs.status = 'failed' AND
                COALESCE(conversation_analytics_jobs.last_error, '') NOT LIKE 'Permanent: %') OR
               (conversation_analytics_jobs.status IN ('pending', 'processing') AND
                conversation_analytics_jobs.updated_at < clock_timestamp() - interval '6 minutes'))
            RETURNING chat_id;
          `;
          if (job && textGenFunctionName) {
            await lambdaClient.send(new InvokeCommand({
              FunctionName: textGenFunctionName,
              InvocationType: "Event",
              Payload: JSON.stringify({ conversationAnalytics: true, chat_id: job.chat_id }),
            }));
          } else if (job) {
            logger.warn("TEXT_GEN_FUNCTION_NAME not set — analytics job remains pending", { sessionId });
          }
        } catch (error) {
          logger.error("Could not queue or dispatch conversation analytics", { sessionId, code: error.code ?? error.name });
        }

        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "Interaction concluded successfully.",
          chat: withoutModelFields(updatedChat[0]),
          debrief_triggered: !!textGenFunctionName,
          patient_mode: patientMode,
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "session_id, simulation_group_id, and patient_id are required",
      });
    }
  },
};

module.exports = routes;
