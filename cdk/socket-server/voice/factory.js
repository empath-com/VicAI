"use strict";

const { createAgentCoreAdapter, buildInitConfig } = require("./adapters/agentcore-sonic");
const { createLocalSonicAdapter } = require("./adapters/local-sonic");
const { createTtsPipelineAdapter } = require("./adapters/tts-pipeline");

const UNAVAILABLE = "This patient's voice mode is not available yet";
const CLIENT_UPDATE = "This voice mode needs an updated app.";

class VoiceUnavailableError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/**
 * Choose the voice implementation from the trusted context. The catalogue
 * entry (module, key, enabled, implementation) is the server's decision; the
 * browser never names a model. `voice_tts` also needs the client to declare
 * the "voice_tts" capability (16 kHz output, generation fencing, interruption).
 */
function clientRequirementError(module, capabilities = []) {
  if (module === "voice_tts" && !capabilities.includes("voice_tts")) {
    return new VoiceUnavailableError("client_unsupported", CLIENT_UPDATE);
  }
  return null;
}

function createVoiceAdapter({ context, ids, userId, token, config, capabilities = [], deps = {} }) {
  if (context.module === "voice_tts") {
    const polly = context.polly;
    const ready =
      polly &&
      polly.voice_id && polly.engine && polly.language_code && polly.region &&
      config.textGenerationEndpoint && config.streamRoutes;
    if (!ready) throw new VoiceUnavailableError("unsupported_voice", UNAVAILABLE);
    const unsupported = clientRequirementError(context.module, capabilities);
    if (unsupported) throw unsupported;
    return createTtsPipelineAdapter({ context, ids, token, config, deps });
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

module.exports = { createVoiceAdapter, clientRequirementError, VoiceUnavailableError, UNAVAILABLE, CLIENT_UPDATE };
