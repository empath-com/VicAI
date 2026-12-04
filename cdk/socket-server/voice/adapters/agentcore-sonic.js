"use strict";

const crypto = require("crypto");
const { READY_SENTINEL, DEFAULT_START_TIMEOUT_MS } = require("../contract");
const { parseTransportRecord } = require("../records");

const WS_OPEN = 1;

class VoiceStartError extends Error {}

class Sha256 {
  constructor(secret) {
    this._hmac = secret ? crypto.createHmac("sha256", secret) : crypto.createHash("sha256");
  }
  update(data) {
    this._hmac.update(typeof data === "string" ? data : Buffer.from(data));
  }
  async digest() {
    return new Uint8Array(this._hmac.digest());
  }
}

/**
 * Open a SigV4-authenticated WebSocket to the AgentCore runtime's /ws endpoint.
 * Resolves with the open socket (the caller sends `init`). `onSocket` receives
 * the socket as soon as it exists so a stop can close it mid-handshake, and the
 * upgrade is bounded by `handshakeTimeoutMs`. Dependencies load lazily so the
 * adapter can be unit-tested without the AWS SDK or `ws` installed.
 */
async function connectToVoiceAgent({
  agentArn, region, sessionId: requestedSessionId, handshakeTimeoutMs = DEFAULT_START_TIMEOUT_MS,
  onSocket = () => {}, isCancelled = () => false,
}) {
  const WebSocket = require("ws");
  const { SignatureV4 } = require("@smithy/signature-v4");
  const { HttpRequest } = require("@smithy/protocol-http");
  const { defaultProvider } = require("@aws-sdk/credential-provider-node");

  const sessionId = requestedSessionId || `session-${Date.now()}-${crypto.randomUUID()}`;
  const host = `bedrock-agentcore.${region}.amazonaws.com`;
  const wsPath = `/runtimes/${agentArn}/ws`;
  const queryParams = `X-Amzn-Bedrock-AgentCore-Runtime-Session-Id=${encodeURIComponent(sessionId)}`;

  const request = new HttpRequest({
    method: "GET",
    protocol: "wss:",
    hostname: host,
    path: wsPath,
    query: Object.fromEntries(new URLSearchParams(queryParams)),
    headers: { host },
  });
  const signer = new SignatureV4({
    credentials: defaultProvider(),
    region,
    service: "bedrock-agentcore",
    sha256: Sha256,
  });
  const signed = await signer.sign(request);
  if (isCancelled()) throw new VoiceStartError("Voice start was cancelled");
  const wsUrl = `wss://${host}${wsPath}?${queryParams}`;
  console.log("🔌 Connecting to AgentCore WebSocket:", wsUrl);

  return openWebSocket({ WebSocketImpl: WebSocket, url: wsUrl, headers: signed.headers, handshakeTimeoutMs, onSocket, sessionId });
}

/** Open the socket and settle on the first open, error or close. Exported for tests. */
function openWebSocket({ WebSocketImpl, url, headers, handshakeTimeoutMs, onSocket = () => {}, sessionId }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocketImpl(url, { headers, handshakeTimeout: handshakeTimeoutMs });
    let opened = false;
    onSocket(ws);
    ws.on("open", () => {
      opened = true;
      console.log("✅ AgentCore WebSocket connected (session:", sessionId, ")");
      resolve(ws);
    });
    ws.on("error", (err) => {
      console.error("❌ AgentCore WebSocket error:", err.message);
      if (!opened) reject(err);
    });
    ws.on("close", () => {
      if (!opened) reject(new Error("AgentCore WebSocket closed before it opened"));
    });
  });
}

/** Build the agent's init message from the trusted context only. */
function buildInitConfig({ context, ids, userId, token, textGenerationEndpoint }) {
  const model = context.model || {};
  return {
    session_id: ids.session_id,
    voice_id: context.voice_id,
    user_id: userId || "anonymous",
    patient_name: context.patient_name,
    patient_prompt: context.patient_prompt,
    patient_id: ids.patient_id,
    simulation_group_id: ids.simulation_group_id,
    llm_completion: context.llm_completion,
    system_prompt: context.system_prompt,
    cognito_token: token || "",
    text_generation_endpoint: textGenerationEndpoint || "",
    model_id: model.id,
    model_region: model.region,
  };
}

