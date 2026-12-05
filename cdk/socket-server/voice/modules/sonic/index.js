"use strict";

const { FEATURES } = require("../../contract");
const { VoiceUnavailableError, UNAVAILABLE } = require("../../errors");
const { createAgentCoreAdapter, buildInitConfig } = require("./agentcore");
const { createLocalSonicAdapter } = require("./local");

// Speech-to-speech model: 16 kHz mono PCM16 in, 24 kHz mono PCM16 out. The agent runs either on the
// AgentCore runtime (when configured) or as a local child process; the browser cannot tell which.
const key = "voice_llm";

function describe() {
  return {
    input_format: { encoding: "pcm16", sample_rate: 16000, channels: 1 },
    output_format: { encoding: "pcm16", sample_rate: 24000, channels: 1 },
    features: [FEATURES.BARGE_IN, FEATURES.LIVE_TRANSCRIPT, FEATURES.TYPED_INPUT],
  };
}

function validate() {}

function createAdapter({ context, ids, userId, token, config, deps = {} }) {
  const model = context.model;
  if (!model || model.enabled !== true || model.implementation !== "nova_sonic") {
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
      stopGraceMs: config.stopGraceMs,
    });
  }

  return createLocalSonicAdapter({
    env: { context, ids, userId },
    token,
    getCredentials: deps.getStsCredentials,
    spawnImpl: deps.spawn,
    pythonCmd: config.pythonCmd,
    baseEnv: config.baseEnv,
    stopGraceMs: config.stopGraceMs,
  });
}

module.exports = { key, describe, validate, createAdapter };
