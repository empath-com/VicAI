"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

const { attachVoiceHandlers, createVoiceRegistry } = require("../voice/session");
const { createVoice } = require("../voice/modules");
const { VoiceUnavailableError } = require("../voice/errors");
const { fetchVoiceContext, pickSessionIds, VoiceContextError } = require("../voice/context");
const { createAgentCoreAdapter, buildInitConfig, openWebSocket } = require("../voice/modules/sonic/agentcore");
const { createLocalSonicAdapter } = require("../voice/modules/sonic/local");
const { createSonicTranslator } = require("../voice/modules/sonic/translator");

const S1 = "11111111-1111-4111-8111-111111111111";
const S2 = "22222222-2222-4222-8222-222222222222";
const P1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const P2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const G1 = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const G2 = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const IDS = { session_id: S1, patient_id: P1, simulation_group_id: G1 };
// Adapter diagnostics are noise here, and large interleaved output can corrupt the test runner's IPC stream.
for (const level of ["log", "warn", "error", "debug"]) console[level] = () => {};
const MODEL = { key: "nova-2-sonic", enabled: true, implementation: "nova_sonic", id: "amazon.nova-2-sonic-v1:0", region: "us-east-1" };
const CONTEXT = {
  session_id: S1, module: "voice_llm", model: MODEL, voice_id: "amy",
  patient_name: "Pat", patient_prompt: "voice prompt", system_prompt: "sys", llm_completion: true, output_guardrail: true,
};
const quiet = { warn() {}, error() {}, info() {} };

const ATTEMPT = "attempt-0001";
// Starts and stops name their attempt unless a test says otherwise (attempt_id: null, or an explicit id).
const withAttempt = (name, payload) => {
  if (name === "start-voice-session" && payload && typeof payload === "object" && !("attempt_id" in payload)) {
    return { ...payload, attempt_id: ATTEMPT };
  }
  if (name === "stop-voice-session" && payload === undefined) return { attempt_id: ATTEMPT };
  return payload;
};

function fakeSocket() {
  const s = new EventEmitter();
  s.id = "sock1"; s.connected = true; s.userId = "u1"; s.userEmail = "a@b.c";
  s.handshake = { auth: { token: "tok" } };
  s.sent = [];
  s.emit = (name, payload) => { s.sent.push([name, payload]); return true; };
  s.fire = (name, payload) => EventEmitter.prototype.emit.call(s, name, withAttempt(name, payload));
  s.names = () => s.sent.map(([n]) => n);
  return s;
}

function fakeAdapter() {
  const calls = [];
  const a = {
    calls, sink: null,
    start: async (sink) => { a.sink = sink; },
    sendAudio: (d) => calls.push(["audio", d]),
    endAudio: () => calls.push(["end"]),
    sendText: (t) => calls.push(["text", t]),
    setToken: (t) => calls.push(["token", t]),
    stop: () => calls.push(["stop"]),
  };
  return a;
}

const DESCRIPTOR = {
  input_format: { encoding: "pcm16", sample_rate: 16000, channels: 1 },
  output_format: { encoding: "pcm16", sample_rate: 24000, channels: 1 },
  features: ["barge_in", "live_transcript", "typed_input"],
};
const fakeVoice = () => ({ adapter: fakeAdapter(), descriptor: DESCRIPTOR });

function setup(overrides = {}, registryOpts = {}) {
  const socket = fakeSocket();
  const clock = { t: 1000000 };
  const registry = createVoiceRegistry({ now: () => clock.t, idleTimeoutMs: 5000, graceMs: 30000, ...registryOpts });
  const adapters = [];
  const contextCalls = [];
  const handle = attachVoiceHandlers(socket, {
    verifySessionOwnership: async () => ({ authorized: true }),
    verifyToken: async () => ({ sub: "u1", email: "a@b.c" }),
    fetchContext: async (arg) => { contextCalls.push(arg); return CONTEXT; },
    createAdapter: () => { const v = fakeVoice(); adapters.push(v.adapter); return v; },
    registry, now: () => clock.t, logger: quiet,
    ...overrides,
  });
  return { socket, clock, registry, adapters, contextCalls, handle };
}

const tick = () => new Promise((r) => setImmediate(r));

test("a start opens a session and ready emits one voice-started with the module's descriptor", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(adapters.length, 1);
  adapters[0].sink.ready();
  adapters[0].sink.ready();
  assert.deepEqual(socket.names(), ["voice-started"]);
  assert.deepEqual(socket.sent[0][1], {
    module: "voice_llm", resumed: false, attempt_id: ATTEMPT, ...DESCRIPTOR,
  });
});

test("a stop naming the in-flight attempt cancels it before any adapter exists; other ids are ignored", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  socket.fire("stop-voice-session", { attempt_id: "some-other-attempt" });
  socket.fire("stop-voice-session", {});
  await tick();
  assert.equal(adapters.length, 1);
  adapters[0].sink.ready();
  assert.deepEqual(socket.names(), ["voice-started"]);

  const second = setup();
  second.socket.fire("start-voice-session", IDS);
  second.socket.fire("stop-voice-session");
  await tick();
  assert.equal(second.adapters.length, 0);
  assert.deepEqual(second.socket.sent.map(([n, p]) => [n, p.attempt_id, p.reason]), [
    ["voice-session-ended", ATTEMPT, "cancelled"],
  ]);
});

test("a start without a valid attempt_id is refused", async () => {
  const { socket, adapters, contextCalls } = setup();
  socket.fire("start-voice-session", { ...IDS, attempt_id: null });
  socket.fire("start-voice-session", { ...IDS, attempt_id: "short" });
  await tick();
  assert.equal(adapters.length, 0);
  assert.equal(contextCalls.length, 0);
  assert.ok(socket.names().includes("voice-error"));
});

test("a stop for an old attempt does not end the run a newer attempt owns", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  adapters[0].sink.ready();
  socket.fire("stop-voice-session", { attempt_id: "an-older-attempt" });
  await tick();
  assert.equal(adapters[0].calls.filter(([c]) => c === "stop").length, 0);
  assert.ok(!socket.names().includes("voice-session-ended"));
});

test("client prompt, voice and model fields are ignored", async () => {
  const seen = {};
  const { socket } = setup({
    createAdapter: ({ context }) => { seen.context = context; return fakeVoice(); },
  });
  socket.fire("start-voice-session", {
    ...IDS, patient_prompt: "evil", voice_id: "evil", model_id: "evil", system_prompt: "evil", llm_completion: false,
  });
  await tick();
  assert.equal(seen.context.patient_prompt, "voice prompt");
  assert.equal(seen.context.voice_id, "amy");
  assert.throws(() => pickSessionIds({ session_id: "s" }), /requires/);
  assert.deepEqual(pickSessionIds({ ...IDS, model_id: "x" }), IDS);
});

test("ownership denial and missing ids fail closed without fetching context", async () => {
  const denied = setup({ verifySessionOwnership: async () => ({ authorized: false }) });
  denied.socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(denied.contextCalls.length, 0);
  assert.deepEqual(denied.socket.names(), ["voice-error", "voice-session-ended"]);

  const missing = setup();
  missing.socket.fire("start-voice-session", { session_id: S1 });
  await tick();
  assert.equal(missing.contextCalls.length, 0);
  assert.equal(missing.adapters.length, 0);
  assert.deepEqual(missing.socket.names(), ["voice-error", "voice-session-ended"]);
});

test("context failure emits voice-error then voice-session-ended and creates no adapter", async () => {
  const { socket, adapters } = setup({ fetchContext: async () => { throw new Error("boom"); } });
  socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(adapters.length, 0);
  assert.deepEqual(socket.names(), ["voice-error", "voice-session-ended"]);
  assert.equal(socket.sent[0][1].code, "context_failed");
});

