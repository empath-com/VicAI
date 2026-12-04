"use strict";

const { createAgentCoreAdapter, buildInitConfig } = require("./adapters/agentcore-sonic");
const { createLocalSonicAdapter } = require("./adapters/local-sonic");

const UNAVAILABLE = "This patient's voice mode is not available yet";

class VoiceUnavailableError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Choose the voice implementation from the trusted context. The catalogue
 * entry (module, key, enabled, implementation) is the server's decision; the
 * browser never names a model.
 */
function createVoiceAdapter({ context, ids, userId, token, config, deps = {} }) {
  if (context.module === "voice_tts") {
    throw new VoiceUnavailableError("unsupported_mode", UNAVAILABLE);
  }
  const model = context.model;
  if (context.module !== "voice_llm" || !model || model.enabled !== true || model.implementation !== "nova_sonic") {
    throw new VoiceUnavailableError("unsupported_model", UNAVAILABLE);
  }
  if (typeof model.id !== "string" || !model.id) {
    throw new VoiceUnavailableError("unsupported_model", UNAVAILABLE);
  }

  if (config.voiceAgentArn) {
    return createAgentCoreAdapter({
      initConfig: buildInitConfig({
        context,
        ids,
        userId,
        token,
        textGenerationEndpoint: config.textGenerationEndpoint,
      }),
      agentArn: config.voiceAgentArn,
      region: config.agentCoreRegion,
      connect: deps.connectAgent,
      handshakeTimeoutMs: config.startTimeoutMs,
    });
  }

  return createLocalSonicAdapter({
    env: { context, ids, userId },
    token,
    getCredentials: deps.getStsCredentials,
    spawnImpl: deps.spawn,
    pythonCmd: config.pythonCmd,
    baseEnv: config.baseEnv,
  });
}

module.exports = { createVoiceAdapter, VoiceUnavailableError, UNAVAILABLE };
