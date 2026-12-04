const catalogue = require('./modelCatalogue.json');
const {version: CATALOGUE_VERSION, defaults, models} = catalogue;

const pinnedFields = {
  base: 'base_model_key',
  debrief: 'debrief_model_key',
  empathy_judge: 'empathy_model_key',
  empathy_sample: 'empathy_sample_model_key',
};
const distinctError = 'Empathy judge and sample models must differ.';

class ModelSelectionError extends Error {}

function requireModel(key, purpose) {
  if (typeof key !== 'string' || !Object.hasOwn(models, key)) {
    throw new ModelSelectionError('Selected model is not recognized.');
  }
  const entry = models[key];
  if (!entry.enabled) throw new ModelSelectionError('Selected model is disabled.');
  if (!entry.purposes.includes(purpose)) {
    throw new ModelSelectionError('Selected model is not available for this purpose.');
  }
}

function requireVoiceModule(module) {
  if (module !== 'voice_llm' && module !== 'voice_tts') {
    throw new ModelSelectionError('Selected voice module is not recognized.');
  }
}

function listForRole(role) {
  if (role !== 'admin' && role !== 'instructor') {
    throw new ModelSelectionError('Model catalogue is not available for this role.');
  }
  const entries = Object.entries(models);
  if (role === 'admin') {
    return structuredClone({
      catalogue_version: CATALOGUE_VERSION,
      defaults,
      models: entries.map(([key, entry]) => ({key, ...entry})),
    });
  }
  return {
    catalogue_version: CATALOGUE_VERSION,
    models: entries.filter(([, entry]) => entry.enabled)
      .map(([key, {label, modality, purposes, capabilities}]) => ({
        key, label, modality, purposes: [...purposes], capabilities: {...capabilities},
      })),
  };
}

function checkDistinctKeys(judge, sample) {
  if (judge != null && judge === sample) throw new ModelSelectionError(distinctError);
}

function validateSelection(fields) {
  try {
    for (const prefix of ['', 'default_']) {
      checkDistinctKeys(fields[`${prefix}empathy_model_key`], fields[`${prefix}empathy_sample_model_key`]);
      for (const [purpose, field] of Object.entries(pinnedFields)) {
        const key = fields[`${prefix}${field}`];
        if (key != null) requireModel(key, purpose);
      }
    }
    if (fields.voice_module_key != null) requireVoiceModule(fields.voice_module_key);
    if (fields.voice_model_key != null) {
      if (fields.voice_module_key === 'voice_tts') {
        throw new ModelSelectionError('voice_tts does not use a speech model; send voice_model_key: null.');
      }
      requireModel(fields.voice_model_key, 'voice_llm');
    }
    return {ok: true};
  } catch (error) {
    if (!(error instanceof ModelSelectionError)) throw error;
    return {ok: false, status: 400, error: error.message};
  }
}

// SQL is the postgres.js tag from the caller's authorized transaction.
async function resolveSelectionSql(sql, {persona_id = null, group_id = null} = {}) {
  const [fields] = await sql`
    WITH requested AS (SELECT ${persona_id}::uuid AS persona_id, ${group_id}::uuid AS group_id)
    SELECT p.base_model_key, o.default_base_model_key,
           g.debrief_model_key, o.default_debrief_model_key,
           g.empathy_model_key, o.default_empathy_model_key,
           g.empathy_sample_model_key, o.default_empathy_sample_model_key,
           p.voice_module_key, p.voice_model_key
    FROM requested r
    LEFT JOIN personas p ON p.persona_id = r.persona_id
    LEFT JOIN simulation_groups g ON g.simulation_group_id = COALESCE(r.group_id, p.simulation_group_id)
    LEFT JOIN organizations o ON o.organization_id = g.organization_id
    WHERE (r.persona_id IS NULL OR p.persona_id IS NOT NULL)
      AND (r.group_id IS NULL OR g.simulation_group_id IS NOT NULL)
      AND (p.persona_id IS NULL OR p.simulation_group_id = g.simulation_group_id)
  `;
  if (!fields) throw new ModelSelectionError('Model configuration context was not found or does not match.');
  const selected = Object.fromEntries(Object.entries(pinnedFields).map(([purpose, field]) => [
    purpose, fields[field] ?? fields[`default_${field}`] ?? defaults[purpose],
  ]));
  const module = fields.voice_module_key ?? 'voice_llm';
  const voice = {module, model: module === 'voice_llm' ? fields.voice_model_key ?? defaults.voice_llm : null};
  pinSnapshot({models: selected, voice});
  return {models: {...selected, matching: defaults.matching, analytics: defaults.analytics}, voice};
}

function pinSnapshot(selection) {
  const models = Object.fromEntries(Object.keys(pinnedFields).map(purpose => [purpose, selection.models[purpose]]));
  checkDistinctKeys(models.empathy_judge, models.empathy_sample);
  for (const [purpose, key] of Object.entries(models)) requireModel(key, purpose);
  const {module, model} = selection.voice;
  requireVoiceModule(module);
  if (module === 'voice_llm') requireModel(model, 'voice_llm');
  else if (model !== null) throw new ModelSelectionError('Text-to-speech does not use a speech model.');
  return {catalogue_version: CATALOGUE_VERSION, models, voice: {module, model}};
}

module.exports = {
  CATALOGUE_VERSION, ModelSelectionError, listForRole, validateSelection, resolveSelectionSql, pinSnapshot,
};
