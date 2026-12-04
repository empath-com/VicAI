# Voice socket contract

The student voice screen talks to the ECS socket server (`cdk/socket-server/`) over Socket.IO. The server, not the browser, decides prompts, voice, model and which implementation runs. For the transport trace see [VOICE_PATH_INVENTORY.md](VOICE_PATH_INVENTORY.md).

## Events

Client to server:

| Event | Payload | Notes |
|---|---|---|
| `start-voice-session` / `start-nova-sonic` | `{session_id, patient_id, simulation_group_id}` | Aliases. Other fields are ignored. All three ids are required and must be UUIDs; they are lowercased before any check or lookup, and an invalid id is a visible error with no lookup. Starts within 2 s of the previous start on the same socket are dropped. A start while this socket's own start is still in flight is rejected. |
| `stop-voice-session` / `stop-nova-sonic` | none | Aliases. |
| `audio-input` | `{data}` base64 PCM16 16 kHz mono | Dropped when no run is active. |
| `end-audio` | none | |
| `text-input` | `{text}` | |
| `refresh-token` | `{token}` | New id token for the same user (`sub` and `email` must match the handshake token). Forwarded to the running agent as `set_token`. Failure emits `nova-error` with `code: "token_refresh_failed"` and leaves the session running. |

Server to client:

| Event | Payload |
|---|---|
| `nova-started` | `{status}`. Legacy ready signal. |
| `voice-started` | `{status, module, model_key, input_format, output_format}`. Emitted with `nova-started`. Formats are `{encoding: "pcm16", sample_rate, channels}`: 16000 in, 24000 out. |
| `audio-chunk`, `turn-start`, `text-message`, `diagnosis-complete` | Unchanged. |
| `voice-session-ended` | `{reason, message}`. Emitted once per run (`client_stop`, `session_limit`, `session_timeout`, `stream_error`, `process_exit`, `idle_timeout`). Terminal failures (`invalid_model`, `spawn_failed`, `output_overflow`, `start_failed`, `context_failed`, `access_denied`, `invalid_request`, `conflict`, `context_mismatch`, `unsupported_*`) send `nova-error` and then `voice-session-ended` carrying the same specific `message`, once. Not emitted for a run replaced by a new start or reaped after the client is gone. A start that is rejected while another run is active on the same socket sends `nova-error` only and leaves that run and its UI alone. |
| `nova-error` | `{error}`, plus `reason` (`unsupported_mode`, `unsupported_model`) when the patient's voice mode cannot run. Token-refresh failures and other recoverable problems use it without ending the session. |

`nova-started` / `voice-started` carry `resumed: true` when the start reattached to a run that was already going.

## Reconnect

Runs are keyed by authenticated user and canonical (lowercase UUID) chat session, not by socket. A start reserves its key before any await. A second start for the same key while one is starting, or while the run is attached to another live socket, gets `nova-error` "Voice is already starting for this chat in another window." and `voice-session-ended` (`conflict`); nothing is displaced.

When a socket disconnects the run keeps going for `VOICE_DISCONNECT_GRACE_MS` (default 60000). Only such a detached run can be claimed, by a `start-*` from the same user for the same chat. The deadline is checked when the start arrives and again when it commits: an expired run is stopped (`client_gone`) and the start proceeds as a fresh one. A reattach re-runs the full context authorization (ownership, persona/group binding, voice toggles) and must name the run's own `patient_id` and `simulation_group_id`; the run keeps its pinned model and configuration. A denied or mismatched reattach shows its specific error and leaves the run untouched for its rightful owner until the grace expires. A successful reattach sends `resumed: true` on the started events and forwards the latest token. A displaced or disconnected socket has no start rights for a run attached elsewhere. A different user or chat never reattaches. After the grace period the sweeper stops the run with `client_gone` (at most one sweep interval late). The current client does not re-emit start after a reconnect, so client-side reattach is a later slice.

Records from the agent or the local child are validated (object, string `type`, field types) before dispatch; invalid ones are dropped and debug-logged.

The `*-nova-sonic` start/stop names and `nova-started` stay until the frontend (`frontend/src/lib/socketio-audio-client.ts`) emits and listens to the new names; remove the aliases in the same change that moves it.

## Trusted context

`start-*` first checks session ownership, then the socket server calls `POST /student/text_generation?mode=voice_context` with the user's token and the shared stream-callback secret (`x-callback-token`). The route:

- requires the secret (403 otherwise, before any other work) and still runs the normal session/group/persona authorization;
- reads the chat's pinned voice module/model (`chat_configuration`), the persona's voice prompt (falling back to the text prompt), the group's system prompt, `llm_completion` and a voice ID validated against the model's catalogue `voice_ids`;
- returns the resolved model ID and region (Nova Sonic is always `us-east-1`).

A disabled or unknown pinned model, a voice outside the catalogue list, or a deployed model ID that does not match the catalogue entry returns 422, and the student sees the message. Voice turned off on the patient (`voice_enabled`) or the group (`admin_voice_enabled`, `instructor_voice_enabled`) returns 403 with "Voice is turned off for this patient." / "...for this group."; NULL toggles mean allowed. The socket server shows 403 and 422 messages to the student and fetches the context within `VOICE_START_TIMEOUT_MS`. The public `GET /student/patient_context` is unchanged and carries no model data. The route logs only an allowlist of request fields (mode as a known label or `other`), never headers, bodies, student messages, tokens or the secret.

## Factory

| Context | Result |
|---|---|
| `voice_llm`, enabled `nova_sonic` entry, `VOICE_AGENT_ENDPOINT` set | AgentCore adapter (init message carries `model_id`, `model_region`) |
| same, `VOICE_AGENT_ENDPOINT` unset | local `nova_sonic.py` child (`VOICE_MODEL_ID`, `VOICE_MODEL_REGION`) |
| `voice_tts` | refused, `unsupported_mode` (the Transcribe/LLM/Polly path is Phase 5 work) |
| disabled, unknown or non-Sonic model | refused, `unsupported_model` |

Both agents accept only the exact full IDs in the catalogue entry's `allowed_model_ids` (Nova 2 Sonic: `amazon.nova-2-sonic-v1:0` and `us.amazon.nova-2-sonic-v1:0` only; no other prefix is accepted, as no other inference profile is known to exist) and plausible region names, defaulting to the bare ID in `us-east-1`. The context route checks the deployed ID against the same list (422 otherwise). The agent images cannot read the catalogue, so each embeds the list and a test asserts both equal it. The local child also implements `text-input`.

## Environment

| Variable | Use |
|---|---|
| `VOICE_AGENT_ENDPOINT` | AgentCore runtime ARN; unset selects the local child |
| `TEXT_GENERATION_ENDPOINT` | API base for the context route |
| `SM_STREAM_CALLBACK_SECRET` | Secrets Manager name of the shared secret, here and on the Lambda |
| `VOICE_IDLE_TIMEOUT_MS` | Idle limit before a run is stopped (default 600000) |
| `VOICE_DISCONNECT_GRACE_MS` | How long a run survives a disconnected socket (default 60000) |
| `VOICE_START_TIMEOUT_MS` | Bound on the context fetch and on the AgentCore WebSocket handshake (default 15000) |

Tests: `cd cdk/socket-server && npm test`.
