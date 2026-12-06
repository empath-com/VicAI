import { describe, expect, it } from 'vitest';
import { outputFilterOptions, outputFilterToForm, outputFilterToWire, outputFilterWrite } from './output-filter';

describe('output filter', () => {
  it('round-trips true, false and null', () => {
    for (const value of [true, false, null]) expect(outputFilterToWire(outputFilterToForm(value))).toBe(value);
    expect(outputFilterToForm(undefined)).toBe('');
  });

  it('sends the output filter only when it changed: unchanged omitted, Off false, Default null', () => {
    expect(outputFilterWrite('', '')).toEqual({});
    expect(outputFilterWrite('on', 'on')).toEqual({});
    expect(outputFilterWrite('off', '')).toEqual({ output_guardrail: false });
    expect(outputFilterWrite('on', 'off')).toEqual({ output_guardrail: true });
    expect(outputFilterWrite('', 'off')).toEqual({ output_guardrail: null });
    // A persona not yet created has nothing stored, so Default is still sent.
    expect(outputFilterWrite('', undefined)).toEqual({ output_guardrail: null });
  });

  it('says what Default resolves to', () => {
    const label = (...args: Parameters<typeof outputFilterOptions>) => outputFilterOptions(...args)[0].label;
    expect(label(true, { kind: 'catalogue' })).toBe('Default (catalogue default: On)');
    expect(label(true, { kind: 'organization', value: false })).toBe('Default (organization default: Off)');
    expect(label(true, { kind: 'organization', value: null })).toBe('Default (catalogue default: On)');
    expect(label(false, { kind: 'unknown' })).toMatch(/group or organization setting if set.*catalogue default: Off/);
    expect(label(true, { kind: 'group', group: false, organization: true })).toBe('Default (group setting: Off)');
    expect(label(true, { kind: 'group', group: null, organization: false })).toBe('Default (organization default: Off)');
    expect(label(true, { kind: 'group', group: null, organization: null })).toBe('Default (catalogue default: On)');
    expect(label(true, { kind: 'group', group: null, organization: undefined })).toBe(
      'Default (organization default if set, otherwise catalogue default: On)',
    );
  });
});
