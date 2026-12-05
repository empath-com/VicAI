/**
 * Voice transcript state: a pure reducer over the canonical voice events so
 * the chat can show live voice turns and later reconcile them with saved
 * messages. One entry per student turn (`turn_id`) and one per reply
 * (`generation_id`). See docs/VOICE_CONTRACT.md.
 */

export interface VoiceEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  /** Saved message id (voice-user-message / voice-reply-saved); absent until saved. */
  messageId?: string;
  /** A student transcript that has not yet been confirmed by voice-user-message. */
  pending?: boolean;
  turnId?: string;
  generationId?: number;
  /** A reply that has not yet ended. */
  open?: boolean;
}

export interface VoiceTranscriptState {
  entries: VoiceEntry[];
  /** Replies and audio older than this generation are stale (set by voice-interrupted). */
  floor: number;
  /** Saved ids that arrived before their reply entry existed, by generation. */
  savedIds: Readonly<Record<number, string>>;
}

export type VoiceTranscriptEvent =
  | { type: 'partial'; turnId: string; text: string }
  | { type: 'final'; turnId: string; text: string }
  | { type: 'user-message'; turnId: string; text: string; messageId: string }
  | { type: 'dropped'; turnId: string }
  | { type: 'blocked'; turnId: string; message: string }
  | { type: 'reply-start'; generationId: number }
  | { type: 'reply-text'; generationId: number; text: string; blocked?: boolean }
  | { type: 'reply-end'; generationId: number; text: string }
  | { type: 'reply-saved'; generationId: number; messageId: string }
  /** `superseded` (rewrite only) is the one generation the new reply replaces. */
  | { type: 'interrupted'; generationId: number; reason?: string; superseded?: number }
  | { type: 'reconcile'; savedIds: readonly string[] }
  | { type: 'reset' };

export const initialVoiceTranscript: VoiceTranscriptState = { entries: [], floor: 0, savedIds: {} };

const userId = (turnId: string) => `user-${turnId}`;
const replyId = (generationId: number) => `reply-${generationId}`;
const noticeId = (generationId: number) => `notice-${generationId}`;

function replaceEntry(state: VoiceTranscriptState, id: string, patch: Partial<VoiceEntry>): VoiceTranscriptState {
  return { ...state, entries: state.entries.map((e) => (e.id === id ? { ...e, ...patch } : e)) };
}

function withEntry(state: VoiceTranscriptState, entry: VoiceEntry): VoiceTranscriptState {
  return { ...state, entries: [...state.entries, entry] };
}

// A reply entry picks up a saved id that was announced before the entry existed.
function withReply(state: VoiceTranscriptState, entry: VoiceEntry): VoiceTranscriptState {
  const messageId = entry.generationId === undefined ? undefined : state.savedIds[entry.generationId];
  return withEntry(state, messageId ? { ...entry, messageId } : entry);
}

function upsertTurnText(state: VoiceTranscriptState, turnId: string, text: string): VoiceTranscriptState {
  const id = userId(turnId);
  const existing = state.entries.find((e) => e.id === id);
  if (existing) {
    // A confirmed turn is what was saved; a late transcript must not change it.
    return existing.messageId ? state : replaceEntry(state, id, { text });
  }
  return withEntry(state, { id, role: 'user', text, turnId, pending: true });
}

export function voiceTranscriptReducer(
  state: VoiceTranscriptState,
  event: VoiceTranscriptEvent,
): VoiceTranscriptState {
  switch (event.type) {
    case 'partial':
    case 'final':
      return upsertTurnText(state, event.turnId, event.text);

    case 'user-message': {
      const id = userId(event.turnId);
      if (state.entries.some((e) => e.id === id)) {
        return replaceEntry(state, id, { text: event.text, messageId: event.messageId, pending: false });
      }
      return withEntry(state, { id, role: 'user', text: event.text, turnId: event.turnId, messageId: event.messageId });
    }

    case 'dropped': {
      const id = userId(event.turnId);
      return { ...state, entries: state.entries.filter((e) => e.id !== id || e.messageId) };
    }

    case 'blocked': {
      const id = userId(event.turnId);
      const entries = state.entries.filter((e) => e.id !== id || e.messageId);
      const last = entries[entries.length - 1];
      const next = { ...state, entries };
      // The refusal usually arrived already as a blocked reply-text.
      if (last && last.role === 'system' && last.text === event.message) return next;
      return withEntry(next, { id: `notice-turn-${event.turnId}`, role: 'system', text: event.message });
    }

    case 'reply-start': {
      if (event.generationId < state.floor || state.entries.some((e) => e.id === replyId(event.generationId))) return state;
      return withReply(state, {
        id: replyId(event.generationId),
        role: 'assistant',
        text: '',
        generationId: event.generationId,
        open: true,
      });
    }

    case 'reply-text': {
      if (event.generationId < state.floor || !event.text) return state;
      if (event.blocked) {
        // A guardrail refusal is a notice, not something the patient said.
        const id = noticeId(event.generationId);
        return state.entries.some((e) => e.id === id)
          ? replaceEntry(state, id, { text: state.entries.find((e) => e.id === id)!.text + event.text })
          : withEntry(state, { id, role: 'system', text: event.text, generationId: event.generationId });
      }
      const id = replyId(event.generationId);
      const existing = state.entries.find((e) => e.id === id);
      if (existing) return replaceEntry(state, id, { text: existing.text + event.text });
      return withReply(state, { id, role: 'assistant', text: event.text, generationId: event.generationId, open: true });
    }

    case 'reply-end': {
      const id = replyId(event.generationId);
      if (state.entries.some((e) => e.id === noticeId(event.generationId))) {
        return { ...state, entries: state.entries.filter((e) => e.id !== id) };
      }
      if (state.entries.some((e) => e.id === id)) return replaceEntry(state, id, { text: event.text, open: false });
      if (event.generationId < state.floor || !event.text) return state;
      return withReply(state, { id, role: 'assistant', text: event.text, generationId: event.generationId });
    }

    case 'reply-saved': {
      const id = replyId(event.generationId);
      if (state.entries.some((e) => e.id === id)) return replaceEntry(state, id, { messageId: event.messageId });
      return { ...state, savedIds: { ...state.savedIds, [event.generationId]: event.messageId } };
    }

    case 'interrupted': {
      const floor = Math.max(state.floor, event.generationId);
      // A rewrite replaces exactly the reply it names; earlier replies keep what was spoken of them.
      const superseded = (e: VoiceEntry) =>
        event.reason === 'rewrite' && e.role !== 'user' && e.generationId !== undefined && e.generationId === event.superseded;
      return {
        ...state,
        floor,
        entries: state.entries
          .filter((e) => !superseded(e))
          .map((e) => (e.open && e.generationId !== undefined && e.generationId < floor ? { ...e, open: false } : e)),
      };
    }

    case 'reconcile': {
      const saved = new Set(event.savedIds);
      const entries = state.entries.filter((e) => !(e.messageId && saved.has(e.messageId)));
      return entries.length === state.entries.length ? state : { ...state, entries };
    }

    case 'reset':
      return initialVoiceTranscript;
  }
}

/** Entries worth showing: those with text. */
export function visibleVoiceEntries(state: VoiceTranscriptState): VoiceEntry[] {
  return state.entries.filter((e) => e.text.trim() !== '');
}

/** Entries not already present in the saved message list (matched by message id). */
export function unsavedVoiceEntries(entries: VoiceEntry[], savedIds: ReadonlySet<string>): VoiceEntry[] {
  return entries.filter((e) => !(e.messageId && savedIds.has(e.messageId)));
}
