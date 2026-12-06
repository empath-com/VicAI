"use strict";

const {
  SESSION_RESTART_DEBOUNCE_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_DISCONNECT_GRACE_MS,
  DEFAULT_ENDED_MESSAGE,
} = require("./contract");
const { pickSessionIds, parseAttemptId, VoiceContextError } = require("./context");
const { VoiceUnavailableError } = require("./errors");

const ACCESS_DENIED = "Access denied: you do not own this session";
const CONFLICT = "Voice is already starting for this chat in another window.";

// Events that change what the student has seen saved or ended. Audio and partial text are not kept.
// Reply records stay complete per generation: start, text (blocked refusals included), end, saved.
const REPLAYED_EVENTS = new Set([
  "voice-user-message",
  "voice-turn-blocked",
  "voice-turn-dropped",
  "voice-reply-start",
  "voice-reply-text",
  "voice-reply-end",
  "voice-reply-saved",
  "voice-interrupted",
  "diagnosis-complete",
]);
const MAX_MISSED_EVENTS = 200;
const REPLACED_TEXT_EVENTS = new Set(["voice-reply-text", "voice-reply-end"]);
// Adjacent deltas of one reply are merged while detached; reply-end carries the authoritative text.
const MAX_MISSED_TEXT_CHARS = 20000;

/**
 * Live voice runs, keyed by authenticated user + chat session (not by socket),
 * so a run can outlive a dropped socket for a grace period and be reattached
 * by the same user. Abandoned runs (grace expired, or silent for too long) are
 * stopped by the sweeper.
 */
function createVoiceRegistry({
  now = Date.now,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  graceMs = DEFAULT_DISCONNECT_GRACE_MS,
} = {}) {
  const runs = new Map();

  return {
    now,
    get: (key) => runs.get(key),
    set: (key, run) => runs.set(key, run),
    delete(key, run) {
      if (runs.get(key) === run) runs.delete(key);
    },
    size: () => runs.size,
    // A detached run past its grace deadline is gone even if the sweeper has not run yet.
    expired: (run) => !run.socket && now() - run.detachedAt >= graceMs,
    reapIdle() {
      const reaped = [];
      const t = now();
      for (const [key, run] of [...runs]) {
        if (run.pending || run.draining) continue; // a start in flight, or a stop still flushing, owns this key
        if (run.ended) {
          runs.delete(key);
          continue;
        }
        if (run.socket && run.socket.connected === false) run.detach();
        if (!run.socket) {
          if (this.expired(run)) {
            run.reap("client_gone");
            reaped.push(key);
          }
        } else if (t - run.activity > idleTimeoutMs) {
          run.reap("idle_timeout");
          reaped.push(key);
        }
      }
      return reaped;
    },
    startSweeper(intervalMs = Math.min(60000, Math.max(1000, Math.floor(Math.min(idleTimeoutMs, graceMs) / 4)))) {
      const timer = setInterval(() => this.reapIdle(), intervalMs);
      timer.unref();
      return timer;
    },
  };
}

