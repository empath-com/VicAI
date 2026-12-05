import { VALID_VOICE_IDS } from '@/lib/voice-constants';

/**
 * Selectable voice modules and models, exactly as GET /instructor/voice_options returns them from the
 * model catalogue. Nothing here names a module or model, so a new one appears without code changes.
 */
export interface VoiceModelOption {
  key: string;
  label: string;
  voice_ids: string[];
}

export interface VoiceModuleOption {
  key: string;
  label: string;
  needs_model: boolean;
  default_model: string | null;
  models: VoiceModelOption[];
}

export interface VoiceOptions {
  default_voice_module: string;
  modules: VoiceModuleOption[];
}

export interface SelectOption {
  value: string;
  label: string;
}

/** Persona selection as the write routes take it: null inherits, omitted fields stay unchanged. */
export interface VoiceSelectionPayload {
  voice_module_key: string | null;
  voice_model_key: string | null;
}

/** An empty string means "inherit" in the selects. */
export const INHERIT = '';

const findModule = (options: VoiceOptions, key: string): VoiceModuleOption | undefined =>
  options.modules.find((module) => module.key === key);

/** The module a persona resolves to: its own choice, else the catalogue default (resolver order). */
export function effectiveModule(options: VoiceOptions, moduleKey: string): VoiceModuleOption | undefined {
  return findModule(options, moduleKey || options.default_voice_module);
}

export function moduleSelectOptions(options: VoiceOptions): SelectOption[] {
  const fallback = findModule(options, options.default_voice_module);
  return [
    { value: INHERIT, label: `Inherit (default: ${fallback?.label ?? options.default_voice_module})` },
    ...options.modules.map((module) => ({ value: module.key, label: module.label })),
  ];
}

/** Model choices for the module a persona resolves to; empty when that module takes no model. */
export function modelSelectOptions(options: VoiceOptions, moduleKey: string): SelectOption[] {
  const module = effectiveModule(options, moduleKey);
  if (!module?.needs_model) return [];
  const fallback = module.models.find((model) => model.key === module.default_model);
  return [
    { value: INHERIT, label: `Inherit (default: ${fallback?.label ?? module.default_model ?? 'none'})` },
    ...module.models.map((model) => ({ value: model.key, label: model.label })),
  ];
}

/** A stored model that is not an enabled choice for the module (disabled since, or the module changed) is shown as inherit. */
export function reconcileModelKey(options: VoiceOptions, moduleKey: string, modelKey: string): string {
  const module = effectiveModule(options, moduleKey);
  return module?.needs_model && module.models.some((model) => model.key === modelKey) ? modelKey : INHERIT;
}

/** The model whose voices the persona picker should offer, or undefined for a module without one. */
function effectiveModel(options: VoiceOptions, moduleKey: string, modelKey: string): VoiceModelOption | undefined {
  const module = effectiveModule(options, moduleKey);
  if (!module?.needs_model) return undefined;
  return module.models.find((model) => model.key === (modelKey || module.default_model));
}

/**
 * Voice IDs the picker may offer. A module with a model offers that model's voices; a module without one
 * (its voices are resolved server-side) offers every voice the catalogue's voice models name.
 */
export function allowedVoiceIds(options: VoiceOptions, moduleKey: string, modelKey: string): string[] {
  const module = effectiveModule(options, moduleKey);
  if (!module) return [];
  if (module.needs_model) return effectiveModel(options, moduleKey, modelKey)?.voice_ids ?? [];
  return [...new Set(options.modules.flatMap((other) => other.models.flatMap((model) => model.voice_ids)))];
}

/** Allowed voices the picker can label; undefined until the options load (the picker then shows everything). */
export function pickerVoiceIds(options: VoiceOptions | null, moduleKey: string, modelKey: string): string[] | undefined {
  if (!options) return undefined;
  return allowedVoiceIds(options, moduleKey, modelKey).filter((id) => VALID_VOICE_IDS.has(id));
}

/** Wire values for the write routes; a module that takes no model always clears the stored model. */
export function selectionPayload(options: VoiceOptions, moduleKey: string, modelKey: string): VoiceSelectionPayload {
  const needsModel = effectiveModule(options, moduleKey)?.needs_model ?? false;
  return {
    voice_module_key: moduleKey || null,
    voice_model_key: needsModel ? reconcileModelKey(options, moduleKey, modelKey) || null : null,
  };
}
