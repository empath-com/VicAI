import { describe, expect, it } from 'vitest';
import {
  initialVoiceTranscript,
  unsavedVoiceEntries,
  visibleVoiceEntries,
  voiceTranscriptReducer,
  type VoiceTranscriptEvent,
} from '@/lib/voice-transcript';

const run = (events: VoiceTranscriptEvent[]) => events.reduce(voiceTranscriptReducer, initialVoiceTranscript);

describe('voiceTranscriptReducer', () => {
  it('replaces a turn transcript with each cumulative update and confirms it once saved', () => {
    const state = run([
      { type: 'partial', turnId: 't1', text: 'my chest' },
      { type: 'final', turnId: 't1', text: 'my chest hurts' },
      { type: 'user-message', turnId: 't1', text: 'My chest hurts.', messageId: 'm1' },
      { type: 'partial', turnId: 't1', text: 'late' },
    ]);
    expect(state.entries).toEqual([
      expect.objectContaining({ id: 'user-t1', text: 'My chest hurts.', messageId: 'm1', pending: false }),
    ]);
  });

  it('removes an unconfirmed turn when it is dropped but keeps a confirmed one', () => {
    const state = run([
      { type: 'partial', turnId: 't1', text: 'hm' },
      { type: 'dropped', turnId: 't1' },
      { type: 'user-message', turnId: 't2', text: 'hello', messageId: 'm2' },
      { type: 'dropped', turnId: 't2' },
    ]);
    expect(state.entries.map((e) => e.id)).toEqual(['user-t2']);
  });

  it('appends reply text deltas and takes the final text from reply-end', () => {
    const state = run([
      { type: 'reply-start', generationId: 2 },
      { type: 'reply-text', generationId: 2, text: 'I feel' },
      { type: 'reply-text', generationId: 2, text: ' dizzy' },
      { type: 'reply-end', generationId: 2, text: 'I feel dizzy.' },
      { type: 'reply-saved', generationId: 2, messageId: 'a1' },
    ]);
    expect(state.entries).toEqual([
      expect.objectContaining({ id: 'reply-2', text: 'I feel dizzy.', open: false, messageId: 'a1' }),
    ]);
  });

  it('shows a blocked reply as a notice and ignores its reply-end', () => {
    const state = run([
      { type: 'reply-start', generationId: 2 },
      { type: 'reply-text', generationId: 2, text: 'Not allowed.', blocked: true },
      { type: 'reply-end', generationId: 2, text: 'Not allowed.' },
    ]);
    expect(state.entries).toEqual([expect.objectContaining({ id: 'notice-2', role: 'system', text: 'Not allowed.' })]);
  });

  it('does not duplicate a blocked turn notice that already arrived as reply text', () => {
    const state = run([
      { type: 'partial', turnId: 't1', text: 'bad' },
      { type: 'reply-text', generationId: 2, text: 'Refused.', blocked: true },
      { type: 'blocked', turnId: 't1', message: 'Refused.' },
    ]);
    expect(state.entries.map((e) => e.id)).toEqual(['notice-2']);
  });

  it('interrupted closes older open replies and ignores their late text', () => {
    const state = run([
      { type: 'reply-start', generationId: 2 },
      { type: 'reply-text', generationId: 2, text: 'Well' },
      { type: 'interrupted', generationId: 3 },
      { type: 'reply-text', generationId: 2, text: ' late' },
      { type: 'reply-start', generationId: 3 },
    ]);
    expect(state.floor).toBe(3);
    expect(state.entries[0]).toEqual(expect.objectContaining({ id: 'reply-2', text: 'Well', open: false }));
    expect(state.entries[1]).toEqual(expect.objectContaining({ id: 'reply-3', open: true }));
  });

  it('a rewrite replaces the reply that was being spoken instead of leaving both', () => {
    const state = run([
      { type: 'reply-start', generationId: 2 },
      { type: 'reply-text', generationId: 2, text: 'Hello there.' },
      { type: 'interrupted', generationId: 3, reason: 'rewrite', superseded: 2 },
      { type: 'reply-start', generationId: 3 },
      { type: 'reply-text', generationId: 3, text: 'Something different.' },
      { type: 'reply-end', generationId: 3, text: 'Something different.' },
    ]);
    expect(state.entries.map((e) => [e.id, e.text])).toEqual([['reply-3', 'Something different.']]);
  });

  it('a rewrite removes only the superseded generation, never another reply of the same message', () => {
    const state = run([
      { type: 'reply-end', generationId: 2, text: 'Keep me.' },
      { type: 'reply-saved', generationId: 2, messageId: 'm2' },
      { type: 'reply-start', generationId: 4 },
      { type: 'reply-text', generationId: 4, text: 'Old draft.' },
      { type: 'interrupted', generationId: 5, reason: 'rewrite', superseded: 4 },
      { type: 'reply-end', generationId: 5, text: 'New.' },
    ]);
    expect(state.entries.map((e) => [e.id, e.text])).toEqual([['reply-2', 'Keep me.'], ['reply-5', 'New.']]);
  });

  it('a saved id that arrives before its reply is kept and applied when the reply appears', () => {
    const state = run([
      { type: 'reply-saved', generationId: 6, messageId: 'm6' },
      { type: 'reply-start', generationId: 6 },
      { type: 'reply-end', generationId: 6, text: 'Late text.' },
    ]);
    expect(state.entries).toEqual([expect.objectContaining({ id: 'reply-6', messageId: 'm6' })]);
  });

  it('reply-end for a reply that was never started (a replay after a reattach) creates it', () => {
    const state = run([
      { type: 'reply-end', generationId: 4, text: 'Missed while away.' },
      { type: 'reply-saved', generationId: 4, messageId: 'm4' },
    ]);
    expect(state.entries).toEqual([
      expect.objectContaining({ id: 'reply-4', text: 'Missed while away.', messageId: 'm4' }),
    ]);
  });

  it('reconcile drops entries whose saved message is in the list and reset clears everything', () => {
    const state = run([
      { type: 'user-message', turnId: 't1', text: 'a', messageId: 'm1' },
      { type: 'user-message', turnId: 't2', text: 'b', messageId: 'm2' },
      { type: 'reconcile', savedIds: ['m1'] },
    ]);
    expect(state.entries.map((e) => e.id)).toEqual(['user-t2']);
    expect(voiceTranscriptReducer(state, { type: 'reset' })).toEqual(initialVoiceTranscript);
  });

  it('visible and unsaved helpers filter empty and already saved entries', () => {
    const state = run([
      { type: 'reply-start', generationId: 2 },
      { type: 'user-message', turnId: 't1', text: 'a', messageId: 'm1' },
      { type: 'user-message', turnId: 't2', text: 'b', messageId: 'm2' },
    ]);
    const visible = visibleVoiceEntries(state);
    expect(visible.map((e) => e.id)).toEqual(['user-t1', 'user-t2']);
    expect(unsavedVoiceEntries(visible, new Set(['m1'])).map((e) => e.id)).toEqual(['user-t2']);
  });
});
