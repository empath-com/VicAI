import type { VoiceEntry } from '@/lib/voice-transcript';

export interface ChangeToken {
  chat: string;
  history: number;
  transcript: number;
}

/**
 * Per-chat change tracking for everything that writes the visible history. A fetch takes a token when
 * it starts; its result may be applied only if the chat is still the same and no history mutation
 * (a typed send, a stream ending, a chat switch) happened since. Live transcript changes are counted
 * separately: they only make a fetch worth retrying, because the fetch cannot contain them yet.
 */
export function createChangeSequence() {
  let chat = '';
  let history = 0;
  let transcript = 0;
  return {
    /** Switch to another chat (or none). Anything in flight for the previous chat becomes stale. */
    setChat: (key: string) => {
      chat = key;
      history += 1;
      transcript += 1;
    },
    /** The live transcript changed. */
    bump: () => {
      transcript += 1;
    },
    /** The saved history is being changed by someone other than a fetch. */
    bumpHistory: () => {
      history += 1;
      transcript += 1;
    },
    snapshot: (): ChangeToken => ({ chat, history, transcript }),
    /** Nothing at all happened since the snapshot. */
    isCurrent: (token: ChangeToken) => token.chat === chat && token.history === history && token.transcript === transcript,
    /** The chat is the same and no history mutation happened; the live transcript may have moved. */
    isHistoryCurrent: (token: ChangeToken) => token.chat === chat && token.history === history,
  };
}

export type ChangeSequence = ReturnType<typeof createChangeSequence>;

/**
 * Fetch the saved messages and hand them over, but only while nothing newer has happened for the
 * chat since the fetch started. Messages saved while the fetch was running are not in its result, so
 * the live transcript is only cleared when it did not change meanwhile; after the retries it is
 * reconciled against the saved ids instead. An empty result is a real (empty) history. A failed
 * fetch is never applied as an empty history: `onError` is told (unless the chat has moved on) and
 * whatever is visible stays.
 */
export async function refreshSavedMessages<M extends { message_id: string }>(options: {
  fetch: () => Promise<M[]>;
  sequence: ChangeSequence;
  /** `settled` is true when the transcript did not change during the fetch. */
  onSaved: (messages: M[], settled: boolean) => void;
  onError?: (error: unknown) => void;
  attempts?: number;
}): Promise<void> {
  const attempts = options.attempts ?? 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const token = options.sequence.snapshot();
    let messages: M[];
    try {
      messages = await options.fetch();
    } catch (error) {
      if (options.sequence.isHistoryCurrent(token)) options.onError?.(error);
      return;
    }
    if (!options.sequence.isHistoryCurrent(token)) return;
    const settled = options.sequence.isCurrent(token);
    if (settled || attempt === attempts) {
      options.onSaved(messages, settled);
      return;
    }
  }
}

/**
 * Student messages that count toward the chat's limit: the saved ones plus live turns the server
 * has confirmed saving. A turn still in flight (no message id yet) is not counted.
 */
export function countStudentMessages(
  saved: ReadonlyArray<{ message_id: string; sender_type: string }>,
  live: readonly VoiceEntry[],
): number {
  const savedIds = new Set(saved.map((m) => m.message_id));
  const savedStudent = saved.filter((m) => m.sender_type === 'student').length;
  const liveConfirmed = live.filter((e) => e.role === 'user' && e.messageId && !savedIds.has(e.messageId)).length;
  return savedStudent + liveConfirmed;
}
