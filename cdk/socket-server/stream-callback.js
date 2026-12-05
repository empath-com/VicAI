"use strict";

/**
 * Express handler for the text-generation Lambda's `/stream-callback` posts.
 *
 * The shared secret proves the sender is the Lambda; `request_id` says which request the event belongs
 * to. An event reaches only the sink registered for that ID and session, and is dropped (nothing logged
 * but metadata) when the route is gone, so a voice callback can never fall through to a text relay.
 * A callback without a request ID is malformed and is refused.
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
    if (!session_id || !data || typeof request_id !== "string" || !request_id) {
      return res.status(400).json({ error: "session_id, request_id and data required" });
    }

    if (!routes.dispatch(request_id, session_id, data)) {
      logger.debug("Dropped stream callback for an unknown or retired request", { type: data && data.type });
    }
    return res.status(200).json({ ok: true });
  };
}

module.exports = { createStreamCallbackHandler };
