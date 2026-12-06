const fs = require('node:fs');
const path = require('node:path');
const {
  CATALOGUE_VERSION, ModelSelectionError, listForRole, voiceOptions, validateSelection, resolveSelectionSql, pinSnapshot,
  personaVoiceIds, effectiveEmpathyPairError,
} = require('../shared/modelCatalogue');

const SONNET = 'claude-sonnet-4-6';
const HAIKU = 'claude-haiku-5-5';
const SONIC = 'nova-2-sonic';

test('Lambda JSON is a byte-identical copy of the canonical catalogue', () => {
  const mirror = path.join(__dirname, '../shared/modelCatalogue.json');
  const canonical = path.join(__dirname, '../../../shared/models/catalogue.json');
  expect(fs.readFileSync(mirror).equals(fs.readFileSync(canonical))).toBe(true);
});

test('effectiveEmpathyPairError resolves layers before the catalogue default', () => {
  expect(effectiveEmpathyPairError({judge: SONNET})).toMatch(/must differ/);
  expect(effectiveEmpathyPairError({judge: null}, {sample: HAIKU})).toMatch(/must differ/);
  expect(effectiveEmpathyPairError({judge: HAIKU}, {judge: SONNET})).toBeNull();
  expect(effectiveEmpathyPairError({}, {})).toBeNull();
});

test('instructors only see enabled models and public fields', () => {
  const admin = listForRole('admin');
  const instructor = listForRole('instructor');
  expect(admin.defaults.base).toBe(SONNET);
  expect(admin.models.find(({key}) => key === 'llama3-70b')).toMatchObject({
    enabled: false, disabled_reason: expect.stringMatching(/not yet qualified/i),
  });
  expect(instructor.defaults).toEqual(admin.defaults);
  expect(instructor.models.map(({key}) => key)).toEqual(admin.models.filter(m => m.enabled).map(m => m.key));
  for (const model of instructor.models) {
    expect(Object.keys(model).sort()).toEqual(['capabilities', 'key', 'label', 'modality', 'purposes']);
  }
  expect(() => listForRole('student')).toThrow(ModelSelectionError);
});

test.each([
  {},
  {base_model_key: null, empathy_model_key: null, empathy_sample_model_key: undefined},
  {base_model_key: SONNET, voice_module_key: 'voice_llm', voice_model_key: SONIC},
  {voice_module_key: 'voice_tts', voice_model_key: null},
  {empathy_model_key: HAIKU, empathy_sample_model_key: SONNET, debrief_model_key: SONNET},
  {default_empathy_model_key: HAIKU, default_empathy_sample_model_key: SONNET},
])('accepts valid settings and inheritance: %j', fields => {
  expect(validateSelection(fields)).toEqual({ok: true});
});

test.each([
  [{base_model_key: ''}, /not recognized/],
  [{base_model_key: '__proto__'}, /not recognized/],
  [{base_model_key: 'llama3-70b'}, /disabled/],
  [{base_model_key: HAIKU}, /not available for this purpose/],
  [{voice_model_key: SONNET}, /not available for this purpose/],
  [{voice_module_key: 'other'}, /voice module/],
  [{voice_module_key: '__proto__'}, /voice module/],
  [{voice_model_key: 'nova-2-5-sonic'}, /disabled/],
  [{voice_module_key: 'voice_llm', voice_model_key: 'no-such-model'}, /not recognized/],
  [{voice_module_key: 'voice_tts', voice_model_key: SONIC}, /does not use a speech model/],
  [{empathy_model_key: HAIKU, empathy_sample_model_key: HAIKU}, /must differ/],
  [{default_empathy_model_key: HAIKU, default_empathy_sample_model_key: HAIKU}, /must differ/],
])('rejects invalid settings: %j', (fields, error) => {
  expect(validateSelection(fields)).toEqual({ok: false, status: 400, error: expect.stringMatching(error)});
});

test('voice options come only from the catalogue: labelled modules and their enabled models', () => {
  const catalogue = JSON.parse(fs.readFileSync(path.join(__dirname, '../shared/modelCatalogue.json'), 'utf8'));
  const options = voiceOptions();
  expect(options.default_voice_module).toBe(catalogue.default_voice_module);
  expect(options.modules.map(({key}) => key)).toEqual(Object.keys(catalogue.voice_modules));
  for (const module of options.modules) {
    const spec = catalogue.voice_modules[module.key];
    expect(module.label).toBe(spec.label);
    expect(module.needs_model).toBe(spec.model_purpose !== null);
    const expected = spec.model_purpose === null ? [] : Object.entries(catalogue.models)
      .filter(([, entry]) => entry.enabled && entry.purposes.includes(spec.model_purpose));
    expect(module.models.map(({key}) => key)).toEqual(expected.map(([key]) => key));
    expect(module.default_model).toBe(spec.model_purpose === null ? null : catalogue.defaults[spec.model_purpose]);
    for (const model of module.models) {
      expect(Object.keys(model).sort()).toEqual(['key', 'label', 'voice_ids']);
    }
  }
  const sonic = options.modules.flatMap(({models}) => models).find(({key}) => key === SONIC);
  expect(sonic.voice_ids).toEqual(catalogue.models[SONIC].voice_ids);
  expect(JSON.stringify(options)).not.toContain('nova-2-5-sonic');
});