test("rapid second start is debounced", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(adapters.length, 1);
});

test("stop aliases end the run once and drop later adapter events", async () => {
  for (const name of ["stop-voice-session", "stop-voice-session"]) {
    const { socket, adapters } = setup();
    socket.fire("start-voice-session", IDS);
    await tick();
    socket.fire(name);
    await tick();
    adapters[0].sink.ended({ reason: "session_limit" });
    adapters[0].sink.audio("x");
    const ended = socket.sent.filter(([n]) => n === "voice-session-ended");
    assert.equal(ended.length, 1, name);
    assert.equal(ended[0][1].reason, "client_stop");
    assert.ok(!socket.names().includes("audio-chunk"));
    assert.ok(adapters[0].calls.some(([c]) => c === "stop"));
  }
});

test("adapter exit emits voice-session-ended once with the default message", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  adapters[0].sink.ended({ reason: "session_limit" });
  adapters[0].sink.ended({ reason: "session_limit" });
  const ended = socket.sent.filter(([n]) => n === "voice-session-ended");
  assert.equal(ended.length, 1);
  assert.match(ended[0][1].message, /Voice had an issue/);
});

test("audio, end-audio and text-input relay to the current adapter only", async () => {
  const { socket, adapters } = setup();
  socket.fire("audio-input", { data: "early" });
  socket.fire("start-voice-session", IDS);
  await tick();
  socket.fire("audio-input", { data: "abc" });
  socket.fire("audio-input", { data: 5 });
  socket.fire("end-audio");
  socket.fire("text-input", { text: "hi" });
  assert.deepEqual(adapters[0].calls, [["audio", "abc"], ["end"], ["text", "hi"]]);
});

test("refresh-token forwards for the same user and rejects another user", async () => {
  const same = setup();
  same.socket.fire("start-voice-session", IDS);
  await tick();
  same.socket.fire("refresh-token", { token: "new" });
  await tick();
  assert.deepEqual(same.adapters[0].calls, [["token", "new"]]);
  assert.equal(same.socket.token, "new");

  const other = setup({ verifyToken: async () => ({ sub: "u2", email: "a@b.c" }) });
  other.socket.fire("start-voice-session", IDS);
  await tick();
  other.socket.fire("refresh-token", { token: "stolen" });
  await tick();
  assert.deepEqual(other.adapters[0].calls, []);
  assert.equal(other.socket.token, "tok");
  assert.equal(other.socket.names().at(-1), "voice-error");
});

test("idle reaper ends silent sessions; vanished sockets get a grace period then client_gone", async () => {
  const idle = setup();
  idle.socket.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(idle.registry.reapIdle(), []);
  idle.clock.t += 6000;
  assert.deepEqual(idle.registry.reapIdle(), [`u1:${S1}`]);
  assert.equal(idle.socket.sent.at(-1)[1].reason, "idle_timeout");
  assert.ok(idle.adapters[0].calls.some(([c]) => c === "stop"));

  const gone = setup({}, { idleTimeoutMs: 600000 });
  gone.socket.fire("start-voice-session", IDS);
  await tick();
  gone.socket.connected = false;
  assert.deepEqual(gone.registry.reapIdle(), []);
  assert.ok(!gone.adapters[0].calls.some(([c]) => c === "stop"));
  gone.clock.t += 31000;
  assert.deepEqual(gone.registry.reapIdle(), [`u1:${S1}`]);
  assert.ok(!gone.socket.names().includes("voice-session-ended"));
  assert.ok(gone.adapters[0].calls.some(([c]) => c === "stop"));
  assert.equal(gone.registry.size(), 0);
});

test("stop during connect closes the late connection", async () => {
  const a = fakeAdapter();
  let release;
  a.start = (sink) => new Promise((r) => { a.sink = sink; release = r; });
  const { socket } = setup({ createAdapter: () => ({ adapter: a, descriptor: DESCRIPTOR }) });
  socket.fire("start-voice-session", IDS);
  await tick();
  socket.fire("stop-voice-session");
  release();
  await tick();
  assert.equal(a.calls.filter(([c]) => c === "stop").length >= 1, true);
});

test("dispose detaches the run for the grace period without notifying", async () => {
  const { socket, adapters, handle, registry } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(registry.size(), 1);
  handle.dispose();
  assert.equal(registry.size(), 1);
  assert.ok(!adapters[0].calls.some(([c]) => c === "stop"));
  assert.ok(!socket.names().includes("voice-session-ended"));
});

test("dispose during the context fetch aborts it", async () => {
  let signal;
  const { socket, handle, adapters } = setup({
    fetchContext: ({ signal: s }) => new Promise((resolve, reject) => {
      signal = s;
      s.addEventListener("abort", () => reject(new Error("aborted")));
    }),
  });
  socket.fire("start-voice-session", IDS);
  await tick();
  handle.dispose();
  await tick();
  assert.equal(signal.aborted, true);
  assert.equal(adapters.length, 0);
  assert.deepEqual(socket.names(), []);
});

// ─── terminal failures ──────────────────────────────────────────────────────

function terminal(socket) {
  return socket.sent.filter(([n]) => n === "voice-error" || n === "voice-session-ended");
}

test("an adapter failure ends the run once with the same specific message on both events", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  adapters[0].sink.failed({ reason: "spawn_failed", message: "Python not found" });
  adapters[0].sink.ended({ reason: "process_exit" });
  adapters[0].sink.failed({ reason: "x", message: "later" });
  assert.deepEqual(terminal(socket), [
    ["voice-error", { code: "spawn_failed", message: "Python not found", attempt_id: ATTEMPT }],
    ["voice-session-ended", { reason: "spawn_failed", message: "Python not found", attempt_id: ATTEMPT }],
  ]);
  assert.ok(adapters[0].calls.some(([c]) => c === "stop"));
});

test("a start that throws ends once with its message", async () => {
  const a = fakeAdapter();
  a.start = async () => { throw new Error("Failed to connect to voice agent"); };
  const { socket, registry } = setup({ createAdapter: () => ({ adapter: a, descriptor: DESCRIPTOR }) });
  socket.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(terminal(socket).map(([n, p]) => [n, p.error || p.message]), [
    ["voice-error", "Failed to connect to voice agent"],
    ["voice-session-ended", "Failed to connect to voice agent"],
  ]);
  assert.equal(registry.size(), 0);
});

test("pre-run failures also end the client's session with the specific message", async () => {
  const ctxFail = setup({ fetchContext: async () => { throw new VoiceContextError("Voice is turned off for this patient.", 403); } });
  ctxFail.socket.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(terminal(ctxFail.socket).map(([n, p]) => [n, p.error || p.message]), [
    ["voice-error", "Voice is turned off for this patient."],
    ["voice-session-ended", "Voice is turned off for this patient."],
  ]);

  const tts = setup({ createAdapter: () => { throw new VoiceUnavailableError("unsupported_mode", "Voice mode is not available yet"); } });
  tts.socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(terminal(tts.socket).length, 2);
  assert.equal(tts.socket.sent[1][1].message, "Voice mode is not available yet");

  const denied = setup({ verifySessionOwnership: async () => ({ authorized: false }) });
  denied.socket.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(denied.socket.names(), ["voice-error", "voice-session-ended"]);
});

test("a failed token refresh stays recoverable", async () => {
  const { socket, adapters } = setup({ verifyToken: async () => { throw new Error("bad"); } });
  socket.fire("start-voice-session", IDS);
  await tick();
  socket.fire("refresh-token", { token: "x" });
  await tick();
  assert.deepEqual(socket.names(), ["voice-error"]);
  assert.ok(!adapters[0].calls.some(([c]) => c === "stop"));
});

