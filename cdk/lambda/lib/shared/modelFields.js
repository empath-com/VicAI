const { validateSelection } = require("./modelCatalogue");

const personaColumns = ["base_model_key", "voice_module_key", "voice_model_key", "voice_settings"];
const groupColumns = ["empathy_model_key", "empathy_sample_model_key", "debrief_model_key"];
const organizationColumns = [
  "default_base_model_key", "default_empathy_model_key", "default_empathy_sample_model_key", "default_debrief_model_key",
];
const pinColumns = ["config_snapshot", "catalogue_version"];
const studentHidden = new Set([...personaColumns, ...groupColumns, ...organizationColumns, ...pinColumns]);

// Only the columns the caller actually supplied; an explicit null is kept (it means "inherit").
function pickProvided(body, columns) {
  return Object.fromEntries(columns.filter((column) => Object.hasOwn(body, column)).map((column) => [column, body[column]]));
}

// Returns an error message, or null when the supplied selection fields are acceptable.
function selectionError(fields) {
  if (Object.hasOwn(fields, "voice_settings")) {
    const settings = fields.voice_settings;
    if (settings !== null && (typeof settings !== "object" || Array.isArray(settings))) {
      return "voice_settings must be a JSON object or null.";
    }
  }
  const result = validateSelection(fields);
  return result.ok ? null : result.error;
}

// Rejects with 400 and the validator's message. Returns true when the response was written.
function rejectInvalidSelection(response, fields) {
  const error = selectionError(fields);
  if (error === null) return false;
  response.statusCode = 400;
  response.body = JSON.stringify({ error });
  return true;
}

// ", col = $n" fragments for the supplied columns; empty when none were supplied.
// Columns always come from the constant lists above, never from request data.
function assignments(sql, values) {
  return Object.entries(values).reduce((fragment, [column, value]) => sql`${fragment}, ${sql(column)} = ${
    column === "voice_settings" && value !== null ? sql.json(value) : value
  }`, sql``);
}

function fail(response, statusCode, error) {
  response.statusCode = statusCode;
  response.body = JSON.stringify({ error });
}

// Shared body of the group_model_settings routes; the caller has already authorized access to the group.
// Omitted fields stay unchanged, null inherits, and the merged judge and sample must still validate.
async function updateGroupSelection(sql, response, groupId, rawBody) {
  let body;
  try {
    body = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return fail(response, 400, "Request body must be valid JSON");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return fail(response, 400, "Request body must be a JSON object");
  const selection = pickProvided(body, groupColumns);
  if (Object.keys(selection).length === 0) {
    return fail(response, 400, `Provide at least one of ${groupColumns.join(", ")}`);
  }
  if (rejectInvalidSelection(response, selection)) return;
  const [stored] = await sql`
    SELECT empathy_model_key, empathy_sample_model_key FROM "simulation_groups"
    WHERE simulation_group_id = ${groupId};
  `;
  if (!stored) return fail(response, 404, "Simulation group not found");
  const merged = { ...stored, ...selection };
  if (rejectInvalidSelection(response, {
    empathy_model_key: merged.empathy_model_key, empathy_sample_model_key: merged.empathy_sample_model_key,
  })) return;
  const [updated] = await sql`
    UPDATE "simulation_groups"
    SET simulation_group_id = simulation_group_id${assignments(sql, selection)}
    WHERE simulation_group_id = ${groupId}
    RETURNING simulation_group_id, empathy_model_key, empathy_sample_model_key, debrief_model_key;
  `;
  if (!updated) return fail(response, 404, "Simulation group not found");
  response.statusCode = 200;
  response.body = JSON.stringify(updated);
}

const jsonOrNull = (sql, value) => (value == null ? null : sql.json(value));

function withoutModelFields(row) {
  if (Array.isArray(row)) return row.map(withoutModelFields);
  if (row === null || typeof row !== "object") return row;
  return Object.fromEntries(Object.entries(row).filter(([column]) => !studentHidden.has(column)));
}

module.exports = {
  personaColumns, groupColumns, organizationColumns,
  pickProvided, selectionError, rejectInvalidSelection, assignments, updateGroupSelection, jsonOrNull, withoutModelFields,
};