/** One voice run: the adapter plus whichever socket it is currently attached to. */
function createRun({ key, ids, attemptId, adapter, descriptor, context, socket, registry, now, logger }) {
  const run = {
    key,
    ids,
    attemptId,
    adapter,
    socket,
    claimedBy: null, // socket whose reattach is being authorised
    ended: false,
    ready: false,
    resumed: false,
    detachedAt: null,
    activity: now(),
    module: context.module,
    model: context.model,
    // State-changing events that arrive while no socket is attached, replayed in order on reattach.
    missed: [],

    touch() {
      run.activity = now();
    },

    // Only the attached socket hears the run; a fenced (old) socket gets nothing.
    emit(name, payload) {
      if (run.socket && run.socket.connected !== false) {
        run.socket.emit(name, payload);
      } else if (!run.ended && REPLAYED_EVENTS.has(name)) {
        bufferMissed(name, payload);
      }
    },

    // Lifecycle events belong to the start that the browser named; it ignores any other attempt's.
    control(name, payload) {
      run.emit(name, { ...payload, attempt_id: run.attemptId });
    },

    announceStarted() {
      run.control("voice-started", {
        module: run.module,
        resumed: run.resumed,
        input_format: descriptor.input_format,
        output_format: descriptor.output_format,
        features: descriptor.features,
      });
    },

    detach() {
      if (run.ended || !run.socket) return;
      run.socket = null;
      run.detachedAt = now();
    },

    // Only a detached run can be claimed, so there is never a previous socket to notify.
    attach(newSocket, newAttemptId) {
      run.socket = newSocket;
      run.attemptId = newAttemptId;
      run.claimedBy = null;
      run.detachedAt = null;
      run.resumed = true;
      run.touch();
      if (run.ready) run.announceStarted();
      for (const [name, payload] of run.missed.splice(0)) run.emit(name, payload);
    },

    // The single finalizer: later calls and later adapter events are no-ops. A graceful finish
    // (the student stopped) keeps relaying the module's final saves, and keeps the registry key
    // reserved so no second run starts for the chat, until its stop settles.
    finish({ reason, message }, { notify = true, error = false, graceful = false } = {}) {
      if (run.ended) return;
      run.ended = true;
      if (!graceful) registry.delete(key, run);
      const announce = () => {
        if (!notify) return;
        const text = message || DEFAULT_ENDED_MESSAGE;
        if (error) run.control("voice-error", { code: reason, message: text });
        run.control("voice-session-ended", { reason, message: text });
      };
      if (!graceful) {
        announce();
        try {
          Promise.resolve(adapter.stop()).catch(logStopFailure);
        } catch (err) {
          logStopFailure(err);
        }
        return;
      }
      run.draining = true;
      Promise.resolve()
        .then(() => adapter.stop({ graceful: true }))
        .catch(logStopFailure)
        .then(() => {
          run.draining = false;
          registry.delete(key, run);
          announce();
        });
    },

    reap(reason) {
      run.finish({ reason, message: "Voice session timed out due to inactivity." });
    },

    // The canonical voice events; every module reports through these and nothing else.
    sink: {
      turnPartial: ({ turn_id, text }) => relay("voice-transcript-partial", { turn_id, text }),
      turnFinal: ({ turn_id, text }) => relay("voice-transcript-final", { turn_id, text }),
      userMessage: ({ turn_id, text, message_id }) => relay("voice-user-message", { turn_id, text, message_id }),
      // The guardrail refused the student's turn; the refusal is shown, never spoken.
      turnBlocked: ({ turn_id, message }) => relay("voice-turn-blocked", { turn_id, message }),
      // Speech was heard but nothing usable came of it; no request was made for it.
      turnDropped: ({ turn_id, reason }) => relay("voice-turn-dropped", { turn_id, reason }),
      // `turn_id` is the student turn the reply answers; absent for a reply with no student turn.
      replyStart: ({ generation_id, turn_id }) => relay("voice-reply-start", withTurn({ generation_id }, turn_id)),
      replyText: ({ generation_id, text, blocked }) =>
        relay("voice-reply-text", blocked ? { generation_id, text, blocked: true } : { generation_id, text }),
      replyEnd: ({ generation_id, text, turn_id }) => relay("voice-reply-end", withTurn({ generation_id, text }, turn_id)),
      replySaved: ({ generation_id, message_id }) => relay("voice-reply-saved", { generation_id, message_id }),
      audio: (data, generation_id) => relay("audio-chunk", { generation_id, data }),
      // A rewrite names the one generation it replaces.
      interrupted: ({ generation_id, reason, superseded_generation_id }) =>
        relay(
          "voice-interrupted",
          superseded_generation_id === undefined
            ? { generation_id, reason }
            : { generation_id, reason, superseded_generation_id },
        ),
      diagnosis(message) {
        if (run.ended) return;
        run.emit("diagnosis-complete", { message });
      },
      ready() {
        if (run.ended || run.ready) return;
        run.ready = true;
        run.announceStarted();
      },
      // Recoverable problem; the run continues.
      error: (message, code = "voice_error") => !run.ended && run.control("voice-error", { code, message }),
      ended: ({ reason, message }) => run.finish({ reason, message }),
      // Terminal problem: the specific message is shown, then the run ends once.
      failed: ({ reason, message }) => run.finish({ reason, message }, { error: true }),
    },
  };

  function relay(name, payload) {
    if (run.ended && !run.draining) return;
    run.touch();
    run.emit(name, payload);
  }
  function withTurn(payload, turnId) {
    return turnId === undefined || turnId === null ? payload : { ...payload, turn_id: turnId };
  }
  // While detached: keep state-changing events in order, merging adjacent deltas of one reply.
  function bufferMissed(name, payload) {
    const last = run.missed[run.missed.length - 1];
    if (
      name === "voice-reply-text" &&
      last &&
      last[0] === name &&
      last[1].generation_id === payload.generation_id &&
      last[1].blocked === payload.blocked &&
      typeof last[1].text === "string" &&
      typeof payload.text === "string"
    ) {
      if (last[1].text.length + payload.text.length <= MAX_MISSED_TEXT_CHARS) {
        last[1] = { ...last[1], text: last[1].text + payload.text };
      }
      return;
    }
    // A rewrite replaces a generation: its text must not be replayed after the browser reattaches.
    if (name === "voice-interrupted" && payload.reason === "rewrite" && payload.superseded_generation_id !== undefined) {
      run.missed = run.missed.filter(
        ([n, p]) => !(REPLACED_TEXT_EVENTS.has(n) && p.generation_id === payload.superseded_generation_id),
      );
    }
    run.missed.push([name, payload]);
    if (run.missed.length > MAX_MISSED_EVENTS) run.missed.shift();
  }
  function logStopFailure(err) {
    logger.warn("Voice adapter stop failed", { component: "voice", error: err && err.message });
  }
  return run;
}

