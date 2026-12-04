const { VoiceInputError, listPollyVoices, synthesizeVoiceSample } = require("./pollyVoices");

const { allows } = require("./accessChecks");

module.exports = {
  "GET /instructor/polly_voices": async ({ response, logger }) => {
    try {
      response.statusCode = 200;
      response.body = JSON.stringify({ voices: await listPollyVoices() });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "POST /instructor/voice_sample": async ({ event, response, logger }) => {
    let voiceId;
    try {
      ({ voice_id: voiceId } = JSON.parse(event.body || "{}"));
    } catch {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Request body must be valid JSON" });
      return;
    }

    try {
      response.statusCode = 200;
      response.body = JSON.stringify(await synthesizeVoiceSample(voiceId));
    } catch (err) {
      if (err instanceof VoiceInputError) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: err.message });
        return;
      }
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "POST /instructor/update_voice_settings": async ({ event, sqlConnection, response, logger, checkInstructorGroupAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.instructor_voice_enabled
    ) {
      const { simulation_group_id, instructor_voice_enabled } =
        event.queryStringParameters;

      try {
        if (!(await allows(response, checkInstructorGroupAccess(simulation_group_id)))) return;
        // Update the instructor voice setting
        const result = await sqlConnection`
              UPDATE "simulation_groups"
              SET instructor_voice_enabled = ${instructor_voice_enabled === "true"}
              WHERE simulation_group_id = ${simulation_group_id}
              RETURNING *;
            `;

        if (result.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "Voice settings updated successfully",
            instructor_voice_enabled: result[0].instructor_voice_enabled,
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
        error:
          "simulation_group_id and instructor_voice_enabled are required",
      });
    }
  },
};
