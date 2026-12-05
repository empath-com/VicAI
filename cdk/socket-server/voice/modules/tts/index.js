"use strict";

const { FEATURES } = require("../../contract");
const { VoiceContextError } = require("../../context-error");
const { VoiceUnavailableError, UNAVAILABLE } = require("../../errors");
const { createTtsPipelineAdapter } = require("./pipeline");

// Transcribe -> the text-chat Lambda -> Polly. Audio is 16 kHz mono PCM16 both ways.
const key = "voice_tts";

function describe() {
  const format = { encoding: "pcm16", sample_rate: 16000, channels: 1 };
  return {
    input_format: format,
    output_format: format,
    features: [FEATURES.BARGE_IN, FEATURES.LIVE_TRANSCRIPT, FEATURES.TYPED_INPUT],
  };
}

const POLLY_FIELDS = ["voice_id", "engine", "language_code", "region"];

function validate(body) {
  const polly = body.polly;
  const valid =
    polly && typeof polly === "object" && POLLY_FIELDS.every((field) => typeof polly[field] === "string" && polly[field]);
  if (!valid) throw new VoiceContextError("Voice context response was invalid");
}

function createAdapter({ context, ids, token, config, deps = {} }) {
  const polly = context.polly;
  const ready = polly && POLLY_FIELDS.every((field) => polly[field]) && config.textGenerationEndpoint && config.streamRoutes;
  if (!ready) throw new VoiceUnavailableError("unsupported_voice", UNAVAILABLE);
  return createTtsPipelineAdapter({ context, ids, token, config, deps });
}

module.exports = { key, describe, validate, createAdapter };