// ─── reconnect within the grace period ──────────────────────────────────────

function addSocket(first, { id, userId = "u1", token = "tok2", overrides = {} } = {}) {
  const extra = fakeSocket();
  extra.id = id;
  extra.userId = userId;
  extra.handshake = { auth: { token } };
  const handle = attachVoiceHandlers(extra, {
    verifySessionOwnership: async () => ({ authorized: true }),
    verifyToken: async () => ({ sub: userId, email: "a@b.c" }),
    fetchContext: async (arg) => { first.contextCalls.push(arg); return CONTEXT; },
    createAdapter: () => { const v = fakeVoice(); first.adapters.push(v.adapter); return v; },
    registry: first.registry, now: () => first.clock.t, logger: quiet,
    ...overrides,
  });
  return { extra, handle };
}

function twoSockets(overrides = {}) {
  const first = setup(overrides);
  const { extra, handle } = addSocket(first, { id: "sock2", overrides });
  return { ...first, second: extra, handle2: handle };
}

const stopCalls = (adapter) => adapter.calls.filter(([c]) => c === "stop").length;

test("a real disconnect, then the same user's start, reattaches to the live run", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  t.socket.connected = false;
  t.socket.fire("disconnect"); // the production wiring, not dispose()
  assert.equal(t.registry.size(), 1);
  assert.equal(stopCalls(t.adapters[0]), 0);
  t.clock.t += 10000;

  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.adapters.length, 1);
  assert.equal(t.contextCalls.length, 2); // reattach re-runs the context authorization
  assert.deepEqual(t.adapters[0].calls, [["token", "tok2"]]);
  assert.deepEqual(t.second.names(), ["voice-started"]);
  assert.equal(t.second.sent[0][1].resumed, true);

  t.adapters[0].sink.audio("a");
  assert.equal(t.second.names().at(-1), "audio-chunk");
  assert.ok(!t.socket.names().includes("audio-chunk"));
  t.clock.t += 600000;
  assert.deepEqual(t.registry.reapIdle(), [`u1:${S1}`]);
});

test("a reattach keeps the run's pinned module, not the newly fetched one", async () => {
  let calls = 0;
  const t = twoSockets({
    fetchContext: async () => (++calls === 1 ? CONTEXT : { ...CONTEXT, voice_id: "matthew", module: "voice_other" }),
  });
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  t.socket.fire("disconnect");
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.second.sent.at(-1)[1].module, "voice_llm");
});

test("a reattach that fails authorization is refused and leaves the detached run for its owner", async () => {
  for (const failure of [
    () => { throw new VoiceContextError("Voice is turned off for this group."); },
    () => { throw new VoiceContextError("Access denied"); },
  ]) {
    let deny = false;
    const t = twoSockets({ fetchContext: async () => { if (deny) failure(); return CONTEXT; } });
    t.socket.fire("start-voice-session", IDS);
    await tick();
    t.adapters[0].sink.ready();
    t.socket.fire("disconnect");
    deny = true;
    t.clock.t += 5000;
    t.second.fire("start-voice-session", IDS);
    await tick();
    assert.equal(t.second.sent[0][0], "voice-error");
    assert.equal(t.second.sent[1][0], "voice-session-ended");
    assert.equal(t.adapters.length, 1);
    assert.equal(stopCalls(t.adapters[0]), 0);
    assert.equal(t.registry.size(), 1);

    // still claimable by its rightful owner until the deadline, then reaped
    deny = false;
    t.clock.t += 5000;
    t.second.fire("start-voice-session", IDS);
    await tick();
    assert.equal(t.second.names().at(-1), "voice-started");
  }
});

test("a diagnosis that arrives while detached is delivered on reattach", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  t.socket.connected = false;
  t.socket.fire("disconnect");
  t.adapters[0].sink.diagnosis("Session completed successfully");
  assert.ok(!t.socket.names().includes("diagnosis-complete"));
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(t.second.names(), ["voice-started", "diagnosis-complete"]);
  assert.deepEqual(t.second.sent[1][1], { message: "Session completed successfully" });
});

test("everything that changes state is replayed in order on reattach, bounded to the newest events", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  t.socket.connected = false;
  t.socket.fire("disconnect");
  const sink = t.adapters[0].sink;
  sink.userMessage({ turn_id: "s1", text: "hi", message_id: "m1" });
  sink.replyStart({ generation_id: 1 });
  sink.replyText({ generation_id: 1, text: "x" });
  sink.audio("AAA", 1);
  sink.replyEnd({ generation_id: 1, text: "x" });
  sink.replySaved({ generation_id: 1, message_id: "m2" });
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(t.second.names(), [
    "voice-started", "voice-user-message", "voice-reply-start", "voice-reply-text", "voice-reply-end", "voice-reply-saved",
  ]);

  const flood = twoSockets();
  flood.socket.fire("start-voice-session", IDS);
  await tick();
  flood.adapters[0].sink.ready();
  flood.socket.connected = false;
  flood.socket.fire("disconnect");
  for (let i = 0; i < 500; i++) flood.adapters[0].sink.userMessage({ turn_id: `s${i}`, text: "t", message_id: `m${i}` });
  flood.second.fire("start-voice-session", IDS);
  await tick();
  const replayed = flood.second.sent.filter(([n]) => n === "voice-user-message");
  assert.ok(replayed.length > 0 && replayed.length < 500);
  assert.equal(replayed.at(-1)[1].message_id, "m499");
});

test("a client stop keeps relaying until the adapter has flushed, then ends once", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  let release;
  adapters[0].stop = (opts) => { adapters[0].calls.push(["stop", opts]); return new Promise((r) => { release = r; }); };
  socket.fire("stop-voice-session");
  await tick();
  adapters[0].sink.replySaved({ generation_id: 1, message_id: "last" });
  assert.ok(socket.names().includes("voice-reply-saved"));
  assert.ok(!socket.names().includes("voice-session-ended"));
  release();
  await tick();
  assert.equal(socket.names().filter((n) => n === "voice-session-ended").length, 1);
  assert.deepEqual(adapters[0].calls.find(([c]) => c === "stop")[1], { graceful: true });
});

test("a graceful stop keeps the chat reserved until the flush settles, so a new start conflicts", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  let release;
  t.adapters[0].stop = () => new Promise((r) => { release = r; });
  t.socket.fire("stop-voice-session");
  await tick();
  assert.equal(t.registry.size(), 1);
  assert.deepEqual(t.registry.reapIdle(), []);
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.adapters.length, 1);
  assert.equal(t.second.sent[0][1].code, "conflict");
  release();
  await tick();
  assert.equal(t.registry.size(), 0);
  t.clock.t += 5000;
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.adapters.length, 2);
});

test("a detached run replays reply start, merged text, end and saved for a reply that began while away", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  t.socket.connected = false;
  t.socket.fire("disconnect");
  const sink = t.adapters[0].sink;
  sink.replyStart({ generation_id: 1, turn_id: "t1" });
  sink.replyText({ generation_id: 1, text: "Hel" });
  sink.replyText({ generation_id: 1, text: "lo" });
  sink.replyEnd({ generation_id: 1, text: "Hello", turn_id: "t1" });
  sink.replySaved({ generation_id: 1, message_id: "m9" });
  t.second.fire("start-voice-session", IDS);
  await tick();
  const replay = t.second.sent.filter(([n]) => n.startsWith("voice-reply"));
  assert.deepEqual(replay.map(([n]) => n), ["voice-reply-start", "voice-reply-text", "voice-reply-end", "voice-reply-saved"]);
  assert.equal(replay[1][1].text, "Hello");
  assert.equal(replay[0][1].turn_id, "t1");
});

