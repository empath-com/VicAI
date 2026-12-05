"use strict";

// Transcribe streaming languages the voice_tts mode accepts; anything else falls back to en-US.
const TRANSCRIBE_LANGUAGES = new Set(["en-US", "en-GB", "en-AU", "en-IN", "es-US"]);

// Largest audio one Polly request may return: 90 s of 16 kHz PCM16 mono.
const MAX_SYNTH_BYTES = 90 * 32000;

/**
 * FIFO of audio buffers consumed as an async iterable, bounded by bytes. A chunk that would not fit is
 * refused (push returns false) and nothing is dropped, so the caller can report the overflow.
 */
function createAudioQueue(maxBytes) {
  const items = [];
  let bytes = 0;
  let closed = false;
  let waiter = null;
  return {
    push(chunk) {
      if (closed) return false;
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve({ value: chunk, done: false });
        return true;
      }
      if (bytes + chunk.length > maxBytes) return false;
      items.push(chunk);
      bytes += chunk.length;
      return true;
    },
    close() {
      closed = true;
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve({ value: undefined, done: true });
      }
    },
    get bytes() {
      return bytes;
    },
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (items.length) {
            const value = items.shift();
            bytes -= value.length;
            return Promise.resolve({ value, done: false });
          }
          if (closed) return Promise.resolve({ value: undefined, done: true });
          return new Promise((resolve) => {
            waiter = resolve;
          });
        },
        return() {
          closed = true;
          return Promise.resolve({ value: undefined, done: true });
        },
      };
    },
  };
}

/** AWS SDK v3 clients and commands, loaded lazily so the adapter can be tested without the SDK. */
function loadAwsSpeech(region) {
  const { TranscribeStreamingClient, StartStreamTranscriptionCommand } = require("@aws-sdk/client-transcribe-streaming");
  const { PollyClient, SynthesizeSpeechCommand } = require("@aws-sdk/client-polly");
  return {
    transcribe: new TranscribeStreamingClient({ region }),
    StartStreamTranscriptionCommand,
    polly: new PollyClient({ region }),
    SynthesizeSpeechCommand,
  };
}

/**
 * Open one Transcribe streaming session (16 kHz PCM16 mono). `finished`
 * resolves, never rejects, with the error that ended it or null. `close()`
 * ends the audio so Transcribe can flush its last results; `abort()` drops them.
 */
function startTranscribeStream({ aws, language, maxQueuedBytes, onPartial, onFinal }) {
  const queue = createAudioQueue(maxQueuedBytes);
  const controller = new AbortController();

  async function* audio() {
    for await (const chunk of queue) yield { AudioEvent: { AudioChunk: chunk } };
  }

  const finished = (async () => {
    try {
      const response = await aws.transcribe.send(
        new aws.StartStreamTranscriptionCommand({
          LanguageCode: language,
          MediaEncoding: "pcm",
          MediaSampleRateHertz: 16000,
          EnablePartialResultsStabilization: true,
          PartialResultsStability: "high",
          AudioStream: audio(),
        }),
        { abortSignal: controller.signal },
      );
      for await (const event of response.TranscriptResultStream) {
        const results = (event.TranscriptEvent && event.TranscriptEvent.Transcript && event.TranscriptEvent.Transcript.Results) || [];
        for (const result of results) {
          const alternative = result.Alternatives && result.Alternatives[0];
          const text = alternative && typeof alternative.Transcript === "string" ? alternative.Transcript : "";
          if (result.IsPartial) onPartial(text);
          else onFinal(text);
        }
      }
      return null;
    } catch (err) {
      return controller.signal.aborted ? null : err;
    }
  })();

  return {
    push: (chunk) => queue.push(chunk),
    close: () => queue.close(),
    abort() {
      queue.close();
      controller.abort();
    },
    finished,
  };
}

function abortError() {
  const err = new Error("Polly request aborted");
  err.name = "AbortError";
  return err;
}

/** Rejects when the signal aborts, so a stalled SDK call or body can never hold the caller. */
function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function releaseStream(stream) {
  try {
    if (stream && typeof stream.destroy === "function") stream.destroy();
  } catch {
    // Already closed
  }
}

/** Reads the whole body incrementally, enforcing the size cap as chunks arrive and releasing on abort. */
async function toBuffer(stream, maxBytes, signal) {
  if (!stream) return Buffer.alloc(0);
  let buffer;
  if (Buffer.isBuffer(stream) || stream instanceof Uint8Array) buffer = Buffer.from(stream);
  else if (typeof stream[Symbol.asyncIterator] === "function" || typeof stream[Symbol.iterator] === "function") {
    const iterator = (stream[Symbol.asyncIterator] || stream[Symbol.iterator]).call(stream);
    const parts = [];
    let total = 0;
    try {
      for (;;) {
        const step = await abortable(Promise.resolve(iterator.next()), signal);
        if (step.done) break;
        total += step.value.length;
        if (total > maxBytes) throw new Error("Polly audio exceeded the size limit");
        parts.push(Buffer.from(step.value));
      }
    } catch (err) {
      // Never await return(): a stalled body would hold this call open.
      Promise.resolve()
        .then(() => iterator.return && iterator.return())
        .catch(() => {});
      releaseStream(stream);
      throw err;
    }
    buffer = Buffer.concat(parts);
  } else if (typeof stream.transformToByteArray === "function") {
    buffer = Buffer.from(await abortable(stream.transformToByteArray(), signal));
  } else {
    throw new Error("Polly returned an unreadable audio stream");
  }
  if (buffer.length > maxBytes) throw new Error("Polly audio exceeded the size limit");
  if (buffer.length % 2) throw new Error("Polly returned malformed PCM audio");
  return buffer;
}

/** One Polly request: plain text in, 16 kHz PCM16 mono out. No other voice or engine is ever tried. */
async function synthesizeSpeech({ aws, voice, text, signal, maxBytes = MAX_SYNTH_BYTES }) {
  const response = await abortable(
    aws.polly.send(
      new aws.SynthesizeSpeechCommand({
        Engine: voice.engine,
        VoiceId: voice.voice_id,
        OutputFormat: "pcm",
        SampleRate: "16000",
        TextType: "text",
        Text: text,
      }),
      { abortSignal: signal },
    ),
    signal,
  );
  try {
    return await toBuffer(response.AudioStream, maxBytes, signal);
  } catch (err) {
    releaseStream(response.AudioStream);
    throw err;
  }
}

module.exports = { TRANSCRIBE_LANGUAGES, createAudioQueue, loadAwsSpeech, startTranscribeStream, synthesizeSpeech, toBuffer };
