import { describe, expect, it, vi } from 'vitest';
import { countStudentMessages, createChangeSequence, refreshSavedMessages } from '@/lib/voice-history';
import type { VoiceEntry } from '@/lib/voice-transcript';

const msg = (id: string) => ({ message_id: id });

describe('refreshSavedMessages', () => {
  it('reports settled when nothing changed during the fetch', async () => {
    const onSaved = vi.fn();
    await refreshSavedMessages({ fetch: async () => [msg('a')], sequence: createChangeSequence(), onSaved });
    expect(onSaved).toHaveBeenCalledWith([msg('a')], true);
  });

  it('retries when the transcript changed and settles on the next attempt', async () => {
    const sequence = createChangeSequence();
    const onSaved = vi.fn();
    let calls = 0;
    await refreshSavedMessages({
      sequence,
      onSaved,
      fetch: async () => {
        calls += 1;
        if (calls === 1) sequence.bump();
        return [msg(`m${calls}`)];
      },
    });
    expect(calls).toBe(2);
    expect(onSaved).toHaveBeenCalledTimes(1);
    expect(onSaved).toHaveBeenCalledWith([msg('m2')], true);
  });

  it('reports unsettled after the last attempt', async () => {
    const sequence = createChangeSequence();
    const onSaved = vi.fn();
    await refreshSavedMessages({
      sequence,
      onSaved,
      attempts: 2,
      fetch: async () => {
        sequence.bump();
        return [msg('a')];
      },
    });
    expect(onSaved).toHaveBeenCalledWith([msg('a')], false);
  });

  it('applies an empty result as the real history, calling onSaved([])', async () => {
    const onSaved = vi.fn();
    await refreshSavedMessages({ fetch: async () => [], sequence: createChangeSequence(), onSaved });
    expect(onSaved).toHaveBeenCalledWith([], true);
  });

  it('discards a result when a typed send changed the history meanwhile', async () => {
    const sequence = createChangeSequence();
    sequence.setChat('g/p/c1');
    const onSaved = vi.fn();
    await refreshSavedMessages({
      sequence,
      onSaved,
      fetch: async () => {
        sequence.bumpHistory();
        return [msg('old')];
      },
    });
    expect(onSaved).not.toHaveBeenCalled();
  });

  it('a failed fetch applies nothing and reports the error; an empty result is still history', async () => {
    const onSaved = vi.fn();
    const onError = vi.fn();
    const failure = new Error('network');
    await refreshSavedMessages({
      sequence: createChangeSequence(),
      onSaved,
      onError,
      fetch: async () => {
        throw failure;
      },
    });
    expect(onSaved).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(failure);
  });

  it('does not report a failure for a chat the user has left', async () => {
    const sequence = createChangeSequence();
    sequence.setChat('g/p/c1');
    const onError = vi.fn();
    await refreshSavedMessages({
      sequence,
      onSaved: vi.fn(),
      onError,
      fetch: async () => {
        sequence.setChat('g/p/c2');
        throw new Error('late');
      },
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('discards a result for a chat the user has left', async () => {
    const sequence = createChangeSequence();
    sequence.setChat('g/p/c1');
    const onSaved = vi.fn();
    await refreshSavedMessages({
      sequence,
      onSaved,
      fetch: async () => {
        sequence.setChat('g/p/c2');
        return [msg('c1-message')];
      },
    });
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe('countStudentMessages', () => {
  it('counts saved student messages plus confirmed live turns, not in-flight ones', () => {
    const saved = [
      { message_id: 's1', sender_type: 'student' },
      { message_id: 'a1', sender_type: 'ai' },
    ];
    const live: VoiceEntry[] = [
      { id: 'user-1', role: 'user', text: 'x', messageId: 's1' },
      { id: 'user-2', role: 'user', text: 'y', messageId: 's2' },
      { id: 'user-3', role: 'user', text: 'z', pending: true },
    ];
    expect(countStudentMessages(saved, live)).toBe(2);
  });
});
