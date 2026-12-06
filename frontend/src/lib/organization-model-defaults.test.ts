import { describe, expect, it } from 'vitest';
import {
  emptyOrganizationDefaults,
  organizationDefaultsConflict,
  organizationDefaultsPayload,
  organizationDefaultsToForm,
} from './organization-model-defaults';

const defaults = { empathy_judge: 'j', empathy_sample: 's' };

describe('organization model defaults', () => {
  it('maps stored nulls and missing fields to inherit', () => {
    expect(organizationDefaultsToForm({ default_base_model_key: 'x', default_debrief_model_key: null })).toEqual({
      ...emptyOrganizationDefaults(),
      default_base_model_key: 'x',
    });
  });

  it('sends inherit as null and only the requested fields', () => {
    const form = { ...emptyOrganizationDefaults(), default_base_model_key: 'x' };
    expect(organizationDefaultsPayload(form, ['default_base_model_key', 'default_debrief_model_key']))
      .toEqual({ default_base_model_key: 'x', default_debrief_model_key: null });
  });

  it('maps the output filter between booleans and form values', () => {
    expect(organizationDefaultsToForm({ default_output_guardrail: false }).default_output_guardrail).toBe('off');
    expect(organizationDefaultsToForm({ default_output_guardrail: true }).default_output_guardrail).toBe('on');
    expect(organizationDefaultsToForm({ default_output_guardrail: null }).default_output_guardrail).toBe('');
    const form = { ...emptyOrganizationDefaults(), default_output_guardrail: 'off' };
    expect(organizationDefaultsPayload(form, ['default_output_guardrail'])).toEqual({ default_output_guardrail: false });
    expect(organizationDefaultsPayload(emptyOrganizationDefaults(), ['default_output_guardrail'])).toEqual({ default_output_guardrail: null });
  });

  it('rejects a judge or sample that equals what the other inherits from the catalogue', () => {
    const form = emptyOrganizationDefaults();
    expect(organizationDefaultsConflict(form, defaults)).toBeNull();
    expect(organizationDefaultsConflict({ ...form, default_empathy_model_key: 's' }, defaults)).toMatch(/must differ/);
    expect(organizationDefaultsConflict({ ...form, default_empathy_sample_model_key: 'j' }, defaults)).toMatch(/must differ/);
    expect(organizationDefaultsConflict({ ...form, default_empathy_model_key: 'x' }, defaults)).toBeNull();
  });
});
