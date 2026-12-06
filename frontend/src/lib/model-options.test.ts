import { describe, expect, it } from 'vitest';
import {
  distinctJudgeSampleError, effectiveJudgeSampleError, judgeSampleCheck, keyToWire, modelSelectState, resolveInherited, type ModelCatalogue,
} from './model-options';

const catalogue: ModelCatalogue = {
  catalogue_version: 'v1',
  defaults: { base: 'a', judge: 'c', empathy_judge: 'j', empathy_sample: 's' },
  models: [
    { key: 'a', label: 'Model A', purposes: ['base'], enabled: true },
    { key: 'b', label: 'Model B', purposes: ['base'], enabled: false, disabled_reason: 'Not qualified' },
    { key: 'c', label: 'Model C', purposes: ['judge'] },
  ],
};

describe('modelSelectState', () => {
  it('offers inherit with an honest label plus models for the purpose only', () => {
    const { options, warning } = modelSelectState(catalogue, 'base', '');
    expect(options.map((o) => o.value)).toEqual(['', 'a', 'b']);
    expect(options[0].label).toBe('Inherit (organization default, or catalogue default Model A)');
    expect(warning).toBeNull();
  });

  it('labels the inherited source when it is known', () => {
    expect(modelSelectState(catalogue, 'base', '', { kind: 'catalogue' }).options[0].label)
      .toBe('Inherit (catalogue default: Model A)');
    expect(modelSelectState(catalogue, 'base', '', { kind: 'organization', key: 'c' }).options[0].label)
      .toBe('Inherit (organization default: Model C)');
  });

  it('lists disabled models as unselectable with their reason', () => {
    const disabled = modelSelectState(catalogue, 'base', 'a').options.find((o) => o.value === 'b');
    expect(disabled).toMatchObject({ disabled: true });
    expect(disabled?.label).toContain('Not qualified');
  });

  it('keeps a stored disabled key as a disabled unavailable value with its reason and a warning', () => {
    const { options, warning } = modelSelectState(catalogue, 'base', 'b');
    expect(options.filter((o) => o.value === 'b')).toHaveLength(1);
    expect(options.find((o) => o.value === 'b')).toMatchObject({ unavailable: true, disabled: true });
    expect(options.find((o) => o.value === 'b')?.label).toContain('Not qualified');
    expect(warning).toMatch(/disabled: Not qualified/);
    expect(warning).toMatch(/Chats that pinned this model will fail/);
    expect(warning).toMatch(/does not repair them; they need a new chat/);
    expect(warning).not.toMatch(/are not affected/);
  });

  it('keeps a removed or repurposed stored key as a disabled unavailable value', () => {
    const removed = modelSelectState(catalogue, 'base', 'gone');
    expect(removed.options[1]).toMatchObject({ value: 'gone', unavailable: true, disabled: true });
    expect(removed.warning).toMatch(/gone/);
    const repurposed = modelSelectState(catalogue, 'base', 'c');
    expect(repurposed.warning).toMatch(/no longer offered/);
    expect(repurposed.options.find((o) => o.value === 'c')).toMatchObject({ disabled: true });
  });

  it('keeps the disable reason of a stored key that is disabled and no longer offered for the purpose', () => {
    const both: ModelCatalogue = {
      ...catalogue,
      models: [...catalogue.models, { key: 'd', label: 'Model D', purposes: ['judge'], enabled: false, disabled_reason: 'Retired' }],
    };
    const { options, warning } = modelSelectState(both, 'base', 'd');
    expect(options.find((o) => o.value === 'd')?.label).toBe('Model D (unavailable: Retired)');
    expect(warning).toMatch(/is disabled: Retired/);
  });

  it('falls back to the key when the default is not in the list, and to none without defaults', () => {
    const catalogueSource = { kind: 'catalogue' } as const;
    expect(modelSelectState({ ...catalogue, defaults: { base: 'zz' } }, 'base', '', catalogueSource).options[0].label)
      .toBe('Inherit (catalogue default: zz)');
    expect(modelSelectState({ ...catalogue, defaults: undefined }, 'base', '', catalogueSource).options[0].label)
      .toBe('Inherit (catalogue default: none)');
  });
});

describe('judge and sample check', () => {
  it('rejects equal explicit keys only', () => {
    expect(distinctJudgeSampleError('a', 'a')).toMatch(/must differ/);
    expect(distinctJudgeSampleError('', '')).toBeNull();
    expect(distinctJudgeSampleError('a', 'b')).toBeNull();
  });

  it('resolves inherit through the fallbacks in order', () => {
    expect(resolveInherited('x', 'org', 'cat')).toBe('x');
    expect(resolveInherited('', null, 'org', 'cat')).toBe('org');
    expect(resolveInherited('', undefined, null)).toBe('');
  });

  it('catches a key that equals what the other side inherits', () => {
    const defaults = catalogue.defaults;
    expect(effectiveJudgeSampleError(defaults, 'x', '')).toBeNull();
    expect(effectiveJudgeSampleError(defaults, 's', '')).toMatch(/must differ/);
    expect(effectiveJudgeSampleError(defaults, '', 'j')).toMatch(/must differ/);
    expect(effectiveJudgeSampleError(defaults, '', '')).toBeNull();
  });

  it('prefers the organization default over the catalogue default when inheriting', () => {
    const defaults = catalogue.defaults;
    expect(effectiveJudgeSampleError(defaults, '', 'k', { judge: 'k' })).toMatch(/must differ/);
    expect(effectiveJudgeSampleError(defaults, '', 'j', { judge: 'k' })).toBeNull();
    expect(effectiveJudgeSampleError(undefined, '', '')).toBeNull();
  });

  it('blocks only explicit equality when the organization defaults are unknown', () => {
    const defaults = catalogue.defaults;
    // Judge 's' with sample inherit is valid if the organization sample default differs from the catalogue's.
    expect(judgeSampleCheck(defaults, 's', '', undefined)).toEqual({ error: null, advisory: expect.stringMatching(/server will check/) });
    expect(judgeSampleCheck(defaults, '', 'j', null).error).toBeNull();
    expect(judgeSampleCheck(defaults, 's', 's', null).error).toMatch(/must differ/);
    expect(judgeSampleCheck(defaults, 'x', '', null)).toEqual({ error: null, advisory: null });
  });

  it('keeps the full check when the organization is loaded, including with null defaults', () => {
    const defaults = catalogue.defaults;
    expect(judgeSampleCheck(defaults, 's', '', { judge: null, sample: null })).toMatchObject({ error: expect.stringMatching(/must differ/), advisory: null });
    expect(judgeSampleCheck(defaults, 's', '', { judge: null, sample: 'k' })).toEqual({ error: null, advisory: null });
  });

  it('maps inherit to null on the wire', () => {
    expect(keyToWire('')).toBeNull();
    expect(keyToWire('a')).toBe('a');
  });
});
