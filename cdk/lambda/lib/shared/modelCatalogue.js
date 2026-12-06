const catalogue = require('./modelCatalogue.json');
const {version: CATALOGUE_VERSION, defaults, models, voice_modules: voiceModules, default_voice_module: defaultVoiceModule, output_guardrail_default: outputGuardrailDefault} = catalogue;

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

// The model purpose a module's model is chosen for, or null when the module takes no model.
function voiceModelPurpose(module) {
  if (typeof module !== 'string' || !Object.hasOwn(voiceModules, module)) {
    throw new ModelSelectionError('Selected voice module is not recognized.');
  }
  return voiceModules[module].model_purpose;
}

function requireVoiceModel(module, key) {
  const purpose = voiceModelPurpose(module);
  if (purpose === null) {
    if (key != null) throw new ModelSelectionError('This voice module does not use a speech model; send voice_model_key: null.');
    return;
  }
  requireModel(key, purpose);
}

// Voice modules and, per module, the enabled models for its purpose; everything comes from the catalogue.
function voiceOptions() {
  return {
    default_voice_module: defaultVoiceModule,
    modules: Object.entries(voiceModules).map(([key, {label, model_purpose: purpose}]) => ({
      key,
      label,
      needs_model: purpose !== null,
      default_model: purpose === null ? null : defaults[purpose],
      models: purpose === null ? [] : Object.entries(models)
        .filter(([, entry]) => entry.enabled && entry.purposes.includes(purpose))
        .map(([modelKey, entry]) => ({key: modelKey, label: entry.label, voice_ids: [...(entry.voice_ids ?? [])]})),
    })),
  };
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
      output_guardrail_default: outputGuardrailDefault,
      models: entries.map(([key, entry]) => ({key, ...entry})),
    });
  }
  return {
    catalogue_version: CATALOGUE_VERSION,
    defaults: {...defaults},
    output_guardrail_default: outputGuardrailDefault,
    models: entries.filter(([, entry]) => entry.enabled)
      .map(([key, {label, modality, purposes, capabilities}]) => ({
        key, label, modality, purposes: [...purposes], capabilities: {...capabilities},
      })),
  };
}

function checkDistinctKeys(judge, sample) {
  if (judge != null && judge === sample) throw new ModelSelectionError(distinctError);
}

// Judge and sample as the resolver would pick them: the first layer ({judge, sample}, highest priority first)
// that sets a key wins, then the catalogue default. Returns an error message when they would collide.
function effectiveEmpathyPairError(...layers) {
  const pick = (field, purpose) => layers.find((layer) => layer[field] != null)?.[field] ?? defaults[purpose];
  return pick('judge', 'empathy_judge') === pick('sample', 'empathy_sample') ? distinctError : null;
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
    if (fields.voice_module_key != null) voiceModelPurpose(fields.voice_module_key);
    if (fields.voice_model_key != null) {
      requireVoiceModel(fields.voice_module_key ?? defaultVoiceModule, fields.voice_model_key);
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
           p.voice_module_key, p.voice_model_key,
           p.output_guardrail AS persona_output_guardrail, g.output_guardrail AS group_output_guardrail,
           o.default_output_guardrail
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
  const module = fields.voice_module_key ?? defaultVoiceModule;
  const purpose = voiceModelPurpose(module);
  const voice = {module, model: purpose === null ? null : fields.voice_model_key ?? defaults[purpose]};
  const outputGuardrail = fields.persona_output_guardrail ?? fields.group_output_guardrail
    ?? fields.default_output_guardrail ?? outputGuardrailDefault;
  pinSnapshot({models: selected, voice, output_guardrail: outputGuardrail});
  return {models: {...selected, matching: defaults.matching, analytics: defaults.analytics}, voice, output_guardrail: outputGuardrail};
}

function pinSnapshot(selection) {
  if (typeof selection.output_guardrail !== 'boolean') {
    throw new ModelSelectionError('Output filter setting must be true or false.');
  }
  const models = Object.fromEntries(Object.keys(pinnedFields).map(purpose => [purpose, selection.models[purpose]]));
  checkDistinctKeys(models.empathy_judge, models.empathy_sample);
  for (const [purpose, key] of Object.entries(models)) requireModel(key, purpose);
  const {module, model} = selection.voice;
  if (voiceModelPurpose(module) === null && model !== null) {
    throw new ModelSelectionError('This voice module does not use a speech model.');
  }
  requireVoiceModel(module, model);
  return {catalogue_version: CATALOGUE_VERSION, models, voice: {module, model}, output_guardrail: selection.output_guardrail};
}

/** Voice IDs a persona may use: every voice offered by an enabled speech model, in catalogue order. */
function personaVoiceIds() {
  const ids = [];
  for (const model of Object.values(models)) {
    if (!model.enabled) continue;
    for (const id of model.voice_ids || []) if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

module.exports = {
  CATALOGUE_VERSION, ModelSelectionError, listForRole, voiceOptions, validateSelection, effectiveEmpathyPairError, resolveSelectionSql, pinSnapshot,
  personaVoiceIds,
};