test("a token refresh is acknowledged with token-refreshed for the owning attempt", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  adapters[0].sink.ready();
  socket.fire("refresh-token", { token: "fresh" });
  await tick();
  const ack = socket.sent.find(([n]) => n === "token-refreshed");
  assert.ok(ack);
  assert.equal(ack[1].attempt_id, ATTEMPT);
});

test("canonical sink events reach the socket with their ids", async () => {
  const { socket, adapters } = setup();
  socket.fire("start-voice-session", IDS);
  await tick();
  const sink = adapters[0].sink;
  sink.turnPartial({ turn_id: "t1", text: "he" });
  sink.turnFinal({ turn_id: "t1", text: "hello" });
  sink.userMessage({ turn_id: "t1", text: "hello", message_id: "m1" });
  sink.turnBlocked({ turn_id: "t1", message: "no" });
  sink.turnDropped({ turn_id: "t2", reason: "no_speech" });
  sink.replyStart({ generation_id: 2 });
  sink.replyText({ generation_id: 2, text: "Hi", blocked: true });
  sink.audio("AAA", 2);
  sink.replyEnd({ generation_id: 2, text: "Hi there" });
  sink.replySaved({ generation_id: 2, message_id: "m2" });
  sink.interrupted({ generation_id: 3, reason: "barge_in" });
  sink.error("careful", "some_code");
  assert.deepEqual(socket.sent, [
    ["voice-transcript-partial", { turn_id: "t1", text: "he" }],
    ["voice-transcript-final", { turn_id: "t1", text: "hello" }],
    ["voice-user-message", { turn_id: "t1", text: "hello", message_id: "m1" }],
    ["voice-turn-blocked", { turn_id: "t1", message: "no" }],
    ["voice-turn-dropped", { turn_id: "t2", reason: "no_speech" }],
    ["voice-reply-start", { generation_id: 2 }],
    ["voice-reply-text", { generation_id: 2, text: "Hi", blocked: true }],
    ["audio-chunk", { generation_id: 2, data: "AAA" }],
    ["voice-reply-end", { generation_id: 2, text: "Hi there" }],
    ["voice-reply-saved", { generation_id: 2, message_id: "m2" }],
    ["voice-interrupted", { generation_id: 3, reason: "barge_in" }],
    ["voice-error", { code: "some_code", message: "careful", attempt_id: ATTEMPT }],
  ]);
});

test("session, contract and context stay free of mode-specific names", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const names = /sonic|nova|tts|polly|voice_llm|agentcore/i;
  for (const file of ["voice/session.js", "voice/contract.js", "voice/context.js", "voice/stream-routes.js"]) {
    const source = fs.readFileSync(path.join(__dirname, "..", file), "utf8");
    assert.doesNotMatch(source, names, file);
  }
});

test("a reattach must name the run's own patient and group", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.socket.fire("disconnect");
  for (const ids of [{ ...IDS, patient_id: P2 }, { ...IDS, simulation_group_id: G2 }]) {
    t.clock.t += 5000;
    t.second.fire("start-voice-session", ids);
    await tick();
  }
  assert.equal(t.contextCalls.length, 1);
  assert.deepEqual(t.second.names(), ["voice-error", "voice-session-ended", "voice-error", "voice-session-ended"]);
  assert.equal(t.adapters.length, 1);
  assert.equal(stopCalls(t.adapters[0]), 0);
  assert.equal(t.registry.size(), 1);
});

test("canonical ids: spelling does not matter, invalid ids never reach ownership or the registry", async () => {
  const owned = [];
  const t = twoSockets({ verifySessionOwnership: async (id) => { owned.push(id); return { authorized: true }; } });
  t.socket.fire("start-voice-session", { ...IDS, session_id: S1.toUpperCase(), patient_id: P1.toUpperCase() });
  await tick();
  assert.deepEqual(owned, [S1]);
  assert.deepEqual(t.contextCalls[0].ids, IDS);
  assert.ok(t.registry.get(`u1:${S1}`));
  t.socket.fire("disconnect");
  t.second.fire("start-voice-session", { ...IDS, session_id: S1.toUpperCase() });
  await tick();
  assert.equal(t.adapters.length, 1);
  assert.equal(t.registry.size(), 1);

  const bad = setup({ verifySessionOwnership: async (id) => { owned.push(`bad:${id}`); return { authorized: true }; } });
  for (const [i, patch] of [{ session_id: "s1" }, { patient_id: "../x" }, { simulation_group_id: `${G1}0` }].entries()) {
    bad.clock.t += 5000 * (i + 1);
    bad.socket.fire("start-voice-session", { ...IDS, ...patch });
    await tick();
  }
  assert.ok(!owned.some((id) => String(id).startsWith("bad:")));
  assert.equal(bad.contextCalls.length, 0);
  assert.equal(bad.registry.size(), 0);
  assert.equal(bad.socket.names().filter((n) => n === "voice-error").length, 3);
});

test("a second window cannot start a chat that is still starting; both completion orders", async () => {
  for (const order of ["first-then-second", "second-then-first"]) {
    let release;
    const hold = new Promise((resolve) => { release = resolve; });
    const t = twoSockets({ fetchContext: async () => { await hold; return CONTEXT; } });
    t.socket.fire("start-voice-session", IDS);
    await tick();
    assert.equal(t.registry.size(), 1); // reserved before the context fetch resolved
    assert.deepEqual(t.registry.reapIdle(), []); // a pending reservation is never reaped

    const second = () => { t.second.fire("start-voice-session", IDS); return tick(); };
    if (order === "first-then-second") {
      release();
      await tick();
      t.adapters[0].sink.ready();
      await second();
    } else {
      await second();
      release();
      await tick();
      t.adapters[0].sink.ready();
    }
    assert.equal(t.adapters.length, 1, order);
    assert.deepEqual(t.second.sent.slice(0, 2), [
      ["voice-error", { code: "conflict", message: "Voice is already starting for this chat in another window.", attempt_id: ATTEMPT }],
      ["voice-session-ended", { reason: "conflict", message: "Voice is already starting for this chat in another window.", attempt_id: ATTEMPT }],
    ], order);
    assert.equal(t.socket.names().at(-1), "voice-started", order);
    assert.equal(stopCalls(t.adapters[0]), 0, order);
    t.adapters[0].sink.audio("a");
    assert.equal(t.socket.names().at(-1), "audio-chunk", order);
  }
});

test("a reservation is released when the start fails or the socket drops mid-start", async () => {
  const failing = setup({ fetchContext: async () => { throw new Error("boom"); } });
  failing.socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(failing.registry.size(), 0);

  let signal;
  const t = twoSockets({ fetchContext: ({ signal: s }) => new Promise((resolve, reject) => { signal = s; s.addEventListener("abort", () => reject(new Error("aborted"))); }) });
  t.socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.registry.size(), 1);
  t.socket.fire("disconnect");
  await tick();
  assert.equal(signal.aborted, true);
  assert.equal(t.registry.size(), 0);
});

