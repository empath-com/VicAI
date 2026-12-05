"use strict";

const crypto = require("crypto");

/** Unguessable ID for one text-generation request; the Lambda echoes it in every callback. */
function newRequestId() {
  return crypto.randomBytes(24).toString("base64url");
}

/**
 * Routes `/stream-callback` events by request. Every text-generation request
 * (typed or voice) registers a fresh request ID bound to its chat session and
 * its sink; a callback carrying an unknown, retired or other-session ID is not
 * delivered anywhere.
 */
function createStreamRouter() {
  const routes = new Map();
  return {
    /** Returns a function that removes this registration (and only this one). */
    register(requestId, sessionId, handler) {
      if (typeof requestId !== "string" || !requestId || routes.has(requestId)) {
        throw new Error("A stream route needs a fresh request ID");
      }
      const route = { sessionId, handler };
      routes.set(requestId, route);
      return () => {
        if (routes.get(requestId) === route) routes.delete(requestId);
      };
    },
    has: (requestId) => routes.has(requestId),
    get size() {
      return routes.size;
    },
    /** True when the registered handler took the event. A throwing handler still counts as having taken it. */
    dispatch(requestId, sessionId, data) {
      const route = typeof requestId === "string" ? routes.get(requestId) : undefined;
      if (!route || route.sessionId !== sessionId) return false;
      try {
        route.handler(data);
      } catch (err) {
        console.warn("Stream route handler failed:", err && err.name);
      }
      return true;
    },
  };
}

module.exports = { createStreamRouter, newRequestId };
