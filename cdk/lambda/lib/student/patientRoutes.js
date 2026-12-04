const { withoutModelFields } = require("../shared/modelFields");
const routes = {
  "GET /student/patient": async ({ event, sqlConnection, response, userEmailAttribute, logger, checkStudentPersonaAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.patient_id
    ) {
      const patientId = event.queryStringParameters.patient_id;
      const studentEmail = userEmailAttribute;
      const simulationGroupId =
        event.queryStringParameters.simulation_group_id;

      if (!studentEmail) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "Invalid value" });
        return;
      }

      try {
        if (!(await checkStudentPersonaAccess(patientId, simulationGroupId)).authorized) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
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
          response.body = JSON.stringify({
            error: "Student not found.",
          });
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
                )
            `;

        const studentPatientId =
          studentPatientData[0]?.student_interaction_id;

        if (!studentPatientId) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Student patient not found",
          });
          return;
        }

        // Step 3: Update the last accessed timestamp for the student_interactions entry
        await sqlConnection`
                UPDATE "student_interactions"
                SET last_accessed = CURRENT_TIMESTAMP
                WHERE student_interaction_id = ${studentPatientId};
            `;

        // Step 4: Retrieve session data specific to the student's patient
        // LEFT JOIN debriefs to include overall_score for concluded chats
        const data = await sqlConnection`
                SELECT "chats".*, d.overall_score
                FROM "chats"
                LEFT JOIN "debriefs" d ON d.chat_id = "chats".chat_id
                WHERE student_interaction_id = ${studentPatientId}
                ORDER BY "chats".last_accessed, "chats".chat_id;
            `;

        // Step 5: Get enrollment ID for the log entry
        const enrollmentData = await sqlConnection`
                SELECT enrollment_id
                FROM "enrollments"
                WHERE user_id = ${userId} AND simulation_group_id = ${simulationGroupId};
            `;

        const enrollmentId = enrollmentData[0]?.enrollment_id;

        // Step 6: Insert into User_Engagement_Log using user_id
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
                    'patient access'
                );
            `;

        response.body = JSON.stringify(withoutModelFields(data));
      } catch (err) {
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.statusCode = 500;
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Invalid value" });
    }
  },

  "GET /student/patient_voice_id": async ({ event, sqlConnection, response, logger, checkStudentPersonaAccess }) => {
    if (
      event.queryStringParameters &&
      event.queryStringParameters.patient_id
    ) {
      const patientId = event.queryStringParameters.patient_id;

      try {
        if (!(await checkStudentPersonaAccess(patientId)).authorized) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
        }
        // Query to get the patient voice ID
        const voiceData = await sqlConnection`
                SELECT voice_id 
                FROM "personas" 
                WHERE persona_id = ${patientId};
            `;

        if (voiceData.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify({
            voice_id: voiceData[0].voice_id,
          });
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Voice ID not found." });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "patient_id is required." });
    }
  },

  "GET /student/patient_context": async ({ event, sqlConnection, response, logger, checkStudentPersonaAccess }) => {
    if (
      event.queryStringParameters &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.patient_id
    ) {
      const { simulation_group_id, patient_id } =
        event.queryStringParameters;

      try {
        if (!(await checkStudentPersonaAccess(patient_id, simulation_group_id)).authorized) {
          response.statusCode = 403;
          response.body = JSON.stringify({ error: "Forbidden" });
          return;
        }

        // Get system prompt
        const systemPromptResult = await sqlConnection`
          SELECT system_prompt 
          FROM "simulation_groups" 
          WHERE simulation_group_id = ${simulation_group_id}
        `;

        // Get patient details
        const patientResult = await sqlConnection`
          SELECT persona_name, persona_age, persona_prompt, voice_persona_prompt, llm_completion
          FROM "personas" 
          WHERE persona_id = ${patient_id}
            AND simulation_group_id = ${simulation_group_id}
        `;

        if (systemPromptResult.length === 0 || patientResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({
            error: "Patient or simulation group not found",
          });
          return;
        }

        const context = {
          system_prompt: systemPromptResult[0].system_prompt,
          persona_name: patientResult[0].persona_name,
          persona_age: patientResult[0].persona_age,
          persona_prompt: patientResult[0].persona_prompt,
          voice_persona_prompt: patientResult[0].voice_persona_prompt,
          llm_completion: patientResult[0].llm_completion,
        };

        response.statusCode = 200;
        response.body = JSON.stringify(context);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id and patient_id are required",
      });
    }
  },
};

module.exports = routes;