test("a run attached to another live socket cannot be started again, and a displaced socket has no start rights", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.clock.t += 5000;
  t.second.fire("start-voice-session", IDS); // attached to a live socket: conflict
  await tick();
  assert.equal(t.second.names()[0], "voice-error");
  assert.equal(t.adapters.length, 1);

  // the first socket drops, the second takes over, then the first (stale) tries again
  t.socket.fire("disconnect");
  t.clock.t += 5000;
  t.second.fire("start-voice-session", IDS);
  await tick();
  t.clock.t += 5000;
  const before = t.second.sent.length;
  t.socket.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.adapters.length, 1);
  assert.equal(t.second.sent.length, before);
  assert.equal(t.socket.names().at(-1), "voice-session-ended");
  t.socket.fire("audio-input", { data: "old" });
  t.socket.fire("stop-voice-session");
  t.second.fire("audio-input", { data: "new" });
  assert.deepEqual(t.adapters[0].calls.filter(([c]) => c === "audio"), [["audio", "new"]]);
});

test("a reconnect after the grace deadline but before the sweep finalizes the old run and starts fresh", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.socket.fire("disconnect");
  t.clock.t += 30000; // exactly the grace period; the sweeper has not run
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.equal(stopCalls(t.adapters[0]), 1);
  assert.equal(t.adapters.length, 2);
  assert.ok(!t.second.sent.some(([, p]) => p && p.resumed));
  assert.equal(t.registry.size(), 1);
  assert.equal(t.contextCalls.length, 2);
});

test("a deadline that passes while the reattach is authorizing is honoured", async () => {
  let advance = () => {};
  const t = twoSockets({ fetchContext: async () => { advance(); return CONTEXT; } });
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.socket.fire("disconnect");
  t.clock.t += 29000;
  advance = () => { t.clock.t += 2000; };
  t.second.fire("start-voice-session", IDS);
  await tick();
  assert.equal(stopCalls(t.adapters[0]), 1);
  assert.equal(t.adapters.length, 2);
});

test("the same user starting a different chat gets its own run and never reattaches another", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.socket.fire("disconnect");
  t.clock.t += 5000;
  t.second.fire("start-voice-session", { ...IDS, session_id: S2 });
  await tick();
  assert.equal(t.adapters.length, 2);
  assert.deepEqual(t.adapters[0].calls, []);
  assert.equal(t.registry.size(), 2);
  assert.ok(!t.second.sent.some(([, p]) => p && p.resumed));

  // a different user never reattaches the first chat
  const other = addSocket(t, { id: "sock3", userId: "u2" });
  t.clock.t += 5000;
  other.extra.fire("start-voice-session", IDS);
  await tick();
  assert.equal(t.adapters.length, 3);
  assert.equal(t.registry.size(), 3);
});

test("a rejected start leaves an active run and its UI alone", async () => {
  const t = setup({
    fetchContext: async (arg) => {
      if (arg.ids.patient_id === P2) throw new VoiceContextError("Voice is turned off for this patient.");
      return CONTEXT;
    },
    verifySessionOwnership: async (id) => ({ authorized: id !== S2 }),
  });
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  const attempts = [
    { session_id: "nope" }, // invalid
    { session_id: S2 }, // not owned
    { patient_id: P2 }, // context denied
  ];
  for (const patch of attempts) {
    t.clock.t += 5000;
    t.socket.sent.length = 0;
    t.socket.fire("start-voice-session", { ...IDS, ...patch });
    await tick();
    assert.deepEqual(t.socket.names(), ["voice-error"], JSON.stringify(patch));
  }
  assert.equal(stopCalls(t.adapters[0]), 0);
  t.socket.fire("audio-input", { data: "still" });
  assert.deepEqual(t.adapters[0].calls, [["audio", "still"]]);
  assert.equal(t.registry.size(), 1);
});

test("a second start while this socket's own start is in flight is rejected without disturbing it", async () => {
  let release;
  const hold = new Promise((resolve) => { release = resolve; });
  const t = setup({ fetchContext: async () => { await hold; return CONTEXT; } });
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.clock.t += 5000;
  t.socket.fire("start-voice-session", IDS);
  await tick();
  assert.deepEqual(t.socket.names(), ["voice-error"]);
  release();
  await tick();
  assert.equal(t.adapters.length, 1);
  t.adapters[0].sink.ready();
  assert.equal(t.socket.names().at(-1), "voice-started");
});

// ─── factory ────────────────────────────────────────────────────────────────

const base = { ids: IDS, userId: "u1", token: "tok" };

test("registry picks AgentCore when configured and local otherwise, and reports the descriptor", () => {
  const agent = createVoice({ ...base, context: CONTEXT, config: { voiceAgentArn: "arn", agentCoreRegion: "ca-central-1" } });
  assert.equal(agent.adapter.kind, "agentcore");
  assert.deepEqual(agent.descriptor, DESCRIPTOR);
  const local = createVoice({ ...base, context: CONTEXT, config: { voiceAgentArn: "", baseEnv: {} }, deps: {} });
  assert.equal(local.adapter.kind, "local");
});

test("registry passes the start timeout to the AgentCore handshake", async () => {
  let seen;
  const { adapter } = createVoice({
    ...base, context: CONTEXT, config: { voiceAgentArn: "arn", startTimeoutMs: 1234 },
    deps: { connectAgent: async (opts) => { seen = opts; throw new Error("stop here"); } },
  });
  await assert.rejects(adapter.start(sinkRecorder().sink));
  assert.equal(seen.handshakeTimeoutMs, 1234);
});

test("registry refuses unknown, disabled and non-sonic models, and voice_tts without a resolved voice", () => {
  const config = { voiceAgentArn: "arn" };
  const cases = [
    [{ ...CONTEXT, module: "voice_tts" }, "unsupported_voice"],
    [{ ...CONTEXT, model: { ...MODEL, enabled: false } }, "unsupported_model"],
    [{ ...CONTEXT, model: null }, "unsupported_model"],
    [{ ...CONTEXT, model: { ...MODEL, implementation: "other" } }, "unsupported_model"],
    [{ ...CONTEXT, module: "mystery" }, "unsupported_model"],
  ];
  for (const [context, reason] of cases) {
    assert.throws(() => createVoice({ ...base, context, config }), (e) => e instanceof VoiceUnavailableError && e.reason === reason);
  }
});

test("the sonic translator emits canonical sequences", () => {
  const { sink, events } = sinkRecorder();
  const tr = createSonicTranslator(sink, { onReady: () => events.push(["onReady"]), now: () => 0 });
  tr.handle({ type: "text", role: "assistant", text: "Nova Sonic ready" });
  tr.handle({ type: "user-turn-start", turn: 1 });
  tr.handle({ type: "user-text", text: "hello" });
  tr.handle({ type: "user-text", text: "doctor" });
  tr.handle({ type: "user-saved", text: "hello doctor", message_id: "m1", turn: 1 });
  tr.handle({ type: "text", role: "assistant", text: "Hi" });
  tr.handle({ type: "text", role: "assistant", text: "there" });
  tr.handle({ type: "audio", data: "AA" });
  tr.handle({ type: "assistant-turn-end" });
  tr.handle({ type: "ai-saved", message_id: "m2" });
  tr.handle({ type: "user-turn-start", turn: 2 });
  assert.deepEqual(events, [
    ["onReady"],
    ["turnFinal", { turn_id: "s1", text: "hello" }],
    ["turnFinal", { turn_id: "s1", text: "hello doctor" }],
    ["userMessage", { turn_id: "s1", text: "hello doctor", message_id: "m1" }],
    ["replyStart", { generation_id: 1, turn_id: "s1" }],
    ["replyText", { generation_id: 1, text: "Hi" }],
    ["replyText", { generation_id: 1, text: " there" }],
    ["audio", "AA"],
    ["replyEnd", { generation_id: 1, text: "Hi there", turn_id: "s1" }],
    ["replySaved", { generation_id: 1, message_id: "m2" }],
    ["interrupted", { generation_id: 2, reason: "barge_in" }],
  ]);
});

