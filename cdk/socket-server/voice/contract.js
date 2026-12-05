"use strict";

// Constants shared by every voice mode. Mode-specific values (audio formats, readiness
// markers, transport limits) live in the mode's own folder under voice/modules/.
// The event contract is described in docs/VOICE_CONTRACT.md.

const SESSION_RESTART_DEBOUNCE_MS = 2000;
const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
// A run whose socket dropped is kept this long so the same user can reattach.
const DEFAULT_DISCONNECT_GRACE_MS = 60 * 1000;
// Bounds the context fetch and the WebSocket upgrade while a voice run starts.
const DEFAULT_START_TIMEOUT_MS = 15 * 1000;
// After a client stop, how long a module may take to flush its final saves before it is terminated.
const DEFAULT_STOP_GRACE_MS = 5 * 1000;

const DEFAULT_ENDED_MESSAGE = "Voice had an issue. Please reconnect to continue where you left off.";

// Features a mode may list in `voice-started.features`.
const FEATURES = Object.freeze({
  BARGE_IN: "barge_in",
  LIVE_TRANSCRIPT: "live_transcript",
  TYPED_INPUT: "typed_input",
});

module.exports = {
  SESSION_RESTART_DEBOUNCE_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_DISCONNECT_GRACE_MS,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_STOP_GRACE_MS,
  DEFAULT_ENDED_MESSAGE,
  FEATURES,
};