/** Validate and dispatch one agent message; malformed records are dropped, never thrown. */
function dispatchAgentMessage(sink, data) {
  let raw;
  try {
    raw = JSON.parse(data.toString());
  } catch (err) {
    console.warn("⚠️ Failed to parse agent message:", err.message);
    return;
  }
  const msg = parseTransportRecord(raw);
  if (!msg) {
    console.debug("Dropped malformed agent record");
    return;
  }
  switch (msg.type) {
    case "audio":
      sink.audio(msg.data);
      break;
    case "user-turn-start":
      sink.turnStart("user");
      break;
    case "turn-start":
      sink.turnStart(msg.role);
      break;
    case "user-text":
      sink.text({ text: msg.text, role: "user" });
      break;
    case "text":
      sink.text({ text: msg.text, role: msg.role || "assistant" });
      if (msg.text.includes(READY_SENTINEL)) sink.ready();
      break;
    case "diagnosis_complete":
      sink.diagnosis(msg.text);
      break;
    case "diagnosis_verdict":
      if (msg.verdict) sink.diagnosis("Session completed successfully");
      break;
    case "error":
      if (msg.error === "session_timeout" || msg.error === "stream_error") {
        sink.ended({ reason: msg.error, message: msg.message });
      } else if (msg.error === "invalid_model") {
        sink.failed({ reason: "invalid_model", message: "Voice model is not available" });
      }
      break;
    default:
      break;
  }
}

function createAgentCoreAdapter({
  initConfig, agentArn, region, connect = connectToVoiceAgent, handshakeTimeoutMs = DEFAULT_START_TIMEOUT_MS,
}) {
  let ws = null;
  let pendingWs = null; // socket still upgrading, so stop() can close it
  let audioStarted = false;
  let stopped = false;
  let latestToken = initConfig.cognito_token || "";

  const closeQuietly = (socket) => {
    try {
      socket.close();
    } catch {
      // already closed
    }
  };

  const send = (payload) => {
    if (ws && ws.readyState === WS_OPEN) {
      ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  };

  return {
    kind: "agentcore",

    async start(sink) {
      let socket;
      try {
        socket = await connect({
          agentArn,
          region,
          sessionId: initConfig.session_id,
          handshakeTimeoutMs,
          isCancelled: () => stopped,
          onSocket: (created) => {
            pendingWs = created;
            if (stopped) closeQuietly(created);
          },
        });
      } catch (err) {
        pendingWs = null;
        if (stopped) return;
        console.error("❌ Failed to connect to voice agent:", err.message);
        throw new VoiceStartError("Failed to connect to voice agent");
      }
      pendingWs = null;
      if (stopped) {
        closeQuietly(socket);
        return;
      }
      ws = socket;

      ws.on("message", (data) => {
        try {
          dispatchAgentMessage(sink, data);
        } catch (err) {
          console.warn("⚠️ Agent message handling failed:", err.message);
        }
      });

      ws.on("close", (code, reason) => {
        console.log("🔚 Voice agent WebSocket closed (code=%s reason=%s)", code, reason);
        ws = null;
        sink.ended({ reason: stopped ? "client_stop" : "session_limit" });
      });

      ws.on("error", (err) => {
        console.error("❌ Voice agent WebSocket error:", err.message);
        sink.error(err.message);
      });

      // The latest verified token, including one refreshed while connecting.
      send({ type: "init", ...initConfig, cognito_token: latestToken });
    },

    startAudio() {
      if (!audioStarted && send({ type: "start_audio" })) audioStarted = true;
    },
    sendAudio(data) {
      this.startAudio();
      send({ type: "audio", data });
    },
    endAudio() {
      if (send({ type: "end_audio" })) audioStarted = false;
    },
    sendText(text) {
      send({ type: "text", text });
    },
    setToken(token) {
      latestToken = token;
      send({ type: "set_token", token });
    },
    stop() {
      stopped = true;
      if (pendingWs) {
        closeQuietly(pendingWs);
        pendingWs = null;
      }
      if (!ws) return;
      try {
        send({ type: "end_session" });
        ws.close();
      } catch {
        // already closed
      }
    },
  };
}

module.exports = { createAgentCoreAdapter, buildInitConfig, connectToVoiceAgent, openWebSocket, VoiceStartError };
