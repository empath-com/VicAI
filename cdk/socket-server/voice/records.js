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
    case "turn-start":
      return isString(record.role) ? { type, role: record.role } : null;
    case "user-text":
    case "diagnosis_complete":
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
