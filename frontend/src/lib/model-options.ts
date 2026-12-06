import { INHERIT, type SelectOption } from '@/lib/voice-options';

/**
 * Text-model choices as GET /instructor/model_catalogue and GET /admin/model_catalogue return them.
 * Nothing here names a model or purpose, so a new one appears without frontend changes.
 * Instructors receive enabled models only; admins also receive disabled ones with `enabled` and `disabled_reason`.
 */
export interface CatalogueModel {
  key: string;
  label: string;
  purposes: string[];
  enabled?: boolean;
  disabled_reason?: string;
}

export interface ModelCatalogue {
  catalogue_version: string;
  defaults?: Record<string, string>;
  /** Whether the output filter is on when no persona, group or organization chooses. */
  output_guardrail_default?: boolean;
  models: CatalogueModel[];
}

export interface ModelSelectOption extends SelectOption {
  disabled?: boolean;
  /** The stored key is no longer offered for the purpose. */
  unavailable?: boolean;
}

export interface ModelSelectState {
  options: ModelSelectOption[];
  /** Set when the stored key is not an offered choice; the select keeps showing it. */
  warning: string | null;
}

/**
 * What Inherit resolves to for a select. `organization` carries the organization default when it is known to be
 * set; `unknown` is for screens that cannot see the organization default, so the label says so honestly.
 */
export type InheritSource =
  | { kind: 'catalogue' }
  | { kind: 'organization'; key: string }
  | { kind: 'unknown' };

/** Purpose to the field each route stores it in; organization defaults add the `default_` prefix. */
export const PURPOSE_FIELDS = {
  base: 'base_model_key',
  empathy_judge: 'empathy_model_key',
  empathy_sample: 'empathy_sample_model_key',
  debrief: 'debrief_model_key',
} as const;

export type ModelPurpose = keyof typeof PURPOSE_FIELDS;

const findModel = (catalogue: ModelCatalogue, key: string): CatalogueModel | undefined =>
  catalogue.models.find((model) => model.key === key);

const labelFor = (catalogue: ModelCatalogue, key: string | undefined): string =>
  key ? findModel(catalogue, key)?.label ?? key : 'none';

function inheritLabel(catalogue: ModelCatalogue, purpose: string, source: InheritSource): string {
  const catalogueLabel = labelFor(catalogue, catalogue.defaults?.[purpose]);
  if (source.kind === 'catalogue') return `Inherit (catalogue default: ${catalogueLabel})`;
  if (source.kind === 'organization') return `Inherit (organization default: ${labelFor(catalogue, source.key)})`;
  return `Inherit (organization default, or catalogue default ${catalogueLabel})`;
}

/**
 * Options for one purpose: an inherit entry (value ''), the models offered for the purpose, and, when the stored
 * key is not among the selectable ones, that key as a disabled unavailable current value with a warning.
 * Disabled models (admin catalogue) are listed but not selectable.
 */
export function modelSelectState(
  catalogue: ModelCatalogue,
  purpose: string,
  currentKey: string,
  inherit: InheritSource = { kind: 'unknown' },
): ModelSelectState {
  const forPurpose = catalogue.models.filter((model) => model.purposes.includes(purpose));
  const options: ModelSelectOption[] = [{ value: INHERIT, label: inheritLabel(catalogue, purpose, inherit) }];

  for (const model of forPurpose) {
    if (model.enabled === false) {
      const reason = model.disabled_reason ? `: ${model.disabled_reason}` : '';
      options.push({ value: model.key, label: `${model.label} (disabled${reason})`, disabled: true });
    } else {
      options.push({ value: model.key, label: model.label });
    }
  }

  const selectable = forPurpose.some((model) => model.key === currentKey && model.enabled !== false);
  if (currentKey === INHERIT || selectable) return { options, warning: null };

  // The reason comes from the full catalogue: a disabled model may no longer list the purpose.
  const stored = findModel(catalogue, currentKey);
  const shown = stored?.label ?? currentKey;
  const disabledReason = stored?.enabled === false && stored.disabled_reason ? `: ${stored.disabled_reason}` : '';
  const why = stored?.enabled === false ? `is disabled${disabledReason}` : 'is no longer offered for this purpose';
  const unavailable: ModelSelectOption = {
    value: currentKey, label: `${shown} (unavailable${disabledReason})`, unavailable: true, disabled: true,
  };
  // A disabled model is already listed; relabel that entry instead of duplicating the key.
  const index = options.findIndex((option) => option.value === currentKey);
  if (index >= 0) options[index] = unavailable;
  else options.splice(1, 0, unavailable);
  return {
    options,
    warning: `The saved model "${shown}" ${why}. Chats that pinned this model will fail, and changing this setting does not repair them; they need a new chat. Choose another model or inherit before saving.`,
  };
}

/** A form key with Inherit replaced by the first fallback that is set; stays Inherit when none is. */
export function resolveInherited(key: string, ...fallbacks: (string | null | undefined)[]): string {
  return key !== INHERIT ? key : fallbacks.find((fallback) => fallback) ?? INHERIT;
}

/** The server rejects equal judge and sample keys with 400; call this with keys already resolved through Inherit. */
export function distinctJudgeSampleError(judgeKey: string, sampleKey: string): string | null {
  return judgeKey !== INHERIT && judgeKey === sampleKey ? 'Empathy judge and sample models must differ.' : null;
}

/**
 * Judge/sample check on what the resolver would pick: Inherit falls back to the organization default when given,
 * then the catalogue default.
 */
export function effectiveJudgeSampleError(
  catalogueDefaults: Record<string, string> | undefined,
  judgeKey: string,
  sampleKey: string,
  organizationDefaults: { judge?: string | null; sample?: string | null } = {},
): string | null {
  return distinctJudgeSampleError(
    resolveInherited(judgeKey, organizationDefaults.judge, catalogueDefaults?.empathy_judge),
    resolveInherited(sampleKey, organizationDefaults.sample, catalogueDefaults?.empathy_sample),
  );
}

/**
 * Judge/sample check for a screen that may not know the organization defaults. Known (an object, whose defaults
 * may all be null): the full effective check is an error. Unknown (null or undefined): only explicitly equal keys
 * are an error; a collision predicted from catalogue defaults alone is an advisory and the server decides.
 */
export function judgeSampleCheck(
  catalogueDefaults: Record<string, string> | undefined,
  judgeKey: string,
  sampleKey: string,
  organizationDefaults: { judge?: string | null; sample?: string | null } | null | undefined,
): { error: string | null; advisory: string | null } {
  if (organizationDefaults) {
    return { error: effectiveJudgeSampleError(catalogueDefaults, judgeKey, sampleKey, organizationDefaults), advisory: null };
  }
  const error = distinctJudgeSampleError(judgeKey, sampleKey);
  if (error) return { error, advisory: null };
  const predicted = effectiveJudgeSampleError(catalogueDefaults, judgeKey, sampleKey);
  return {
    error: null,
    advisory: predicted && `${predicted} With the catalogue defaults these settings would collide; the organization default may differ, so the server will check when you save.`,
  };
}

/** Wire value for a select: inherit (empty) is stored as null. */
export const keyToWire = (key: string): string | null => (key === INHERIT ? null : key);
