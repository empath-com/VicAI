import { INHERIT } from '@/lib/voice-options';
import { effectiveJudgeSampleError, keyToWire, PURPOSE_FIELDS, type ModelPurpose } from '@/lib/model-options';
import type { OrganizationModelDefaults } from '@/services/adminApiService';

export type OrganizationDefaultField = `default_${typeof PURPOSE_FIELDS[ModelPurpose]}`;
export type OrganizationDefaultsForm = Record<OrganizationDefaultField, string>;

export const ORGANIZATION_PURPOSES: { purpose: ModelPurpose; label: string }[] = [
  { purpose: 'base', label: 'Text model' },
  { purpose: 'empathy_judge', label: 'Empathy judge' },
  { purpose: 'empathy_sample', label: 'Empathy sample' },
  { purpose: 'debrief', label: 'Debrief' },
];

export const organizationDefaultField = (purpose: ModelPurpose) => `default_${PURPOSE_FIELDS[purpose]}` as OrganizationDefaultField;

export const emptyOrganizationDefaults = (): OrganizationDefaultsForm =>
  Object.fromEntries(ORGANIZATION_PURPOSES.map(({ purpose }) => [organizationDefaultField(purpose), INHERIT])) as OrganizationDefaultsForm;

export const organizationDefaultsToForm = (org: OrganizationModelDefaults): OrganizationDefaultsForm => {
  const form = emptyOrganizationDefaults();
  for (const field of Object.keys(form) as OrganizationDefaultField[]) form[field] = org[field] ?? INHERIT;
  return form;
};

/** Wire values for the given fields; inherit is null. */
export const organizationDefaultsPayload = (
  form: OrganizationDefaultsForm,
  fields: OrganizationDefaultField[] = Object.keys(form) as OrganizationDefaultField[],
): OrganizationModelDefaults => Object.fromEntries(fields.map((field) => [field, keyToWire(form[field])]));

/** Inherit resolves straight to the catalogue default for an organization. */
export const organizationDefaultsConflict = (
  form: OrganizationDefaultsForm,
  catalogueDefaults?: Record<string, string>,
): string | null =>
  effectiveJudgeSampleError(catalogueDefaults, form.default_empathy_model_key, form.default_empathy_sample_model_key);
