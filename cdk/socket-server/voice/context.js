"use strict";

const { DEFAULT_START_TIMEOUT_MS } = require("./contract");
const { VoiceContextError } = require("./context-error");
const { validateContext: validateModuleContext } = require("./modules");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only these identifiers are taken from the browser. Prompts, voice, model and
// completion flags always come from the server-side context. IDs are validated
// and lowercased once, so ownership checks, the run registry and downstream
// calls all see the same canonical spelling.
function pickSessionIds(payload) {
  const source = payload && typeof payload === "object" ? payload : {};
  const ids = {};
  for (const key of ["session_id", "patient_id", "simulation_group_id"]) {
    const value = source[key];
    if (typeof value !== "string" || !UUID.test(value.trim())) {
      throw new VoiceContextError("Voice session requires a valid session_id, patient_id and simulation_group_id");
    }
    ids[key] = value.trim().toLowerCase();
  }
  return ids;
}

function validateContext(body, ids) {
  const ok =
    body &&
    typeof body === "object" &&
    body.session_id === ids.session_id &&
    typeof body.module === "string" &&
    typeof body.patient_name === "string" &&
    typeof body.patient_prompt === "string" &&
    typeof body.system_prompt === "string" &&
    typeof body.voice_id === "string" &&
    typeof body.llm_completion === "boolean" &&
    typeof body.output_guardrail === "boolean";
  if (!ok) throw new VoiceContextError("Voice context response was invalid");
  validateModuleContext(body);
  return body;
}

/**
 * Fetch the trusted voice context from the text-generation Lambda. The socket
 * user's token authorises the request; the shared callback secret proves the
 * caller is this server.  `voiceRegion` is where the voice backend runs, so the
  * Lambda can resolve a voice that exists there.
 */
async function fetchVoiceContext({
  ids, token, endpoint, callbackToken, voiceRegion, fetchImpl = fetch, signal, timeoutMs = DEFAULT_START_TIMEOUT_MS,
}) {
  if (!endpoint) throw new VoiceContextError("Voice context endpoint is not configured");
  if (!callbackToken) throw new VoiceContextError("Voice context authentication is not configured");

  const query = new URLSearchParams({
    simulation_group_id: ids.simulation_group_id,
    session_id: ids.session_id,
    patient_id: ids.patient_id,
    mode: "voice_context",
    ...(voiceRegion ? { voice_region: voiceRegion } : {}),
  });

  // One controller bounds both the request and the body read, and follows the caller's cancellation.
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  const timer = setTimeout(abort, timeoutMs);
  const loadFailure = () =>
    new VoiceContextError(controller.signal.aborted ? "Voice context request timed out" : "Voice context could not be loaded");

  try {
    let response;
    try {
      response = await fetchImpl(`${endpoint}/student/text_generation?${query}`, {
        method: "POST",
        headers: {
          Authorization: token || "",
          "x-callback-token": callbackToken,
          "Content-Type": "application/json",
        },
        body: "{}",
        signal: controller.signal,
      });
    } catch {
      throw loadFailure();
    }

    if (!response.ok) {
      let message = "Voice context could not be loaded";
      try {
        const err = await response.json();
        // 403 carries the voice-off messages, 422 the model/voice configuration ones.
        if ((response.status === 422 || response.status === 403) && err && typeof err.error === "string") {
          message = err.error;
        }
      } catch {
        // keep generic message
      }
      throw new VoiceContextError(message);
    }

    let body;
    try {
      body = await response.json();
    } catch {
      throw controller.signal.aborted ? loadFailure() : new VoiceContextError("Voice context response was invalid");
    }
    return validateContext(body, ids);
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", abort);
  }
}

// The browser names each start with an opaque id; start, stop and the lifecycle events are matched on it.
const ATTEMPT_ID = /^[A-Za-z0-9_-]{8,64}$/;
function parseAttemptId(payload) {
  const value = payload && typeof payload === "object" ? payload.attempt_id : undefined;
  return typeof value === "string" && ATTEMPT_ID.test(value) ? value : null;
}

module.exports = { VoiceContextError, pickSessionIds, parseAttemptId, fetchVoiceContext };
