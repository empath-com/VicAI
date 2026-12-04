const { seedPrompt } = require("../shared/seedPrompt");
const { DEFAULT_PERSONA_PROMPT } = require("./defaultPersonaPrompt");
const {
  personaColumns, pickProvided, rejectInvalidSelection, assignments, jsonOrNull,
} = require("../shared/modelFields");

function forbidden(response) {
  response.statusCode = 403;
  response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
}

module.exports = {
  "POST /instructor/create_patient": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger,
    verifyGroupOwnership, verifyGroupInCallerOrganization,
  }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.persona_name &&
      event.queryStringParameters.persona_number &&
      event.queryStringParameters.persona_age &&
      event.queryStringParameters.persona_gender &&
      event.body
    ) {
      const {
        simulation_group_id,
        persona_name,
        persona_number,
        persona_age,
        persona_gender,
        voice_id: provided_voice_id,
      } = event.queryStringParameters;
      const instructor_email = userEmailAttribute || event.queryStringParameters.instructor_email;

      const body = JSON.parse(event.body);
      const { persona_prompt, voice_persona_prompt } = body;
      // Omitted or null keeps the persona inheriting from its group, organization and the catalogue.
      const selection = pickProvided(body, personaColumns);
      try {
        const verifyAccess = userRoles.includes("admin") ? verifyGroupInCallerOrganization : verifyGroupOwnership;
        if (!(await verifyAccess(sqlConnection, simulation_group_id, userEmailAttribute)).authorized) {
          return forbidden(response);
        }
        if (rejectInvalidSelection(response, selection)) return;

        // Check if a patient with the same name already exists in the simulation group
        const existingPatient = await sqlConnection`
                    SELECT * FROM "personas"
                    WHERE simulation_group_id = ${simulation_group_id}
                    AND persona_name = ${persona_name};
                `;

        if (existingPatient.length > 0) {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error:
              "A patient with this name already exists in the given simulation group.",
          });
          return;
        }

        const feminine_voices = [
          "tiffany",
          "amy",
          "olivia",
          "kiara",
        ];
        const masculine_voices = [
          "matthew",
          "arjun",
        ];

        // Voice ID must be explicitly provided by the frontend
        const allVoices = [...feminine_voices, ...masculine_voices];
        let voice_id;
        if (provided_voice_id && allVoices.includes(provided_voice_id)) {
          voice_id = provided_voice_id;
        }
        if (!voice_id) {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "A valid voice_id is required. Choose from: " + allVoices.join(", "),
          });
          return;
        }

        // Insert new patient into the "personas" table with age and gender
        const newPatient = await sqlConnection`
                    INSERT INTO "personas" (
                        persona_id, 
                        simulation_group_id, 
                        persona_name, 
                        persona_number, 
                        persona_age, 
                        persona_gender,
                        persona_prompt,
                        voice_id,
                        voice_persona_prompt,
                        base_model_key,
                        voice_module_key,
                        voice_model_key,
                        voice_settings
                    )
                    VALUES (
                        uuid_generate_v4(), 
                        ${simulation_group_id}, 
                        ${persona_name}, 
                        ${persona_number}, 
                        ${persona_age}, 
                        ${persona_gender}, 
                        ${seedPrompt(persona_prompt, DEFAULT_PERSONA_PROMPT)},
                        ${voice_id},
                        ${voice_persona_prompt || null},
                        ${selection.base_model_key ?? null},
                        ${selection.voice_module_key ?? null},
                        ${selection.voice_model_key ?? null},
                        ${jsonOrNull(sqlConnection, selection.voice_settings)}
                    )
                    RETURNING *;
                `;

        // Log the patient creation in the User Engagement Log
        await sqlConnection`
                    INSERT INTO "user_engagement_log" (
                        log_id, 
                        user_id, 
                        simulation_group_id, 
                        persona_id, 
                        enrollment_id, 
                        timestamp, 
                        engagement_type
                    )
                    VALUES (
                        uuid_generate_v4(),
                        (SELECT user_id FROM "users" WHERE user_email = ${instructor_email}),
                        ${simulation_group_id},
                        ${newPatient[0].persona_id},
                        null,
                        CURRENT_TIMESTAMP,
                        'instructor_created_patient'
                    );
                `;

        // Find all student enrolments for the given simulation group
        const enrolments = await sqlConnection`
                    SELECT enrollment_id FROM "enrollments"
                    WHERE simulation_group_id = ${simulation_group_id};
                `;

        // Create entries for each enrolment in the "student_interactions" table
        await Promise.all(
          enrolments.map(async (enrolment) => {
            await sqlConnection`
                            INSERT INTO "student_interactions" (
                                student_interaction_id, 
                                persona_id, 
                                enrollment_id, 
                                persona_score
                            )
                            VALUES (
                                uuid_generate_v4(), 
                                ${newPatient[0].persona_id}, 
                                ${enrolment.enrollment_id}, 
                                0
                            );
                        `;
          }),
        );

        response.statusCode = 201;
        response.body = JSON.stringify(newPatient[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "simulation_group_id, persona_name, persona_number, persona_age, persona_gender, or instructor_email is missing",
      });
    }
  },

  "PUT /instructor/reorder_patient": async ({ event, sqlConnection, response, userEmailAttribute, logger }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.persona_id &&
      event.queryStringParameters.persona_number
    ) {
      const { persona_id, persona_number } =
        event.queryStringParameters;
      const instructor_email = userEmailAttribute || event.queryStringParameters.instructor_email;
      const { persona_name } = JSON.parse(event.body || "{}");

      if (persona_name) {
        try {
          // Update the patient in the patients table
          await sqlConnection`
                    UPDATE "personas"
                    SET persona_name = ${persona_name}, persona_number = ${persona_number}
                    WHERE persona_id = ${persona_id};
                  `;

          // Insert into User Engagement Log
          await sqlConnection`
                    INSERT INTO "user_engagement_log" (log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type)
                    VALUES (uuid_generate_v4(), (SELECT user_id FROM "users" WHERE user_email = ${instructor_email}), NULL, ${persona_id}, NULL, CURRENT_TIMESTAMP, 'instructor_edited_patient');
                  `;

          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "Patient updated successfully",
          });
        } catch (err) {
          response.statusCode = 500;
          logger.error("Operation failed", { error: err.message, stack: err.stack });
          response.body = JSON.stringify({
            error: "Internal server error",
          });
        }
      } else {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error: "persona_name is required in the body",
        });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "persona_id, persona_number, or instructor_email is missing in query string parameters",
      });
    }
  },

  "PUT /instructor/edit_patient": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger,
    verifyGroupOwnership, verifyGroupInCallerOrganization,
  }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.persona_id &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { persona_id, simulation_group_id } =
        event.queryStringParameters;
      const instructor_email = userEmailAttribute || event.queryStringParameters.instructor_email;
      const body = JSON.parse(event.body || "{}");
      const { persona_name, persona_age, persona_gender, persona_prompt, voice_enabled, voice_id, voice_persona_prompt } = body;
      // Omitted fields stay unchanged; an explicit null returns the persona to inheritance.
      const selection = pickProvided(body, personaColumns);

      if (
        persona_name != null &&
        persona_age != null &&
        persona_gender != null &&
        persona_prompt != null
      ) {
        try {
          const verifyAccess = userRoles.includes("admin") ? verifyGroupInCallerOrganization : verifyGroupOwnership;
          if (!(await verifyAccess(sqlConnection, simulation_group_id, userEmailAttribute)).authorized) {
            return forbidden(response);
          }

          // Verify membership and read the prompts and voice pair before making changes.
          const [previous] = await sqlConnection`
                        SELECT persona_prompt, voice_persona_prompt, voice_module_key, voice_model_key FROM "personas"
                        WHERE persona_id = ${persona_id}
                        AND simulation_group_id = ${simulation_group_id};
                    `;
          if (!previous) return forbidden(response);
          if (rejectInvalidSelection(response, {
            voice_module_key: previous.voice_module_key,
            voice_model_key: previous.voice_model_key,
            ...selection,
          })) return;

          // Check if another patient with the same name exists under the same simulation group
          const existingPatient = await sqlConnection`
                        SELECT * FROM "personas"
                        WHERE simulation_group_id = ${simulation_group_id}
                        AND persona_name = ${persona_name}
                        AND persona_id != ${persona_id};
                    `;

          if (existingPatient.length > 0) {
            response.statusCode = 400;
            response.body = JSON.stringify({
              error: "A patient with this name already exists.",
            });
            return;
          }

          // Update the patient details in the patients table
          const updated = await sqlConnection`
                        UPDATE "personas"
                        SET 
                            persona_name = ${persona_name}, 
                            persona_age = ${persona_age}, 
                            persona_gender = ${persona_gender}, 
                            persona_prompt = ${persona_prompt},
                            voice_enabled = ${voice_enabled !== undefined ? voice_enabled : true},
                            voice_id = ${voice_id || 'tiffany'},
                            voice_persona_prompt = ${voice_persona_prompt !== undefined ? voice_persona_prompt : null}${assignments(sqlConnection, selection)}
                        WHERE persona_id = ${persona_id}
                        AND simulation_group_id = ${simulation_group_id}
                        RETURNING persona_id;
                    `;
          if (!updated.length) return forbidden(response);

          const nextVoicePrompt = voice_persona_prompt !== undefined ? voice_persona_prompt : null;
          const replaced = [
            ["text", previous?.persona_prompt, persona_prompt],
            ["voice", previous?.voice_persona_prompt, nextVoicePrompt],
          ].filter(([, before, after]) => before && before !== after);
          for (const [prompt_kind, before] of replaced) {
            await sqlConnection`
                        INSERT INTO "persona_prompt_history" (persona_id, prompt_kind, prompt_content, modified_by)
                        VALUES (
                            ${persona_id},
                            ${prompt_kind},
                            ${before},
                            (SELECT user_id FROM "users" WHERE user_email = ${instructor_email})
                        );
                    `;
          }

          // Insert into User Engagement Log
          await sqlConnection`
                        INSERT INTO "user_engagement_log" (
                            log_id, 
                            user_id, 
                            simulation_group_id, 
                            persona_id, 
                            enrollment_id, 
                            timestamp, 
                            engagement_type
                        ) VALUES (
                            uuid_generate_v4(), 
                            (SELECT user_id FROM "users" WHERE user_email = ${instructor_email}),
                            ${simulation_group_id}, 
                            ${persona_id}, 
                            NULL, 
                            CURRENT_TIMESTAMP, 
                            'instructor_edited_patient'
                        );
                    `;

          response.statusCode = 200;
          response.body = JSON.stringify({
            message: "Patient updated successfully",
          });
        } catch (err) {
          response.statusCode = 500;
          logger.error("Operation failed", { error: err.message, stack: err.stack });
          response.body = JSON.stringify({
            error: "Internal server error",
          });
        }
      } else {
        response.statusCode = 400;
        response.body = JSON.stringify({
          error:
            "persona_name, persona_age, persona_gender, and persona_prompt are required in the body",
        });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "persona_id or instructor_email is missing in query string parameters",
      });
    }
  },

  "GET /instructor/view_patients": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger,
    verifyGroupOwnership, verifyGroupInCallerOrganization,
  }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;

      try {
        const verifyAccess = userRoles.includes("admin") ? verifyGroupInCallerOrganization : verifyGroupOwnership;
        if (!(await verifyAccess(sqlConnection, simulation_group_id, userEmailAttribute)).authorized) {
          return forbidden(response);
        }

        // Query to get all patients for the given simulation group, including mode info
        const simulationPatients = await sqlConnection`
                    SELECT p.persona_id, p.persona_name, p.persona_age, p.persona_gender, p.persona_prompt, p.voice_persona_prompt, p.llm_completion, p.voice_enabled, p.voice_id,
                      p.base_model_key, p.voice_module_key, p.voice_model_key, p.voice_settings,
                      (SELECT COUNT(*) > 0 FROM simulation_group_dtps sgd
                        WHERE sgd.simulation_group_id = ${simulation_group_id}
                        AND (sgd.persona_id = p.persona_id OR sgd.persona_id IS NULL)) AS has_dtps,
                      (SELECT COUNT(*) > 0 FROM simulation_group_recommendations sgr
                        WHERE sgr.simulation_group_id = ${simulation_group_id}
                        AND (sgr.persona_id = p.persona_id OR sgr.persona_id IS NULL)) AS has_recommendations,
                      (SELECT COUNT(*) > 0 FROM simulation_group_questions sgq
                        WHERE sgq.simulation_group_id = ${simulation_group_id}
                        AND (sgq.persona_id = p.persona_id OR sgq.persona_id IS NULL)) AS has_questions
                    FROM "personas" p
                    WHERE p.simulation_group_id = ${simulation_group_id}
                    ORDER BY p.persona_name ASC;
                `;

        // Enrich with computed mode
        const enrichedPatients = simulationPatients.map(patient => ({
          ...patient,
          mode: (!patient.has_dtps && !patient.has_recommendations && !patient.has_questions)
            ? 'conversation_only'
            : (!patient.has_dtps && !patient.has_recommendations)
              ? 'interview_practice'
              : 'full_assessment',
        }));

        response.statusCode = 200;
        response.body = JSON.stringify(enrichedPatients);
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

  "DELETE /instructor/delete_patient": async ({ event, sqlConnection, response, userEmailAttribute, userRoles, logger, verifyPersonaOwnership }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.persona_id
    ) {
      const personaId = event.queryStringParameters.persona_id;

      try {
        // Authorization: verify persona ownership (admin bypasses)
        if (!userRoles.includes("admin")) {
          const personaAuthz = await verifyPersonaOwnership(sqlConnection, personaId, userEmailAttribute);
          if (!personaAuthz.authorized) {
            logger.warn("Forbidden: instructor does not own persona", { personaId, userEmailAttribute });
            response.statusCode = 403;
            response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
            return;
          }
        }

        // Delete the patient from the patients table
        await sqlConnection`
                    DELETE FROM "personas"
                    WHERE persona_id = ${personaId};
                `;

        response.statusCode = 200;
        response.body = JSON.stringify({
          message: "Patient deleted successfully",
        });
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
};
