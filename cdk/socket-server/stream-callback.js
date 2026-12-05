"use strict";

/**
 * Express handler for the text-generation Lambda's `/stream-callback` posts.
 *
 * The shared secret proves the sender is the Lambda; `request_id` says which request the event belongs
 * to. An event with a request ID reaches only the sink registered for that ID and session, and is dropped
 * (nothing logged but metadata) when the route is gone, so a voice callback can never fall through to a
 * text relay. An event without one comes from a Lambda that predates request IDs: it is never delivered to
 * a voice sink, and reaches a typed request only when that is the single open request for the chat.
 * TODO(remove after rollout): the Lambda and this server ship in the same deploy, so the untagged
 * fallback goes once no old Lambda can reply.
 */
function createStreamCallbackHandler({ getToken, routes, logger = console }) {
  return function streamCallback(req, res) {
    const expected = getToken();
    // Fail-closed: reject all requests if the callback token was never loaded
    if (!expected) {
      return res.status(503).json({ error: "Stream callback authentication not configured" });
    }
    if (req.headers["x-callback-token"] !== expected) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    const { session_id, data, request_id } = req.body || {};
    if (!session_id || !data) {
      return res.status(400).json({ error: "session_id and data required" });
    }

    if (request_id !== undefined && request_id !== null) {
      if (!routes.dispatch(request_id, session_id, data)) {
        logger.debug("Dropped stream callback for an unknown or retired request", { type: data && data.type });
      }
      return res.status(200).json({ ok: true });
    }

    const typed = routes.legacyTypedHandler(session_id);
    if (typed) {
      try {
        typed(data);
      } catch (err) {
        logger.warn("Stream route handler failed", { error: err && err.name });
      }
    } else {
      logger.debug("Dropped untagged stream callback with no single typed request", { type: data && data.type });
    }
    return res.status(200).json({ ok: true });
  };
}

module.exports = { createStreamCallbackHandler };
