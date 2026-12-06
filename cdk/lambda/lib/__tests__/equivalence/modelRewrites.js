// Trace rewrites for routes that gained model-selection columns. Requests that omit the
// new fields must write NULL, so inherited selection keeps working.
const personaColumns = ["base_model_key", "voice_module_key", "voice_model_key", "voice_settings", "output_guardrail"];
const groupColumns = ["empathy_model_key", "empathy_sample_model_key", "debrief_model_key", "output_guardrail"];
const organizationColumns = [
  "default_base_model_key", "default_empathy_model_key", "default_empathy_sample_model_key", "default_debrief_model_key",
  "default_output_guardrail",
];

// Appends the columns as NULL parameters to the INSERT into `table`.
const insertNullColumns = (table, columns) => (queries) => queries.map((query) => {
  if (!query.text.startsWith(`INSERT INTO "${table}"`)) return query;
  const first = query.params.length + 1;
  const placeholders = columns.map((_, index) => `$${first + index}`).join(", ");
  return {
    ...query,
    text: query.text
      .replace('"organizations" (name', '"organizations" ( name')
      .replace(/ ?\) VALUES \(/, `, ${columns.join(", ")} ) VALUES (`)
      .replace(" ) RETURNING", `, ${placeholders} ) RETURNING`),
    params: [...query.params, ...columns.map(() => null)],
  };
});

const addViewColumns = (queries) => queries.map((query) => ({
  ...query,
  text: query.text.replace("p.voice_id,", `p.voice_id, ${personaColumns.map((column) => `p.${column}`).join(", ")},`),
}));

module.exports = { personaColumns, groupColumns, organizationColumns, insertNullColumns, addViewColumns };
