import { useEffect, useId } from 'react';
import { UI_COLORS } from '@/lib/colors';
import {
  INHERIT,
  modelSelectOptions,
  moduleSelectOptions,
  pickerVoiceIds,
  reconcileModelKey,
  type VoiceOptions,
} from '@/lib/voice-options';

interface VoiceModeSelectsProps {
  options: VoiceOptions | null;
  failed: boolean;
  moduleKey: string;
  modelKey: string;
  voiceId: string;
  onModuleChange: (moduleKey: string) => void;
  onModelChange: (modelKey: string) => void;
  onVoiceChange: (voiceId: string) => void;
}

const selectStyle = {
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: UI_COLORS.border.default,
  backgroundColor: UI_COLORS.background.white,
  outlineColor: UI_COLORS.border.medium,
} as const;

export function VoiceModeSelects({
  options, failed, moduleKey, modelKey, voiceId, onModuleChange, onModelChange, onVoiceChange,
}: VoiceModeSelectsProps) {
  const moduleId = useId();
  const modelId = useId();
  const visibleVoices = pickerVoiceIds(options, moduleKey, modelKey);
  const shownModelKey = options ? reconcileModelKey(options, moduleKey, modelKey) : modelKey;

  // Keep the patient's voice one the current mode and model can speak.
  useEffect(() => {
    if (visibleVoices && visibleVoices.length > 0 && !visibleVoices.includes(voiceId)) {
      onVoiceChange(visibleVoices[0]);
    }
  }, [visibleVoices?.join(','), voiceId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (failed) {
    return (
      <p className="text-sm" style={{ color: UI_COLORS.status.error }}>
        Voice mode options could not be loaded. The current voice mode and model will be left unchanged.
      </p>
    );
  }
  if (!options) return null;

  const modelOptions = modelSelectOptions(options, moduleKey);

  return (
    <div className="grid gap-4 md:grid-cols-2">
      <div>
        <label htmlFor={moduleId} className="block text-sm font-medium mb-2" style={{ color: UI_COLORS.text.body }}>
          Voice mode
        </label>
        <select
          id={moduleId}
          value={moduleKey}
          onChange={(e) => {
            onModuleChange(e.target.value);
            onModelChange(INHERIT);
          }}
          className="w-full px-3 py-3 rounded-lg text-base focus:outline-none focus:ring-2"
          style={selectStyle}
        >
          {moduleSelectOptions(options).map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </div>
      {modelOptions.length > 0 && (
        <div>
          <label htmlFor={modelId} className="block text-sm font-medium mb-2" style={{ color: UI_COLORS.text.body }}>
            Voice model
          </label>
          <select
            id={modelId}
            value={shownModelKey}
            onChange={(e) => onModelChange(e.target.value)}
            className="w-full px-3 py-3 rounded-lg text-base focus:outline-none focus:ring-2"
            style={selectStyle}
          >
            {modelOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </div>
      )}
      <p className="text-xs md:col-span-2" style={{ color: UI_COLORS.text.muted }}>
        Changes apply to new chats only; chats already started keep the voice mode and model they began with.
      </p>
    </div>
  );
}
