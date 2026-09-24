// patient_data rows used to be matched by (patient_id, filename, filetype).
// A file with the same name in two folders (documents / info / answer_key)
// therefore shared one row, and deleting either copy removed the row for both.
// update_metadata then re-created it without a filepath, hiding the document
// from the ingestion status view.
//
// This migration makes filepath the identity of a row:
//   1. reconciles rows against the S3 objects that actually exist
//      (claims NULL / stale rows by name, inserts missing rows, drops orphans)
//   2. marks documents 'completed' only when they have embeddings
//   3. adds a unique index on (patient_id, filepath)
//
// Documents left without embeddings can be re-ingested afterwards by invoking
// the data ingestion Lambda with {"reconcile": "all"}.

// Same layout the ingestion Lambda accepts: {group}/{patient}/{folder}/{name}.{ext}
// (documents, info, answer_key and profile_picture all get rows)
function parseKey(key) {
  const parts = key.split("/");
  if (parts.length !== 4 || parts.some((part) => !part)) return null;
  const [groupId, patientId, folder, name] = parts;
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return null;
  return {
    key,
    groupId,
    patientId,
    folder,
    filename: name.slice(0, dot),
    filetype: name.slice(dot + 1),
  };
}

function statusFor(file, embeddedSources) {
  if (file.folder !== "documents") return "not processing";
  const suffix = `/${file.key}`;
  return embeddedSources.some((source) => source.endsWith(suffix))
    ? "completed"
    : "not processing";
}

// Rank rows competing for the same S3 object: keep the most informative one.
function rowRank(row) {
  return [
    row.ingestion_status === "completed" ? 1 : 0,
    row.metadata ? 1 : 0,
    row.time_uploaded ? new Date(row.time_uploaded).getTime() : 0,
  ];
}

function compareRows(a, b) {
  const ra = rowRank(a);
  const rb = rowRank(b);
  for (let i = 0; i < ra.length; i += 1) {
    if (ra[i] !== rb[i]) return rb[i] - ra[i];
  }
  return 0;
}

/**
 * Pure planner, exported for tests.
 *
 * @param rows            patient_data rows ({ file_id, patient_id, filename, filetype, filepath, ingestion_status, metadata, time_uploaded })
 * @param s3Keys          all object keys in the data ingestion bucket
 * @param embeddedSources map of patient_id -> array of vectorstore 'source' values
 * @param patientIds      ids of existing patients (S3 leftovers of deleted patients are ignored)
 * @returns {{ updates, inserts, deletes }}
 */
function planReconciliation({ rows, s3Keys, embeddedSources, patientIds: existingPatients, bucket }) {
  const filesByPatient = new Map();
  for (const key of s3Keys) {
    const file = parseKey(key);
    if (!file || !existingPatients.has(file.patientId)) continue;
    if (!filesByPatient.has(file.patientId)) filesByPatient.set(file.patientId, []);
    filesByPatient.get(file.patientId).push(file);
  }

  const rowsByPatient = new Map();
  for (const row of rows) {
    if (!rowsByPatient.has(row.patient_id)) rowsByPatient.set(row.patient_id, []);
    rowsByPatient.get(row.patient_id).push(row);
  }

  const updates = [];
  const inserts = [];
  const deletes = [];
  const patientIds = new Set([...filesByPatient.keys(), ...rowsByPatient.keys()]);

  for (const patientId of patientIds) {
    const files = filesByPatient.get(patientId) || [];
    const patientRows = rowsByPatient.get(patientId) || [];
    const sources = embeddedSources.get(patientId) || [];
    const keys = new Set(files.map((file) => file.key));

    // Rows already pointing at an existing object; extra rows per object are dropped
    const claimed = new Map();
    const spare = [];
    for (const row of [...patientRows].sort(compareRows)) {
      if (row.filepath && keys.has(row.filepath) && !claimed.has(row.filepath)) {
        claimed.set(row.filepath, row);
      } else if (row.filepath && keys.has(row.filepath)) {
        deletes.push(row.file_id);
      } else {
        spare.push(row);
      }
    }

    for (const file of files) {
      const status = statusFor(file, sources);
      const existing = claimed.get(file.key);
      if (existing) {
        const downgrade = file.folder === "documents" && existing.ingestion_status === "completed" && status !== "completed";
        if (downgrade) {
          updates.push({ file_id: existing.file_id, filepath: file.key, ingestion_status: status });
        }
        continue;
      }

      const sameName = (row) => row.filename === file.filename && row.filetype === file.filetype;
      const spareIndex = spare.findIndex(sameName);
      if (spareIndex >= 0) {
        const [row] = spare.splice(spareIndex, 1);
        updates.push({ file_id: row.file_id, filepath: file.key, ingestion_status: status });
        claimed.set(file.key, row);
      } else {
        // Same-name row in another folder: its metadata was shared with this file
        const donor = [...claimed.values()].find(sameName);
        inserts.push({
          patient_id: patientId,
          filename: file.filename,
          filetype: file.filetype,
          filepath: file.key,
          s3_bucket_reference: bucket,
          metadata: donor?.metadata || "",
          ingestion_status: status,
        });
      }
    }

    // Rows that match no S3 object: NULL filepaths and files deleted from S3
    for (const row of spare) deletes.push(row.file_id);
  }

  return { updates, inserts, deletes };
}

