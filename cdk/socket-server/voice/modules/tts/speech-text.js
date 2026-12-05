"use strict";

// Speech text helpers ported from the EC runtime's voice_text_utils.py.

const CUE = /\[[^\[\]]*?\]/g;
const SENTENCE_END = /(?<=[.!?])\s+/g;
// The patient model appends this marker to end the chat; it is never shown or spoken.
const COMPLETION_MARKER = /SESSION COMPLETED\.?/g;

const MAX_BUFFER = 380; // below Polly's billed request size; forces a flush on long unpunctuated runs

function collapse(text) {
  return text.replace(/ {2,}/g, " ").trim();
}

/** Remove bracketed vocal cues such as [sighs softly]; they shape speech in the prompt but are not spoken. */
function stripVocalCues(text) {
  return collapse(String(text || "").replace(COMPLETION_MARKER, "").replace(CUE, ""));
}

/** Keep vocal cues for display, in the readable form EC uses: [hesitantly] -> (hesitantly). */
function formatVocalCuesForDisplay(text) {
  const shown = String(text || "")
    .replace(COMPLETION_MARKER, "")
    .replace(/\[([^\[\]]*?)\]/g, (_, cue) => (cue.trim() ? ` (${cue.trim()}) ` : ""));
  return collapse(shown);
}

// True when index falls inside an unclosed "[", so a sentence end inside a cue is not a split point.
function insideCue(text, index) {
  const before = text.slice(0, index);
  return before.lastIndexOf("[") > before.lastIndexOf("]");
}

/**
 * Accumulates streamed text and yields complete sentences. A flush is forced
 * when the buffer outgrows MAX_BUFFER so long unpunctuated output does not
 * stall speech.
 */
class SentenceAccumulator {
  constructor() {
    this.buffer = "";
  }

  feed(delta) {
    this.buffer += delta || "";
    const sentences = [];
    for (;;) {
      SENTENCE_END.lastIndex = 0;
      let match;
      let found = null;
      while ((match = SENTENCE_END.exec(this.buffer)) !== null) {
        if (!insideCue(this.buffer, match.index)) {
          found = match;
          break;
        }
      }
      if (!found) break;
      const sentence = this.buffer.slice(0, found.index + 1).trim();
      this.buffer = this.buffer.slice(found.index + found[0].length);
      if (sentence) sentences.push(sentence);
    }
    if (this.buffer.length > MAX_BUFFER && !insideCue(this.buffer, this.buffer.length)) {
      const space = this.buffer.lastIndexOf(" ", MAX_BUFFER);
      if (space > 0) {
        sentences.push(this.buffer.slice(0, space).trim());
        this.buffer = this.buffer.slice(space + 1);
      }
    }
    return sentences;
  }

  flush() {
    const rest = this.buffer.trim();
    this.buffer = "";
    return rest;
  }
}

module.exports = { SentenceAccumulator, stripVocalCues, formatVocalCuesForDisplay, MAX_BUFFER };
