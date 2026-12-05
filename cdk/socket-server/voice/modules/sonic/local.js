"use strict";

const MAX_PARTIAL_LINE_BYTES = 1024 * 1024; // longest unterminated child line before the run ends
const path = require("path");
const { DEFAULT_STOP_GRACE_MS } = require("../../contract");
const { VoiceStartError } = require("./agentcore");
const { parseTransportRecord } = require("./records");
const { createSonicTranslator } = require("./translator");

const SCRIPT = path.join(__dirname, "nova_sonic.py");

/** Env for the nova_sonic.py child, built from the trusted context only. */
function buildChildEnv({ baseEnv, context, ids, userId, token, credentials }) {
  const model = context.model || {};
  return {
    ...baseEnv,
    SESSION_ID: ids.session_id,
    VOICE_ID: context.voice_id,
    USER_ID: userId || "anonymous",
    AWS_ACCESS_KEY_ID: credentials.AccessKeyId,
    AWS_SECRET_ACCESS_KEY: credentials.SecretKey,
    AWS_SESSION_TOKEN: credentials.SessionToken,
    SM_DB_CREDENTIALS: baseEnv.SM_DB_CREDENTIALS || "",
    RDS_PROXY_ENDPOINT: baseEnv.RDS_PROXY_ENDPOINT || "",
    PATIENT_NAME: context.patient_name,
    PATIENT_PROMPT: context.patient_prompt,
    PATIENT_ID: ids.patient_id,
    SIMULATION_GROUP_ID: ids.simulation_group_id,
    LLM_COMPLETION: context.llm_completion ? "true" : "false",
    EXTRA_SYSTEM_PROMPT: context.system_prompt,
    APPSYNC_GRAPHQL_URL: baseEnv.APPSYNC_GRAPHQL_URL || "",
    COGNITO_TOKEN: token || "",
    VOICE_MODEL_ID: model.id || "",
    VOICE_MODEL_REGION: model.region || "",
  };
}

