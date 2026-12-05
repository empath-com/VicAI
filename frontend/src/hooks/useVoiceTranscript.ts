import { useCallback, useMemo, useReducer, useState } from 'react';
import {
  initialVoiceTranscript,
  visibleVoiceEntries,
  voiceTranscriptReducer,
  type VoiceTranscriptEvent,
} from '@/lib/voice-transcript';
import { createChangeSequence } from '@/lib/voice-history';

/** Live voice transcript for the chat. Feed it the client's transcript events. */
export function useVoiceTranscript() {
  const [state, dispatch] = useReducer(voiceTranscriptReducer, initialVoiceTranscript);
  const [sequence] = useState(createChangeSequence);
  const entries = useMemo(() => visibleVoiceEntries(state), [state]);

  const handleEvent = useCallback(
    (event: VoiceTranscriptEvent) => {
      // A refetch that started before this event does not contain what it describes.
      sequence.bump();
      dispatch(event);
    },
    [sequence],
  );
  const reset = useCallback(() => dispatch({ type: 'reset' }), []);
  const reconcile = useCallback((savedIds: readonly string[]) => dispatch({ type: 'reconcile', savedIds }), []);
  return { entries, sequence, handleEvent, reset, reconcile };
}
