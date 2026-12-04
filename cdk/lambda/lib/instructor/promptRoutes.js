const { DEFAULT_SYSTEM_PROMPT } = require("../shared/defaultPrompts");
const { DEFAULT_PERSONA_PROMPT } = require("./defaultPersonaPrompt");
const { allows } = require("./accessChecks");

module.exports = {
  "PUT /instructor/prompt": async ({ event, sqlConnection, response, userEmailAttribute, logger, checkInstructorGroupAccess }) => {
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

        if (!(await checkInstructorGroupAccess(simulation_group_id)).authorized) {
          logger.warn("Forbidden: caller cannot access group", { simulation_group_id, userEmailAttribute });
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
          return;
        }

        // Retrieve the current system prompt
        const currentPromptResult = await sqlConnection`
              SELECT system_prompt
              FROM "simulation_groups"
              WHERE simulation_group_id = ${simulation_group_id};
            `;

        if (currentPromptResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Simulation Group not found",
          });
          return;
        }

        const oldPrompt = currentPromptResult[0].system_prompt;

        // Update the system prompt for the simulation group
        const updatedGroup = await sqlConnection`
              UPDATE "simulation_groups"
              SET system_prompt = ${prompt}
              WHERE simulation_group_id = ${simulation_group_id}
              RETURNING *;
            `;

        // Log the change in the User Engagement Log with the old prompt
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
                (SELECT user_id FROM "users" WHERE user_email = ${instructor_email}),
                ${simulation_group_id},
                null,
                null,
                CURRENT_TIMESTAMP,
                'instructor_updated_prompt',
                ${oldPrompt}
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

  "GET /instructor/get_prompt": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;

        // Retrieve the system prompt from the simulation_groups table
        const groupPrompt = await sqlConnection`
              SELECT system_prompt
              FROM "simulation_groups"
              WHERE simulation_group_id = ${simulation_group_id};
            `;

        if (groupPrompt.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify(groupPrompt[0]);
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
      response.body = "simulation_group_id is missing";
    }
  },

  "GET /instructor/get_default_system_prompt": async ({ response }) => {
    response.body = JSON.stringify({ default_system_prompt: DEFAULT_SYSTEM_PROMPT });
  },

  "GET /instructor/get_default_persona_prompt": async ({ response }) => {
    response.body = JSON.stringify({ default_persona_prompt: DEFAULT_PERSONA_PROMPT });
  },

  "GET /instructor/get_prompt_history": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.type
    ) {
      try {
        const { simulation_group_id, type } = event.queryStringParameters;
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        let history;

        if (type === 'debrief') {
          // Fetch from debrief_prompt_history table
          history = await sqlConnection`
                SELECT
                  dph.history_id as id,
                  dph.prompt_content as text,
                  dph.created_at as saved_at,
                  u.user_email as modified_by_email,
                  u.first_name as modified_by_first_name,
                  u.last_name as modified_by_last_name
                FROM "debrief_prompt_history" dph
                LEFT JOIN "users" u ON dph.modified_by = u.user_id
                WHERE dph.simulation_group_id = ${simulation_group_id}
                ORDER BY dph.created_at DESC
                LIMIT 50;
              `;
        } else {
          // For system prompt, use user_engagement_log as history source
          history = await sqlConnection`
                SELECT
                  uel.log_id as id,
                  uel.engagement_details as text,
                  uel.timestamp as saved_at,
                  u.user_email as modified_by_email,
                  u.first_name as modified_by_first_name,
                  u.last_name as modified_by_last_name
                FROM "user_engagement_log" uel
                LEFT JOIN "users" u ON uel.user_id = u.user_id
                WHERE uel.simulation_group_id = ${simulation_group_id}
                  AND uel.engagement_type = 'instructor_updated_prompt'
                ORDER BY uel.timestamp DESC
                LIMIT 50;
              `;
        }

        response.statusCode = 200;
        response.body = JSON.stringify(history);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id and type are required",
      });
    }
  },

  "GET /instructor/previous_prompts": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } =
          event.queryStringParameters;

        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        // Query to get all previous prompts for the given simulation group and instructor
        const previousPrompts = await sqlConnection`
              SELECT timestamp, engagement_details AS previous_prompt
              FROM "user_engagement_log"
              WHERE simulation_group_id = ${simulation_group_id}
                AND engagement_type = 'instructor_updated_prompt'
              ORDER BY timestamp DESC;
            `;

        response.body = JSON.stringify(previousPrompts);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "simulation_group_id query parameter is required",
      });
    }
  },
};
