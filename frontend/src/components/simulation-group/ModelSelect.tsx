import { useId } from 'react';
import { UI_COLORS } from '@/lib/colors';
import { modelSelectState, type InheritSource, type ModelCatalogue } from '@/lib/model-options';

interface ModelSelectProps {
  label: string;
  catalogue: ModelCatalogue;
  purpose: string;
  /** Stored key; an empty string inherits. */
  value: string;
  onChange: (key: string) => void;
  disabled?: boolean;
  /** What Inherit resolves to here; omitted means the organization default is not visible on this screen. */
  inherit?: InheritSource;
}

const selectStyle = {
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: UI_COLORS.border.default,
  backgroundColor: UI_COLORS.background.white,
  outlineColor: UI_COLORS.border.medium,
} as const;

export function ModelSelect({ label, catalogue, purpose, value, onChange, disabled, inherit }: ModelSelectProps) {
  const id = useId();
  const { options, warning } = modelSelectState(catalogue, purpose, value, inherit);
  const warningId = `${id}-warning`;

  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium mb-2" style={{ color: UI_COLORS.text.body }}>
        {label}
      </label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        aria-invalid={warning ? true : undefined}
        aria-describedby={warning ? warningId : undefined}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3 py-3 rounded-lg text-base focus:outline-none focus:ring-2"
        style={selectStyle}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>
        ))}
      </select>
      {warning && (
        <p id={warningId} role="alert" className="text-xs mt-1" style={{ color: UI_COLORS.status.error }}>{warning}</p>
      )}
    </div>
  );
}

export function ModelSelectsUnavailable() {
  return (
    <p role="alert" className="text-sm" style={{ color: UI_COLORS.status.error }}>
      Model options could not be loaded. The current model selections will be left unchanged.
    </p>
  );
}
