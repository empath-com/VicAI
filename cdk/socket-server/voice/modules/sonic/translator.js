"use strict";

// Maps the Sonic agent's records onto the canonical voice events. Both transports (the AgentCore
// WebSocket and the local child process) deliver the same records, so they share this translator.

const READY_SENTINEL = "Nova Sonic ready";

// Same joining rule the agent uses when it buffers a message for saving.
const join = (current, fragment) => {
  if (!current) return fragment;
  return current.endsWith(" ") || fragment.startsWith(" ") ? current + fragment : `${current} ${fragment}`;
};

// Output audio is 24 kHz mono PCM16: 48 bytes per millisecond.
const OUTPUT_BYTES_PER_MS = 48;

/**
 * One reply is one generation per assistant turn: it opens on the first assistant output and
 * closes on `assistant-turn-end` (or when the student's next turn starts). Text and audio blocks
 * in between belong to the same generation. A student turn is keyed by the agent's turn number;
 * content that arrives before its turn is announced attaches to the turn already open.
 */
function createSonicTranslator(sink, { onReady, now = Date.now }) {
  let generation = 0;
  let reply = null; // open reply: { generation_id, text, turn_id }
  let lastReplyGeneration = null;
  let playbackEndsAt = 0; // estimated wall-clock end of audio already sent to the browser
  let turnCounter = 0;
  let turn = null; // open student turn: { turn_id, text, number } (number is the agent's, once known)
  let answeredTurnId; // the latest student turn: the one a reply that opens now answers

  const newTurnId = () => `t${++turnCounter}`;

  function closeReply() {
    if (!reply) return false;
    const done = reply;
    reply = null;
    lastReplyGeneration = done.generation_id;
    sink.replyEnd({ generation_id: done.generation_id, text: done.text, turn_id: done.turn_id });
    return true;
  }

  function openReply() {
    if (reply) return;
    generation += 1;
    reply = { generation_id: generation, text: "", turn_id: answeredTurnId };
    sink.replyStart({ generation_id: generation, turn_id: answeredTurnId });
  }

  // The student is speaking: whatever the patient is still saying or has queued is stale. The
  // reply may already have ended while its audio is still playing, so the estimate counts too.
  function interruptForStudent() {
    const speaking = closeReply() || now() < playbackEndsAt;
    playbackEndsAt = 0;
    if (!speaking) return;
    generation += 1;
    sink.interrupted({ generation_id: generation, reason: "barge_in" });
  }

  function startUserTurn(number) {
    // Consecutive content blocks of one student turn carry the same number: still the same turn.
    if (turn && number !== undefined && turn.number === number) return;
    interruptForStudent();
    if (turn && turn.number === undefined && number !== undefined) {
      turn.number = number; // early content already opened this turn
      return;
    }
    turn = { turn_id: number === undefined ? newTurnId() : `s${number}`, text: "", number };
    answeredTurnId = turn.turn_id;
  }

  function handle(record) {
    switch (record.type) {
      case "user-turn-start":
        startUserTurn(record.turn);
        break;
      case "assistant-turn-end":
        closeReply();
        break;
      case "user-text":
        if (!turn) startUserTurn();
        turn.text = join(turn.text, record.text);
        sink.turnFinal({ turn_id: turn.turn_id, text: turn.text });
        break;
      case "text": {
        if ((record.role || "assistant") !== "assistant") break;
        if (record.text.includes(READY_SENTINEL)) {
          onReady();
          break;
        }
        openReply();
        const joined = join(reply.text, record.text);
        sink.replyText({ generation_id: reply.generation_id, text: joined.slice(reply.text.length) });
        reply.text = joined;
        break;
      }
      case "audio": {
        openReply();
        const ms = Buffer.byteLength(record.data, "base64") / OUTPUT_BYTES_PER_MS;
        playbackEndsAt = Math.max(now(), playbackEndsAt) + ms;
        sink.audio(record.data, reply.generation_id);
        break;
      }
      case "reply-replaced": {
        // A guardrail replaced the patient's reply: cut what was said and show the refusal instead.
        if (reply) {
          const superseded = reply.generation_id;
          closeReply();
          generation += 1;
          playbackEndsAt = 0;
          sink.interrupted({ generation_id: generation, reason: "rewrite", superseded_generation_id: superseded });
          reply = { generation_id: generation, text: "", turn_id: answeredTurnId };
          sink.replyStart({ generation_id: generation, turn_id: answeredTurnId });
        } else {
          openReply();
        }
        sink.replyText({ generation_id: reply.generation_id, text: record.text });
        reply.text = record.text;
        break;
      }
      case "user-saved": {
        // A typed message has no spoken turn, so it gets an id of its own.
        const spoken = record.turn !== undefined;
        const mine = spoken && turn && turn.number === record.turn ? turn : null;
        const turnId = mine ? mine.turn_id : spoken ? `s${record.turn}` : newTurnId();
        if (!spoken) answeredTurnId = turnId;
        sink.userMessage({ turn_id: turnId, text: record.text, message_id: record.message_id });
        if (mine) turn = null;
        break;
      }
      case "ai-saved": {
        const generationId = reply ? reply.generation_id : lastReplyGeneration;
        if (generationId !== null) sink.replySaved({ generation_id: generationId, message_id: record.message_id });
        break;
      }
      case "diagnosis_complete":
        sink.diagnosis(record.text);
        break;
      case "diagnosis_verdict":
        if (record.verdict) sink.diagnosis("Session completed successfully");
        break;
      case "error":
        if (record.error === "session_timeout" || record.error === "stream_error") {
          sink.ended({ reason: record.error, message: record.message });
        } else if (record.error === "invalid_model") {
          sink.failed({ reason: "invalid_model", message: "Voice model is not available" });
        }
        break;
      default:
        break;
    }
  }

  return { handle };
}

module.exports = { createSonicTranslator, READY_SENTINEL };
