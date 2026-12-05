/**
 * Socket.IO voice client.
 *
 * Module-agnostic: it speaks only the canonical events of docs/VOICE_CONTRACT.md and takes everything
 * mode-specific (audio formats, features) from `voice-started`. It captures the microphone as PCM16
 * at the announced input rate, plays `audio-chunk` at the announced output rate, drops audio from
 * superseded generations, and forwards the transcript events to the chat.
 */

import { DEFAULT_OUTPUT_SAMPLE_RATE, VoicePlayback } from '@/lib/voice-playback';
import type { VoiceTranscriptEvent } from '@/lib/voice-transcript';

interface SocketLike {
  emit(event: string, ...args: unknown[]): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener?: (...args: unknown[]) => void): void;
}

export type VoiceSessionState =
  | 'idle'
  | 'connecting'
  | 'active'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

export interface SocketIOAudioClientConfig {
  socket: SocketLike;
  onStateChange: (state: VoiceSessionState) => void;
  /** Non-terminal problems and failures. A terminal failure is followed by onSessionEnded. */
  onError: (error: Error) => void;
  onTranscriptEvent?: (event: VoiceTranscriptEvent) => void;
  /** Called once when the voice session ends (server-side, connection loss, or a drained stop). */
  onSessionEnded?: (reason: string, message: string) => void;
  /** The server reported the conversation complete; the client then lets the reply finish and stops. */
  onDiagnosisComplete?: () => void;
  /**
   * The id token the page's socket authenticated with on its latest successful connection. Read at
   * start and again after every reconnect: a new connection may carry a different token than the
   * one this client began with. Refresh timing follows its expiry, then each accepted refresh's.
   */
  getConnectionToken?: () => string | null;
  /** Returns a freshly refreshed id token; sent as `refresh-token` before expiry. */
  getFreshToken?: () => Promise<string | null>;
  /** Refresh interval when the token expiry is unknown. Default 45 minutes. */
  tokenRefreshIntervalMs?: number;
  tokenAckTimeoutMs?: number;
  /** How long after a disconnect a reconnect may still reattach. Default 55 s (server grace is 60 s). */
  reattachWindowMs?: number;
  /** How long to wait for `voice-started` after asking for a session. Default 15 s. */
  startTimeoutMs?: number;
  /** How long a stop waits for the server's `voice-session-ended` (its final saves). Default 8 s. */
  stopTimeoutMs?: number;
  /** Longest a drained stop waits for the last reply. Default 20 s. */
  drainCapMs?: number;
  playback?: VoicePlayback;
}

interface AudioFormat {
  encoding?: string;
  sample_rate?: number;
  channels?: number;
}

interface VoiceStarted {
  resumed?: boolean;
  input_format?: AudioFormat;
  output_format?: AudioFormat;
}

const DEFAULT_INPUT_SAMPLE_RATE = 16000;
const TOKEN_REFRESH_INTERVAL_MS = 45 * 60 * 1000;
const TOKEN_REFRESH_RETRY_MS = 60 * 1000;
const TOKEN_REFRESH_LEAD_MS = 5 * 60 * 1000;
const TOKEN_ACK_TIMEOUT_MS = 30 * 1000;
const REATTACH_WINDOW_MS = 55 * 1000;
const START_TIMEOUT_MS = 15 * 1000;
const DRAIN_POLL_MS = 250;
const DRAIN_QUIET_MS = 1500;
const DRAIN_CAP_MS = 20 * 1000;
const STOP_TIMEOUT_MS = 8 * 1000;

const asRecord = (data: unknown): Record<string, unknown> =>
  data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');
const asNumber = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null);

/** An opaque id naming one start; the server echoes it on every lifecycle event of that start. */
function newAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
}

