"use strict";

const { newRequestId } = require("./voice/stream-routes");
const { postTextGeneration } = require("./text-generation-client");

const DEFAULT_DEADLINE_MS = 120 * 1000;

/**
 * The socket `text-generation` event for one connection: verifies the chat, sends the streaming
 * request with a fresh request ID, and relays the callbacks routed to that ID as `text-stream`.
 * The request has a deadline and is dropped (fetch aborted, route removed) when the socket goes away.
 */
function createTextGenerationHandler({
  socket,
  routes,
  verifySessionOwnership,
  endpoint,
  selfUrl,
  deadlineMs = DEFAULT_DEADLINE_MS,
  fetchImpl = fetch,
  logger = console,
}) {
  let inFlight = false;
  let disposed = false;
  let abort = null;

  async function handle(data) {
    if (inFlight) return;
    inFlight = true;
    const sessionId = data.session_id;
    logger.info("Text generation request", {
      component: "server",
      sessionId,
      messageLength: typeof data.message === "string" ? data.message.length : 0,
    });

    let unregister = null;
    let timer = null;
    try {
      if (sessionId && socket.userEmail) {
        const ownership = await verifySessionOwnership(sessionId, socket.userEmail);
        if (!ownership.authorized) {
          logger.warn("Session ownership denied for text-generation", {
            component: "server",
            operation: "text-generation",
            userEmail: socket.userEmail,
            sessionId,
          });
          socket.emit("text-stream", { type: "error", content: "Access denied: you do not own this session" });
          return;
        }
      }

      const controller = new AbortController();
      if (disposed) return;
      abort = () => controller.abort();
      let timedOut = false;
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, deadlineMs);
      if (timer.unref) timer.unref();

      const requestId = newRequestId();
      unregister = routes.register(
        requestId,
        sessionId,
        (event) => {
          if (socket.connected) socket.emit("text-stream", event);
        },
        { typed: true },
      );

      try {
        const response = await postTextGeneration({
          endpoint,
          ids: {
            simulation_group_id: data.simulation_group_id,
            session_id: sessionId,
            patient_id: data.patient_id,
          },
          sessionName: data.session_name || "",
          selfUrl,
          requestId,
          token: data.token,
          message: data.message,
          fetchImpl,
          signal: controller.signal,
        });
        if (!response.ok) {
          let errorBody = null;
          try {
            errorBody = await response.json();
          } catch {
            // Body not parseable as JSON
          }
          if (response.status === 403 && errorBody && errorBody.error === "Message limit reached") {
            socket.emit("text-stream", {
              type: "error",
              content: errorBody.message || "Message limit reached",
              code: "MESSAGE_LIMIT_REACHED",
            });
            return;
          }
          const failure = new Error(`HTTP ${response.status}`);
          failure.http = true;
          throw failure;
        }
        // The Lambda returns after all chunks have been POSTed to /stream-callback; nothing to read here.
        logger.info("Text generation complete", { component: "server", sessionId });
      } catch (error) {
        if (!socket.connected) return;
        logger.error("Text generation failed", { component: "server", sessionId, error: error && error.name });
        socket.emit("text-stream", {
          type: "error",
          content: timedOut ? "The patient took too long to respond." : error && error.http ? error.message : "Failed to generate response",
        });
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (unregister) unregister();
      abort = null;
      inFlight = false;
    }
  }

  return {
    handle,
    /** The socket disconnected: stop waiting for a reply nobody can receive. */
    dispose() {
      disposed = true;
      if (abort) abort();
    },
  };
}

module.exports = { createTextGenerationHandler, DEFAULT_DEADLINE_MS };