test("consecutive USER blocks with one turn number are one student turn; a reply names the turn it answers", () => {
  const { sink, events } = sinkRecorder();
  const tr = createSonicTranslator(sink, { onReady() {}, now: () => 0 });
  tr.handle({ type: "user-turn-start", turn: 1 });
  tr.handle({ type: "user-text", text: "my chest" });
  tr.handle({ type: "user-turn-start", turn: 1 });
  tr.handle({ type: "user-text", text: "hurts" });
  tr.handle({ type: "user-saved", text: "my chest hurts", message_id: "m1", turn: 1 });
  tr.handle({ type: "text", role: "assistant", text: "Where?" });
  assert.deepEqual(events.filter(([n]) => n === "turnFinal").map(([, a]) => a.turn_id), ["s1", "s1"]);
  assert.equal(events.some(([n]) => n === "interrupted"), false);
  assert.deepEqual(events.find(([n]) => n === "replyStart")[1], { generation_id: 1, turn_id: "s1" });
});

test("the sonic translator keeps blocks of one assistant turn in one generation and attaches early user content", () => {
  let clock = 0;
  const { sink, events } = sinkRecorder();
  const tr = createSonicTranslator(sink, { onReady() {}, now: () => clock });
  tr.handle({ type: "text", role: "assistant", text: "One." });
  tr.handle({ type: "audio", data: "AA" });
  tr.handle({ type: "text", role: "assistant", text: "Two." });
  tr.handle({ type: "audio", data: "AA" });
  tr.handle({ type: "assistant-turn-end" });
  assert.deepEqual(events.map(([n]) => n), ["replyStart", "replyText", "audio", "replyText", "audio", "replyEnd"]);
  assert.ok(events.every(([, a]) => typeof a === "string" || a.generation_id === 1));

  events.length = 0;
  clock = 1000;
  // The student's words arrive before the turn is announced, then are adopted by it.
  tr.handle({ type: "user-text", text: "my chest" });
  tr.handle({ type: "user-turn-start", turn: 1 });
  tr.handle({ type: "user-text", text: "hurts" });
  tr.handle({ type: "user-saved", text: "my chest hurts", message_id: "m1", turn: 1 });
  tr.handle({ type: "user-saved", text: "typed", message_id: "m2" });
  assert.deepEqual(events.map(([n, a]) => [n, a.turn_id]), [
    ["turnFinal", "t1"], ["turnFinal", "t1"], ["userMessage", "t1"], ["userMessage", "t2"],
  ]);
});

test("the sonic translator interrupts audio still playing after the reply ended, and not after it finished", () => {
  let clock = 0;
  const { sink, events } = sinkRecorder();
  const tr = createSonicTranslator(sink, { onReady() {}, now: () => clock });
  const audio = Buffer.alloc(48000).toString("base64"); // 1 s
  tr.handle({ type: "audio", data: audio });
  tr.handle({ type: "assistant-turn-end" });
  clock = 500;
  tr.handle({ type: "user-turn-start", turn: 1 });
  assert.deepEqual(events.at(-1), ["interrupted", { generation_id: 2, reason: "barge_in" }]);
  events.length = 0;
  tr.handle({ type: "audio", data: audio });
  tr.handle({ type: "assistant-turn-end" });
  clock = 5000;
  tr.handle({ type: "user-turn-start", turn: 2 });
  assert.ok(!events.some(([n]) => n === "interrupted"));
});

test("init config carries the resolved model id and region from the context", () => {
  const init = buildInitConfig({ context: CONTEXT, ids: IDS, userId: "u1", token: "tok", textGenerationEndpoint: "https://x" });
  assert.equal(init.model_id, "amazon.nova-2-sonic-v1:0");
  assert.equal(init.model_region, "us-east-1");
  assert.equal(init.patient_prompt, "voice prompt");
  assert.equal(init.voice_id, "amy");
  assert.equal(init.output_guardrail, true);
});

test("the sonic translator replaces a reply the guardrail blocked and names the one it supersedes", () => {
  const { sink, events } = sinkRecorder();
  const tr = createSonicTranslator(sink, { onReady() {}, now: () => 0 });
  tr.handle({ type: "user-turn-start", turn: 1 });
  tr.handle({ type: "text", role: "assistant", text: "Fine so far" });
  events.length = 0;
  tr.handle({ type: "reply-replaced", text: "Refused" });
  tr.handle({ type: "assistant-turn-end" });
  tr.handle({ type: "ai-saved", message_id: "m2" });
  assert.deepEqual(events, [
    ["replyEnd", { generation_id: 1, text: "Fine so far", turn_id: "s1" }],
    ["interrupted", { generation_id: 2, reason: "rewrite", superseded_generation_id: 1 }],
    ["replyStart", { generation_id: 2, turn_id: "s1" }],
    ["replyText", { generation_id: 2, text: "Refused" }],
    ["replyEnd", { generation_id: 2, text: "Refused", turn_id: "s1" }],
    ["replySaved", { generation_id: 2, message_id: "m2" }],
  ]);
});

test("a refusal with no reply open starts the reply itself", () => {
  const { sink, events } = sinkRecorder();
  const tr = createSonicTranslator(sink, { onReady() {}, now: () => 0 });
  tr.handle({ type: "reply-replaced", text: "Refused" });
  assert.deepEqual(events.map(([n]) => n), ["replyStart", "replyText"]);
});

// ─── context fetch ──────────────────────────────────────────────────────────

test("fetchVoiceContext sends the secret header and validates the response", async () => {
  let call;
  const ok = (body, status = 200) => async (url, init) => { call = { url, init }; return { ok: status < 300, status, json: async () => body }; };
  const body = await fetchVoiceContext({ ids: IDS, token: "tok", endpoint: "https://api", callbackToken: "sek", fetchImpl: ok(CONTEXT) });
  assert.equal(body.voice_id, "amy");
  assert.match(call.url, /mode=voice_context/);
  assert.equal(call.init.headers["x-callback-token"], "sek");
  assert.equal(call.init.headers.Authorization, "tok");

  await assert.rejects(fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "", fetchImpl: ok(CONTEXT) }));
  await assert.rejects(fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "s", fetchImpl: ok({ session_id: "other" }) }));
  await assert.rejects(
    fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "s", fetchImpl: ok({ error: "Voice not allowed" }, 422) }),
    /Voice not allowed/,
  );
  await assert.rejects(
    fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "s", fetchImpl: ok({ error: "secret detail" }, 500) }),
    /could not be loaded/,
  );
  await assert.rejects(
    fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "s", fetchImpl: ok({ error: "Voice is turned off for this group." }, 403) }),
    /turned off for this group/,
  );
});

test("fetchVoiceContext times out and follows the caller's abort", async () => {
  const hang = (_url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  await assert.rejects(
    fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "s", fetchImpl: hang, timeoutMs: 10 }),
    /timed out/,
  );
  const controller = new AbortController();
  const pending = fetchVoiceContext({ ids: IDS, token: "t", endpoint: "https://api", callbackToken: "s", fetchImpl: hang, signal: controller.signal, timeoutMs: 60000 });
  controller.abort();
  await assert.rejects(pending, /timed out/);
});

// ─── adapters ───────────────────────────────────────────────────────────────

function sinkRecorder() {
  const events = [];
  const sink = {};
  for (const n of ["audio", "replyStart", "replyText", "replyEnd", "replySaved", "interrupted", "turnPartial", "turnFinal", "userMessage", "turnBlocked", "turnDropped", "ready", "diagnosis", "error", "ended", "failed"]) sink[n] = (a) => events.push([n, a]);
  return { sink, events };
}