async function listKeys(bucket) {
  const { S3Client, ListObjectsV2Command } = require("@aws-sdk/client-s3");
  const s3 = new S3Client({});
  const keys = [];
  let ContinuationToken;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken }));
    for (const object of page.Contents || []) keys.push(object.Key);
    ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (ContinuationToken);
  return keys;
}

async function loadEmbeddedSources(db) {
  const sources = new Map();
  const { rows: tables } = await db.query(`
    SELECT to_regclass('public.langchain_pg_embedding') IS NOT NULL
       AND to_regclass('public.langchain_pg_collection') IS NOT NULL AS present
  `);
  if (!tables[0].present) return sources;

  const { rows } = await db.query(`
    SELECT DISTINCT c.name AS patient_id, e.cmetadata->>'source' AS source
    FROM langchain_pg_embedding e
    JOIN langchain_pg_collection c ON e.collection_id = c.uuid
    WHERE e.cmetadata->>'source' IS NOT NULL
  `);
  for (const row of rows) {
    if (!sources.has(row.patient_id)) sources.set(row.patient_id, []);
    sources.get(row.patient_id).push(row.source);
  }
  return sources;
}

exports.up = async (pgm) => {
  const bucket = process.env.DATA_INGESTION_BUCKET;

  if (bucket) {
    const [s3Keys, embeddedSources, { rows }, { rows: patients }] = await Promise.all([
      listKeys(bucket),
      loadEmbeddedSources(pgm.db),
      pgm.db.query(`
        SELECT file_id, patient_id::text AS patient_id, filename, filetype, filepath,
               ingestion_status, metadata, time_uploaded
        FROM "patient_data"
      `),
      pgm.db.query(`SELECT patient_id::text AS patient_id FROM "patients"`),
    ]);

    const patientIds = new Set(patients.map((patient) => patient.patient_id));
    const { updates, inserts, deletes } = planReconciliation({
      rows,
      s3Keys,
      embeddedSources,
      patientIds,
      bucket,
    });

    if (deletes.length > 0) {
      await pgm.db.query(`DELETE FROM "patient_data" WHERE file_id = ANY($1::uuid[])`, [deletes]);
    }
    for (const update of updates) {
      await pgm.db.query(
        `UPDATE "patient_data"
         SET filepath = $2, s3_bucket_reference = $3, ingestion_status = $4
         WHERE file_id = $1`,
        [update.file_id, update.filepath, bucket, update.ingestion_status]
      );
    }
    for (const insert of inserts) {
      await pgm.db.query(
        `INSERT INTO "patient_data"
         (patient_id, filename, filetype, filepath, s3_bucket_reference, metadata, ingestion_status, time_uploaded)
         VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)`,
        [
          insert.patient_id,
          insert.filename,
          insert.filetype,
          insert.filepath,
          insert.s3_bucket_reference,
          insert.metadata,
          insert.ingestion_status,
        ]
      );
    }
    console.log(
      `patient_data reconciliation: ${updates.length} updated, ${inserts.length} inserted, ${deletes.length} deleted`
    );
  } else {
    console.warn("DATA_INGESTION_BUCKET not set; skipping patient_data reconciliation against S3");
  }

  // Safety net for the unique index: drop duplicate (patient_id, filepath) rows
  await pgm.db.query(`
    DELETE FROM "patient_data" p
    USING (
      SELECT file_id,
             row_number() OVER (
               PARTITION BY patient_id, filepath
               ORDER BY (ingestion_status = 'completed') DESC,
                        (coalesce(metadata, '') <> '') DESC,
                        time_uploaded DESC NULLS LAST
             ) AS rn
      FROM "patient_data"
      WHERE filepath IS NOT NULL
    ) d
    WHERE p.file_id = d.file_id AND d.rn > 1
  `);

  await pgm.db.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS patient_data_patient_id_filepath_key
      ON "patient_data" (patient_id, filepath)
  `);
};

exports.down = async (pgm) => {
  await pgm.db.query(`DROP INDEX IF EXISTS patient_data_patient_id_filepath_key`);
};

exports.planReconciliation = planReconciliation;
