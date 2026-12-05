import { describe, expect, it, vi } from 'vitest';
import { VoicePlayback } from '@/lib/voice-playback';

function fakeContext(state = 'running') {
  const sources: Array<{ start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; onended: (() => void) | null }> = [];
  const rates: number[] = [];
  const context = {
    currentTime: 0,
    destination: {},
    state,
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createBuffer: (_c: number, length: number, rate: number) => {
      rates.push(rate);
      return { duration: length / rate, getChannelData: () => new Float32Array(length) };
    },
    createBufferSource: () => {
      const source = { buffer: null, onended: null as (() => void) | null, connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
      sources.push(source);
      return source;
    },
  };
  return { context, sources, rates };
}

// 100 samples of silence, base64 of 200 zero bytes
const chunk = btoa('\0'.repeat(200));

describe('VoicePlayback', () => {
  it('opens one context, resumes it when suspended and uses the configured rate', () => {
    const fake = fakeContext('suspended');
    const factory = vi.fn(() => fake.context);
    const playback = new VoicePlayback(factory);
    playback.configure(16000);
    playback.configure(16000);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(fake.context.resume).toHaveBeenCalled();
    expect(playback.play(chunk, 1)).toBe(true);
    expect(fake.rates).toEqual([16000]);
  });

  it('falls back to the default rate for an invalid one', () => {
    const playback = new VoicePlayback(() => fakeContext().context);
    playback.configure(5);
    expect(playback.getSampleRate()).toBe(24000);
  });

  it('drops audio below the interrupt floor and stops scheduled sources', () => {
    const fake = fakeContext();
    const playback = new VoicePlayback(() => fake.context);
    playback.configure(24000);
    playback.play(chunk, 2);
    playback.interrupt(3);
    expect(fake.sources[0].stop).toHaveBeenCalled();
    expect(playback.remainingSeconds()).toBe(0);
    expect(playback.play(chunk, 2)).toBe(false);
    expect(playback.play(chunk, 3)).toBe(true);
  });

  it('a newer generation does not flush the queue, and resetGenerations lowers the floor', () => {
    const fake = fakeContext();
    const playback = new VoicePlayback(() => fake.context);
    playback.configure(24000);
    playback.play(chunk, 2);
    playback.play(chunk, 3);
    expect(fake.sources[0].stop).not.toHaveBeenCalled();
    playback.interrupt(5);
    playback.resetGenerations();
    expect(playback.play(chunk, 1)).toBe(true);
  });

  it('close releases the context', () => {
    const fake = fakeContext();
    const playback = new VoicePlayback(() => fake.context);
    playback.configure(24000);
    playback.close();
    expect(fake.context.close).toHaveBeenCalled();
    expect(playback.play(chunk, 1)).toBe(false);
  });
});
