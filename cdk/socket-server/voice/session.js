"use strict";

const {
  START_EVENTS,
  STOP_EVENTS,
  SESSION_RESTART_DEBOUNCE_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_DISCONNECT_GRACE_MS,
  DEFAULT_ENDED_MESSAGE,
  INPUT_FORMAT,
  OUTPUT_FORMAT,
} = require("./contract");
const { pickSessionIds, VoiceContextError } = require("./context");
const { VoiceUnavailableError, clientRequirementError } = require("./factory");

const ACCESS_DENIED = "Access denied: you do not own this session";
const CONFLICT = "Voice is already starting for this chat in another window.";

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
        if (run.pending) continue; // a start in flight owns this reservation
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
function createRun({ key, ids, adapter, context, socket, registry, now, logger }) {
  const run = {
    key,
    ids,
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

    touch() {
      run.activity = now();
    },

    // Only the attached socket hears the run; a fenced (old) socket gets nothing.
    emit(name, payload) {
      if (run.socket && run.socket.connected !== false) run.socket.emit(name, payload);
    },

    announceStarted() {
      const model = run.model || {};
      const resumed = run.resumed ? { resumed: true } : {};
      run.emit("nova-started", { status: "Nova Sonic session started", ...resumed });
      run.emit("voice-started", {
        status: "Voice session started",
        module: run.module,
        model_key: model.key,
        input_format: adapter.inputFormat || INPUT_FORMAT,
        output_format: adapter.outputFormat || OUTPUT_FORMAT,
        ...resumed,
      });
    },

    detach() {
      if (run.ended || !run.socket) return;
      run.socket = null;
      run.detachedAt = now();
    },

    // Only a detached run can be claimed, so there is never a previous socket to notify.
    attach(newSocket) {
      run.socket = newSocket;
      run.claimedBy = null;
      run.detachedAt = null;
      run.resumed = true;
      run.touch();
      if (run.ready) run.announceStarted();
    },

    // The single finalizer: later calls and later adapter events are no-ops.
    finish({ reason, message }, { notify = true, error = false } = {}) {
      if (run.ended) return;
      run.ended = true;
      registry.delete(key, run);
      if (notify) {
        const text = message || DEFAULT_ENDED_MESSAGE;
        if (error) run.emit("nova-error", { error: text });
        run.emit("voice-session-ended", { reason, message: text });
      }
      try {
        adapter.stop();
      } catch (err) {
        logger.warn("Voice adapter stop failed", { component: "voice", error: err.message });
      }
    },

    reap(reason) {
      run.finish({ reason, message: "Voice session timed out due to inactivity." });
    },

    sink: {
      audio: (data, generationId) =>
        !run.ended &&
        (run.touch(), run.emit("audio-chunk", generationId === undefined ? { data } : { data, generation_id: generationId })),
      turnStart: (role) => !run.ended && (run.touch(), run.emit("turn-start", { role })),
      text: ({ text, role, blocked }) =>
        !run.ended && (run.touch(), run.emit("text-message", blocked ? { text, role, blocked: true } : { text, role })),
      transcriptPartial: (text) => !run.ended && (run.touch(), run.emit("voice-transcript-partial", { text })),
      transcriptFinal: (text) => !run.ended && (run.touch(), run.emit("voice-transcript-final", { text })),
      userMessage: ({ text, message_id }) => !run.ended && run.emit("voice-user-message", { text, message_id }),
      interrupted: ({ reason, generation_id }) =>
        !run.ended && (run.touch(), run.emit("voice-interrupted", { reason, generation_id })),
      diagnosis: (message) => !run.ended && run.emit("diagnosis-complete", { message }),
      // The guardrail refused the student's turn; the refusal is shown, never spoken.
      turnBlocked: (message) => !run.ended && (run.touch(), run.emit("voice-turn-blocked", { message })),
      // Speech was heard but nothing usable came of it; no request was made for it.
      turnDropped: (reason) => !run.ended && (run.touch(), run.emit("voice-turn-dropped", { reason })),
      ready() {
        if (run.ended || run.ready) return;
        run.ready = true;
        run.announceStarted();
      },
      // Recoverable problem; the run continues.
      error: (message) => !run.ended && run.emit("nova-error", { error: message }),
      ended: ({ reason, message }) => run.finish({ reason, message }),
      // Terminal problem: the specific message is shown, then the run ends once.
      failed: ({ reason, message }) => run.finish({ reason, message }, { error: true }),
    },
  };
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
  function failStart(message, reason, extra = {}) {
    socket.emit("nova-error", { error: message, ...extra });
    socket.emit("voice-session-ended", { reason, message });
  }

  // A rejected attempt must not disturb a run that is already active on this
  // socket: only the error is shown, and no terminal event is sent.
  function reject(message, reason, extra = {}) {
    if (owns(current)) socket.emit("nova-error", { error: message, ...extra });
    else failStart(message, reason, extra);
  }

  // What a start for this key would do right now. Evaluated synchronously, so the
  // answer holds until the caller acts on it.
  function classify(key, ids, mine) {
    let existing = registry.get(key);
    if (existing && existing.pending) return existing === mine.reservation ? { kind: "fresh" } : { kind: "conflict" };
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

    let ids;
    try {
      ids = pickSessionIds(payload);
    } catch (err) {
      reject(err.message, "invalid_request");
      return;
    }
    if (!socket.userEmail) {
      reject(ACCESS_DENIED, "access_denied");
      return;
    }
    if (attempt) {
      socket.emit("nova-error", { error: "Voice is already starting." });
      return;
    }

    const key = `${socket.userId}:${ids.session_id}`;
    const mine = { cancelled: false, controller: new AbortController(), key, reservation: null, claimed: null };
    const decision = classify(key, ids, mine);
    if (decision.kind === "conflict") {
      reject(CONFLICT, "conflict");
      return;
    }
    if (decision.kind === "mismatch") {
      reject("This chat's voice session was started for a different patient or group.", "context_mismatch");
      return;
    }

    // What the client says it can play; an unknown or oversized list is ignored rather than trusted.
    const capabilities = Array.isArray(payload && payload.capabilities)
      ? payload.capabilities.filter((c) => typeof c === "string").slice(0, 16)
      : [];

    // A detached run keeps its mode, so a client that cannot play it must not take it over.
    if (decision.kind === "claim") {
      const unsupported = clientRequirementError(decision.run.module, capabilities);
      if (unsupported) {
        reject(unsupported.message, unsupported.reason, { reason: unsupported.reason });
        return;
      }
    }

    // Reserve before the first await so a second window cannot start the same chat.
    attempt = mine;
    mine.capabilities = capabilities;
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
      reject(ACCESS_DENIED, "access_denied");
      return;
    }

    // Every start, including a reattach, re-runs the context authorization.
    let context;
    try {
      context = await fetchContext({ ids, token: socket.token, signal: mine.controller.signal });
    } catch (err) {
      if (mine.cancelled) return;
      const message = err instanceof VoiceContextError ? err.message : "Voice context could not be loaded";
      reject(message, "context_failed");
      return;
    }
    if (mine.cancelled) return;

    // Decide again with fresh state: the detached run may have expired or been reaped meanwhile.
    const decision = classify(key, ids, mine);
    if (decision.kind === "conflict") {
      reject(CONFLICT, "conflict");
      return;
    }
    if (decision.kind === "mismatch") {
      reject("This chat's voice session was started for a different patient or group.", "context_mismatch");
      return;
    }

    if (decision.kind === "claim") {
      const run = decision.run;
      const unsupported = clientRequirementError(run.module, mine.capabilities || []);
      if (unsupported) {
        // mine.claimed stays set, so releaseAttempt frees the claim and the run stays detached.
        reject(unsupported.message, unsupported.reason, { reason: unsupported.reason });
        return;
      }
      mine.claimed = null;
      if (owns(current) && current !== run) current.finish({ reason: "replaced" }, { notify: false });
      run.attach(socket);
      current = run;
      try {
        run.adapter.setToken(socket.token);
      } catch (err) {
        logger.warn("Voice token handoff failed", { component: "voice", error: err.message });
      }
      return;
    }

    let adapter;
    try {
      adapter = createAdapter({
        context, ids, userId: socket.userId, token: socket.token, capabilities: mine.capabilities || [],
      });
    } catch (err) {
      if (err instanceof VoiceUnavailableError) {
        reject(err.message, err.reason || "unsupported_mode", { reason: err.reason });
      } else {
        logger.error("Voice adapter creation failed", { component: "voice", error: err.message });
        reject("Failed to start voice system", "start_failed");
      }
      return;
    }

    // The new run replaces whatever this socket was running.
    if (owns(current)) current.finish({ reason: "replaced" }, { notify: false });
    const run = createRun({ key, ids, adapter, context, socket, registry, now, logger });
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

  function onStop() {
    cancelAttempt();
    if (owns(current)) current.finish({ reason: "client_stop" });
  }

  const onRun = (fn) => (...args) => {
    if (!owns(current)) return;
    current.touch();
    fn(current.adapter, ...args);
  };

  START_EVENTS.forEach((name) => socket.on(name, (payload) => onStart(payload).catch((err) => {
    logger.error("Voice start failed", { component: "voice", error: err.message });
    reject("Failed to start voice system", "start_failed");
  })));
  STOP_EVENTS.forEach((name) => socket.on(name, onStop));

  socket.on("audio-input", onRun((adapter, msg) => {
    if (msg && typeof msg.data === "string") adapter.sendAudio(msg.data);
  }));
  socket.on("end-audio", onRun((adapter) => adapter.endAudio()));
  socket.on("text-input", onRun((adapter, msg) => {
    if (msg && typeof msg.text === "string") adapter.sendText(msg.text);
  }));

  // Id tokens expire mid-session; accept a replacement for the same user only.
  // Failures are recoverable and never end the run.
  socket.on("refresh-token", async (msg) => {
    try {
      const token = msg && msg.token;
      if (typeof token !== "string" || !token) throw new Error("missing token");
      const decoded = await verifyToken(token);
      if (decoded.sub !== socket.userId || decoded.email !== socket.userEmail) throw new Error("user mismatch");
      socket.token = token;
      if (owns(current)) current.adapter.setToken(token);
    } catch (err) {
      logger.warn("Token refresh rejected", { component: "voice", error: err.message });
      socket.emit("nova-error", { error: "Token refresh failed", code: "token_refresh_failed" });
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
