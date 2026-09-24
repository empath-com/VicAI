const { getSimulationGroupsByUser, getInstructorGroups } = require("../services/groupsService");

const FILE_FOLDERS = new Set(["documents", "info", "answer_key"]);

// patient_data rows are identified by their full S3 key, because the same
// file name can exist in several folders of one patient.
async function upsertFileMetadata(sqlConnection, { patient_id, filename, filetype, folder_type, metadata }) {
  const [patient] = await sqlConnection`
    SELECT simulation_group_id FROM "patients" WHERE patient_id = ${patient_id};
  `;
  if (!patient) return null;

  const filepath = `${patient.simulation_group_id}/${patient_id}/${folder_type}/${filename}.${filetype}`;
  const update = () => sqlConnection`
    UPDATE "patient_data"
    SET metadata = ${metadata}
    WHERE patient_id = ${patient_id}
    AND filepath = ${filepath}
    RETURNING *;
  `;

  const updated = await update();
  if (updated.length > 0) return updated;

  try {
    // The S3 upload may not have been ingested yet; the ingestion Lambda
    // updates this row by filepath when it runs.
    return await sqlConnection`
      INSERT INTO "patient_data" (patient_id, filename, filetype, filepath, metadata)
      VALUES (${patient_id}, ${filename}, ${filetype}, ${filepath}, ${metadata})
      RETURNING *;
    `;
  } catch (err) {
    // Ingestion inserted the row concurrently
    if (err.code === "23505") return update();
    throw err;
  }
}

const routes = {
  "GET /instructor/student_group": async ({ event, sqlConnection, response }) => {
    const email = event.queryStringParameters.email;
    const data = await getSimulationGroupsByUser(sqlConnection, email);
    response.statusCode = 200;
    response.body = JSON.stringify(data);
    return response;
  },

  "GET /instructor/groups": async ({ event, sqlConnection, response }) => {
    const instructorEmail = event.queryStringParameters.email;
    const data = await getInstructorGroups(sqlConnection, instructorEmail);
    response.statusCode = 200;
    response.body = JSON.stringify(data);
    return response;
  },

  "PUT /instructor/update_metadata": async ({ event, sqlConnection, response }) => {
    if (
      event.queryStringParameters != null &&
      event.queryStringParameters.patient_id &&
      event.queryStringParameters.filename &&
      event.queryStringParameters.filetype
    ) {
      const { patient_id, filename, filetype, folder_type } =
        event.queryStringParameters;
      const { metadata } = JSON.parse(event.body);

      if (folder_type && !FILE_FOLDERS.has(folder_type)) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "Invalid folder_type" });
        return response;
      }
      if (filename.includes("/") || filetype.includes("/")) {
        response.statusCode = 400;
        response.body = JSON.stringify({ error: "Invalid filename" });
        return response;
      }

      try {
        let result;
        if (folder_type) {
          result = await upsertFileMetadata(sqlConnection, {
            patient_id,
            filename,
            filetype,
            folder_type,
            metadata,
          });
          if (result === null) {
            response.statusCode = 404;
            response.body = JSON.stringify({ error: "Patient not found" });
            return response;
          }
        } else {
          // Legacy clients without folder_type: never create rows, since a row
          // without a filepath is invisible to ingestion status and deletes.
          result = await sqlConnection`
            UPDATE "patient_data"
            SET metadata = ${metadata}
            WHERE patient_id = ${patient_id}
            AND filename = ${filename}
            AND filetype = ${filetype}
            RETURNING *;
          `;
        }

        if (result.length > 0) {
          response.statusCode = 200;
          response.body = JSON.stringify(result[0]);
        } else {
          response.statusCode = 404;
          response.body = JSON.stringify({ error: "File not found" });
        }
      } catch (err) {
        response.statusCode = 500;
        console.error(err);
        response.body = JSON.stringify({ error: "Internal server error" });
      }
    } else {
      response.statusCode = 400;
      response.body = JSON.stringify({
        error: "patient_id, filename and filetype are required",
      });
    }
    return response;
  },
};

module.exports = routes;