/** Expiry (ms since epoch) of a JWT, or null when it cannot be read. */
function tokenExpiryMs(token: string | null | undefined): number | null {
  if (!token) return null;
  try {
    const payload = token.split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    return typeof json.exp === 'number' ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

export class SocketIOAudioClient {
  private config: SocketIOAudioClientConfig;
  private state: VoiceSessionState = 'idle';
  private audioContext: AudioContext | null = null;
  private mediaStream: MediaStream | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private playback: VoicePlayback;
  private muted = false;
  private ended = false;
  private captureStarted = false;
  private paused = false;
  private startPayload: Record<string, unknown> | null = null;
  private disconnectedAt: number | null = null;
  private reattachTimer: ReturnType<typeof setTimeout> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenTimer: ReturnType<typeof setTimeout> | null = null;
  private tokenAckTimer: ReturnType<typeof setTimeout> | null = null;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private stopReason: string | null = null;
  // Names this start; the server echoes it, and events for any other attempt are ignored.
  private attemptId = newAttemptId();
  // True once `start-voice-session` went out: only then is there a server attempt to stop or wait for.
  private startSent = false;
  private token: string | null = null;
  // A refreshed token is adopted only once the server acknowledges it.
  private pendingToken: string | null = null;
  private refreshEpoch = 0;
  private openReplies = new Set<number>();
  private replyTurns = new Map<number, string>(); // open reply generation -> the student turn it answers
  private endedReplyTurns = new Set<string>(); // student turns whose reply has ended (or been cut off)
  private highestGeneration = 0;
  // Drain state: turns heard but not yet saved, and the last saved turn, whose reply must have ended.
  private inFlightTurns = new Set<string>();
  private awaitingTurn: string | null = null;
  private lastActivity = 0;
  private captureRate = DEFAULT_INPUT_SAMPLE_RATE;
  private listeners: Array<[string, (...args: unknown[]) => void]> = [];

  constructor(config: SocketIOAudioClientConfig) {
    this.config = config;
    this.playback = config.playback ?? new VoicePlayback();
  }

  /**
   * Start a voice session. Everything that needs the user's click happens synchronously here, before
   * any await: the playback context is opened and the capture context created. Then comes the
   * microphone permission, `start-voice-session`, and the wait for `voice-started`, which carries the
   * audio formats the capture and playback follow.
   */
  async connect(sessionConfig: Record<string, unknown> = {}): Promise<void> {
    if (this.state !== 'idle') {
      throw new Error(`Cannot connect: current state is "${this.state}"`);
    }

    this.setState('connecting');
    this.token = this.config.getConnectionToken?.() ?? null;

    try {
      this.playback.configure(DEFAULT_OUTPUT_SAMPLE_RATE);
      this.openCaptureContext(DEFAULT_INPUT_SAMPLE_RATE);
      this.lastActivity = Date.now();
      this.registerListeners();

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: DEFAULT_INPUT_SAMPLE_RATE,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      // Stopped while the permission prompt was open: release the microphone and do nothing more.
      if (this.ended) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.mediaStream = stream;

      this.startPayload = { ...sessionConfig, attempt_id: this.attemptId };
      this.startSent = true;
      this.config.socket.emit('start-voice-session', this.startPayload);
      this.startTimer = setTimeout(() => {
        if (this.state !== 'connecting' || this.ended) return;
        // The server may still be starting this attempt; it is cancelled by id, so a late start is dropped there.
        this.emitStop();
        this.finish('start_timeout', 'Voice took too long to start. Please try again.');
      }, this.config.startTimeoutMs ?? START_TIMEOUT_MS);
    } catch (err) {
      this.cleanup();
      this.setState('error');
      throw err;
    }
  }

  private emitStop(): void {
    this.config.socket.emit('stop-voice-session', { attempt_id: this.attemptId });
  }

  private forThisAttempt(msg: Record<string, unknown>): boolean {
    return asString(msg.attempt_id) === this.attemptId;
  }

  private registerListeners(): void {
    this.listen('voice-started', (data) => {
      const msg = asRecord(data);
      if (this.forThisAttempt(msg)) this.onVoiceStarted(msg as VoiceStarted);
    });
    this.listen('token-refreshed', (data) => {
      if (this.forThisAttempt(asRecord(data))) this.onTokenRefreshed();
    });
    this.listen('voice-error', (data) => {
      const msg = asRecord(data);
      if (!this.forThisAttempt(msg)) return;
      if (asString(msg.code) === 'token_refresh_failed') {
        this.pendingToken = null;
        this.clearTokenAckTimer();
        this.scheduleTokenRefresh(TOKEN_REFRESH_RETRY_MS);
      }
      // A failure with no reply on its way must not keep a drained stop waiting for one.
      if (this.openReplies.size === 0) this.awaitingTurn = null;
      this.config.onError(new Error(asString(msg.message) || 'Voice had an issue. Please try again.'));
    });
    this.listen('voice-session-ended', (data) => {
      const msg = asRecord(data);
      if (!this.forThisAttempt(msg)) return;
      this.finish(this.stopReason ?? (asString(msg.reason) || 'unknown'), this.stopReason ? '' : asString(msg.message));
    });
    this.listen('diagnosis-complete', () => {
      if (this.ended) return;
      this.config.onDiagnosisComplete?.();
      this.stopWhenDrained({ requireReply: false });
    });

    this.listen('audio-chunk', (data) => {
      const msg = asRecord(data);
      const generation = asNumber(msg.generation_id);
      if (this.ended || generation === null || typeof msg.data !== 'string') return;
      this.lastActivity = Date.now();
      this.playback.play(msg.data, generation);
    });
    this.listen('voice-interrupted', (data) => {
      const msg = asRecord(data);
      const generation = asNumber(msg.generation_id);
      if (generation === null) return;
      this.highestGeneration = Math.max(this.highestGeneration, generation);
      this.playback.interrupt(generation);
      for (const open of [...this.openReplies]) {
        if (open < generation) {
          this.openReplies.delete(open);
          this.markReplyEnded(open);
        }
      }
      this.emitTranscript({
        type: 'interrupted',
        generationId: generation,
        reason: asString(msg.reason) || undefined,
        superseded: asNumber(msg.superseded_generation_id) ?? undefined,
      });
    });

    this.listen('voice-transcript-partial', (data) => this.onTurnText('partial', data));
    this.listen('voice-transcript-final', (data) => this.onTurnText('final', data));
    this.listen('voice-user-message', (data) => {
      const msg = asRecord(data);
      const turnId = asString(msg.turn_id);
      const messageId = asString(msg.message_id);
      if (turnId && messageId && typeof msg.text === 'string') {
        this.inFlightTurns.delete(turnId);
        // The reply to wait for is the one answering this turn, never an older reply still open.
        this.awaitingTurn = turnId;
        this.emitTranscript({ type: 'user-message', turnId, text: msg.text, messageId });
      }
    });
    this.listen('voice-turn-dropped', (data) => {
      const turnId = asString(asRecord(data).turn_id);
      if (turnId) {
        this.inFlightTurns.delete(turnId);
        this.emitTranscript({ type: 'dropped', turnId });
      }
    });
    this.listen('voice-turn-blocked', (data) => {
      const msg = asRecord(data);
      const turnId = asString(msg.turn_id);
      const message = asString(msg.message);
      if (turnId) this.inFlightTurns.delete(turnId);
      if (turnId && message) this.emitTranscript({ type: 'blocked', turnId, message });
    });

    this.listen('voice-reply-start', (data) => {
      const msg = asRecord(data);
      const generation = asNumber(msg.generation_id);
      if (generation === null) return;
      this.openReplies.add(generation);
      const turnId = asString(msg.turn_id);
      if (turnId) this.replyTurns.set(generation, turnId);
      this.highestGeneration = Math.max(this.highestGeneration, generation);
      this.lastActivity = Date.now();
      this.emitTranscript({ type: 'reply-start', generationId: generation });
    });
    this.listen('voice-reply-text', (data) => {
      const msg = asRecord(data);
      const generation = asNumber(msg.generation_id);
      if (generation === null || typeof msg.text !== 'string') return;
      this.lastActivity = Date.now();
      this.emitTranscript({ type: 'reply-text', generationId: generation, text: msg.text, blocked: msg.blocked === true });
    });
    this.listen('voice-reply-end', (data) => {
      const msg = asRecord(data);
      const generation = asNumber(msg.generation_id);
      if (generation === null) return;
      this.openReplies.delete(generation);
      const endTurn = asString(msg.turn_id);
      if (endTurn) this.replyTurns.set(generation, endTurn);
      this.markReplyEnded(generation);
      this.highestGeneration = Math.max(this.highestGeneration, generation);
      this.lastActivity = Date.now();
      this.emitTranscript({ type: 'reply-end', generationId: generation, text: asString(msg.text) });
    });
    this.listen('voice-reply-saved', (data) => {
      const msg = asRecord(data);
      const generation = asNumber(msg.generation_id);
      const messageId = asString(msg.message_id);
      if (generation !== null && messageId) this.emitTranscript({ type: 'reply-saved', generationId: generation, messageId });
    });

    this.listen('disconnect', (reason) => this.onSocketDisconnect(String(reason)));
    this.listen('connect', () => this.onSocketConnect());
    this.listen('connect_error', () => this.onConnectError());
  }

  /** Stop now: tell the server and release everything. */
  disconnect(): void {
    if (this.ended) return;
    if (this.startSent) this.emitStop();
    this.cleanup();
    this.setState('disconnected');
  }

  /**
   * Stop once the patient has answered the student's last saved message and the audio played out.
   * Capture is paused straight away (and the open turn closed) so nothing new is started. With
   * `requireReply`, a student message that is still unanswered is waited for, never an older reply.
   * Gives up after a cap so a stuck reply cannot keep the session open, and then waits for the
   * server's final saves before ending.
   */
  stopWhenDrained(options: { requireReply?: boolean } = {}): void {
    if (this.ended || this.drainTimer || this.stopReason) return;
    this.pauseCapture();
    const startedAt = Date.now();
    this.lastActivity = startedAt;
    const cap = this.config.drainCapMs ?? DRAIN_CAP_MS;

    const poll = () => {
      this.drainTimer = null;
      if (this.ended) return;
      const now = Date.now();
      const waitingForTurn = options.requireReply === true && (this.awaitingTurnPending() || this.inFlightTurns.size > 0);
      const quiet = this.openReplies.size === 0
        && this.playback.remainingSeconds() <= 0.1
        && now - this.lastActivity >= (options.requireReply ? 0 : DRAIN_QUIET_MS);
      if ((quiet && !waitingForTurn) || now - startedAt >= cap) {
        this.beginStop('completed');
        return;
      }
      this.drainTimer = setTimeout(poll, DRAIN_POLL_MS);
    };
    this.drainTimer = setTimeout(poll, DRAIN_POLL_MS);
  }

  /** Student-requested stop: close the open turn, then wait (bounded) for the server's final saves. */
  stop(): void {
    if (this.ended) return;
    this.pauseCapture();
    // Nothing was sent yet (the permission prompt is still open): there is no server attempt to wait for.
    if (!this.startSent) {
      this.finish('client_stop', '');
      return;
    }
    this.beginStop('client_stop');
  }

  /** Stop capturing the student and close the turn that is open; the patient may still finish. */
  pauseCapture(): void {
    if (this.ended || this.paused) return;
    this.paused = true;
    if (this.startSent) this.config.socket.emit('end-audio');
  }

  /** Ask the server to end, and wait (bounded) for its `voice-session-ended` after the final saves. */
  private beginStop(reason: string): void {
    if (this.ended || this.stopReason) return;
    this.stopReason = reason;
    this.paused = true;
    this.emitStop();
    this.stopTimer = setTimeout(() => this.finish(reason, ''), this.config.stopTimeoutMs ?? STOP_TIMEOUT_MS);
  }

  private markReplyEnded(generation: number): void {
    const turn = this.replyTurns.get(generation);
    if (turn) this.endedReplyTurns.add(turn);
  }

  private awaitingTurnPending(): boolean {
    return this.awaitingTurn !== null && !this.endedReplyTurns.has(this.awaitingTurn);
  }

  toggleMute(): boolean {
    this.muted = !this.muted;
    if (this.mediaStream) {
      this.mediaStream.getAudioTracks().forEach((t) => {
        t.enabled = !this.muted;
      });
    }
    // Signal the server so the speech model gets proper audio boundaries
    if (this.muted) {
      this.config.socket.emit('end-audio');
    }
    return this.muted;
  }

  isMuted(): boolean {
    return this.muted;
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  /** Seconds of AI audio still queued or playing. */
  getRemainingPlaybackSeconds(): number {
    return this.playback.remainingSeconds();
  }

  private listen(event: string, handler: (...args: unknown[]) => void): void {
    this.listeners.push([event, handler]);
    this.config.socket.on(event, handler);
  }

  private emitTranscript(event: VoiceTranscriptEvent): void {
    if (!this.ended) this.config.onTranscriptEvent?.(event);
  }

  private onTurnText(type: 'partial' | 'final', data: unknown): void {
    const msg = asRecord(data);
    const turnId = asString(msg.turn_id);
    if (turnId && typeof msg.text === 'string') {
      this.inFlightTurns.add(turnId);
      this.emitTranscript({ type, turnId, text: msg.text });
    }
  }

  private onVoiceStarted(msg: VoiceStarted): void {
    if (this.ended) return;
    const input = msg.input_format;
    const output = msg.output_format;
    if (input?.encoding !== 'pcm16' || output?.encoding !== 'pcm16' || !input.sample_rate || !output.sample_rate) {
      this.config.onError(new Error('This voice session uses an audio format this app cannot play.'));
      this.disconnect();
      return;
    }

    this.clearStartTimer();
    if (msg.resumed !== true) {
      // A fresh run numbers its replies and turns again, so nothing carries over from an earlier one.
      this.playback.resetGenerations();
      this.openReplies.clear();
      this.replyTurns.clear();
      this.endedReplyTurns.clear();
      this.inFlightTurns.clear();
      this.awaitingTurn = null;
      this.highestGeneration = 0;
      this.emitTranscript({ type: 'reset' });
    }

    this.playback.configure(output.sample_rate);
    this.disconnectedAt = null;
    this.clearReattachTimer();
    this.paused = this.stopReason !== null || this.drainTimer !== null;
    this.setState('active');
    this.scheduleTokenRefresh();

    // A resumed run keeps the capture that is already running.
    if (!this.captureStarted) {
      this.captureStarted = true;
      this.startCapture(input.sample_rate).catch((err) => {
        if (this.ended) return;
        this.config.onError(err instanceof Error ? err : new Error(String(err)));
        // The server run is live and nothing will feed it: stop it too.
        this.config.socket.emit('stop-voice-session', { attempt_id: this.attemptId });
        this.cleanup();
        this.setState('error');
      });
    }
  }

  private onConnectError(): void {
    if (this.state !== 'connecting') return;
    this.config.onError(new Error('Could not reach the voice server. Please try again.'));
    this.finish('connect_error', 'Could not reach the voice server. Please try again.');
  }

  private onSocketDisconnect(reason: string): void {
    if (this.ended || reason === 'io client disconnect') return;
    if (this.state !== 'active' && this.state !== 'connecting') return;
    this.disconnectedAt = Date.now();
    this.paused = true;
    this.playback.flush();
    this.clearTokenTimer();
    this.setState('reconnecting');
    this.clearReattachTimer();
    this.reattachTimer = setTimeout(
      () => this.finish('connection_lost', 'Voice connection was lost. Please start voice again.'),
      this.config.reattachWindowMs ?? REATTACH_WINDOW_MS,
    );
  }

  private onSocketConnect(): void {
    if (this.ended || this.disconnectedAt === null || !this.startPayload) return;
    if (Date.now() - this.disconnectedAt > (this.config.reattachWindowMs ?? REATTACH_WINDOW_MS)) {
      this.finish('connection_lost', 'Voice connection was lost. Please start voice again.');
      return;
    }
    // The new connection authenticated with whatever token the page holds now; the refresh clock follows it.
    this.token = this.config.getConnectionToken?.() ?? this.token;
    this.pendingToken = null;
    this.clearTokenAckTimer();
    // Same chat, same ids: the server reattaches to the run still going.
    this.config.socket.emit('start-voice-session', this.startPayload);
  }

  /** Refresh about five minutes before the token expires (or on the fixed interval when unknown). */
  private scheduleTokenRefresh(delayMs?: number): void {
    this.clearTokenTimer();
    if (!this.config.getFreshToken || this.ended) return;
    this.armTokenTimer(delayMs ?? this.delayFromToken(this.token, this.config.tokenRefreshIntervalMs ?? TOKEN_REFRESH_INTERVAL_MS, 0));
  }

  private delayFromToken(token: string | null, fallback: number, floorMs: number): number {
    const expiry = tokenExpiryMs(token);
    if (expiry === null) return fallback;
    return Math.max(floorMs, expiry - Date.now() - TOKEN_REFRESH_LEAD_MS);
  }

  private armTokenTimer(delayMs: number): void {
    if (this.ended || this.state !== 'active' || this.tokenTimer) return;
    const refresh = this.config.getFreshToken;
    if (!refresh) return;
    // A refresh that was scheduled before a reconnect or a stop must not act on the newer state.
    const epoch = ++this.refreshEpoch;
    this.tokenTimer = setTimeout(async () => {
      this.tokenTimer = null;
      let next = this.config.tokenRefreshIntervalMs ?? TOKEN_REFRESH_INTERVAL_MS;
      try {
        const token = await refresh();
        if (epoch !== this.refreshEpoch || this.ended) return;
        if (token) {
          // Sent now, adopted only when the server acknowledges it with `token-refreshed`.
          this.pendingToken = token;
          this.config.socket.emit('refresh-token', { token });
          this.clearTokenAckTimer();
          this.tokenAckTimer = setTimeout(() => {
            this.tokenAckTimer = null;
            if (this.ended || this.pendingToken !== token) return;
            this.pendingToken = null;
            this.scheduleTokenRefresh(TOKEN_REFRESH_RETRY_MS);
          }, this.config.tokenAckTimeoutMs ?? TOKEN_ACK_TIMEOUT_MS);
          return;
        }
        next = TOKEN_REFRESH_RETRY_MS;
      } catch (err) {
        if (epoch !== this.refreshEpoch) return;
        console.warn('Voice token refresh failed:', err);
        next = TOKEN_REFRESH_RETRY_MS;
      }
      if (!this.ended && this.state === 'active') this.scheduleTokenRefresh(next);
    }, delayMs);
  }

  /** The server accepted the token it was sent: only now does the refresh clock move to it. */
  private onTokenRefreshed(): void {
    if (this.ended || !this.pendingToken) return;
    this.token = this.pendingToken;
    this.pendingToken = null;
    this.clearTokenAckTimer();
    if (this.state !== 'active') return;
    this.scheduleTokenRefresh(
      this.delayFromToken(this.token, this.config.tokenRefreshIntervalMs ?? TOKEN_REFRESH_INTERVAL_MS, TOKEN_REFRESH_RETRY_MS),
    );
  }

  private clearTokenAckTimer(): void {
    if (this.tokenAckTimer) clearTimeout(this.tokenAckTimer);
    this.tokenAckTimer = null;
  }

  private clearTokenTimer(): void {
    this.refreshEpoch += 1;
    if (this.tokenTimer) clearTimeout(this.tokenTimer);
    this.tokenTimer = null;
  }

  private clearReattachTimer(): void {
    if (this.reattachTimer) clearTimeout(this.reattachTimer);
    this.reattachTimer = null;
  }

  private clearStartTimer(): void {
    if (this.startTimer) clearTimeout(this.startTimer);
    this.startTimer = null;
  }

  /** The single exit for a session that ended without the user pressing stop. */
  private finish(reason: string, message: string): void {
    if (this.ended) return;
    this.cleanup();
    this.setState('disconnected');
    this.config.onSessionEnded?.(reason, message);
  }

  /** Created in the click, with the capture's lifetime: closed when the run ends. */
  private openCaptureContext(sampleRate: number): void {
    this.audioContext = new AudioContext({ sampleRate });
    this.captureRate = sampleRate;
    this.audioContext.resume?.().catch(() => {});
  }

  // Audio capture: mic -> PCM16 -> base64 -> `audio-input`.
  private async startCapture(sampleRate: number): Promise<void> {
    if (!this.mediaStream) return;

    // The announced rate wins; the context opened in the click only guessed it.
    if (!this.audioContext || this.captureRate !== sampleRate) {
      this.audioContext?.close().catch(() => {});
      this.openCaptureContext(sampleRate);
    }
    const context = this.audioContext as AudioContext;

    const processorCode = `
      class PCMProcessor extends AudioWorkletProcessor {
        process(inputs) {
          const input = inputs[0];
          if (input && input[0] && input[0].length > 0) {
            const float32 = input[0];
            const int16 = new Int16Array(float32.length);
            for (let i = 0; i < float32.length; i++) {
              const s = Math.max(-1, Math.min(1, float32[i]));
              int16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
            }
            this.port.postMessage(int16.buffer, [int16.buffer]);
          }
          return true;
        }
      }
      registerProcessor('pcm-processor', PCMProcessor);
    `;
    const blob = new Blob([processorCode], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);

    try {
      await context.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    // The session may have ended while the worklet loaded.
    if (this.ended || this.audioContext !== context || !this.mediaStream) return;

    const source = context.createMediaStreamSource(this.mediaStream);
    const node = new AudioWorkletNode(context, 'pcm-processor');
    if (this.ended) {
      node.disconnect();
      return;
    }
    this.workletNode = node;

    node.port.onmessage = (event: MessageEvent) => {
      // While muted or while the socket is down there is no run to hear us.
      if (this.muted || this.paused || this.ended) return;
      const bytes = new Uint8Array(event.data as ArrayBuffer);
      if (bytes.length === 0) return;
      let binary = '';
      for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
      this.config.socket.emit('audio-input', { data: btoa(binary) });
    };

    source.connect(node);
    // Not connected to the speakers: we don't want to hear our own mic
    node.connect(context.destination);
  }

  private cleanup(): void {
    this.ended = true;
    this.clearTokenTimer();
    this.clearTokenAckTimer();
    this.pendingToken = null;
    this.clearReattachTimer();
    this.clearStartTimer();
    if (this.drainTimer) clearTimeout(this.drainTimer);
    this.drainTimer = null;
    if (this.stopTimer) clearTimeout(this.stopTimer);
    this.stopTimer = null;
    this.inFlightTurns.clear();
    this.awaitingTurn = null;
    this.replyTurns.clear();
    this.endedReplyTurns.clear();

    if (this.workletNode) {
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.audioContext) {
      this.audioContext.close().catch(() => {});
      this.audioContext = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => t.stop());
      this.mediaStream = null;
    }
    this.playback.close();

    for (const [event, handler] of this.listeners) {
      this.config.socket.off(event, handler);
    }
    this.listeners = [];
    this.openReplies.clear();
    this.muted = false;
  }

  private setState(next: VoiceSessionState): void {
    if (this.state === next) return;
    this.state = next;
    this.config.onStateChange(next);
  }
}