function fakeWs() {
  const ws = new EventEmitter();
  ws.readyState = 1; ws.sent = []; ws.send = (s) => ws.sent.push(JSON.parse(s)); ws.closed = 0;
  ws.close = () => { ws.closed++; ws.emit("close", 1000, ""); };
  return ws;
}

test("agentcore adapter sends init with the context, maps agent messages and client commands", async () => {
  const ws = fakeWs();
  const adapter = createAgentCoreAdapter({ initConfig: { session_id: S1, cognito_token: "tok" }, agentArn: "arn", region: "r", connect: async () => ws });
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  assert.deepEqual(ws.sent[0], { type: "init", session_id: S1, cognito_token: "tok" });
  const msg = (m) => ws.emit("message", Buffer.from(JSON.stringify(m)));
  msg({ type: "audio", data: "a" });
  msg({ type: "user-turn-start" });
  msg({ type: "text", text: "Nova Sonic ready", role: "assistant" });
  msg({ type: "diagnosis_verdict", verdict: true });
  msg({ type: "error", error: "stream_error", message: "m" });
  assert.deepEqual(events.map(([n]) => n), ["replyStart", "audio", "replyEnd", "interrupted", "ready", "diagnosis", "ended"]);

  adapter.sendAudio("x"); adapter.sendAudio("y"); adapter.endAudio(); adapter.setToken("t"); adapter.sendText("hi");
  assert.deepEqual(ws.sent.slice(1).map((m) => m.type), ["start_audio", "audio", "audio", "end_audio", "set_token", "text"]);
  adapter.stop();
  assert.equal(ws.sent.at(-1).type, "end_session");
});

test("agentcore drops malformed records without throwing and keeps working", async () => {
  const ws = fakeWs();
  const adapter = createAgentCoreAdapter({ initConfig: {}, agentArn: "arn", region: "r", connect: async () => ws });
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  const raw = (s) => ws.emit("message", Buffer.from(s));
  for (const bad of [
    "null", "7", '"text"', "[]", "{}", '{"type":5}', '{"type":null}', '{"type":"text","text":5}',
    '{"type":"text","text":"hi","role":{}}', '{"type":"audio"}', '{"type":"turn-start"}', '{"type":"user-text","text":null}',
    '{"type":"diagnosis_complete"}', '{"type":"error","error":{}}', "not json",
  ]) {
    assert.doesNotThrow(() => raw(bad), bad);
  }
  assert.deepEqual(events, []);
  raw('{"type":"text","text":"Nova Sonic ready"}');
  assert.deepEqual(events.map(([n]) => n), ["ready"]);
});

test("agentcore survives a sink that throws on a valid record", async () => {
  const ws = fakeWs();
  const adapter = createAgentCoreAdapter({ initConfig: {}, agentArn: "arn", region: "r", connect: async () => ws });
  const { sink } = sinkRecorder();
  sink.audio = () => { throw new Error("sink exploded"); };
  await adapter.start(sink);
  assert.doesNotThrow(() => ws.emit("message", Buffer.from('{"type":"audio","data":"a"}')));
});

test("agentcore invalid_model is terminal", async () => {
  const ws = fakeWs();
  const adapter = createAgentCoreAdapter({ initConfig: {}, agentArn: "arn", region: "r", connect: async () => ws });
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  ws.emit("message", Buffer.from(JSON.stringify({ type: "error", error: "invalid_model" })));
  assert.equal(events[0][0], "failed");
  assert.equal(events[0][1].reason, "invalid_model");
});

test("agentcore init carries the token refreshed while connecting", async () => {
  const ws = fakeWs();
  let release;
  const adapter = createAgentCoreAdapter({
    initConfig: { cognito_token: "old" }, agentArn: "arn", region: "r",
    connect: () => new Promise((resolve) => { release = () => resolve(ws); }),
  });
  const started = adapter.start(sinkRecorder().sink);
  adapter.setToken("fresh");
  release();
  await started;
  assert.equal(ws.sent[0].cognito_token, "fresh");
});

test("stopping a stalled agentcore connect closes the pending socket and sends nothing", async () => {
  const pending = fakeWs();
  pending.readyState = 0;
  let release;
  const adapter = createAgentCoreAdapter({
    initConfig: {}, agentArn: "arn", region: "r",
    connect: ({ onSocket }) => new Promise((resolve) => { onSocket(pending); release = () => resolve(pending); }),
  });
  const started = adapter.start(sinkRecorder().sink);
  adapter.stop();
  assert.equal(pending.closed, 1);
  release();
  await started;
  assert.deepEqual(pending.sent, []);
});

test("a connect that resolves after stop is closed without init", async () => {
  const late = fakeWs();
  let release;
  const adapter = createAgentCoreAdapter({
    initConfig: {}, agentArn: "arn", region: "r", connect: () => new Promise((resolve) => { release = () => resolve(late); }),
  });
  const started = adapter.start(sinkRecorder().sink);
  adapter.stop();
  release();
  await started;
  assert.equal(late.closed, 1);
  assert.deepEqual(late.sent, []);
});

test("openWebSocket passes the handshake timeout and rejects a failed upgrade", async () => {
  let created;
  class Fake extends EventEmitter {
    constructor(url, opts) { super(); created = { url, opts, ws: this }; }
  }
  const attempt = (fire) => {
    const p = openWebSocket({ WebSocketImpl: Fake, url: "wss://x", headers: { h: 1 }, handshakeTimeoutMs: 777, onSocket: () => fire(() => created.ws) });
    return p;
  };
  const opened = attempt(() => {});
  assert.equal(created.opts.handshakeTimeout, 777);
  created.ws.emit("open");
  assert.equal(await opened, created.ws);

  const errored = attempt(() => {});
  created.ws.emit("error", new Error("timeout"));
  await assert.rejects(errored, /timeout/);
  const closed = attempt(() => {});
  created.ws.emit("close");
  await assert.rejects(closed, /closed before/);
});

function fakeChild(cmd) {
  const c = new EventEmitter();
  c.stdout = new PassThrough(); c.stderr = new EventEmitter();
  c.stdin = Object.assign(new EventEmitter(), { writable: true, written: [], write(s) { this.written.push(JSON.parse(s)); } });
  c.killed = 0;
  c.kill = () => { c.killed++; c.emit("close", 0); };
  c.cmd = cmd;
  return c;
}

function localSetup(extra = {}) {
  const spawned = [];
  const adapter = createLocalSonicAdapter({
    env: { context: CONTEXT, ids: IDS, userId: "u1" }, token: "tok", baseEnv: {},
    spawnImpl: (cmd, args, opts) => { const c = fakeChild(cmd); c.env = opts.env; spawned.push(c); return c; },
    ...extra,
  });
  return { adapter, spawned };
}

test("local adapter buffers split stdout lines, gates audio on ready, and retries with python", async () => {
  const { adapter, spawned } = localSetup();
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  spawned[0].emit("error", Object.assign(new Error("nope"), { code: "ENOENT" }));
  assert.equal(spawned[1].cmd, "python");

  const child = spawned[1];
  adapter.sendAudio("early");
  assert.equal(child.stdin.written.length, 0);
  child.stdout.write('{"type":"text","text":"Nova Son');
  child.stdout.write('ic ready"}\n');
  await tick();
  assert.deepEqual(events.map(([n]) => n), ["ready"]);
  adapter.sendAudio("a");
  adapter.setToken("new");
  adapter.sendText("typed");
  assert.deepEqual(child.stdin.written.map((m) => m.type), ["start_audio", "audio", "set_token", "text"]);
  assert.equal(child.stdin.written.at(-1).text, "typed");
});

