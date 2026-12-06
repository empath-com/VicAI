const { generateAccessCode } = require("../shared/utils");
const { DEFAULT_DEBRIEF_PROMPT } = require("../shared/defaultPrompts");
const { groupColumns, pickProvided, rejectInvalidSelection } = require("../shared/modelFields");
const { allows, forbidden } = require("./accessChecks");

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

module.exports = {
  "GET /instructor/student_group": async ({ sqlConnection, response, userEmailAttribute: email, logger, instructorGroupIds }) => {
    if (email) {
      try {
        // First, get the user_id for the given email
        const userResult = await sqlConnection`
                SELECT user_id FROM "users" WHERE user_email = ${email};
              `;

        if (userResult.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "User not found" });
          return;
        }

        const userId = userResult[0].user_id;

        const owned = instructorGroupIds();
        // This instructor endpoint returns full group rows, so staff scope still applies.
        const data = await sqlConnection`
                SELECT sg.*
                FROM "enrollments" e
                JOIN "simulation_groups" sg 
                ON e.simulation_group_id = sg.simulation_group_id
                WHERE e.user_id = ${userId}
                  AND sg.simulation_group_id IN ${owned}
                ORDER BY sg.group_name, sg.simulation_group_id;
              `;

        response.statusCode = 200;
        response.body = JSON.stringify(data);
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

  "GET /instructor/groups": async ({ sqlConnection, response, userEmailAttribute: instructorEmail, logger, instructorGroupIds }) => {
    if (instructorEmail) {
      try {
        // First, get the user ID using the email
        const userIdResult = await sqlConnection`
                SELECT user_id
                FROM "users"
                WHERE user_email = ${instructorEmail}
                LIMIT 1;
              `;

        const userId = userIdResult[0]?.user_id;

        if (!userId) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Instructor not found" });
          return;
        }

        // Preserve the instructor's personal enrollment listing, excluding stale staff access.
        const owned = instructorGroupIds();
        const data = await sqlConnection`
                SELECT g.*,
                  COALESCE(pc.persona_count, 0)::int AS persona_count,
                  COALESCE(sc.student_count, 0)::int AS student_count,
                  COALESCE(ic.instructor_count, 0)::int AS instructor_count
                FROM "enrollments" e
                JOIN "simulation_groups" g ON e.simulation_group_id = g.simulation_group_id
                LEFT JOIN (
                  SELECT simulation_group_id, COUNT(*) AS persona_count
                  FROM "personas"
                  GROUP BY simulation_group_id
                ) pc ON pc.simulation_group_id = g.simulation_group_id
                LEFT JOIN (
                  SELECT simulation_group_id, COUNT(*) AS student_count
                  FROM "enrollments"
                  WHERE enrollment_type = 'student'
                  GROUP BY simulation_group_id
                ) sc ON sc.simulation_group_id = g.simulation_group_id
                LEFT JOIN (
                  SELECT simulation_group_id, COUNT(*) AS instructor_count
                  FROM "enrollments"
                  WHERE enrollment_type = 'instructor'
                  GROUP BY simulation_group_id
                ) ic ON ic.simulation_group_id = g.simulation_group_id
                WHERE e.user_id = ${userId}
                AND e.enrollment_type = 'instructor'
                AND g.simulation_group_id IN ${owned}
                ORDER BY g.group_name, g.simulation_group_id;
              `;

        response.statusCode = 200;
        response.body = JSON.stringify(data);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "email is required" });
    }
  },

  "PUT /instructor/update_metadata": async ({ event, sqlConnection, response, logger, checkInstructorPersonaAccess }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.persona_id &&
      event.queryStringParameters.filename &&
      event.queryStringParameters.filetype
    ) {
      const persona_id = event.queryStringParameters.persona_id;
      const filename = event.queryStringParameters.filename;
      const filetype = event.queryStringParameters.filetype;
      const { metadata, display_name } = JSON.parse(event.body);

      try {
        if (!(await allows(response, checkInstructorPersonaAccess(persona_id)))) return;
        // Query to find the file with the given persona_id and filename
        const existingFile = await sqlConnection`
                      SELECT * FROM "persona_data"
                      WHERE persona_id = ${persona_id}
                      AND filename = ${filename}
                      AND filetype = ${filetype};
                  `;

        if (existingFile.length === 0) {
          await sqlConnection`
                INSERT INTO "persona_data" (persona_id, filename, filetype, metadata, display_name)
                VALUES (${persona_id}, ${filename}, ${filetype}, ${metadata}, ${display_name || null})
                RETURNING *;
              `;
          response.body = JSON.stringify({
            message: "File metadata added successfully",
          });
        }

        // Update the metadata and display_name fields
        const result = await sqlConnection`
                      UPDATE "persona_data"
                      SET metadata = ${metadata},
                          display_name = ${display_name || null}
                      WHERE persona_id = ${persona_id}
                      AND filename = ${filename}
                      AND filetype = ${filetype}
                      RETURNING *;
                  `;

        if (result.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify(result[0]);
        } else {
          response.statusCode = 500;
          response.body = JSON.stringify({
            error: "Failed to update metadata.",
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
        error: "persona_id and filename are required",
      });
    }
  },

  "POST /instructor/create_simulation_group": async ({ event, sqlConnection, response, userEmailAttribute, isSuperAdmin, logger }) => {
    if (event.body) {
      const instructor_email = userEmailAttribute;
      const body = JSON.parse(event.body);
      const { group_name, group_description, group_student_access } = body;
      const selection = pickProvided(body, groupColumns);

      if (!instructor_email) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "instructor_email is required" });
        return;
      }

      if (!group_name) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "group_name is required" });
        return;
      }

      if (rejectInvalidSelection(response, selection)) return;

      try {
        // Get the instructor's user_id
        const userResult = await sqlConnection`
              SELECT user_id, organization_id FROM "users" WHERE user_email = ${instructor_email} LIMIT 1;
            `;

        // A claim-only super admin may have no users row; the group is then created without a creator
        const caller = userResult[0];
        if (!caller && !isSuperAdmin) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Instructor not found" });
          return;
        }

        const callerOrganizationId = caller?.organization_id ?? null;
        const requestedOrganizations = [body.organization_id, event.queryStringParameters?.organization_id]
          .filter(Boolean);
        let organizationId = callerOrganizationId;
        if (isSuperAdmin) {
          if (new Set(requestedOrganizations).size > 1) {
            response.statusCode = 400;
            response.body = JSON.stringify({ error: "organization_id values conflict" });
            return;
          }
          const requestedOrganizationId = requestedOrganizations[0];
          if (requestedOrganizationId) {
            const organization = UUID_PATTERN.test(requestedOrganizationId)
              ? await sqlConnection`
                  SELECT organization_id FROM "organizations" WHERE organization_id = ${requestedOrganizationId};
                `
              : [];
            if (organization.length === 0) {
              response.statusCode = 404;
              response.body = JSON.stringify({ error: "Organization not found" });
              return;
            }
            organizationId = requestedOrganizationId;
          }
        } else if (requestedOrganizations.some((id) => id !== callerOrganizationId)) {
          return forbidden(response);
        }

        const userId = caller?.user_id ?? null;
        const accessCode = generateAccessCode();

        // Insert new simulation group
        const newGroup = await sqlConnection`
              INSERT INTO "simulation_groups" (
                simulation_group_id,
                organization_id,
                group_name,
                group_description,
                group_access_code,
                group_student_access,
                created_by,
                debrief_prompt,
                empathy_model_key,
                empathy_sample_model_key,
                debrief_model_key,
                output_guardrail
              )
              VALUES (
                uuid_generate_v4(),
                ${organizationId},
                ${group_name},
                ${group_description || null},
                ${accessCode},
                ${group_student_access !== undefined ? group_student_access : true},
                ${userId},
                ${DEFAULT_DEBRIEF_PROMPT},
                ${selection.empathy_model_key ?? null},
                ${selection.empathy_sample_model_key ?? null},
                ${selection.debrief_model_key ?? null},
                ${selection.output_guardrail ?? null}
              )
              RETURNING *;
            `;

        // Enroll the instructor in the new group
        if (userId) {
          await sqlConnection`
              INSERT INTO "enrollments" (
                enrollment_id,
                user_id,
                simulation_group_id,
                enrollment_type
              )
              VALUES (
                uuid_generate_v4(),
                ${userId},
                ${newGroup[0].simulation_group_id},
                'instructor'
              );
            `;
        }

        response.statusCode = 201;
        response.body = JSON.stringify(newGroup[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "instructor_email query parameter and request body are required" });
    }
  },
};
