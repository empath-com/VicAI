"use strict";

// Unified voice socket contract. Legacy `*-nova-sonic` names stay as aliases
// until the frontend moves to the `*-voice-session` names (see docs/VOICE_CONTRACT.md).
const START_EVENTS = ["start-voice-session", "start-nova-sonic"];
const STOP_EVENTS = ["stop-voice-session", "stop-nova-sonic"];

// The agent announces readiness by emitting this text; the frontend also filters it.
const READY_SENTINEL = "Nova Sonic ready";

const SESSION_RESTART_DEBOUNCE_MS = 2000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
// A run whose socket dropped is kept this long so the same user can reattach.
const DEFAULT_DISCONNECT_GRACE_MS = 60 * 1000;
// Bounds the context fetch and the WebSocket upgrade while a voice run starts.
const DEFAULT_START_TIMEOUT_MS = 15 * 1000;
// Largest unterminated line accepted from the local child before the run is ended.
const MAX_PARTIAL_LINE_BYTES = 1024 * 1024;

const DEFAULT_ENDED_MESSAGE = "Voice had an issue. Please reconnect to continue where you left off.";

// Nova 2 Sonic: 16 kHz mono PCM16 in, 24 kHz mono PCM16 out.
const INPUT_FORMAT = Object.freeze({ encoding: "pcm16", sample_rate: 16000, channels: 1 });
const OUTPUT_FORMAT = Object.freeze({ encoding: "pcm16", sample_rate: 24000, channels: 1 });

module.exports = {
  START_EVENTS,
  STOP_EVENTS,
  READY_SENTINEL,
  SESSION_RESTART_DEBOUNCE_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_DISCONNECT_GRACE_MS,
  DEFAULT_START_TIMEOUT_MS,
  MAX_PARTIAL_LINE_BYTES,
  DEFAULT_ENDED_MESSAGE,
  INPUT_FORMAT,
  OUTPUT_FORMAT,
};
