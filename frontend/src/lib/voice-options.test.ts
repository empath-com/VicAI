import { describe, expect, it } from 'vitest';
import {
  allowedVoiceIds,
  effectiveModule,
  modelSelectOptions,
  moduleSelectOptions,
  pickerVoiceIds,
  reconcileModelKey,
  selectionPayload,
  type VoiceOptions,
} from './voice-options';

const options: VoiceOptions = {
  default_voice_module: 'speech',
  modules: [
    {
      key: 'speech',
      label: 'Speech mode',
      needs_model: true,
      default_model: 'm1',
      models: [
        { key: 'm1', label: 'Model One', voice_ids: ['ann', 'bob'] },
        { key: 'm2', label: 'Model Two', voice_ids: ['bob', 'cy'] },
      ],
    },
    { key: 'pipeline', label: 'Pipeline mode', needs_model: false, default_model: null, models: [] },
  ],
};

describe('module and model selects', () => {
  it('lists the catalogue modules after an inherit option naming the default', () => {
    expect(moduleSelectOptions(options)).toEqual([
      { value: '', label: 'Inherit (default: Speech mode)' },
      { value: 'speech', label: 'Speech mode' },
      { value: 'pipeline', label: 'Pipeline mode' },
    ]);
  });

  it('offers models for the resolved module, with the default named on inherit', () => {
    expect(modelSelectOptions(options, '')).toEqual([
      { value: '', label: 'Inherit (default: Model One)' },
      { value: 'm1', label: 'Model One' },
      { value: 'm2', label: 'Model Two' },
    ]);
    expect(modelSelectOptions(options, 'speech')).toHaveLength(3);
  });

  it('offers no model select for a module that takes none', () => {
    expect(modelSelectOptions(options, 'pipeline')).toEqual([]);
    expect(effectiveModule(options, 'pipeline')?.needs_model).toBe(false);
  });

  it('treats a stored model outside the module as inherit', () => {
    expect(reconcileModelKey(options, 'speech', 'm2')).toBe('m2');
    expect(reconcileModelKey(options, 'speech', 'gone')).toBe('');
    expect(reconcileModelKey(options, 'pipeline', 'm2')).toBe('');
  });
});

describe('allowedVoiceIds', () => {
  it('uses the selected model, or the module default when inheriting', () => {
    expect(allowedVoiceIds(options, 'speech', 'm2')).toEqual(['bob', 'cy']);
    expect(allowedVoiceIds(options, '', '')).toEqual(['ann', 'bob']);
  });

  it('offers every catalogue voice for a module without a model', () => {
    expect(allowedVoiceIds(options, 'pipeline', '')).toEqual(['ann', 'bob', 'cy']);
  });
});

describe('pickerVoiceIds', () => {
  const known: VoiceOptions = {
    default_voice_module: 'speech',
    modules: [{
      key: 'speech', label: 'Speech', needs_model: true, default_model: 'm1',
      models: [{ key: 'm1', label: 'M1', voice_ids: ['tiffany', 'matthew', 'unlabelled'] }],
    }],
  };

  it('drops voices the picker has no label for and is undefined before options load', () => {
    expect(pickerVoiceIds(known, '', '')).toEqual(['tiffany', 'matthew']);
    expect(pickerVoiceIds(null, '', '')).toBeUndefined();
  });
});

describe('selectionPayload', () => {
  it('sends null for inherited choices so the persona returns to inheritance', () => {
    expect(selectionPayload(options, '', '')).toEqual({ voice_module_key: null, voice_model_key: null });
  });

  it('sends the chosen pair', () => {
    expect(selectionPayload(options, 'speech', 'm2')).toEqual({ voice_module_key: 'speech', voice_model_key: 'm2' });
  });

  it('clears the model when the module takes none', () => {
    expect(selectionPayload(options, 'pipeline', 'm2')).toEqual({ voice_module_key: 'pipeline', voice_model_key: null });
  });
});
