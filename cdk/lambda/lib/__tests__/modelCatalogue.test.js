const fs = require('node:fs');
const path = require('node:path');
const {
  CATALOGUE_VERSION, ModelSelectionError, listForRole, validateSelection, resolveSelectionSql, pinSnapshot,
} = require('../shared/modelCatalogue');

const SONNET = 'claude-sonnet-4-6';
const HAIKU = 'claude-haiku-5-5';
const SONIC = 'nova-2-sonic';

test('Lambda JSON is a byte-identical copy of the canonical catalogue', () => {
  const mirror = path.join(__dirname, '../shared/modelCatalogue.json');
  const canonical = path.join(__dirname, '../../../shared/models/catalogue.json');
  expect(fs.readFileSync(mirror).equals(fs.readFileSync(canonical))).toBe(true);
});

test('instructors only see enabled models and public fields', () => {
  const admin = listForRole('admin');
  const instructor = listForRole('instructor');
  expect(admin.defaults.base).toBe(SONNET);
  expect(admin.models.find(({key}) => key === 'llama3-70b')).toMatchObject({
    enabled: false, disabled_reason: expect.stringMatching(/not yet qualified/i),
  });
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
  [{empathy_model_key: HAIKU, empathy_sample_model_key: HAIKU}, /must differ/],
  [{default_empathy_model_key: HAIKU, default_empathy_sample_model_key: HAIKU}, /must differ/],
])('rejects invalid settings: %j', (fields, error) => {
  expect(validateSelection(fields)).toEqual({ok: false, status: 400, error: expect.stringMatching(error)});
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
  });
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
