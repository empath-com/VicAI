import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SocketIOAudioClient } from '@/lib/socketio-audio-client';
import type { VoicePlayback } from '@/lib/voice-playback';

class FakeSocket {
  handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  emitted: Array<[string, unknown]> = [];
  emit(event: string, payload?: unknown) {
    this.emitted.push([event, payload]);
  }
  on(event: string, handler: (...args: unknown[]) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  off(event: string, handler?: (...args: unknown[]) => void) {
    this.handlers.set(event, (this.handlers.get(event) ?? []).filter((h) => h !== handler));
  }
  receive(event: string, payload?: unknown) {
    // Attempt-scoped events answer the attempt this client started, unless a test names another.
    const scoped = ['voice-started', 'voice-error', 'voice-session-ended', 'token-refreshed'].includes(event);
    const start = this.emitted.find(([name]) => name === 'start-voice-session')?.[1] as { attempt_id?: string } | undefined;
    const body = scoped && start && !(payload && typeof payload === 'object' && 'attempt_id' in payload)
      ? { ...(payload as object | undefined), attempt_id: start.attempt_id }
      : payload;
    for (const h of [...(this.handlers.get(event) ?? [])]) h(body);
  }
  sent(event: string) {
    return this.emitted.filter(([name]) => name === event).map(([, payload]) => payload);
  }
  listenerCount() {
    return [...this.handlers.values()].reduce((n, list) => n + list.length, 0);
  }
}

const started = (extra: Record<string, unknown> = {}) => ({
  module: 'any',
  resumed: false,
  input_format: { encoding: 'pcm16', sample_rate: 16000, channels: 1 },
  output_format: { encoding: 'pcm16', sample_rate: 22050, channels: 1 },
  features: {},
  ...extra,
});

function fakePlayback() {
  return {
    configure: vi.fn(),
    play: vi.fn(),
    interrupt: vi.fn(),
    resetGenerations: vi.fn(),
    flush: vi.fn(),
    close: vi.fn(),
    remainingSeconds: vi.fn(() => 0),
  };
}

const ids = { session_id: 's', patient_id: 'p', simulation_group_id: 'g' };

function setup(config: Partial<ConstructorParameters<typeof SocketIOAudioClient>[0]> = {}) {
  const socket = new FakeSocket();
  const playback = fakePlayback();
  const onStateChange = vi.fn();
  const onError = vi.fn();
  const onTranscriptEvent = vi.fn();
  const onSessionEnded = vi.fn();
  const onDiagnosisComplete = vi.fn();
  const client = new SocketIOAudioClient({
    socket,
    playback: playback as unknown as VoicePlayback,
    onStateChange,
    onError,
    onTranscriptEvent,
    onSessionEnded,
    onDiagnosisComplete,
    ...config,
  });
  return { socket, playback, client, onStateChange, onError, onTranscriptEvent, onSessionEnded, onDiagnosisComplete };
}

let trackStop: ReturnType<typeof vi.fn>;
let getUserMedia: ReturnType<typeof vi.fn>;
let contextRates: number[];

beforeEach(() => {
  vi.useFakeTimers();
  trackStop = vi.fn();
  contextRates = [];
  getUserMedia = vi.fn(async () => ({
    getTracks: () => [{ stop: trackStop }],
    getAudioTracks: () => [{ enabled: true }],
  }));
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } });
  vi.stubGlobal(
    'AudioContext',
    class {
      destination = {};
      audioWorklet = { addModule: vi.fn(async () => {}) };
      constructor(options: { sampleRate: number }) {
        contextRates.push(options.sampleRate);
      }
      createMediaStreamSource() {
        return { connect: vi.fn() };
      }
      close = vi.fn(async () => {});
    },
  );
  vi.stubGlobal(
    'AudioWorkletNode',
    class {
      port: { onmessage: ((e: unknown) => void) | null } = { onmessage: null };
      connect = vi.fn();
      disconnect = vi.fn();
    },
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('SocketIOAudioClient', () => {
  it('asks for a session with only the ids and starts capture at the announced input rate', async () => {
    const { socket, client, playback, onStateChange } = setup();
    await client.connect(ids);
    expect(socket.sent('start-voice-session')).toEqual([{ ...ids, attempt_id: expect.any(String) }]);
    expect(socket.sent('start-voice-session')).toHaveLength(1);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    expect(contextRates).toEqual([16000]);
    expect(playback.configure).toHaveBeenLastCalledWith(22050);
    expect(playback.resetGenerations).toHaveBeenCalled();
    expect(onStateChange).toHaveBeenLastCalledWith('active');
  });

  it('keeps the transcript and capture on a resumed run and resets them on a fresh one', async () => {
    const { socket, client, onTranscriptEvent, playback } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    expect(onTranscriptEvent).toHaveBeenCalledWith({ type: 'reset' });
    onTranscriptEvent.mockClear();
    playback.resetGenerations.mockClear();
    socket.receive('voice-started', started({ resumed: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onTranscriptEvent).not.toHaveBeenCalled();
    expect(playback.resetGenerations).not.toHaveBeenCalled();
    expect(contextRates).toHaveLength(1);
  });

  it('rejects a session that is not pcm16', async () => {
    const { socket, client, onError } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started({ output_format: { encoding: 'opus', sample_rate: 48000 } }));
    expect(onError).toHaveBeenCalled();
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
  });

  it('maps canonical events to transcript events and playback calls', async () => {
    const { socket, client, onTranscriptEvent, playback } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-transcript-partial', { turn_id: 't1', text: 'hi' });
    socket.receive('voice-user-message', { turn_id: 't1', text: 'Hi', message_id: 'm1' });
    socket.receive('voice-reply-start', { generation_id: 2 });
    socket.receive('voice-reply-text', { generation_id: 2, text: 'Hello' });
    socket.receive('audio-chunk', { generation_id: 2, data: 'AAA=' });
    socket.receive('voice-interrupted', { generation_id: 3, reason: 'barge_in' });
    expect(onTranscriptEvent).toHaveBeenCalledWith({ type: 'partial', turnId: 't1', text: 'hi' });
    expect(onTranscriptEvent).toHaveBeenCalledWith({ type: 'user-message', turnId: 't1', text: 'Hi', messageId: 'm1' });
    expect(onTranscriptEvent).toHaveBeenCalledWith({ type: 'reply-text', generationId: 2, text: 'Hello', blocked: false });
    expect(playback.play).toHaveBeenCalledWith('AAA=', 2);
    expect(playback.interrupt).toHaveBeenCalledWith(3);
    expect(onTranscriptEvent).toHaveBeenCalledWith({ type: 'interrupted', generationId: 3, reason: 'barge_in' });
  });

  it('ends once on voice-session-ended and releases listeners and the microphone', async () => {
    const { socket, client, onSessionEnded, onStateChange } = setup();
    await client.connect(ids);
    socket.receive('voice-session-ended', { reason: 'message_limit', message: 'Limit' });
    expect(onSessionEnded).toHaveBeenCalledExactlyOnceWith('message_limit', 'Limit');
    expect(onStateChange).toHaveBeenLastCalledWith('disconnected');
    expect(trackStop).toHaveBeenCalled();
    expect(socket.listenerCount()).toBe(0);
  });

  it('gives up when voice-started does not arrive', async () => {
    const { client, onSessionEnded } = setup({ startTimeoutMs: 1000 });
    await client.connect(ids);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onSessionEnded).toHaveBeenCalledWith('start_timeout', expect.any(String));
  });

  it('releases the microphone when stopped while the permission prompt was open', async () => {
    let grant: (stream: unknown) => void = () => {};
    getUserMedia.mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
    const { client, socket } = setup();
    const connecting = client.connect(ids);
    client.disconnect();
    grant({ getTracks: () => [{ stop: trackStop }], getAudioTracks: () => [] });
    await connecting;
    expect(trackStop).toHaveBeenCalled();
    expect(socket.sent('start-voice-session')).toHaveLength(0);
  });

  it('pauses on a socket drop and reattaches with the same ids', async () => {
    const { socket, client, onStateChange, playback } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('disconnect', 'transport close');
    expect(onStateChange).toHaveBeenLastCalledWith('reconnecting');
    expect(playback.flush).toHaveBeenCalled();
    socket.receive('connect');
    const [first] = socket.sent('start-voice-session');
    expect(socket.sent('start-voice-session')).toEqual([first, first]);
  });

  it('ends with connection_lost when the reattach window passes', async () => {
    const { socket, client, onSessionEnded } = setup({ reattachWindowMs: 5000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('disconnect', 'transport close');
    await vi.advanceTimersByTimeAsync(5000);
    expect(onSessionEnded).toHaveBeenCalledWith('connection_lost', expect.any(String));
  });

  it('refreshes the token on the interval and retries a failure', async () => {
    const getFreshToken = vi.fn().mockRejectedValueOnce(new Error('no')).mockResolvedValue('tok');
    const { socket, client } = setup({ getFreshToken, tokenRefreshIntervalMs: 1000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(1000);
    expect(getFreshToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(getFreshToken).toHaveBeenCalledTimes(2);
    expect(socket.sent('refresh-token')).toEqual([{ token: 'tok' }]);
  });

  it('on diagnosis-complete lets the reply finish, then stops', async () => {
    const { socket, client, onDiagnosisComplete, onSessionEnded, playback } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-reply-start', { generation_id: 2 });
    socket.receive('diagnosis-complete', { message: 'done' });
    expect(onDiagnosisComplete).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5000);
    expect(onSessionEnded).not.toHaveBeenCalled();
    socket.receive('voice-reply-end', { generation_id: 2, text: 'Bye' });
    playback.remainingSeconds.mockReturnValue(0);
    await vi.advanceTimersByTimeAsync(2500);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
    expect(socket.sent('end-audio')).toHaveLength(1);
    expect(onSessionEnded).not.toHaveBeenCalled();
    socket.receive('voice-reply-saved', { generation_id: 2, message_id: 'm2' });
    socket.receive('voice-session-ended', { reason: 'client_stop', message: '' });
    expect(onSessionEnded).toHaveBeenCalledExactlyOnceWith('completed', '');
  });

  it('a stop that the server never confirms still ends after the bound', async () => {
    const { socket, client, onSessionEnded } = setup({ stopTimeoutMs: 3000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    client.stopWhenDrained();
    await vi.advanceTimersByTimeAsync(2000);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3000);
    expect(onSessionEnded).toHaveBeenCalledWith('completed', '');
  });

  it('stop() closes the turn and ends only when the server confirms the final saves', async () => {
    const { socket, client, onSessionEnded } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    client.stop();
    expect(socket.sent('end-audio')).toHaveLength(1);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onSessionEnded).not.toHaveBeenCalled();
    socket.receive('voice-session-ended', { reason: 'client_stop' });
    expect(onSessionEnded).toHaveBeenCalledTimes(1);
  });

  it('stopWhenDrained with requireReply waits for the reply to the last saved message, not an older one', async () => {
    const { socket, client, onSessionEnded } = setup({ drainCapMs: 600_000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-reply-start', { generation_id: 1, turn_id: 't0' });
    socket.receive('voice-reply-end', { generation_id: 1, text: 'Older', turn_id: 't0' });
    socket.receive('voice-transcript-final', { turn_id: 't1', text: 'hello' });
    client.stopWhenDrained({ requireReply: true });
    expect(socket.sent('end-audio')).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent('stop-voice-session')).toHaveLength(0);
    socket.receive('voice-user-message', { turn_id: 't1', text: 'hello', message_id: 'm1' });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent('stop-voice-session')).toHaveLength(0);
    socket.receive('voice-reply-start', { generation_id: 2, turn_id: 't1' });
    socket.receive('voice-reply-end', { generation_id: 2, text: 'ok', turn_id: 't1' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
    socket.receive('voice-session-ended', { reason: 'client_stop' });
    expect(onSessionEnded).toHaveBeenCalledWith('completed', '');
  });

  it('a drained stop gives up after its cap when the reply never comes', async () => {
    const { socket, client } = setup({ drainCapMs: 5000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-user-message', { turn_id: 't1', text: 'hello', message_id: 'm1' });
    client.stopWhenDrained({ requireReply: true });
    await vi.advanceTimersByTimeAsync(5500);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
  });

  it('a voice error with no reply on its way releases a drained stop', async () => {
    const { socket, client } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-user-message', { turn_id: 't1', text: 'hello', message_id: 'm1' });
    client.stopWhenDrained({ requireReply: true });
    socket.receive('voice-error', { code: 'stream_error', message: 'Failed' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
  });

  it('opens playback and the capture context in the click, before the microphone is granted', async () => {
    let grant: (stream: unknown) => void = () => {};
    getUserMedia.mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
    const { client, playback, socket } = setup();
    const connecting = client.connect(ids);
    expect(playback.configure).toHaveBeenCalledTimes(1);
    expect(contextRates).toEqual([16000]);
    expect(socket.sent('start-voice-session')).toHaveLength(0);
    grant({ getTracks: () => [{ stop: trackStop }], getAudioTracks: () => [] });
    await connecting;
    expect(socket.sent('start-voice-session')).toHaveLength(1);
  });

  it('recreates the capture context when the announced input rate differs', async () => {
    const { socket, client } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started({ input_format: { encoding: 'pcm16', sample_rate: 24000 } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(contextRates).toEqual([16000, 24000]);
  });

  it('a readiness timeout stops that attempt by id and ignores whatever it sends later', async () => {
    const { socket, client, onSessionEnded, onTranscriptEvent } = setup({ startTimeoutMs: 1000 });
    await client.connect(ids);
    await vi.advanceTimersByTimeAsync(1000);
    expect(onSessionEnded).toHaveBeenCalledWith('start_timeout', expect.any(String));
    const [start] = socket.sent('start-voice-session') as Array<{ attempt_id: string }>;
    expect(socket.sent('stop-voice-session')).toEqual([{ attempt_id: start.attempt_id }]);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    expect(contextRates).toEqual([16000]);
    expect(onTranscriptEvent).not.toHaveBeenCalled();
    expect(socket.listenerCount()).toBe(0);
  });

  it('ignores lifecycle events that name another attempt', async () => {
    const { socket, client, onSessionEnded, onError } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started({ attempt_id: 'an-older-attempt' }));
    socket.receive('voice-error', { code: 'x', message: 'old', attempt_id: 'an-older-attempt' });
    socket.receive('voice-session-ended', { reason: 'client_stop', attempt_id: 'an-older-attempt' });
    await vi.advanceTimersByTimeAsync(0);
    expect(contextRates).toEqual([16000]);
    expect(onError).not.toHaveBeenCalled();
    expect(onSessionEnded).not.toHaveBeenCalled();
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    expect(client.getState()).toBe('active');
  });

  it('stop() during the permission prompt ends at once, sends nothing, and releases the microphone', async () => {
    let grant: (stream: unknown) => void = () => {};
    getUserMedia.mockReturnValueOnce(new Promise((resolve) => { grant = resolve; }));
    const { client, socket, onSessionEnded } = setup();
    const connecting = client.connect(ids);
    client.stop();
    expect(onSessionEnded).toHaveBeenCalledWith('client_stop', '');
    grant({ getTracks: () => [{ stop: trackStop }], getAudioTracks: () => [] });
    await connecting;
    expect(trackStop).toHaveBeenCalled();
    expect(socket.sent('start-voice-session')).toHaveLength(0);
    expect(socket.sent('stop-voice-session')).toHaveLength(0);
    expect(socket.sent('end-audio')).toHaveLength(0);
  });

  it('a drained stop waits for a reply that is still being spoken to a saved turn, even if an older one ended', async () => {
    const { socket, client } = setup({ drainCapMs: 600_000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-user-message', { turn_id: 't1', text: 'hello', message_id: 'm1' });
    // The reply to t1 began before the save arrived and is still open.
    socket.receive('voice-reply-start', { generation_id: 1, turn_id: 't1' });
    client.stopWhenDrained({ requireReply: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent('stop-voice-session')).toHaveLength(0);
    socket.receive('voice-reply-end', { generation_id: 1, text: 'ok', turn_id: 't1' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
  });

  it('a drained stop waits for a student turn that is heard but not yet saved', async () => {
    const { socket, client } = setup({ drainCapMs: 600_000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-transcript-final', { turn_id: 't1', text: 'hello' });
    client.stopWhenDrained({ requireReply: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.sent('stop-voice-session')).toHaveLength(0);
    socket.receive('voice-turn-dropped', { turn_id: 't1', reason: 'no_speech' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent('stop-voice-session')).toHaveLength(1);
  });

  it('a rewrite interrupt carries the superseded generation to the transcript', async () => {
    const { socket, client, onTranscriptEvent } = setup();
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(0);
    socket.receive('voice-interrupted', { generation_id: 3, reason: 'rewrite', superseded_generation_id: 2 });
    expect(onTranscriptEvent).toHaveBeenCalledWith({ type: 'interrupted', generationId: 3, reason: 'rewrite', superseded: 2 });
  });

  it('adopts a refreshed token only when the server acknowledges it, then times from it', async () => {
    const jwt = (expSeconds: number) => `x.${btoa(JSON.stringify({ exp: expSeconds }))}.y`;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const getFreshToken = vi.fn(async () => jwt(Math.floor(Date.now() / 1000) + 3600));
    const { socket, client } = setup({
      getFreshToken, getConnectionToken: () => jwt(nowSeconds + 600), tokenRefreshIntervalMs: 99_000_000,
    });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1000);
    expect(getFreshToken).toHaveBeenCalledTimes(1);
    expect(socket.sent('refresh-token')).toHaveLength(1);
    // No acknowledgement: after the ack wait the old token still drives a retry.
    await vi.advanceTimersByTimeAsync(31 * 1000 + 60 * 1000);
    expect(getFreshToken).toHaveBeenCalledTimes(2);
    socket.receive('token-refreshed', {});
    // Now the clock follows the acknowledged token (an hour out): nothing for ~50 minutes.
    await vi.advanceTimersByTimeAsync(40 * 60 * 1000);
    expect(getFreshToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(16 * 60 * 1000);
    expect(getFreshToken).toHaveBeenCalledTimes(3);
  });

  it('a refresh failure from the server drops the pending token and retries', async () => {
    const getFreshToken = vi.fn(async () => 'tok');
    const { socket, client } = setup({ getFreshToken, tokenRefreshIntervalMs: 1000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    await vi.advanceTimersByTimeAsync(1000);
    expect(socket.sent('refresh-token')).toHaveLength(1);
    socket.receive('voice-error', { code: 'token_refresh_failed', message: 'no' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.sent('refresh-token')).toHaveLength(2);
  });

  it('reads the connection token again after a reconnect', async () => {
    const jwt = (expSeconds: number) => `x.${btoa(JSON.stringify({ exp: expSeconds }))}.y`;
    const nowSeconds = Math.floor(Date.now() / 1000);
    let current = jwt(nowSeconds + 600);
    const getFreshToken = vi.fn(async () => 'tok');
    const { socket, client } = setup({ getFreshToken, getConnectionToken: () => current, tokenRefreshIntervalMs: 99_000_000 });
    await client.connect(ids);
    socket.receive('voice-started', started());
    socket.receive('disconnect', 'transport close');
    current = jwt(nowSeconds + 7200);
    socket.receive('connect');
    socket.receive('voice-started', started({ resumed: true }));
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(getFreshToken).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(getFreshToken).toHaveBeenCalled();
  });

  it('mute signals end-audio', async () => {
    const { socket, client } = setup();
    await client.connect(ids);
    expect(client.toggleMute()).toBe(true);
    expect(socket.sent('end-audio')).toHaveLength(1);
  });
});
