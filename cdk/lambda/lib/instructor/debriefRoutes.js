const { DEFAULT_DEBRIEF_PROMPT } = require("../shared/defaultPrompts");
const { allows, forbidden } = require("./accessChecks");

module.exports = {
  "GET /instructor/get_debrief_prompt": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;

        // Retrieve the debrief prompt from the simulation_groups table
        const groupPrompt = await sqlConnection`
              SELECT debrief_prompt
              FROM "simulation_groups"
              WHERE simulation_group_id = ${simulation_group_id};
            `;

        if (groupPrompt.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify({
            debrief_prompt: groupPrompt[0].debrief_prompt || "",
          });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Simulation group not found",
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
        error: "simulation_group_id is missing",
      });
    }
  },

  "PUT /instructor/debrief_prompt": async ({ event, sqlConnection, response, userEmailAttribute, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      try {
        const { simulation_group_id } =
          event.queryStringParameters;
        const instructor_email = userEmailAttribute || event.queryStringParameters.instructor_email;
        const { prompt } = JSON.parse(event.body);
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;

        // Retrieve the current debrief prompt
        const currentDebriefPromptResult = await sqlConnection`
              SELECT debrief_prompt
              FROM "simulation_groups"
              WHERE simulation_group_id = ${simulation_group_id};
            `;

        if (currentDebriefPromptResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Simulation Group not found",
          });
          return;
        }

        const oldDebriefPrompt = currentDebriefPromptResult[0].debrief_prompt;

        // Look up the user_id for the instructor
        const userResult = await sqlConnection`
              SELECT user_id FROM "users" WHERE user_email = ${instructor_email};
            `;

        const userId = userResult.length > 0 ? userResult[0].user_id : null;

        // Update the debrief prompt for the simulation group
        const updatedGroup = await sqlConnection`
              UPDATE "simulation_groups"
              SET debrief_prompt = ${prompt}
              WHERE simulation_group_id = ${simulation_group_id}
              RETURNING *;
            `;

        // Insert into debrief_prompt_history
        await sqlConnection`
              INSERT INTO "debrief_prompt_history" (
                history_id,
                modified_by,
                simulation_group_id,
                prompt_content,
                created_at
              )
              VALUES (
                uuid_generate_v4(),
                ${userId},
                ${simulation_group_id},
                ${prompt},
                CURRENT_TIMESTAMP
              );
            `;

        // Log the change in the User Engagement Log with the old debrief prompt
        await sqlConnection`
              INSERT INTO "user_engagement_log" (
                log_id,
                user_id,
                simulation_group_id,
                persona_id,
                enrollment_id,
                timestamp,
                engagement_type,
                engagement_details
              )
              VALUES (
                uuid_generate_v4(),
                ${userId},
                ${simulation_group_id},
                null,
                null,
                CURRENT_TIMESTAMP,
                'instructor_updated_debrief_prompt',
                ${oldDebriefPrompt}
              );
            `;

        response.statusCode = 200;
        response.body = JSON.stringify(updatedGroup[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "simulation_group_id, instructor_email, or request body is missing",
      });
    }
  },

  "GET /instructor/get_default_debrief_prompt": async ({ response, logger }) => {
    try {
      response.statusCode = 200;
      response.body = JSON.stringify({
        default_debrief_prompt: DEFAULT_DEBRIEF_PROMPT,
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "GET /instructor/get_debrief": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.session_id &&
      event.queryStringParameters.simulation_group_id
    ) {
      const sessionId = event.queryStringParameters.session_id;
      const simulationGroupId = event.queryStringParameters.simulation_group_id;

      try {
        if (!(await allows(response, checkInstructorGroupAccess(simulationGroupId)))) return;
        const accessCheck = await sqlConnection`
              SELECT c.chat_id
              FROM "chats" c
              JOIN "student_interactions" si
                ON c.student_interaction_id = si.student_interaction_id
              JOIN "personas" p
                ON si.persona_id = p.persona_id
              JOIN "enrollments" e ON e.enrollment_id = si.enrollment_id
              WHERE c.chat_id = ${sessionId}
                AND p.simulation_group_id = ${simulationGroupId}
                AND e.simulation_group_id = p.simulation_group_id
              LIMIT 1;
            `;

        if (accessCheck.length === 0) return forbidden(response);

        // 2) Fetch debrief with retry/backoff (mirrors student endpoint robustness)
        const maxRetries = 6;
        const baseDelayMs = 300;
        let debriefData = [];

        for (let attempt = 0; attempt < maxRetries; attempt++) {
          debriefData = await sqlConnection`
                SELECT generated_text
                FROM "debriefs"
                WHERE chat_id = ${sessionId}
                ORDER BY created_at DESC
                LIMIT 1;
              `;

          if (debriefData.length > 0) break;

          const delay = baseDelayMs * Math.pow(2, attempt);
          await new Promise((resolve) => setTimeout(resolve, delay));
        }

        if (debriefData.length > 0) {
          let parsedDebrief = debriefData[0].generated_text;

          // Keep existing parsing behavior
          if (typeof parsedDebrief === "string") {
            try {
              parsedDebrief = JSON.parse(parsedDebrief);
            } catch (parseErr) {
              logger.error("Failed to parse debrief JSON from DB", {
                error: parseErr.message,
                raw: parsedDebrief.substring(0, 200),
              });
            }
          }

          response.statusCode = 200;
          response.body = JSON.stringify({
            generated_text: parsedDebrief,
            status: "complete",
          });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Debrief not available for this chat.",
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
        error: "session_id and simulation_group_id are required",
      });
    }
  },
};
