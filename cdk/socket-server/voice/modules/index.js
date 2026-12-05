"use strict";

// The one place voice modes are registered. The trusted context names a mode (`context.module`);
// everything else in the server (session, contract, context) is mode-agnostic and only sees the
// canonical events plus the descriptor a mode reports. To add or remove a mode, edit MODULES below
// and see docs/VOICE_CONTRACT.md.
const { VoiceUnavailableError, UNAVAILABLE } = require("../errors");

const MODULES = [require("./sonic"), require("./tts")];

const byKey = new Map(MODULES.map((mod) => [mod.key, mod]));

function find(context) {
  return byKey.get(context && context.module) || null;
}

/** Throws VoiceContextError when the mode's own part of the context is malformed. */
function validateContext(body) {
  const mod = find(body);
  if (mod) mod.validate(body);
}

/** Build the run's adapter and the descriptor announced in `voice-started`. */
function createVoice({ context, ids, userId, token, config, deps }) {
  const mod = find(context);
  if (!mod) throw new VoiceUnavailableError("unsupported_model", UNAVAILABLE);
  return {
    adapter: mod.createAdapter({ context, ids, userId, token, config, deps }),
    descriptor: mod.describe(context),
  };
}

module.exports = { createVoice, validateContext, keys: () => [...byKey.keys()] };
