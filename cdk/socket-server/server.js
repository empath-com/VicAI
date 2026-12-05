const crypto = require("crypto");
const express = require("express");
const { createServer } = require("http");
const { Server } = require("socket.io");
const { spawn } = require("child_process");
const { verifyToken, getStsCredentials } = require("./auth");
const { verifySessionOwnership } = require("./session-auth");
const logger = require("./logger");
const { SecretsManagerClient, GetSecretValueCommand } = require("@aws-sdk/client-secrets-manager");
const { fetchVoiceContext } = require("./voice/context");
const { createVoice } = require("./voice/modules");
const { createStreamRouter } = require("./voice/stream-routes");
const { createStreamCallbackHandler } = require("./stream-callback");
const { createTextGenerationHandler, DEFAULT_DEADLINE_MS } = require("./text-stream");
const { attachVoiceHandlers, createVoiceRegistry } = require("./voice/session");
const { DEFAULT_IDLE_TIMEOUT_MS, DEFAULT_DISCONNECT_GRACE_MS, DEFAULT_START_TIMEOUT_MS, DEFAULT_STOP_GRACE_MS } = require("./voice/contract");

const PORT = process.env.PORT || 80;

const positiveMs = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);

// When VOICE_AGENT_ENDPOINT is set, voice runs on the AgentCore agent over a
// SigV4 WebSocket; otherwise it falls back to the local nova_sonic.py child.
// See docs/VOICE_CONTRACT.md for the socket contract and trusted context.
const voiceStreamRoutes = createStreamRouter(); // routes every text-generation request, typed or voice
const voiceConfig = {
  voiceAgentArn: process.env.VOICE_AGENT_ENDPOINT || "",
  agentCoreRegion: process.env.AWS_REGION || "ca-central-1",
  // Transcribe and Polly region for voice_tts (generative voices are region-limited).
  voiceRegion: process.env.VOICE_AWS_REGION || process.env.AWS_REGION || "ca-central-1",
  textGenerationEndpoint: process.env.TEXT_GENERATION_ENDPOINT || "",
  selfUrl: process.env.SELF_URL || `http://localhost:${PORT}`,
  streamRoutes: voiceStreamRoutes,
  silenceMs: positiveMs(process.env.VOICE_TURN_SILENCE_MS, 1500),
  transcribeRenewMs: positiveMs(process.env.VOICE_TRANSCRIBE_RENEW_MS, 0) || undefined,
  pollyTimeoutMs: positiveMs(process.env.VOICE_POLLY_TIMEOUT_MS, 10 * 1000),
  // Deadline for a text-generation request, typed or voice.
  requestTimeoutMs: positiveMs(process.env.TEXT_GENERATION_TIMEOUT_MS, DEFAULT_DEADLINE_MS),
  pythonCmd: process.env.PYTHON_CMD || "python3",
  startTimeoutMs: positiveMs(process.env.VOICE_START_TIMEOUT_MS, DEFAULT_START_TIMEOUT_MS),
  // How long a module may flush its final saves after the student stops.
  stopGraceMs: positiveMs(process.env.VOICE_STOP_GRACE_MS, DEFAULT_STOP_GRACE_MS),
  baseEnv: process.env,
};

const voiceRegistry = createVoiceRegistry({
  idleTimeoutMs: positiveMs(process.env.VOICE_IDLE_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS),
  graceMs: positiveMs(process.env.VOICE_DISCONNECT_GRACE_MS, DEFAULT_DISCONNECT_GRACE_MS),
});
voiceRegistry.startSweeper();

const app = express();
const server = createServer(app);

// Parse ALLOWED_ORIGINS env var for CORS. Supports wildcard subdomains.
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "*").split(",").map(s => s.trim()).filter(Boolean);
const corsOriginConfig = allowedOrigins.includes("*")
  ? "*"
  : (origin, callback) => {
      if (!origin) return callback(null, true); // allow non-browser requests
      const isAllowed = allowedOrigins.some((pattern) => {
        if (pattern.includes("*")) {
          const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".+");
          return new RegExp("^" + escaped + "$").test(origin);
        }
        return pattern === origin;
      });
      callback(null, isAllowed ? origin : false);
    };

