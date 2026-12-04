const { S3Client, ListObjectsV2Command, DeleteObjectsCommand } = require("@aws-sdk/client-s3");
const { DATA_INGESTION_BUCKET, EMBEDDING_STORAGE_BUCKET } = process.env;
const s3Client = new S3Client();
const { DEFAULT_SYSTEM_PROMPT, DEFAULT_DEBRIEF_PROMPT } = require("../../lib/shared/defaultPrompts");
const { seedPrompt } = require("../../lib/shared/seedPrompt.js");
const { groupColumns, pickProvided, rejectInvalidSelection, assignments } = require("../../lib/shared/modelFields");

module.exports = {
  async "GET /admin/simulation_groups"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    try {
      const orgId = event.queryStringParameters?.organization_id || null;
      // Query simulation groups with student, instructor, and persona counts
      // Optionally filtered by organization_id
      const simulationGroups = await sqlConnectionTableCreator`
                    SELECT sg.*,
                      COALESCE(pc.persona_count, 0)::int AS persona_count,
                      COALESCE(sc.student_count, 0)::int AS student_count,
                      COALESCE(ic.instructor_count, 0)::int AS instructor_count
                    FROM "simulation_groups" sg
                    LEFT JOIN (
                      SELECT simulation_group_id, COUNT(*) AS persona_count
                      FROM "personas"
                      GROUP BY simulation_group_id
                    ) pc ON pc.simulation_group_id = sg.simulation_group_id
                    LEFT JOIN (
                      SELECT simulation_group_id, COUNT(*) AS student_count
                      FROM "enrollments"
                      WHERE enrollment_type = 'student'
                      GROUP BY simulation_group_id
                    ) sc ON sc.simulation_group_id = sg.simulation_group_id
                    LEFT JOIN (
                      SELECT simulation_group_id, COUNT(*) AS instructor_count
                      FROM "enrollments"
                      WHERE enrollment_type = 'instructor'
                      GROUP BY simulation_group_id
                    ) ic ON ic.simulation_group_id = sg.simulation_group_id
                    WHERE (${orgId}::uuid IS NULL OR sg.organization_id = ${orgId}::uuid);
                `;

      logger.info("Fetched simulation groups", { count: simulationGroups.length });
      response.body = JSON.stringify(simulationGroups);
    } catch (err) {
      response.statusCode = 500;
      logger.error("Failed to fetch simulation groups", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "POST /admin/enroll_instructor"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;
        const body = event.body ? JSON.parse(event.body) : {};
        const instructor_email = body.instructor_email || event.queryStringParameters.instructor_email;

        if (!instructor_email) {
          response.statusCode = 400;
          response.body = "simulation_group_id and instructor_email are required";
          return;
        }

        // Retrieve user_id from users table based on the instructor email
        const userResult = await sqlConnectionTableCreator`
                  SELECT user_id
                  FROM "users"
                  WHERE user_email = ${instructor_email};
                `;

        const user_id = userResult[0]?.user_id;

        if (!user_id) {
          response.statusCode = 400;
          response.body = JSON.stringify({
            error: "Instructor email not found",
          });
          return;
        }

        // Insert enrollment into enrollments table with current timestamp for the 'instructor' role
        const enrollment = await sqlConnectionTableCreator`
                  INSERT INTO "enrollments" (enrollment_id, simulation_group_id, user_id, enrollment_type, time_enrolled)
                  VALUES (uuid_generate_v4(), ${simulation_group_id}, ${user_id}, 'instructor', CURRENT_TIMESTAMP)
                  ON CONFLICT (simulation_group_id, user_id) 
                  DO UPDATE SET 
                      enrollment_id = EXCLUDED.enrollment_id,
                      enrollment_type = EXCLUDED.enrollment_type,
                      time_enrolled = EXCLUDED.time_enrolled
                  RETURNING enrollment_id;
                `;

        const enrollment_id = enrollment[0]?.enrollment_id;

        if (enrollment_id) {
          // Retrieve all persona IDs associated with the simulation group
          const personasResult = await sqlConnectionTableCreator`
                    SELECT persona_id
                    FROM "personas"
                    WHERE simulation_group_id = ${simulation_group_id};
                  `;

          // Insert a record into student_interactions for each persona in the simulation group
          // ON CONFLICT handles the case where the user was previously enrolled (e.g. as student)
          const studentInteractionInsertions = personasResult.map(
            (persona) => {
              return sqlConnectionTableCreator`
                      INSERT INTO "student_interactions" (student_interaction_id, persona_id, enrollment_id, persona_score, last_accessed, persona_context_embedding, is_completed)
                      VALUES (uuid_generate_v4(), ${persona.persona_id}, ${enrollment_id}, 0, CURRENT_TIMESTAMP, NULL, FALSE)
                      ON CONFLICT (persona_id, enrollment_id)
                      DO UPDATE SET last_accessed = CURRENT_TIMESTAMP;
                    `;
            }
          );

          // Execute all insertions
          await Promise.all(studentInteractionInsertions);
        }

        response.body = JSON.stringify({
          message: "Instructor enrolled and patients linked successfully.",
        });

        // Optionally insert into User Engagement Log (uncomment if needed)
        // await sqlConnectionTableCreator`
            //   INSERT INTO "user_engagement_log" (log_id, user_id, simulation_group_id, patient_id, enrolment_id, timestamp, engagement_type)
            //   VALUES (uuid_generate_v4(), ${user_id}, ${simulation_group_id}, null, ${enrolment_id}, CURRENT_TIMESTAMP, 'enrollment_created');
            // `;
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body =
        "simulation_group_id and instructor_email are required";
    }
  },

  async "POST /admin/create_simulation_group"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (event.body) {
      try {
        const body = JSON.parse(event.body);
        const {
          group_name,
          group_description,
          group_student_access,
          system_prompt,
          organization_id,
          // admin_voice_enabled,      // uncomment after migration 005 runs
          // instructor_voice_enabled,  // uncomment after migration 005 runs
        } = body;
        const selection = pickProvided(body, groupColumns);

        if (!group_name || !group_description || group_student_access === undefined) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "group_name, group_description, and group_student_access are required" });
          return;
        }
        if (rejectInvalidSelection(response, selection)) return;

        logger.info("Simulation group creation start", { group_name, group_description });

        // Auto-generate access code server-side (XXXX-XXXX format)
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        let group_access_code = "";
        for (let i = 0; i < 4; i++) group_access_code += chars.charAt(Math.floor(Math.random() * chars.length));
        group_access_code += "-";
        for (let i = 0; i < 4; i++) group_access_code += chars.charAt(Math.floor(Math.random() * chars.length));

        // Insert new simulation group into simulation_groups table
        // TODO: add admin_voice_enabled and instructor_voice_enabled after migration 005 runs
        const newSimulationGroup = await sqlConnectionTableCreator`
                  INSERT INTO "simulation_groups" (
                      simulation_group_id,
                      organization_id,
                      group_name,
                      group_description,
                      group_access_code,
                      group_student_access,
                      system_prompt,
                      debrief_prompt,
                      empathy_model_key,
                      empathy_sample_model_key,
                      debrief_model_key
                  )
                  VALUES (
                      uuid_generate_v4(),
                      ${organization_id || null},
                      ${group_name},
                      ${group_description},
                      ${group_access_code},
                      ${typeof group_student_access === "string" ? group_student_access.toLowerCase() === "true" : !!group_student_access},
                      ${seedPrompt(system_prompt, DEFAULT_SYSTEM_PROMPT)},
                      ${DEFAULT_DEBRIEF_PROMPT},
                      ${selection.empathy_model_key ?? null},
                      ${selection.empathy_sample_model_key ?? null},
                      ${selection.debrief_model_key ?? null}
                  )
                  RETURNING *;
              `;

        response.body = JSON.stringify(newSimulationGroup[0]);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "Missing required parameters";
    }
  },

  async "GET /admin/groupInstructors"({ event, sqlConnection: sqlConnectionTableCreator, response }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      const { simulation_group_id } = event.queryStringParameters;

      // SQL query to fetch all instructors for a given group
      const instructors = await sqlConnectionTableCreator`
              SELECT u.user_id, u.user_email, u.first_name, u.last_name,
                     COALESCE(preview_counts.preview_chat_count, 0)::int AS preview_chat_count
              FROM "enrollments" e
              JOIN "users" u ON e.user_id = u.user_id
              LEFT JOIN (
                SELECT e2.user_id,
                       COUNT(c.chat_id)::int AS preview_chat_count
                FROM "enrollments" e2
                JOIN "student_interactions" si ON si.enrollment_id = e2.enrollment_id
                JOIN "chats" c ON c.student_interaction_id = si.student_interaction_id
                WHERE e2.simulation_group_id = ${simulation_group_id}
                  AND e2.enrollment_type IN ('instructor', 'preview')
                GROUP BY e2.user_id
              ) preview_counts ON preview_counts.user_id = u.user_id
              WHERE e.simulation_group_id = ${simulation_group_id} AND e.enrollment_type = 'instructor';
            `;

      response.body = JSON.stringify(instructors);
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id is required",
      });
    }
  },

  // Preserves upstream's global admin access; there is no organization check.
  async "GET /admin/instructorPreviewChats"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.instructor_id
    ) {
      const { simulation_group_id, instructor_id } = event.queryStringParameters;

      try {
        const chats = await sqlConnectionTableCreator`
              SELECT c.chat_id, c.chat_name, c.started_at, c.last_accessed,
                     c.ended_at, c.status, c.notes,
                     c.dtp_submission, c.recommendation_submission,
                     EXISTS (
                       SELECT 1
                       FROM "debriefs" d
                       WHERE d.chat_id = c.chat_id
                         AND d.generated_text IS NOT NULL
                     ) AS has_debrief,
                     p.persona_id, p.persona_name
              FROM "chats" c
              JOIN "student_interactions" si
                ON si.student_interaction_id = c.student_interaction_id
              JOIN "enrollments" e
                ON e.enrollment_id = si.enrollment_id
              JOIN "personas" p
                ON p.persona_id = si.persona_id
              WHERE e.simulation_group_id = ${simulation_group_id}
                AND e.user_id = ${instructor_id}::uuid
                AND e.enrollment_type IN ('instructor', 'preview')
              ORDER BY c.started_at DESC NULLS LAST, c.chat_id;
            `;

        const result = [];
        for (const chat of chats) {
          const messages = await sqlConnectionTableCreator`
                SELECT message_id, sender_type, message_content, sent_at
                FROM "messages"
                WHERE chat_id = ${chat.chat_id}
                ORDER BY sent_at ASC;
              `;

          result.push({
            chatId: chat.chat_id,
            chatName: chat.chat_name,
            startedAt: chat.started_at,
            lastAccessed: chat.last_accessed,
            endedAt: chat.ended_at,
            status: chat.status,
            notes: chat.notes,
            personaId: chat.persona_id,
            personaName: chat.persona_name,
            hasDebrief: chat.has_debrief,
            dtpSubmission: Array.isArray(chat.dtp_submission) ? chat.dtp_submission : null,
            recommendationSubmission: Array.isArray(chat.recommendation_submission)
              ? chat.recommendation_submission
              : null,
            messages: messages.map((message) => ({
              messageId: message.message_id,
              senderType: message.sender_type,
              messageContent: message.message_content,
              sentAt: message.sent_at,
            })),
          });
        }

        response.body = JSON.stringify(result);
      } catch (err) {
        logger.error("Failed to fetch instructor preview chats", {
          error: err.message,
          stack: err.stack,
          simulation_group_id,
          instructor_id,
        });
        response.statusCode = 500;
        response.body = JSON.stringify({ error: "Failed to fetch preview chats" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "simulation_group_id and instructor_id are required",
      });
    }
  },

  async "GET /admin/instructorGroups"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      (event.queryStringParameters.instructor_id || event.queryStringParameters.instructor_email)
    ) {
      const instructorId = event.queryStringParameters.instructor_id;
      const instructor_email = event.queryStringParameters.instructor_email;

      try {
        let groups;

        if (instructorId) {
          // Use user_id directly — skip email lookup
          groups = await sqlConnectionTableCreator`
                SELECT g.simulation_group_id, g.group_name, g.group_description
                FROM "enrollments" e
                JOIN "simulation_groups" g ON e.simulation_group_id = g.simulation_group_id
                WHERE e.user_id = ${instructorId} AND e.enrollment_type = 'instructor';
              `;
        } else {
          // Fall back to email lookup for backwards compatibility
          groups = await sqlConnectionTableCreator`
                SELECT g.simulation_group_id, g.group_name, g.group_description
                FROM "enrollments" e
                JOIN "simulation_groups" g ON e.simulation_group_id = g.simulation_group_id
                JOIN "users" u ON e.user_id = u.user_id
                WHERE u.user_email = ${instructor_email} AND e.enrollment_type = 'instructor';
              `;
        }

        response.body = JSON.stringify(groups);
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "instructor_id (or instructor_email) is required",
      });
    }
  },

  async "POST /admin/updateGroupAccess"({ event, sqlConnection: sqlConnectionTableCreator, response }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.queryStringParameters.access
    ) {
      const { simulation_group_id, access } = event.queryStringParameters;
      // const { admin_voice_enabled, instructor_voice_enabled } = event.queryStringParameters; // uncomment after migration 005 runs
      const accessBool = access.toLowerCase() === "true";

      // SQL query to update group access
      // TODO: add admin_voice_enabled and instructor_voice_enabled after migration 005 runs
      await sqlConnectionTableCreator`
                    UPDATE "simulation_groups"
                    SET group_student_access = ${accessBool}
                    WHERE simulation_group_id = ${simulation_group_id};
                  `;

      response.body = JSON.stringify({
        message: "Group settings updated successfully.",
      });
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error:
          "simulation_group_id and access query parameters are required",
      });
    }
  },

  async "POST /admin/regenerate_access_code"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;

        // Generate a new random access code (8 chars, uppercase alphanumeric)
        const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
        let newCode = "";
        for (let i = 0; i < 4; i++) newCode += chars.charAt(Math.floor(Math.random() * chars.length));
        newCode += "-";
        for (let i = 0; i < 4; i++) newCode += chars.charAt(Math.floor(Math.random() * chars.length));

        const updated = await sqlConnectionTableCreator`
              UPDATE "simulation_groups"
              SET group_access_code = ${newCode}
              WHERE simulation_group_id = ${simulation_group_id}
              RETURNING group_access_code;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Simulation group not found" });
        } else {
          response.body = JSON.stringify({ access_code: updated[0].group_access_code });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id is required" });
    }
  },

  async "DELETE /admin/delete_instructor_enrolments"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    const body = event.body ? JSON.parse(event.body) : {};
    const instructor_email = body.instructor_email || (event.queryStringParameters && event.queryStringParameters.instructor_email);

    if (!instructor_email) {
      response.statusCode = 400;
      response.body = "instructor_email is required";
      return;
    }

    try {
      // Retrieve the user's ID
      const userResult = await sqlConnectionTableCreator`
                        SELECT user_id 
                        FROM "users"
                        WHERE user_email = ${instructor_email};
                    `;

      const userId = userResult[0]?.user_id;

      if (!userId) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "Instructor not found" });
        return;
      }

      // Delete all enrollments for the instructor
      await sqlConnectionTableCreator`
                        DELETE FROM "enrollments"
                        WHERE user_id = ${userId} AND enrollment_type = 'instructor';
                    `;

      response.body = JSON.stringify({
        message: "Instructor enrolments deleted successfully.",
      });
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  async "DELETE /admin/delete_group_instructor_enrolments"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;

        // Delete all enrollments for the group where enrollment_type is 'instructor'
        await sqlConnectionTableCreator`
                      DELETE FROM "enrollments"
                      WHERE simulation_group_id = ${simulation_group_id} AND enrollment_type = 'instructor';
                  `;

        response.body = JSON.stringify({
          message: "Group instructor enrolments deleted successfully.",
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "simulation_group_id query parameter is required";
    }
  },

  async "DELETE /admin/delete_group"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;

        // Clean up S3 objects for the entire simulation group
        if (DATA_INGESTION_BUCKET || EMBEDDING_STORAGE_BUCKET) {
          const bucketsToClean = [
            DATA_INGESTION_BUCKET,
            EMBEDDING_STORAGE_BUCKET,
          ].filter(Boolean);

          for (const bucket of bucketsToClean) {
            try {
              const prefix = `${simulation_group_id}/`;
              let continuationToken;
              let totalDeleted = 0;

              do {
                const listParams = {
                  Bucket: bucket,
                  Prefix: prefix,
                  ...(continuationToken && { ContinuationToken: continuationToken }),
                };

                const listResponse = await s3Client.send(new ListObjectsV2Command(listParams));

                if (listResponse.Contents && listResponse.Contents.length > 0) {
                  const objectsToDelete = listResponse.Contents.map((obj) => ({ Key: obj.Key }));

                  await s3Client.send(new DeleteObjectsCommand({
                    Bucket: bucket,
                    Delete: { Objects: objectsToDelete },
                  }));

                  totalDeleted += objectsToDelete.length;
                }

                continuationToken = listResponse.IsTruncated
                  ? listResponse.NextContinuationToken
                  : undefined;
              } while (continuationToken);

              logger.info("S3 cleanup completed", { bucket, simulation_group_id, totalDeleted });
            } catch (s3Err) {
              // Log but don't fail the delete — DB cleanup is more critical
              logger.error("S3 cleanup failed", { error: s3Err.message, bucket, simulation_group_id });
            }
          }
        }

        // Delete the group, related records will be automatically deleted due to cascading
        await sqlConnectionTableCreator`
                      DELETE FROM "simulation_groups"
                      WHERE simulation_group_id = ${simulation_group_id};
                  `;

        response.body = JSON.stringify({
          message: "Group and related records deleted successfully.",
        });
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = "simulation_group_id query parameter is required";
    }
  },

  // ── Message Limit ────────────────────────────────────────────────
  async "POST /admin/update_group_message_limit"({ event, sqlConnection: sqlConnectionTableCreator, response, logger }) {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.simulation_group_id &&
      event.body
    ) {
      try {
        const { simulation_group_id } = event.queryStringParameters;
        let body = JSON.parse(event.body);
        // Handle double-stringified body from API Gateway
        if (typeof body === 'string') {
          body = JSON.parse(body);
        }
        let { max_messages_per_chat } = body;

        // Coerce string numbers to integers (e.g. "4" -> 4)
        if (typeof max_messages_per_chat === 'string') {
          const parsed = parseInt(max_messages_per_chat, 10);
          max_messages_per_chat = isNaN(parsed) ? max_messages_per_chat : parsed;
        }

        // null means unlimited; otherwise must be a positive integer
        if (max_messages_per_chat !== null && (!Number.isInteger(max_messages_per_chat) || max_messages_per_chat < 1)) {
          response.statusCode = 400;
          response.body = JSON.stringify({ error: "max_messages_per_chat must be a positive integer or null" });
          return;
        }

        const updated = await sqlConnectionTableCreator`
              UPDATE "simulation_groups"
              SET max_messages_per_chat = ${max_messages_per_chat}
              WHERE simulation_group_id = ${simulation_group_id}
              RETURNING simulation_group_id, max_messages_per_chat;
            `;

        if (updated.length === 0) {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "Simulation group not found" });
        } else {
          response.body = JSON.stringify({
            message: "Message limit updated successfully",
            max_messages_per_chat: updated[0].max_messages_per_chat,
          });
        }
      } catch (err) {
        response.statusCode = 500;
        logger.error("Operation failed", { error: err.message, stack: err.stack });
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "simulation_group_id and request body are required" });
    }
  },
};