test("a graceful local stop ends stdin and waits for the child's final flush; a stuck child is killed after the bound", async () => {
  const { adapter, spawned } = localSetup({ stopGraceMs: 30 });
  const { sink } = sinkRecorder();
  await adapter.start(sink);
  const child = spawned[0];
  child.stdin.end = () => { child.stdin.ended = true; };
  const stopping = adapter.stop({ graceful: true });
  assert.equal(child.killed, 0);
  assert.ok(child.stdin.ended);
  child.stdout.write('{"type":"ai-saved","message_id":"last"}\n');
  await tick();
  child.emit("close", 0);
  await stopping;
  assert.equal(child.killed, 0);

  const stuck = localSetup({ stopGraceMs: 20 });
  await stuck.adapter.start(sinkRecorder().sink);
  stuck.spawned[0].stdin.end = () => {};
  await stuck.adapter.stop({ graceful: true });
  assert.equal(stuck.spawned[0].killed, 1);
});

test("local adapter reports Python missing once when both interpreters are absent", async () => {
  const { adapter, spawned } = localSetup();
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  spawned[0].emit("error", Object.assign(new Error("nope"), { code: "ENOENT" }));
  spawned[1].emit("error", Object.assign(new Error("nope"), { code: "ENOENT" }));
  assert.deepEqual(events, [["failed", { reason: "spawn_failed", message: "Python not found" }]]);
});

test("local adapter decodes multibyte characters split across chunks", async () => {
  const { adapter, spawned } = localSetup();
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  const bytes = Buffer.from('{"type":"user-text","text":"café 😀"}\n');
  const cut = bytes.indexOf(0xf0) + 2;
  spawned[0].stdout.write(bytes.subarray(0, cut));
  spawned[0].stdout.write(bytes.subarray(cut));
  await tick();
  assert.deepEqual(events, [["turnFinal", { turn_id: "t1", text: "café 😀" }]]);
});

test("local adapter ends the run on an oversized unterminated line", async () => {
  const { adapter, spawned } = localSetup({ maxPartialLineBytes: 64 });
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  spawned[0].stdout.write("x".repeat(100));
  await tick();
  assert.equal(events[0][0], "failed");
  assert.equal(events[0][1].reason, "output_overflow");
});

test("a dead child pipe cannot crash the server and later writes are dropped", async () => {
  const { adapter, spawned } = localSetup();
  const { sink } = sinkRecorder();
  await adapter.start(sink);
  const child = spawned[0];
  child.stdout.write('{"type":"text","text":"Nova Sonic ready"}\n');
  await tick();
  assert.doesNotThrow(() => child.stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));
  assert.equal(child.killed, 1);
  const before = child.stdin.written.length;
  adapter.sendText("x"); adapter.setToken("t");
  assert.equal(child.stdin.written.length, before);
});

test("local adapter drops malformed JSON records without throwing and keeps working", async () => {
  const { adapter, spawned } = localSetup();
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  const out = spawned[0].stdout;
  for (const bad of [
    "null", "7", "[]", "{}", '{"type":5}', '{"type":"text","text":5}', '{"type":"text","text":"x","role":3}',
    '{"type":"audio"}', '{"type":"turn-start"}', '{"type":"error","error":null}',
  ]) {
    assert.doesNotThrow(() => out.write(`${bad}\n`), bad);
  }
  await tick();
  assert.deepEqual(events, []);
  out.write('{"type":"text","text":"Nova Sonic ready"}\n');
  await tick();
  assert.deepEqual(events.map(([n]) => n), ["ready"]);
});

test("local adapter reports invalid_model from the child as terminal", async () => {
  const { adapter, spawned } = localSetup();
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  spawned[0].stdout.write('{"type":"error","error":"invalid_model","message":"m"}\n');
  await tick();
  assert.equal(events[0][0], "failed");
  assert.equal(events[0][1].reason, "invalid_model");
});

test("local adapter spawns with the latest token, even after a refresh before the retry", async () => {
  const first = localSetup();
  await first.adapter.start(sinkRecorder().sink);
  assert.equal(first.spawned[0].env.COGNITO_TOKEN, "tok");
  assert.equal(first.spawned[0].env.OUTPUT_GUARDRAIL, "true");

  const retry = localSetup();
  await retry.adapter.start(sinkRecorder().sink);
  retry.adapter.setToken("later");
  retry.spawned[0].emit("error", Object.assign(new Error("nope"), { code: "ENOENT" }));
  assert.equal(retry.spawned[1].env.COGNITO_TOKEN, "later");
});

test("the local child uses the task role: browser-identity AWS credentials are never put in its env", async () => {
  const { adapter, spawned } = localSetup();
  await adapter.start(sinkRecorder().sink);
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"]) {
    assert.equal(spawned[0].env[name], undefined, name);
  }
});

test("a local adapter stopped before it starts never spawns", async () => {
  const { adapter, spawned } = localSetup();
  adapter.stop();
  await adapter.start(sinkRecorder().sink);
  assert.equal(spawned.length, 0);
});

test("a Sonic guardrail refusal keeps its text through the local transport's record parser", async () => {
  const { adapter, spawned } = localSetup();
  const local = sinkRecorder();
  await adapter.start(local.sink);
  spawned[0].stdout.write('{"type":"user-turn-start","turn":1}\n{"type":"reply-replaced"}\n{"type":"reply-replaced","text":"Refused"}\n');
  await tick();
  assert.deepEqual(local.events.map(([n]) => n), ["replyStart", "replyText"]);
  assert.equal(local.events[1][1].text, "Refused");
});

test("a Sonic guardrail refusal keeps its text through the AgentCore transport's record parser", async () => {
  const ws = fakeWs();
  const adapter = createAgentCoreAdapter({ initConfig: {}, agentArn: "arn", region: "r", connect: async () => ws });
  const { sink, events } = sinkRecorder();
  await adapter.start(sink);
  const msg = (m) => ws.emit("message", Buffer.from(JSON.stringify(m)));
  msg({ type: "reply-replaced", text: 5 });
  msg({ type: "reply-replaced", text: "Refused" });
  assert.deepEqual(events.map(([n]) => n), ["replyStart", "replyText"]);
  assert.equal(events[1][1].text, "Refused");
});

test("a detached run does not replay the text of a generation a rewrite superseded", async () => {
  const t = twoSockets();
  t.socket.fire("start-voice-session", IDS);
  await tick();
  t.adapters[0].sink.ready();
  t.socket.connected = false;
  t.socket.fire("disconnect");
  const sink = t.adapters[0].sink;
  sink.replyStart({ generation_id: 1, turn_id: "t1" });
  sink.replyText({ generation_id: 1, text: "Blocked words" });
  sink.replyEnd({ generation_id: 1, text: "Blocked words", turn_id: "t1" });
  sink.interrupted({ generation_id: 2, reason: "rewrite", superseded_generation_id: 1 });
  sink.replyStart({ generation_id: 2, turn_id: "t1" });
  sink.replyText({ generation_id: 2, text: "Refused" });
  sink.replyText({ generation_id: 2, text: undefined });
  sink.replyEnd({ generation_id: 2, text: "Refused", turn_id: "t1" });
  t.second.fire("start-voice-session", IDS);
  await tick();
  const replay = t.second.sent.filter(([n]) => n.startsWith("voice-reply") || n === "voice-interrupted");
  assert.ok(!JSON.stringify(replay).includes("Blocked words"));
  assert.deepEqual(replay.map(([n, p]) => `${n}:${p.generation_id}`), [
    "voice-reply-start:1", "voice-interrupted:2", "voice-reply-start:2", "voice-reply-text:2", "voice-reply-text:2", "voice-reply-end:2",
  ]);
});