const io = new Server(server, {
  cors: { origin: corsOriginConfig, methods: ["GET", "POST"] },
  // Keep WebSocket alive through CloudFront/NLB layers.
  // A PING is still sent every 15s (traffic flows well within CloudFront's
  // idle timeout window), but the PONG grace period is 25s. The old 10s grace
  // was too tight: spawning the Nova child process and heavy synchronous JSON
  // logging can briefly block the Node event loop, delaying PONGs and causing
  // spurious "ping timeout" disconnects (which then forced non-streaming
  // fallback on the client).
  pingInterval: 15000,
  pingTimeout: 25000,
  // Allow up to 60s for the initial HTTP→WS upgrade (covers cold starts)
  connectTimeout: 60000,
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({ status: "healthy" });
});

// ─── Text Stream Callback ─────────────────────────────────────────────────────
// The text generation Lambda POSTs streaming chunks here instead of AppSync. Every request (typed or
// voice) registers a route by request ID in voiceStreamRoutes, which is how a chunk finds its client.

// Load the shared callback secret once at startup so header checks are free.
// It also authenticates this server to the Lambda's voice_context mode.
let streamCallbackToken = null;
const _smClient = new SecretsManagerClient({ region: process.env.AWS_REGION || "ca-central-1" });
(async () => {
  const secretName = process.env.SM_STREAM_CALLBACK_SECRET;
  if (!secretName) {
    logger.warn("SM_STREAM_CALLBACK_SECRET not set — /stream-callback auth disabled", {
      component: "server",
      operation: "loadStreamCallbackToken",
    });
    return;
  }
  try {
    const { SecretString } = await _smClient.send(new GetSecretValueCommand({ SecretId: secretName }));
    streamCallbackToken = SecretString;
    logger.info("Stream callback token loaded", {
      component: "server",
      operation: "loadStreamCallbackToken",
    });
  } catch (e) {
    logger.error("Failed to load stream callback secret", {
      component: "server",
      operation: "loadStreamCallbackToken",
      secretName,
      error: e.message,
    });
  }
})();

app.use(express.json());

app.post("/stream-callback", createStreamCallbackHandler({
  getToken: () => streamCallbackToken,
  routes: voiceStreamRoutes,
  logger,
}));

// ─── TURN Credential Generation (RFC 5389) ───────────────────────────────────
// NOTE: Currently unused — retained for future TURN server integration.
/**
 * Generate time-limited TURN credentials using HMAC-SHA1.
 * @param {string} username — unique identifier (e.g. socket.userId)
 * @param {string} sharedSecret — TURN shared secret
 * @param {number} ttlSeconds — credential lifetime (max 24 hours)
 * @returns {{ username: string, credential: string }}
 */
function generateTurnCredentials(username, sharedSecret, ttlSeconds = 86400) { // eslint-disable-line no-unused-vars
  const timestamp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const turnUsername = `${timestamp}:${username}`;
  const hmac = crypto.createHmac("sha1", sharedSecret);
  hmac.update(turnUsername);
  const turnPassword = hmac.digest("base64");
  return { username: turnUsername, credential: turnPassword };
}

// ─── Voice Preview Rate Limiting ──────────────────────────────────────────────
const voicePreviewTimestamps = new Map(); // socket.id → number[]
const RATE_LIMIT_MAX = 3;
const RATE_LIMIT_WINDOW_MS = 60000;
const TTS_TIMEOUT_MS = 90000;

function isRateLimited(socketId) {
  const now = Date.now();
  const timestamps = voicePreviewTimestamps.get(socketId) || [];
  const recent = timestamps.filter(t => now - t < RATE_LIMIT_WINDOW_MS);
  voicePreviewTimestamps.set(socketId, recent);
  return recent.length >= RATE_LIMIT_MAX;
}

function recordVoicePreview(socketId) {
  const timestamps = voicePreviewTimestamps.get(socketId) || [];
  timestamps.push(Date.now());
  voicePreviewTimestamps.set(socketId, timestamps);
}

