"use strict";

const { postTextGeneration } = require("../../../text-generation-client");
const { newRequestId } = require("../../stream-routes");
const { SentenceAccumulator, stripVocalCues, formatVocalCuesForDisplay } = require("./speech-text");
const { loadAwsSpeech, startTranscribeStream, synthesizeSpeech, TRANSCRIBE_LANGUAGES } = require("./speech-io");

const DEFAULTS = Object.freeze({
  silenceMs: 1500,
  transcribeRenewMs: 10 * 60 * 1000,
  renewHardMs: 20 * 1000,
  drainMs: 5000,
  requestTimeoutMs: 120 * 1000,
  streamGraceMs: 5000,
  maxQueuedAudioBytes: 512 * 1024,
  pollyTimeoutMs: 10 * 1000,
});

const MAX_FRAME_BYTES = 64 * 1024;
const MAX_QUEUED_TURNS = 4;
const MAX_TURN_CHARS = 4000;
const MAX_SENTENCE_CHARS = 3000;
const MAX_PENDING_ITEMS = 64;
const MAX_PENDING_CHARS = 20000;
const MAX_BUFFERED_RESULT_BYTES = 64 * 1024; // transcript held back behind an earlier stream or turn
const MAX_BLOCKED_BYTES = 16 * 1024;
const MAX_STREAMED_CHARS = 64 * 1024;
const MAX_ERROR_CHARS = 300;
const PLAYBACK_BYTES_PER_MS = 32; // 16 kHz PCM16 mono
const SYNTH_LOOKAHEAD = 2;
const AUDIO_CHUNK_BYTES = 8192;
const ERROR_REPEAT_MS = 5000;

/**
 * Transcribe (16 kHz) -> the existing text-chat Lambda -> Polly (16 kHz PCM).
 *
 * Every request carries its own request ID; the route for it is held until the
 * request settles, so `user_message` and `session_complete` still arrive after a
 * barge-in. Student turns are distinct and run strictly one at a time, never
 * while the student is speaking. Every Polly call is tracked by the adapter itself, so
 * stopping always aborts it whatever has happened to the request that started it.
 */
