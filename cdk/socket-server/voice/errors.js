"use strict";

// The trusted context asks for a voice mode this server cannot run.
class VoiceUnavailableError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const UNAVAILABLE = "This patient's voice mode is not available yet";

module.exports = { VoiceUnavailableError, UNAVAILABLE };