// ─── Socket.IO Connection ─────────────────────────────────────────────────────
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth.token;
    if (!token) {
      return next(new Error("Authentication token required"));
    }

    const decoded = await verifyToken(token);
    socket.userId = decoded.sub;
    socket.userEmail = decoded.email;
    socket.token = token;
    console.log("🔐 User authenticated:", socket.userEmail);
    next();
  } catch (err) {
    console.error("🔐 Authentication failed:", err.message);
    next(new Error("Authentication failed"));
  }
});

io.on("connection", (socket) => {
  console.log("🔌 CLIENT CONNECTED:", socket.id, "User:", socket.userEmail);
  console.log(
    process.env.SM_DB_CREDENTIALS
      ? "🔐 DB CREDENTIALS LOADED"
      : "❌ NO DB CREDENTIALS",
  );
  console.log(
    process.env.RDS_PROXY_ENDPOINT ? "🔐 RDS PROXY LOADED" : "❌ NO RDS PROXY",
  );

  // Small delay then log active client count
  setTimeout(() => {
    console.log(`🔌 ACTIVE CLIENTS: ${io.engine.clientsCount}`);
  }, 100);

  socket.on("error", (err) => {
    console.error("🔌 SOCKET ERROR:", err);
  });

  // ─── Voice session (start/stop/audio/text/refresh-token) ─────────────────
  attachVoiceHandlers(socket, {
    verifySessionOwnership,
    verifyToken,
    registry: voiceRegistry,
    logger,
    fetchContext: ({ ids, token, signal }) =>
      fetchVoiceContext({
        ids,
        token,
        signal,
        timeoutMs: voiceConfig.startTimeoutMs,
        endpoint: voiceConfig.textGenerationEndpoint,
        voiceRegion: voiceConfig.voiceRegion,
        callbackToken: streamCallbackToken,
      }),
    createAdapter: ({ context, ids, userId, token }) =>
      createVoice({
        context,
        ids,
        userId,
        token,
        config: voiceConfig,
        deps: { getStsCredentials, spawn },
      }),
  });

  // ─── Text generation streaming ─────────────────────────────────────────────
  const textGeneration = createTextGenerationHandler({
    socket,
    routes: voiceStreamRoutes,
    verifySessionOwnership,
    endpoint: process.env.TEXT_GENERATION_ENDPOINT,
    selfUrl: voiceConfig.selfUrl,
    deadlineMs: voiceConfig.requestTimeoutMs,
    logger,
  });
  socket.on("text-generation", (data) => textGeneration.handle(data || {}));

  // ─── Voice Preview (mic-based — no agent, no DB) ─────────────────────────
  let ttsProcess = null;
  let ttsReady = false;
  let ttsTimeout = null;
  let previewGeneration = 0; // one generation per preview run, as audio-chunk carries elsewhere
  socket.on("voice-preview", (config = {}) => {
    console.log("🎙️ Voice preview requested:", config.voice_id);

    // Rate limit check
    if (isRateLimited(socket.id)) {
      console.log("⚠️ Voice preview rate limited for:", socket.id);
      socket.emit("voice-error", { code: "rate_limited", message: "Rate limit exceeded. Please wait before starting another voice preview." });
      return;
    }

    // Kill any previous TTS process for this socket
    if (ttsProcess) {
      if (ttsTimeout) { clearTimeout(ttsTimeout); ttsTimeout = null; }
      ttsProcess.kill();
      ttsProcess = null;
    }
    ttsReady = false;
    previewGeneration += 1;

    // Record this voice preview request for rate limiting
    recordVoicePreview(socket.id);

    const pythonCmd = process.env.PYTHON_CMD || "python3";

    try {
      ttsProcess = spawn(pythonCmd, ["voice_preview_tts.py"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
        },
      });
    } catch (error) {
      console.error("❌ Failed to spawn TTS process:", error.message);
      socket.emit("voice-error", { code: "preview_start_failed", message: "Failed to start voice preview" });
      return;
    }

    // Send initial config (voice_id) — stdin stays open for audio
    ttsProcess.stdin.write(
      JSON.stringify({ voice_id: config.voice_id || "amy" }) + "\n",
    );

    // Start 90s session timeout
    ttsTimeout = setTimeout(() => {
      if (ttsProcess) {
        ttsProcess.kill();
        ttsProcess = null;
        ttsReady = false;
        socket.emit("voice-preview-done", {});
        console.log("⏰ Voice preview TTS process killed by 90s timeout");
      }
      ttsTimeout = null;
    }, TTS_TIMEOUT_MS);

    // Read JSON lines from stdout
    ttsProcess.stdout.on("data", (data) => {
      data.toString().split("\n").filter(Boolean).forEach((line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.type === "audio") {
            socket.emit("audio-chunk", { generation_id: previewGeneration, data: msg.data });
          } else if (msg.type === "ready") {
            ttsReady = true;
            socket.emit("voice-preview-ready", {});
          } else if (msg.type === "done") {
            socket.emit("voice-preview-done", {});
          } else if (msg.type === "error") {
            socket.emit("voice-error", { code: "preview_failed", message: msg.error });
          }
        } catch {
          console.log("[tts]", line);
        }
      });
    });

    ttsProcess.stderr.on("data", (data) => {
      console.warn("⚠️ TTS stderr:", data.toString().trim());
    });

    ttsProcess.on("error", (error) => {
      console.error("❌ TTS process error:", error.message);
      socket.emit("voice-error", { code: "preview_failed", message: "Voice preview failed" });
    });

    ttsProcess.on("close", (code) => {
      if (ttsTimeout) { clearTimeout(ttsTimeout); ttsTimeout = null; }
      console.log("🎙️ TTS process exited with code:", code);
      ttsProcess = null;
      ttsReady = false;
    });
  });

  // Relay mic audio to the voice preview process
  socket.on("voice-preview-audio", (msg) => {
    if (ttsProcess && ttsProcess.stdin.writable && ttsReady) {
      ttsProcess.stdin.write(JSON.stringify({ type: "audio", data: msg.data }) + "\n");
    }
  });

  socket.on("voice-preview-start-audio", () => {
    if (ttsProcess && ttsProcess.stdin.writable && ttsReady) {
      ttsProcess.stdin.write(JSON.stringify({ type: "start_audio" }) + "\n");
      console.log("🎬 Voice preview: start_audio");
    }
  });

  socket.on("voice-preview-end-audio", () => {
    if (ttsProcess && ttsProcess.stdin.writable && ttsReady) {
      ttsProcess.stdin.write(JSON.stringify({ type: "end_audio" }) + "\n");
      console.log("🛑 Voice preview: end_audio");
    }
  });

  socket.on("stop-voice-preview", () => {
    if (ttsTimeout) { clearTimeout(ttsTimeout); ttsTimeout = null; }
    if (ttsProcess) {
      ttsProcess.kill();
      ttsProcess = null;
      ttsReady = false;
      console.log("🛑 Voice preview stopped by client");
    }
  });

  // ─── Disconnect cleanup ──────────────────────────────────────────────────
  socket.on("disconnect", () => {
    console.log("🔌 CLIENT DISCONNECTED:", socket.id);

    // Stop waiting for a text reply nobody can receive any more
    textGeneration.dispose();

    // Clean up TTS preview process if present
    if (ttsTimeout) { clearTimeout(ttsTimeout); ttsTimeout = null; }
    if (ttsProcess) {
      ttsProcess.kill();
      ttsProcess = null;
    }

    // Clean up rate limit state for this connection
    voicePreviewTimestamps.delete(socket.id);

    // Detach any voice run: it is kept for VOICE_DISCONNECT_GRACE_MS so the same
    // user can reattach, then reaped by the sweeper. (attachVoiceHandlers listens
    // for this same event itself.)
  });
});

// ─── Start HTTP server on port 80 ─────────────────────────────────────────────
server.listen(PORT, "0.0.0.0", () => {
  console.log(`Socket server running on port ${PORT}`);
});
