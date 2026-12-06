import { useId } from 'react';
import { UI_COLORS } from '@/lib/colors';
import { OUTPUT_FILTER_HINT, outputFilterOptions, type OutputFilterSource } from '@/lib/output-filter';

interface OutputFilterSelectProps {
  /** '' is Default, otherwise 'on' or 'off'. */
  value: string;
  onChange: (value: string) => void;
  catalogueDefault: boolean | undefined;
  source: OutputFilterSource;
  disabled?: boolean;
}

export function OutputFilterSelect({ value, onChange, catalogueDefault, source, disabled }: OutputFilterSelectProps) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="block text-sm font-medium mb-2" style={{ color: UI_COLORS.text.body }}>
        Output filter
      </label>
      <select
        id={id}
        value={value}
        disabled={disabled}
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-3 py-3 rounded-lg text-base focus:outline-none focus:ring-2"
        style={{
          borderWidth: '1px',
          borderStyle: 'solid',
          borderColor: UI_COLORS.border.default,
          backgroundColor: UI_COLORS.background.white,
          outlineColor: UI_COLORS.border.medium,
        }}
      >
        {outputFilterOptions(catalogueDefault, source).map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
      <p id={`${id}-hint`} className="text-xs mt-1" style={{ color: UI_COLORS.text.muted }}>{OUTPUT_FILTER_HINT}</p>
    </div>
  );
}
