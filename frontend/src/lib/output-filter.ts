import { INHERIT, type SelectOption } from '@/lib/voice-options';

export const OUTPUT_FILTER_ON = 'on';
export const OUTPUT_FILTER_OFF = 'off';

export const OUTPUT_FILTER_HINT =
  "Screens the patient's replies and replaces any that the guardrail blocks. Applies to chats started after saving; chats already started keep their setting.";

/**
 * What Default resolves to for a select. `organization` carries the organization setting where the screen has it
 * (null when unset); `unknown` is for screens that cannot see the levels above, so the label says so.
 */
export type OutputFilterSource =
  | { kind: 'catalogue' }
  | { kind: 'organization'; value: boolean | null }
  | { kind: 'group'; group: boolean | null; organization: boolean | null | undefined }
  | { kind: 'unknown' };

/** Form value for a stored setting: Default is the empty string. */
export const outputFilterToForm = (value: boolean | null | undefined): string =>
  value === true ? OUTPUT_FILTER_ON : value === false ? OUTPUT_FILTER_OFF : INHERIT;

/** Wire value for a select: Default is stored as null. */
export const outputFilterToWire = (value: string): boolean | null =>
  value === OUTPUT_FILTER_ON ? true : value === OUTPUT_FILTER_OFF ? false : null;

const onOff = (value: boolean) => (value ? 'On' : 'Off');

/**
 * The request fragment for a save: nothing when the form still holds what the server stores, otherwise the wire
 * value (Off = false, Default = null). A stored value of undefined is a persona not yet created, which always sends it.
 */
export const outputFilterWrite = (form: string, stored: string | undefined): { output_guardrail?: boolean | null } =>
  stored !== undefined && stored === form ? {} : { output_guardrail: outputFilterToWire(form) };

function defaultLabel(catalogueDefault: boolean | undefined, source: OutputFilterSource): string {
  const catalogueText = catalogueDefault === undefined ? 'catalogue default' : `catalogue default: ${onOff(catalogueDefault)}`;
  if (source.kind === 'organization' && source.value !== null) return `Default (organization default: ${onOff(source.value)})`;
  if (source.kind === 'organization') return `Default (${catalogueText})`;
  if (source.kind === 'catalogue') return `Default (${catalogueText})`;
  if (source.kind === 'group') {
    if (source.group !== null) return `Default (group setting: ${onOff(source.group)})`;
    if (source.organization === undefined) return `Default (organization default if set, otherwise ${catalogueText})`;
    if (source.organization !== null) return `Default (organization default: ${onOff(source.organization)})`;
    return `Default (${catalogueText})`;
  }
  return `Default (group or organization setting if set, otherwise ${catalogueText})`;
}

export function outputFilterOptions(catalogueDefault: boolean | undefined, source: OutputFilterSource): SelectOption[] {
  return [
    { value: INHERIT, label: defaultLabel(catalogueDefault, source) },
    { value: OUTPUT_FILTER_ON, label: 'On' },
    { value: OUTPUT_FILTER_OFF, label: 'Off' },
  ];
}
