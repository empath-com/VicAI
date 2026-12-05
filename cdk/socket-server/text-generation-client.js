"use strict";

/**
 * The `/student/text_generation` streaming request, shared by the socket
 * `text-generation` handler and voice turns. The Lambda guards the input, runs
 * retrieval and the chat's pinned model, saves both messages, runs matching and
 * streams chunks back to this server's `/stream-callback`.
 */
function buildTextGenerationUrl({ endpoint, ids, sessionName = "", selfUrl, requestId, voiceTurn = false }) {
  return (
    `${endpoint}/student/text_generation?simulation_group_id=${encodeURIComponent(ids.simulation_group_id)}` +
    `&session_id=${encodeURIComponent(ids.session_id)}&patient_id=${encodeURIComponent(ids.patient_id)}` +
    `&session_name=${encodeURIComponent(sessionName)}&stream=true&stream_callback_url=${encodeURIComponent(selfUrl)}` +
    `&request_id=${encodeURIComponent(requestId)}` +
    // Only voice turns opt in to the saved-message and blocked-turn events.
    (voiceTurn ? "&voice_turn=true" : "")
  );
}

function postTextGeneration({ endpoint, ids, sessionName, selfUrl, requestId, voiceTurn, token, message, fetchImpl = fetch, signal }) {
  return fetchImpl(buildTextGenerationUrl({ endpoint, ids, sessionName, selfUrl, requestId, voiceTurn }), {
    method: "POST",
    headers: {
      Authorization: token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ message_content: message }),
    signal,
  });
}

module.exports = { buildTextGenerationUrl, postTextGeneration };