function createTtsPipelineAdapter({ context, ids, token, config, deps = {} }) {
  const polly = context.polly;
  const settings = {
    silenceMs: config.silenceMs ?? DEFAULTS.silenceMs,
    renewMs: config.transcribeRenewMs ?? DEFAULTS.transcribeRenewMs,
    renewHardMs: config.renewHardMs ?? DEFAULTS.renewHardMs,
    drainMs: config.drainMs ?? DEFAULTS.drainMs,
    requestTimeoutMs: config.requestTimeoutMs ?? DEFAULTS.requestTimeoutMs,
    graceMs: deps.streamGraceMs ?? DEFAULTS.streamGraceMs,
    maxQueuedBytes: config.maxQueuedAudioBytes ?? DEFAULTS.maxQueuedAudioBytes,
    pollyTimeoutMs: config.pollyTimeoutMs ?? DEFAULTS.pollyTimeoutMs,
  };
  const logger = deps.logger || console;
  const fetchImpl = deps.fetch || fetch;
  const now = deps.now || Date.now;
  const language = TRANSCRIBE_LANGUAGES.has(polly.language_code) ? polly.language_code : "en-US";
  const routes = config.streamRoutes;

  let sink = null;
  let aws = null;
  let authToken = token;
  let stopped = false;
  let completed = false;
  let diagnosed = false;
  let generation = 1;
  let turnSeq = 0;
  // Student side. A turn is what the student said between two boundaries; it may span several
  // Transcribe streams (renewal). Only the head turn's earliest unfinished stream is applied; results from
  // later streams or turns wait, bounded, so text always joins in speaking order.
  let active = null; // Transcribe stream receiving audio
  const turns = []; // { id, text, closed, heard, streams: [] }, oldest first
  let silenceTimer = null;
  const queue = []; // finished turns waiting for their request: { text, turnId }

  // Reply side.
  let current = null; // the request the next turn must wait for
  const live = new Set(); // requests whose route is still registered
  const synths = new Set(); // every Polly call in flight: { controller, reply }
  let playEnd = 0; // when audio already sent should finish playing, by the clock

  const timers = new Set();
  const lastNotice = new Map();

  function later(fn, ms) {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    if (timer.unref) timer.unref();
    timers.add(timer);
    return timer;
  }
  function cancel(timer) {
    if (timer) {
      clearTimeout(timer);
      timers.delete(timer);
    }
  }

  function error(message) {
    if (!stopped) sink.error(message);
  }
  // Repeating problems (e.g. a bad audio frame per packet) are reported at most once per interval.
  function notify(message) {
    const at = Date.now();
    if (at - (lastNotice.get(message) || 0) < ERROR_REPEAT_MS) return;
    lastNotice.set(message, at);
    error(message);
  }
  function logFailure(what, err) {
    logger.warn(what, { component: "voice", error: err && err.name ? err.name : "Error" });
  }

  const join = (a, b) => (a ? `${a} ${b}` : b);
  const replyActive = () => Boolean(current) && !current.fenced && !current.failed && !current.replyDrained;
  // Audio already sent may still be playing in the browser after the server side has finished.
  const replyBusy = () => replyActive() || now() < playEnd;

  // ---- replies -------------------------------------------------------------------------

  function maybeDiagnosis(r) {
    if (diagnosed || !r.completion) return;
    if (!(r.replyDrained || r.fenced || r.failed)) return;
    diagnosed = true;
    if (!stopped) sink.diagnosis("Session completed successfully");
  }

  function checkIdle(r) {
    maybeDiagnosis(r);
    if (current !== r) return;
    if ((r.fetchDone || r.failed) && (r.replyDrained || r.fenced || r.failed)) {
      current = null;
      pump();
    }
  }

  function abortSynths(reply) {
    for (const entry of [...synths]) if (!reply || entry.reply === reply) entry.controller.abort();
  }

  function cancelReply(r) {
    if (!r.fenced) {
      r.fenced = true;
      abortSynths(r);
    }
    r.items = [];
    r.pendingChars = 0;
    r.accumulator = new SentenceAccumulator();
    endReply(r);
    checkIdle(r);
  }

  function interrupt(reason = "barge_in") {
    generation += 1;
    playEnd = 0;
    const r = current;
    if (r) cancelReply(r);
    sink.interrupted({ reason, generation_id: generation });
  }

  function emitAudio(r, buffer) {
    playEnd = Math.max(playEnd, now()) + buffer.length / PLAYBACK_BYTES_PER_MS;
    for (let at = 0; at < buffer.length; at += AUDIO_CHUNK_BYTES) {
      sink.audio(buffer.subarray(at, at + AUDIO_CHUNK_BYTES).toString("base64"), r.gen);
    }
  }

  function beginReply(r) {
    if (r.started) return;
    r.started = true;
    r.ending = false;
    r.shown = "";
    sink.replyStart({ generation_id: r.gen, turn_id: r.turnId });
    if (r.savedMessageId) sink.replySaved({ generation_id: r.gen, message_id: r.savedMessageId });
  }

  // Appends text to what the student sees of this reply; later pieces carry their separating space.
  function showText(r, text, blocked) {
    const piece = r.shown ? ` ${text}` : text;
    r.shown += piece;
    sink.replyText({ generation_id: r.gen, text: piece, blocked });
  }

  // Closes a started reply once, with its authoritative text.
  function endReply(r, text) {
    if (!r.started || r.ending) return;
    r.ending = true;
    sink.replyEnd({ generation_id: r.gen, text: text === undefined ? r.shown : text, turn_id: r.turnId });
  }

  function startSynth(r, item) {
    if (!item.speech) {
      item.state = "done";
      return;
    }
    item.state = "busy";
    const entry = { controller: new AbortController(), reply: r };
    synths.add(entry);
    const deadline = later(() => entry.controller.abort(), settings.pollyTimeoutMs);
    synthesizeSpeech({ aws, voice: polly, text: item.speech, signal: entry.controller.signal })
      .then(
        (buffer) => {
          item.buffer = buffer;
        },
        (err) => {
          if (r.fenced || stopped) return;
          logFailure("Polly synthesis failed", err);
          if (!r.pollyReported) {
            r.pollyReported = true;
            error("Voice playback failed; the reply is shown as text.");
          }
        },
      )
      .then(() => {
        cancel(deadline);
        synths.delete(entry);
        item.state = "done";
        pumpReply(r);
      });
  }

  // Start Polly for at most the first SYNTH_LOOKAHEAD items, and emit finished items strictly in order.
  function pumpReply(r) {
    if (r.fenced || stopped) return;
    for (;;) {
      for (let i = 0; i < Math.min(SYNTH_LOOKAHEAD, r.items.length); i += 1) {
        if (r.items[i].state === "idle") startSynth(r, r.items[i]);
      }
      const head = r.items[0];
      if (!head || head.state !== "done") break;
      r.items.shift();
      r.pendingChars -= head.size;
      beginReply(r);
      showText(r, head.display);
      if (head.buffer) emitAudio(r, head.buffer);
    }
    if (r.ended && !r.items.length && !r.replyDrained) {
      r.replyDrained = true;
      endReply(r, r.finalText || undefined);
      checkIdle(r);
    }
  }

  function overflow(r) {
    error("The patient's reply was too long to speak.");
    cancelReply(r);
  }

  function addSentences(r, sentences) {
    for (const sentence of sentences) {
      if (sentence.length > MAX_SENTENCE_CHARS) return overflow(r);
      r.pendingChars += sentence.length;
      if (r.items.length >= MAX_PENDING_ITEMS || r.pendingChars > MAX_PENDING_CHARS) return overflow(r);
      r.items.push({
        display: formatVocalCuesForDisplay(sentence),
        speech: stripVocalCues(sentence),
        size: sentence.length,
        state: "idle",
        buffer: null,
      });
    }
    pumpReply(r);
  }

  function showBlocked(r, message) {
    r.ended = true;
    r.replyDrained = true;
    if (!message) return checkIdle(r);
    beginReply(r);
    showText(r, message, true);
    sink.turnBlocked({ turn_id: r.turnId, message });
    endReply(r, message);
    checkIdle(r);
  }

  function onEvent(r, data) {
    if (stopped || !data || typeof data !== "object") return;
    if (data.type === "user_message") {
      if (!r.userMessaged && typeof data.message_id === "string") {
        r.userMessaged = true;
        sink.userMessage({ turn_id: r.turnId, text: r.text, message_id: data.message_id });
      }
      return;
    }
    if (data.type === "ai_message") {
      // The saved id can arrive before the reply is shown; it is announced when the reply starts.
      if (typeof data.message_id === "string") {
        r.savedMessageId = data.message_id;
        if (r.started) sink.replySaved({ generation_id: r.gen, message_id: data.message_id });
      }
      return;
    }
    if (data.type === "session_complete") {
      r.completion = true;
      endConversation();
      maybeDiagnosis(r);
      return;
    }
    if (r.fenced || r.failed) return;
    if (data.blocked === true) r.blocked = true;
    const content = typeof data.content === "string" ? data.content : "";
    if (data.type === "error") {
      // The turn failed in the Lambda: say so, speak nothing further, and let the request settle.
      failRequest(r, content.slice(0, MAX_ERROR_CHARS) || "The patient could not respond.");
      return;
    }
    if (data.type === "chunk") {
      if (r.blocked) {
        r.blockedText += content;
        if (Buffer.byteLength(r.blockedText) > MAX_BLOCKED_BYTES) return overflow(r);
      } else {
        if (!r.streamOverflow) {
          r.streamed += content;
          if (r.streamed.length > MAX_STREAMED_CHARS) r.streamOverflow = true;
        }
        const sentences = r.accumulator.feed(content);
        if (r.accumulator.buffer.length > MAX_SENTENCE_CHARS) return overflow(r);
        addSentences(r, sentences);
      }
    } else if (data.type === "end") {
      if (r.blocked) return showBlocked(r, (content || r.blockedText).trim());
      // The output filter replaced the reply: abort whatever is synthesizing, then show the replacement unspoken.
      if (data.replaced === true) return showAuthoritative(r, content, true);
      if (content && !r.streamOverflow && content !== r.streamed) {
        if (content.startsWith(r.streamed)) {
          // Chunks were lost off the end: speak the missing tail.
          const sentences = r.accumulator.feed(content.slice(r.streamed.length));
          if (r.accumulator.buffer.length > MAX_SENTENCE_CHARS) return overflow(r);
          addSentences(r, sentences);
          if (r.fenced) return;
        } else {
          // The streamed text cannot be trusted: show the authoritative reply instead of speaking on.
          showAuthoritative(r, content);
          return;
        }
      }
      const rest = r.accumulator.flush();
      if (rest) addSentences(r, [rest]);
      if (r.fenced) return;
      if (content) r.finalText = formatVocalCuesForDisplay(content);
      r.ended = true;
      pumpReply(r);
    }
  }

  // The streamed text cannot be trusted: whatever was shown or played is superseded by the final reply.
  // A replaced reply (`blocked`) is shown as a notice and never spoken.
  function showAuthoritative(r, content, blocked = false) {
    abortSynths(r);
    r.items = [];
    r.pendingChars = 0;
    r.accumulator = new SentenceAccumulator();
    const text = blocked ? content.trim() : formatVocalCuesForDisplay(content);
    if (r.started) {
      endReply(r);
      const superseded = r.gen;
      generation += 1;
      playEnd = 0;
      r.gen = generation;
      r.started = false;
      sink.interrupted({ reason: "rewrite", generation_id: generation, superseded_generation_id: superseded });
    }
    if (text) {
      beginReply(r);
      showText(r, text, blocked);
    }
    r.finalText = text;
    r.ended = true;
    pumpReply(r);
  }

  // ---- requests ------------------------------------------------------------------------

  function settle(r) {
    if (r.settled) return;
    r.settled = true;
    cancel(r.graceTimer);
    cancel(r.deadlineTimer);
    r.unregister();
    live.delete(r);
    if (!r.ended && !r.fenced && !r.failed) {
      error("The patient's reply was incomplete.");
      cancelReply(r);
    }
    checkIdle(r);
  }

  function failRequest(r, message) {
    if (r.failed || r.settled) return;
    r.failed = true;
    error(message);
    cancelReply(r);
    settle(r);
  }

  async function sendRequest(r) {
    try {
      const response = await postTextGeneration({
        endpoint: config.textGenerationEndpoint,
        ids,
        selfUrl: config.selfUrl,
        requestId: r.id,
        voiceTurn: true,
        token: authToken,
        message: r.text,
        fetchImpl,
        signal: r.controller.signal,
      });
      if (stopped || r.settled) return;
      if (!response.ok) {
        let body = {};
        try {
          body = (await response.json()) || {};
        } catch {
          // no readable body
        }
        failRequest(r, body.message || body.error || "The patient could not respond.");
        return;
      }
      try {
        if (response.body && response.body.cancel) await response.body.cancel();
      } catch {
        // the body is not needed
      }
      r.fetchDone = true;
      r.graceTimer = later(() => settle(r), settings.graceMs);
      checkIdle(r);
    } catch (err) {
      if (stopped || r.settled) return;
      logFailure("Text generation request failed", err);
      failRequest(r, "The patient could not respond.");
    }
  }

  function startRequest({ text, turnId }) {
    generation += 1;
    const r = {
      id: newRequestId(),
      text,
      turnId,
      gen: generation,
      controller: new AbortController(),
      accumulator: new SentenceAccumulator(),
      items: [],
      pendingChars: 0,
      blockedText: "",
      streamed: "",
      unregister: null,
    };
    try {
      r.unregister = routes.register(r.id, ids.session_id, (data) => onEvent(r, data));
    } catch (err) {
      logFailure("Voice stream route failed", err);
      error("The patient could not respond.");
      return;
    }
    live.add(r);
    current = r;
    r.deadlineTimer = later(() => {
      r.controller.abort();
      failRequest(r, "The patient took too long to respond.");
    }, settings.requestTimeoutMs);
    sendRequest(r);
  }

  function pump() {
    // An open turn with nothing heard yet (a mic that is on but quiet) does not hold the next request back.
    if (stopped || completed || current || turns.some((turn) => turn.heard || turn.closed)) return;
    const next = queue.shift();
    if (next !== undefined) startRequest(next);
  }

  function enqueue(text, turnId) {
    if (completed) return;
    if (queue.length >= MAX_QUEUED_TURNS) {
      error("Too many messages are waiting; that one was dropped.");
      sink.turnDropped({ turn_id: turnId, reason: "queue_full" });
      return;
    }
    queue.push({ text, turnId });
  }

  // The patient ended the chat: nothing more is accepted, though a reply in progress still finishes.
  function endConversation() {
    if (completed) return;
    completed = true;
    queue.length = 0;
    abortStreams();
    cancel(silenceTimer);
    turns.length = 0;
  }

  // ---- student speech ------------------------------------------------------------------

  function armSilence() {
    cancel(silenceTimer);
    silenceTimer = later(closeLastTurn, settings.silenceMs);
  }

  function abortStream(stream) {
    cancel(stream.renewTimer);
    cancel(stream.hardTimer);
    cancel(stream.drainTimer);
    stream.done = true;
    stream.results = [];
    stream.bytes = 0;
    stream.io.abort();
  }

  function abortStreams() {
    for (const turn of turns) for (const stream of turn.streams) if (!stream.done) abortStream(stream);
    active = null;
  }

  function discardTurn(turn) {
    const at = turns.indexOf(turn);
    if (at < 0) return;
    for (const stream of turn.streams) if (!stream.done) abortStream(stream);
    if (turn.streams.includes(active)) active = null;
    turns.splice(at, 1);
    if (turn.heard) sink.turnDropped({ turn_id: turn.id, reason: "discarded" });
    if (!turns.some((t) => !t.closed)) cancel(silenceTimer);
    advance();
  }

  function bufferedBytes() {
    let total = 0;
    for (const turn of turns) for (const stream of turn.streams) total += stream.bytes;
    return total;
  }

  // Apply one result to its turn; the caller guarantees it is the turn's earliest unfinished stream.
  function applyResult(turn, stream, item) {
    turn.heard = true;
    if (item.partial) {
      stream.partial = item.text;
      sink.turnPartial({ turn_id: turn.id, text: join(turn.text, item.text) });
    } else {
      stream.partial = "";
      turn.text = join(turn.text, item.text);
      if (turn.text.length > MAX_TURN_CHARS) {
        error("That message was too long; please say it again in shorter parts.");
        discardTurn(turn);
        return false;
      }
      sink.turnFinal({ turn_id: turn.id, text: turn.text });
    }
    if (!turn.closed) armSilence();
    return true;
  }

  // Apply buffered results in speaking order, and finish the head turn once all its streams are done.
  function advance() {
    if (stopped || completed) return;
    for (;;) {
      const turn = turns[0];
      if (!turn) break;
      for (const stream of turn.streams) {
        const batch = stream.results;
        stream.results = [];
        stream.bytes = 0;
        for (const item of batch) if (!applyResult(turn, stream, item)) return; // the turn was discarded
        if (!stream.done) break;
        // A stream that ended on a partial keeps that text: it is all that was heard.
        if (stream.partial) {
          turn.text = join(turn.text, stream.partial);
          stream.partial = "";
          sink.turnFinal({ turn_id: turn.id, text: turn.text });
        }
      }
      if (!turn.closed || !turn.streams.every((stream) => stream.done)) break;
      turns.shift();
      finishTurn(turn);
    }
    if (!turns.length) cancel(silenceTimer);
    pump();
  }

  function finishTurn(turn) {
    const text = turn.text.trim();
    if (text) enqueue(text, turn.id);
    else sink.turnDropped({ turn_id: turn.id, reason: "no_speech" });
  }

  function onResult(stream, raw, partial) {
    if (stopped || completed || stream.done) return;
    const text = String(raw || "").trim();
    if (!text) return;
    // Speech over a reply, including audio still playing in the browser, interrupts it.
    if (replyBusy()) interrupt("barge_in");
    const buffered = stream.results;
    if (partial && buffered.length && buffered[buffered.length - 1].partial) {
      stream.bytes -= Buffer.byteLength(buffered[buffered.length - 1].text);
      buffered.pop();
    }
    buffered.push({ text, partial });
    stream.bytes += Buffer.byteLength(text);
    advance();
    if (!stream.done && stream.bytes > 0 && bufferedBytes() > MAX_BUFFERED_RESULT_BYTES) {
      error("Speech recognition fell behind; that message was discarded. Please say it again.");
      discardTurn(stream.turn);
    }
  }

  function streamDone(stream, err) {
    if (stream.done) return;
    stream.done = true;
    cancel(stream.renewTimer);
    cancel(stream.hardTimer);
    cancel(stream.drainTimer);
    if (active === stream) active = null;
    if (err && !stopped) {
      logFailure("Transcribe stream failed", err);
      notify("Speech recognition failed.");
    }
    advance();
  }

  function moveToDraining(stream) {
    if (stream.draining || stream.done) return;
    stream.draining = true;
    if (active === stream) active = null;
    cancel(stream.renewTimer);
    cancel(stream.hardTimer);
    stream.drainTimer = later(() => {
      notify("Speech recognition timed out.");
      stream.io.abort();
      streamDone(stream);
    }, settings.drainMs);
    stream.io.close();
  }

  function closeTurn(turn) {
    if (turn.closed) return;
    turn.closed = true;
    cancel(silenceTimer);
    for (const stream of turn.streams) moveToDraining(stream);
    advance();
  }

  function closeLastTurn() {
    if (stopped || completed) return;
    const turn = turns[turns.length - 1];
    if (turn) closeTurn(turn);
  }

  function openStream(turn) {
    const stream = { turn, io: null, results: [], bytes: 0, partial: "", done: false, draining: false };
    stream.io = startTranscribeStream({
      aws,
      language,
      maxQueuedBytes: settings.maxQueuedBytes,
      onPartial: (text) => onResult(stream, text, true),
      onFinal: (text) => onResult(stream, text, false),
    });
    stream.renewTimer = later(() => onRenewDue(stream), settings.renewMs);
    stream.io.finished.then((err) => streamDone(stream, err));
    turn.streams.push(stream);
    active = stream;
    return stream;
  }

  // Renewal never cuts a sentence: it waits for a pause, with a hard deadline for a very long utterance.
  // The turn stays open, and the next audio continues it on a fresh stream.
  function onRenewDue(stream) {
    if (active !== stream) return;
    if (stream.turn.heard) stream.hardTimer = later(() => renew(stream), settings.renewHardMs);
    else renew(stream);
  }
  function renew(stream) {
    if (active === stream) moveToDraining(stream);
  }

  // ---- adapter interface ---------------------------------------------------------------

  return {
    async start(newSink) {
      sink = newSink;
      aws = deps.aws || (deps.loadAws || loadAwsSpeech)(polly.region);
      sink.ready();
    },

    sendAudio(base64) {
      if (stopped || completed) return;
      const frame = Buffer.from(String(base64 || ""), "base64");
      if (!frame.length || frame.length % 2 || frame.length > MAX_FRAME_BYTES) {
        notify("An audio packet was invalid and was skipped.");
        return;
      }
      let stream = active;
      if (!stream) {
        let turn = turns[turns.length - 1];
        if (!turn || turn.closed) {
          if (turns.length >= MAX_QUEUED_TURNS) {
            notify("Too many messages are waiting; that audio was dropped.");
            return;
          }
          turn = { id: `t${++turnSeq}`, text: "", closed: false, heard: false, streams: [] };
          turns.push(turn);
        }
        stream = openStream(turn);
      }
      if (!stream.io.push(frame)) {
        error("Speech recognition fell behind; that message was discarded. Please say it again.");
        discardTurn(stream.turn);
      }
    },

    endAudio() {
      closeLastTurn();
    },

    sendText(text) {
      if (stopped || completed) return;
      const message = String(text || "").trim();
      if (!message) return;
      if (message.length > MAX_TURN_CHARS) {
        error("That message was too long to send.");
        return;
      }
      if (replyBusy()) interrupt("typed");
      const turnId = `t${++turnSeq}`;
      sink.turnFinal({ turn_id: turnId, text: message });
      enqueue(message, turnId);
      pump();
    },

    setToken(next) {
      authToken = next;
    },

    stop() {
      if (stopped) return;
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      abortStreams();
      abortSynths();
      for (const r of live) {
        r.controller.abort();
        r.unregister();
      }
      live.clear();
      current = null;
      queue.length = 0;
      turns.length = 0;
    },
  };
}

module.exports = { createTtsPipelineAdapter };
