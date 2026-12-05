/**
 * Voice playback: schedules base64 PCM16 chunks on one AudioContext, creating
 * each buffer at the sample rate the server announced in `voice-started`, and
 * drops audio from superseded generations (barge-in) as described in
 * docs/VOICE_CONTRACT.md. The context is opened once, from a user gesture, and
 * is never replaced: an interruption stops the scheduled sources instead.
 */

export const DEFAULT_OUTPUT_SAMPLE_RATE = 24000;

interface PlaybackSource {
  buffer: unknown;
  onended: (() => void) | null;
  connect(destination: unknown): void;
  start(when: number): void;
  stop(): void;
}

interface PlaybackContext {
  currentTime: number;
  destination: unknown;
  state?: string;
  createBuffer(channels: number, length: number, sampleRate: number): {
    duration: number;
    getChannelData(channel: number): Float32Array;
  };
  createBufferSource(): PlaybackSource;
  resume?(): Promise<void>;
  close(): Promise<void>;
}

export type PlaybackContextFactory = () => PlaybackContext;

const defaultFactory: PlaybackContextFactory = () => new AudioContext() as unknown as PlaybackContext;

export class VoicePlayback {
  private context: PlaybackContext | null = null;
  private sampleRate = DEFAULT_OUTPUT_SAMPLE_RATE;
  private nextPlayTime = 0;
  private floor = 0;
  private sources = new Set<PlaybackSource>();

  private readonly createContext: PlaybackContextFactory;

  constructor(createContext: PlaybackContextFactory = defaultFactory) {
    this.createContext = createContext;
  }

  /** Open the playback context. Call from the user-gesture path so the browser lets it run. */
  open(): void {
    if (!this.context) this.context = this.createContext();
    this.resume();
  }

  /** Set the rate of the buffers created from now on (the output format of the session). */
  configure(sampleRate: number = DEFAULT_OUTPUT_SAMPLE_RATE): void {
    this.sampleRate = Number.isFinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 96000
      ? sampleRate
      : DEFAULT_OUTPUT_SAMPLE_RATE;
    this.open();
  }

  getSampleRate(): number {
    return this.sampleRate;
  }

  /** Returns false when the chunk was dropped as stale or could not be played. */
  play(b64Data: string, generationId: number): boolean {
    if (generationId < this.floor) return false;
    if (!this.context) return false;
    this.resume();

    try {
      const binary = atob(b64Data);
      const sampleCount = Math.floor(binary.length / 2);
      if (sampleCount === 0) return false;
      const samples = new Float32Array(sampleCount);
      for (let i = 0; i < sampleCount; i++) {
        let value = binary.charCodeAt(2 * i) | (binary.charCodeAt(2 * i + 1) << 8);
        if (value & 0x8000) value -= 0x10000;
        samples[i] = value / 32768;
      }

      const buffer = this.context.createBuffer(1, sampleCount, this.sampleRate);
      buffer.getChannelData(0).set(samples);
      const source = this.context.createBufferSource();
      source.buffer = buffer;
      source.connect(this.context.destination);
      this.sources.add(source);
      source.onended = () => this.sources.delete(source);

      const startTime = Math.max(this.context.currentTime, this.nextPlayTime);
      source.start(startTime);
      this.nextPlayTime = startTime + buffer.duration;
      return true;
    } catch (err) {
      console.warn('Failed to play audio chunk:', err);
      return false;
    }
  }

  /** voice-interrupted: raise the generation floor and stop all scheduled audio at once. */
  interrupt(generationId: number): void {
    if (generationId > this.floor) this.floor = generationId;
    this.flush();
  }

  /** A fresh run (not a resumed one) starts its generation numbering again. */
  resetGenerations(): void {
    this.floor = 0;
    this.flush();
  }

  /** Stop scheduled-but-unplayed audio. */
  flush(): void {
    for (const source of this.sources) {
      try {
        source.stop();
      } catch {
        // already ended
      }
    }
    this.sources.clear();
    this.nextPlayTime = 0;
  }

  /** Seconds of audio still queued or playing. */
  remainingSeconds(): number {
    if (!this.context) return 0;
    return Math.max(0, this.nextPlayTime - this.context.currentTime);
  }

  close(): void {
    this.flush();
    this.context?.close().catch(() => {});
    this.context = null;
    this.floor = 0;
  }

  private resume(): void {
    if (this.context?.state === 'suspended') this.context.resume?.().catch(() => {});
  }
}