function createLocalSonicAdapter({
  env, getCredentials, token, spawnImpl, pythonCmd = "python3", baseEnv = process.env,
  maxPartialLineBytes = MAX_PARTIAL_LINE_BYTES, stopGraceMs = DEFAULT_STOP_GRACE_MS,
}) {
  const spawn = spawnImpl || require("child_process").spawn;
  let child = null; // { proc, ready, exited } for the live process only
  let audioStarted = false;
  let stopped = false;
  let sinkRef = null;
  let credentials = null;
  let latestToken = token || "";

  // Writes to a process that is gone, or whose pipe failed, are dropped.
  const writeRaw = (payload) => {
    const ch = child;
    if (!ch || ch.exited || ch.stdinFailed || !ch.proc.stdin.writable) return false;
    try {
      ch.proc.stdin.write(JSON.stringify(payload) + "\n");
    } catch {
      return false;
    }
    return true;
  };
  const write = (payload) => Boolean(child && child.ready) && writeRaw(payload);

  const markReady = (ch) => {
    if (child !== ch) return;
    ch.ready = true;
    sinkRef.ready();
  };

  function handleLine(ch, line) {
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      console.log("[python]", line);
      return;
    }
    const parsed = parseTransportRecord(raw);
    if (!parsed) {
      console.debug("Dropped malformed child record");
      return;
    }
    if (parsed.type === "debug") {
      console.log("🐞 NOVA DEBUG:", parsed.text);
      return;
    }
    ch.translator.handle(parsed);
  }

  function onSpawnFailure(cmd, error) {
    if (stopped) return;
    console.error("❌ Nova process error:", error.message);
    if (error.code === "ENOENT" && cmd !== "python") {
      console.log("🐍 Trying 'python' instead of 'python3'");
      launch("python");
      return;
    }
    sinkRef.failed({
      reason: "spawn_failed",
      message: error.code === "ENOENT" ? "Python not found" : "Failed to start voice system",
    });
  }

  // Each launch builds its env from the latest token, so a refresh that landed
  // while credentials were loading (or before a retry) is the one the child gets.
  function launch(cmd) {
    const childEnv = buildChildEnv({ baseEnv, credentials, token: latestToken, ...env });
    let proc;
    try {
      proc = spawn(cmd, [SCRIPT], { stdio: ["pipe", "pipe", "pipe"], env: childEnv });
    } catch (error) {
      onSpawnFailure(cmd, error);
      return;
    }
    const ch = { proc, ready: false, exited: false, stdinFailed: false };
    ch.translator = createSonicTranslator(sinkRef, { onReady: () => markReady(ch) });
    child = ch;
    let buffered = "";

    // A dead pipe (EPIPE) must never become an uncaught exception.
    proc.stdin.on("error", (error) => {
      ch.stdinFailed = true;
      console.warn("⚠️ Nova stdin error:", error.message);
      if (child === ch) {
        try {
          proc.kill();
        } catch {
          // already gone
        }
      }
    });

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      if (child !== ch) return;
      buffered += chunk;
      let newline;
      while ((newline = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (line) {
          try {
            handleLine(ch, line);
          } catch (err) {
            console.warn("⚠️ Child output handling failed:", err.message);
          }
        }
        if (child !== ch) return;
      }
      if (Buffer.byteLength(buffered, "utf8") > maxPartialLineBytes) {
        buffered = "";
        console.error("❌ Nova process produced an oversized unterminated line");
        sinkRef.failed({ reason: "output_overflow", message: "Voice process produced invalid output" });
      }
    });
    proc.stderr.on("data", (data) => console.warn("⚠️ Nova stderr:", data.toString().trim()));
    proc.on("error", (error) => {
      if (child !== ch) return;
      ch.exited = true;
      child = null;
      onSpawnFailure(cmd, error);
    });
    proc.on("exit", () => {
      ch.exited = true;
    });
    proc.on("close", (code) => {
      console.log("🔚 Nova process closed with code:", code);
      ch.exited = true;
      if (child !== ch) return;
      child = null;
      sinkRef.ended({ reason: stopped ? "client_stop" : "process_exit" });
    });
  }

  return {
    kind: "local",

    async start(sink) {
      sinkRef = sink;
      try {
        credentials = await getCredentials(latestToken);
      } catch (error) {
        if (stopped) return;
        console.error("❌ Failed to get Cognito credentials:", error.message);
        throw new VoiceStartError("Failed to authenticate with AWS services");
      }
      if (stopped) return;
      launch(pythonCmd);
    },

    startAudio() {
      if (!audioStarted && write({ type: "start_audio" })) audioStarted = true;
    },
    sendAudio(data) {
      if (!child || !child.ready) return;
      this.startAudio();
      write({ type: "audio", data });
    },
    endAudio() {
      if (write({ type: "end_audio" })) audioStarted = false;
    },
    sendText(text) {
      write({ type: "text", text });
    },
    setToken(newToken) {
      latestToken = newToken;
      writeRaw({ type: "set_token", token: newToken });
    },
    // Graceful: close stdin so the child flushes its final saves (it reports them on stdout) and
    // exits; it is terminated if that takes longer than stopGraceMs.
    stop({ graceful = false } = {}) {
      stopped = true;
      const ch = child;
      if (!ch) return undefined;
      ch.ready = false;
      const kill = () => {
        try {
          ch.proc.kill();
        } catch {
          // already gone
        }
      };
      if (!graceful || ch.exited) {
        child = null;
        kill();
        return undefined;
      }
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (child === ch) child = null;
          kill();
          resolve();
        }, stopGraceMs);
        ch.proc.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        try {
          ch.proc.stdin.end();
        } catch {
          // pipe already closed; the timer or the close event settles this
        }
      });
    },
  };
}

module.exports = { createLocalSonicAdapter, buildChildEnv };
