const BUCKET_MISSING = "Persona asset bucket is not configured";

function copySource(bucket, key) {
  return `${bucket}/${encodeURIComponent(key).replace(/%2F/g, "/")}`;
}

// The S3 SDK is loaded on first use; personas without stored files never need it.
function s3() {
  const sdk = require("@aws-sdk/client-s3");
  return { sdk, client: new sdk.S3Client({}) };
}

async function deleteCopiedObjects(bucket, keys) {
  const { sdk, client } = s3();
  for (let index = 0; index < keys.length; index += 1000) {
    await client.send(new sdk.DeleteObjectsCommand({
      Bucket: bucket,
      Delete: { Objects: keys.slice(index, index + 1000).map((Key) => ({ Key })) },
    }));
  }
}

async function copyPersonaAssets(bucket, sourcePrefix, destinationPrefix, sourcePersonaId, destinationPersonaId, copiedKeys) {
  const { sdk, client } = s3();
  let continuationToken;
  do {
    const page = await client.send(new sdk.ListObjectsV2Command({
      Bucket: bucket, Prefix: sourcePrefix, ContinuationToken: continuationToken,
    }));
    for (const { Key: sourceKey } of page.Contents || []) {
      const assetPath = sourceKey.slice(sourcePrefix.length).replace(
        `profile_picture/${sourcePersonaId}_profile_pic.`,
        `profile_picture/${destinationPersonaId}_profile_pic.`,
      );
      const destinationKey = `${destinationPrefix}${assetPath}`;
      await client.send(new sdk.CopyObjectCommand({
        Bucket: bucket, CopySource: copySource(bucket, sourceKey), Key: destinationKey,
      }));
      copiedKeys.push(destinationKey);
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
}

function forbidden(response) {
  response.statusCode = 403;
  response.body = JSON.stringify({ error: "Forbidden: you do not own this resource" });
}

module.exports = {
  "GET /instructor/persona_prompt_history": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger, verifyPersonaOwnership,
  }) => {
    const { persona_id: personaId, prompt_kind: promptKind = "text" } = event.queryStringParameters || {};
    if (!personaId) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "persona_id is required" });
      return;
    }
    if (promptKind !== "text" && promptKind !== "voice") {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "prompt_kind must be text or voice" });
      return;
    }

    try {
      if (!userRoles.includes("admin")) {
        const authz = await verifyPersonaOwnership(sqlConnection, personaId, userEmailAttribute);
        if (!authz.authorized) {
          logger.warn("Forbidden: instructor does not own persona", { personaId, userEmailAttribute });
          forbidden(response);
          return;
        }
      }

      const history = await sqlConnection`
        SELECT history_id, prompt_kind, prompt_content, modified_by, created_at
        FROM "persona_prompt_history"
        WHERE persona_id = ${personaId}
          AND prompt_kind = ${promptKind}
        ORDER BY created_at DESC;
      `;
      response.statusCode = 200;
      response.body = JSON.stringify(history);
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },

  "POST /instructor/duplicate_patient": async ({
    event, sqlConnection, response, userEmailAttribute, userRoles, logger,
    verifyPersonaOwnership, verifyGroupOwnership,
  }) => {
    const { source_persona_id: sourcePersonaId, destination_simulation_group_id: destinationGroupId } =
      event.queryStringParameters || {};
    if (!sourcePersonaId || !destinationGroupId) {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "source_persona_id and destination_simulation_group_id are required",
      });
      return;
    }

    let requestedName;
    try {
      ({ persona_name: requestedName } = JSON.parse(event.body || "{}"));
    } catch {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "Request body must be valid JSON" });
      return;
    }
    if (requestedName != null && (typeof requestedName !== "string" || !requestedName.trim())) {
      response.statusCode = 400;
      response.body = JSON.stringify({ error: "persona_name must be a non-empty string" });
      return;
    }

    try {
      if (!userRoles.includes("admin")) {
        const sourceAuthz = await verifyPersonaOwnership(sqlConnection, sourcePersonaId, userEmailAttribute);
        const destinationAuthz = sourceAuthz.authorized
          ? await verifyGroupOwnership(sqlConnection, destinationGroupId, userEmailAttribute)
          : { authorized: false };
        if (!destinationAuthz.authorized) {
          logger.warn("Forbidden: instructor does not own the persona or destination group", {
            sourcePersonaId, destinationGroupId, userEmailAttribute,
          });
          forbidden(response);
          return;
        }
      }

      const sources = await sqlConnection`
        SELECT p.*, sg.organization_id
        FROM "personas" p
        JOIN "simulation_groups" sg ON sg.simulation_group_id = p.simulation_group_id
        WHERE p.persona_id = ${sourcePersonaId};
      `;
      const source = sources[0];
      if (!source) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "Persona not found" });
        return;
      }

      const destinations = await sqlConnection`
        SELECT organization_id FROM "simulation_groups"
        WHERE simulation_group_id = ${destinationGroupId};
      `;
      if (!destinations.length) {
        response.statusCode = 404;
        response.body = JSON.stringify({ error: "Destination simulation group not found" });
        return;
      }
      // Question, DTP and recommendation assignments reference organization banks.
      if (destinations[0].organization_id !== source.organization_id) {
        forbidden(response);
        return;
      }

      let personaName = requestedName?.trim() || `Copy of ${source.persona_name}`;
      const existingNames = await sqlConnection`
        SELECT persona_name FROM "personas"
        WHERE simulation_group_id = ${destinationGroupId};
      `;
      const names = new Set(existingNames.map((persona) => persona.persona_name));
      for (let copyNumber = 2; names.has(personaName); copyNumber += 1) {
        personaName = `Copy ${copyNumber} of ${source.persona_name}`;
      }

      const sourcePrefix = `${source.simulation_group_id}/${sourcePersonaId}/`;
      // Rows without a filepath under the source prefix have no S3 object to copy.
      const personaData = (await sqlConnection`
        SELECT filetype, filename, filepath, metadata, file_number, display_name, s3_bucket_reference
        FROM "persona_data"
        WHERE persona_id = ${sourcePersonaId};
      `).filter((file) => file.filepath?.startsWith(sourcePrefix));
      const bucket = personaData[0]?.s3_bucket_reference || process.env.DATA_INGESTION_BUCKET;
      if (personaData.length > 0 && !bucket) throw new Error(BUCKET_MISSING);

      const [{ next_persona_number: personaNumber }] = await sqlConnection`
        SELECT COALESCE(MAX(persona_number), 0) + 1 AS next_persona_number
        FROM "personas"
        WHERE simulation_group_id = ${destinationGroupId};
      `;

      const duplicate = await sqlConnection.begin(async (sql) => {
        const [newPersona] = await sql`
          INSERT INTO "personas" (
            persona_id, simulation_group_id, persona_name, persona_number, persona_age,
            persona_gender, persona_prompt, voice_id, voice_enabled, voice_persona_prompt,
            interaction_mode, llm_completion
          ) VALUES (
            uuid_generate_v4(), ${destinationGroupId}, ${personaName}, ${personaNumber}, ${source.persona_age},
            ${source.persona_gender}, ${source.persona_prompt}, ${source.voice_id}, ${source.voice_enabled},
            ${source.voice_persona_prompt}, ${source.interaction_mode}, ${source.llm_completion}
          )
          RETURNING *;
        `;

        const newPrefix = `${destinationGroupId}/${newPersona.persona_id}/`;
        for (const file of personaData) {
          await sql`
            INSERT INTO "persona_data" (
              file_id, persona_id, filetype, filename, filepath, s3_bucket_reference,
              metadata, file_number, display_name, time_uploaded
            ) VALUES (
              uuid_generate_v4(), ${newPersona.persona_id}, ${file.filetype}, ${file.filename},
              ${newPrefix + file.filepath.slice(sourcePrefix.length)}, ${bucket},
              ${file.metadata}, ${file.file_number}, ${file.display_name}, CURRENT_TIMESTAMP
            );
          `;
        }

        await sql`
          INSERT INTO "persona_media" (persona_id, media_type, url, title, description)
          SELECT ${newPersona.persona_id}, media_type, url, title, description
          FROM "persona_media"
          WHERE persona_id = ${sourcePersonaId}
          ORDER BY created_at ASC;
        `;

        // Only rows tied to this persona travel with it; group-wide rows stay with their group.
        await sql`
          INSERT INTO "simulation_group_questions" (
            simulation_group_id, persona_id, question_id, weight_override, max_score_override, "order", added_by
          )
          SELECT ${destinationGroupId}, ${newPersona.persona_id}, question_id, weight_override,
                 max_score_override, "order", added_by
          FROM "simulation_group_questions"
          WHERE simulation_group_id = ${source.simulation_group_id} AND persona_id = ${sourcePersonaId};
        `;
        await sql`
          INSERT INTO "simulation_group_dtps" (simulation_group_id, persona_id, dtp_id, sort_order, added_by)
          SELECT ${destinationGroupId}, ${newPersona.persona_id}, dtp_id, sort_order, added_by
          FROM "simulation_group_dtps"
          WHERE simulation_group_id = ${source.simulation_group_id} AND persona_id = ${sourcePersonaId};
        `;
        await sql`
          INSERT INTO "simulation_group_recommendations" (
            simulation_group_id, persona_id, recommendation_id, sort_order, added_by
          )
          SELECT ${destinationGroupId}, ${newPersona.persona_id}, recommendation_id, sort_order, added_by
          FROM "simulation_group_recommendations"
          WHERE simulation_group_id = ${source.simulation_group_id} AND persona_id = ${sourcePersonaId};
        `;

        await sql`
          INSERT INTO "student_interactions" (student_interaction_id, persona_id, enrollment_id, persona_score)
          SELECT uuid_generate_v4(), ${newPersona.persona_id}, enrollment_id, 0
          FROM "enrollments"
          WHERE simulation_group_id = ${destinationGroupId};
        `;

        await sql`
          INSERT INTO "user_engagement_log" (
            log_id, user_id, simulation_group_id, persona_id, enrollment_id, timestamp, engagement_type
          ) VALUES (
            uuid_generate_v4(),
            (SELECT user_id FROM "users" WHERE user_email = ${userEmailAttribute}),
            ${destinationGroupId}, ${newPersona.persona_id}, NULL, CURRENT_TIMESTAMP,
            'instructor_duplicated_patient'
          );
        `;
        return newPersona;
      });

      if (bucket) {
        const copiedKeys = [];
        try {
          await copyPersonaAssets(
            bucket, sourcePrefix, `${destinationGroupId}/${duplicate.persona_id}/`,
            sourcePersonaId, duplicate.persona_id, copiedKeys,
          );
        } catch (copyError) {
          try {
            await deleteCopiedObjects(bucket, copiedKeys);
            await sqlConnection`DELETE FROM "personas" WHERE persona_id = ${duplicate.persona_id};`;
          } catch (cleanupError) {
            logger.error("Duplicate cleanup failed", { error: cleanupError.message, stack: cleanupError.stack });
          }
          throw copyError;
        }
      }

      response.statusCode = 201;
      response.body = JSON.stringify(duplicate);
    } catch (err) {
      response.statusCode = 500;
      logger.error("Operation failed", { error: err.message, stack: err.stack });
      response.body = JSON.stringify({ error: "Internal server error" });
    }
  },
};