function attachVoiceHandlers(socket, deps) {
  const {
    verifySessionOwnership,
    verifyToken,
    fetchContext,
    createAdapter,
    registry,
    logger = console,
  } = deps;
  const now = deps.now || registry.now;

  if (!socket.token) socket.token = socket.handshake && socket.handshake.auth ? socket.handshake.auth.token : "";

  let current = null; // run this socket is attached to
  let lastStart = 0;
  let attempt = null; // the start in flight: { cancelled, controller, key, reservation, claimed }

  const owns = (run) => Boolean(run) && !run.ended && run.socket === socket;

  // Stop an in-flight start and give back whatever it was holding.
  function cancelAttempt() {
    const mine = attempt;
    attempt = null;
    if (!mine) return;
    mine.cancelled = true;
    mine.controller.abort();
    releaseAttempt(mine);
  }
  function releaseAttempt(mine) {
    if (mine.reservation) registry.delete(mine.key, mine.reservation);
    mine.reservation = null;
    if (mine.claimed && mine.claimed.claimedBy === socket) mine.claimed.claimedBy = null;
    mine.claimed = null;
  }

  // Failure before a run exists: show the specific error, then end so the
  // current client releases the microphone without replacing the message.
  function failStart(message, reason, attemptId) {
    const tag = attemptId ? { attempt_id: attemptId } : {};
    socket.emit("voice-error", { code: reason, message, ...tag });
    socket.emit("voice-session-ended", { reason, message, ...tag });
  }

  // A rejected attempt must not disturb a run that is already active on this
  // socket: only the error is shown, and no terminal event is sent.
  function reject(message, reason, attemptId) {
    if (owns(current)) {
      socket.emit("voice-error", { code: reason, message, ...(attemptId ? { attempt_id: attemptId } : {}) });
    } else {
      failStart(message, reason, attemptId);
    }
  }

  // What a start for this key would do right now. Evaluated synchronously, so the
  // answer holds until the caller acts on it.
  function classify(key, ids, mine) {
    let existing = registry.get(key);
    if (existing && existing.pending) return existing === mine.reservation ? { kind: "fresh" } : { kind: "conflict" };
    // A stopped run is still flushing its final saves: the chat stays reserved until it settles.
    if (existing && existing.draining) return { kind: "conflict" };
    if (existing && existing.ended) {
      registry.delete(key, existing);
      existing = undefined;
    }
    if (existing && existing.socket && existing.socket.connected === false) existing.detach();
    if (existing && !existing.socket && registry.expired(existing)) {
      existing.reap("client_gone");
      existing = undefined;
    }
    if (!existing) return { kind: "fresh" };
    if (existing.socket === socket) return { kind: "own", run: existing };
    // Attached to another live socket, or being claimed by another one.
    if (existing.socket || (existing.claimedBy && existing.claimedBy !== socket)) return { kind: "conflict" };
    const sameTuple =
      existing.ids.patient_id === ids.patient_id && existing.ids.simulation_group_id === ids.simulation_group_id;
    return sameTuple ? { kind: "claim", run: existing } : { kind: "mismatch" };
  }

  async function onStart(payload) {
    const startedAt = now();
    if (startedAt - lastStart < SESSION_RESTART_DEBOUNCE_MS) return;
    lastStart = startedAt;

    const attemptId = parseAttemptId(payload);
    if (!attemptId) {
      reject("Voice start requires an attempt_id", "invalid_request");
      return;
    }
    let ids;
    try {
      ids = pickSessionIds(payload);
    } catch (err) {
      reject(err.message, "invalid_request", attemptId);
      return;
    }
    if (!socket.userEmail) {
      reject(ACCESS_DENIED, "access_denied", attemptId);
      return;
    }
    if (attempt) {
      socket.emit("voice-error", { code: "already_starting", message: "Voice is already starting.", attempt_id: attemptId });
      return;
    }

    const key = `${socket.userId}:${ids.session_id}`;
    const mine = { attemptId, cancelled: false, controller: new AbortController(), key, reservation: null, claimed: null };
    const decision = classify(key, ids, mine);
    if (decision.kind === "conflict") {
      reject(CONFLICT, "conflict", attemptId);
      return;
    }
    if (decision.kind === "mismatch") {
      reject("This chat's voice session was started for a different patient or group.", "context_mismatch", attemptId);
      return;
    }

    // Reserve before the first await so a second window cannot start the same chat.
    attempt = mine;
    if (decision.kind === "fresh") {
      mine.reservation = { key, pending: true, ended: false, socket };
      registry.set(key, mine.reservation);
    } else if (decision.kind === "claim") {
      mine.claimed = decision.run;
      decision.run.claimedBy = socket;
    }

    try {
      await authorizeAndStart(ids, key, mine);
    } finally {
      releaseAttempt(mine);
      if (attempt === mine) attempt = null;
    }
  }

  async function authorizeAndStart(ids, key, mine) {
    const ownership = await verifySessionOwnership(ids.session_id, socket.userEmail);
    if (mine.cancelled) return;
    if (!ownership.authorized) {
      logger.warn("Session ownership denied for voice start", {
        component: "voice",
        userEmail: socket.userEmail,
        sessionId: ids.session_id,
      });
      reject(ACCESS_DENIED, "access_denied", mine.attemptId);
      return;
    }

    // Every start, including a reattach, re-runs the context authorization.
    let context;
    try {
      context = await fetchContext({ ids, token: socket.token, signal: mine.controller.signal });
    } catch (err) {
      if (mine.cancelled) return;
      const message = err instanceof VoiceContextError ? err.message : "Voice context could not be loaded";
      reject(message, "context_failed", mine.attemptId);
      return;
    }
    if (mine.cancelled) return;

    // Decide again with fresh state: the detached run may have expired or been reaped meanwhile.
    const decision = classify(key, ids, mine);
    if (decision.kind === "conflict") {
      reject(CONFLICT, "conflict", mine.attemptId);
      return;
    }
    if (decision.kind === "mismatch") {
      reject("This chat's voice session was started for a different patient or group.", "context_mismatch", mine.attemptId);
      return;
    }

    if (decision.kind === "claim") {
      const run = decision.run;
      mine.claimed = null;
      if (owns(current) && current !== run) current.finish({ reason: "replaced" }, { notify: false });
      run.attach(socket, mine.attemptId);
      current = run;
      try {
        run.adapter.setToken(socket.token);
      } catch (err) {
        logger.warn("Voice token handoff failed", { component: "voice", error: err.message });
      }
      return;
    }

    let adapter;
    let descriptor;
    try {
      ({ adapter, descriptor } = createAdapter({ context, ids, userId: socket.userId, token: socket.token }));
    } catch (err) {
      if (err instanceof VoiceUnavailableError) {
        reject(err.message, err.reason || "unsupported_mode", mine.attemptId);
      } else {
        logger.error("Voice adapter creation failed", { component: "voice", error: err.message });
        reject("Failed to start voice system", "start_failed", mine.attemptId);
      }
      return;
    }

    // The new run replaces whatever this socket was running.
    if (owns(current)) current.finish({ reason: "replaced" }, { notify: false });
    const run = createRun({
      key, ids, attemptId: mine.attemptId, adapter, descriptor, context, socket, registry, now, logger,
    });
    registry.set(key, run);
    mine.reservation = null;
    current = run;
    try {
      await adapter.start(run.sink);
    } catch (err) {
      run.finish({ reason: "start_failed", message: err.message || "Failed to start voice system" }, { error: true });
      return;
    }
    // A stop, disconnect or reaper may have ended the run while connecting.
    if (run.ended) {
      try {
        adapter.stop();
      } catch {
        // already closed
      }
    }
  }

  // A stop names the attempt it ends: it never touches a later one. A start that has no run yet is
  // cancelled and acknowledged with `voice-session-ended {reason: "cancelled"}`; a running one is
  // finished gracefully, so its final saves are relayed first.
  function onStop(payload) {
    const attemptId = parseAttemptId(payload);
    if (!attemptId) return;
    if (owns(current) && current.attemptId === attemptId) {
      cancelAttempt();
      current.finish({ reason: "client_stop" }, { graceful: true });
      return;
    }
    if (attempt && attempt.attemptId === attemptId) {
      cancelAttempt();
      socket.emit("voice-session-ended", {
        reason: "cancelled",
        message: "Voice start was cancelled.",
        attempt_id: attemptId,
      });
    }
  }

  const onRun = (fn) => (...args) => {
    if (!owns(current)) return;
    current.touch();
    fn(current.adapter, ...args);
  };

  socket.on("start-voice-session", (payload) => onStart(payload).catch((err) => {
    logger.error("Voice start failed", { component: "voice", error: err.message });
    reject("Failed to start voice system", "start_failed", parseAttemptId(payload));
  }));
  socket.on("stop-voice-session", onStop);

  socket.on("audio-input", onRun((adapter, msg) => {
    if (msg && typeof msg.data === "string" && msg.data) adapter.sendAudio(msg.data);
  }));
  socket.on("end-audio", onRun((adapter) => adapter.endAudio()));
  socket.on("text-input", onRun((adapter, msg) => {
    if (msg && typeof msg.text === "string") adapter.sendText(msg.text);
  }));

  // Id tokens expire mid-session; accept a replacement for the same user only. The browser adopts
  // the new token only once `token-refreshed` says it was accepted. Failures are recoverable and
  // never end the run.
  socket.on("refresh-token", async (msg) => {
    const tag = () => (owns(current) ? { attempt_id: current.attemptId } : {});
    try {
      const token = msg && msg.token;
      if (typeof token !== "string" || !token) throw new Error("missing token");
      const decoded = await verifyToken(token);
      if (decoded.sub !== socket.userId || decoded.email !== socket.userEmail) throw new Error("user mismatch");
      socket.token = token;
      if (owns(current)) current.adapter.setToken(token);
      socket.emit("token-refreshed", tag());
    } catch (err) {
      logger.warn("Token refresh rejected", { component: "voice", error: err.message });
      socket.emit("voice-error", { code: "token_refresh_failed", message: "Token refresh failed", ...tag() });
    }
  });

  function dispose() {
    cancelAttempt();
    if (owns(current)) current.detach();
    current = null;
  }

  // The run is kept for the grace period so the same user can reattach.
  socket.on("disconnect", dispose);

  return { dispose };
}

module.exports = { attachVoiceHandlers, createVoiceRegistry };