test('resolves parameterized context and pins the same shape as Python', async () => {
  const sql = jest.fn().mockResolvedValue([{
    base_model_key: SONNET,
    default_base_model_key: 'ignored-because-persona-overrides',
    default_empathy_model_key: HAIKU,
    voice_module_key: 'voice_tts',
    voice_model_key: SONIC,
  }]);
  const result = await resolveSelectionSql(sql, {persona_id: 'p', group_id: 'g'});
  expect(sql).toHaveBeenCalledTimes(1);
  expect(sql).toHaveBeenCalledWith(expect.any(Array), 'p', 'g');
  expect(result.models).toMatchObject({matching: SONNET, analytics: 'nova-lite'});
  expect(pinSnapshot(result)).toEqual({
    catalogue_version: CATALOGUE_VERSION,
    models: {base: SONNET, debrief: SONNET, empathy_judge: HAIKU, empathy_sample: SONNET},
    voice: {module: 'voice_tts', model: null},
    output_guardrail: true,
  });
});

test.each([
  [{persona_output_guardrail: false, group_output_guardrail: true, default_output_guardrail: true}, false],
  [{group_output_guardrail: false, default_output_guardrail: true}, false],
  [{default_output_guardrail: false}, false],
  [{group_output_guardrail: true, default_output_guardrail: false}, true],
  [{}, true],
])('resolves the output filter persona, group, organization, catalogue: %j', async (fields, expected) => {
  const sql = jest.fn().mockResolvedValue([fields]);
  const result = await resolveSelectionSql(sql);
  expect(result.output_guardrail).toBe(expected);
  expect(pinSnapshot(result).output_guardrail).toBe(expected);
});

test.each([undefined, null, 'true', 1])('pinSnapshot rejects a non-boolean output filter: %j', (value) => {
  const selection = {
    models: {base: SONNET, debrief: SONNET, empathy_judge: HAIKU, empathy_sample: SONNET},
    voice: {module: 'voice_tts', model: null},
    output_guardrail: value,
  };
  expect(() => pinSnapshot(selection)).toThrow(ModelSelectionError);
  expect(() => pinSnapshot({...selection, output_guardrail: false})).not.toThrow();
});

test('lists the deployment output filter default for both roles', () => {
  const catalogue = JSON.parse(fs.readFileSync(path.join(__dirname, '../shared/modelCatalogue.json'), 'utf8'));
  for (const role of ['admin', 'instructor']) {
    expect(listForRole(role).output_guardrail_default).toBe(catalogue.output_guardrail_default);
  }
});

test('uses native voice by default and rejects selected invalid keys without falling back', async () => {
  const sql = jest.fn()
    .mockResolvedValueOnce([{}])
    .mockResolvedValueOnce([{empathy_sample_model_key: HAIKU}])
    .mockResolvedValueOnce([{default_debrief_model_key: 'nova-2-lite'}])
    .mockResolvedValueOnce([]);
  expect((await resolveSelectionSql(sql)).voice).toEqual({module: 'voice_llm', model: SONIC});
  await expect(resolveSelectionSql(sql)).rejects.toThrow(/must differ/);
  await expect(resolveSelectionSql(sql)).rejects.toThrow(/disabled/);
  await expect(resolveSelectionSql(sql)).rejects.toThrow(/context/);
});

test('persona voices are the voices of the enabled speech models, without duplicates', () => {
  const catalogue = JSON.parse(fs.readFileSync(path.join(__dirname, '../shared/modelCatalogue.json'), 'utf8'));
  const expected = new Set(Object.values(catalogue.models).filter(m => m.enabled).flatMap(m => m.voice_ids || []));
  const ids = personaVoiceIds();
  expect(new Set(ids)).toEqual(expected);
  expect(ids.length).toBe(expected.size);
  for (const id of ['tiffany', 'matthew', 'amy', 'olivia', 'kiara', 'arjun', 'lupe', 'carlos']) expect(ids).toContain(id);
});
