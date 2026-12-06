"use strict";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const optionalString = (value) => value === undefined || value === null || isString(value);

/**
 * Validate one record from the AgentCore agent or the local child before it is
 * dispatched. Returns a normalised record, or null when the shape is invalid
 * (callers drop it and debug-log). Unknown but well-formed types pass through
 * so they are ignored by the dispatcher as before.
 */
function parseTransportRecord(record) {
  if (!isObject(record) || !isString(record.type)) return null;
  const type = record.type;
  switch (type) {
    case "audio":
      return isString(record.data) ? { type, data: record.data } : null;
    case "assistant-turn-end":
      return { type };
    case "user-turn-start":
      return Number.isInteger(record.turn) ? { type, turn: record.turn } : { type };
    case "user-saved":
      return isString(record.text) && isString(record.message_id)
        ? { type, text: record.text, message_id: record.message_id, turn: Number.isInteger(record.turn) ? record.turn : undefined }
        : null;
    case "ai-saved":
      return isString(record.message_id) ? { type, message_id: record.message_id } : null;
    case "user-text":
    case "diagnosis_complete":
    case "reply-replaced":
      return isString(record.text) ? { type, text: record.text } : null;
    case "text":
      return isString(record.text) && optionalString(record.role)
        ? { type, text: record.text, role: record.role || undefined }
        : null;
    case "debug":
      return { type, text: isString(record.text) ? record.text : "" };
    case "diagnosis_verdict":
      return { type, verdict: Boolean(record.verdict) };
    case "error":
      return isString(record.error) && optionalString(record.message)
        ? { type, error: record.error, message: record.message || undefined }
        : null;
    default:
      return { type };
  }
}

module.exports = { parseTransportRecord };
