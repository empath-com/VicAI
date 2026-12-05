# Voice socket contract

The student voice screen talks to the ECS socket server (`cdk/socket-server/`) over Socket.IO. The server, not the browser, decides prompts, voice, model and which implementation runs. For the transport trace see [VOICE_PATH_INVENTORY.md](VOICE_PATH_INVENTORY.md).

## Events

Client to server:

| Event | Payload | Notes |
|---|---|---|
| `start-voice-session` / `start-nova-sonic` | `{session_id, patient_id, simulation_group_id, capabilities?}` | Aliases. `capabilities` is an optional string array (see voice_tts). Other fields are ignored. All three ids are required and must be UUIDs; they are lowercased before any check or lookup, and an invalid id is a visible error with no lookup. Starts within 2 s of the previous start on the same socket are dropped. A start while this socket's own start is still in flight is rejected. |
| `stop-voice-session` / `stop-nova-sonic` | none | Aliases. |
| `audio-input` | `{data}` base64 PCM16 16 kHz mono | Dropped when no run is active. |
| `end-audio` | none | |
| `text-input` | `{text}` | |
| `refresh-token` | `{token}` | New id token for the same user (`sub` and `email` must match the handshake token). Forwarded to the running agent as `set_token`. Failure emits `nova-error` with `code: "token_refresh_failed"` and leaves the session running. |

Server to client:

| Event | Payload |
|---|---|
| `nova-started` | `{status}`. Legacy ready signal. |
| `voice-started` | `{status, module, model_key, input_format, output_format}`. Emitted with `nova-started`. Formats are `{encoding: "pcm16", sample_rate, channels}`: Sonic is 16000 in, 24000 out; `voice_tts` is 16000 in and out. |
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
| `voice_tts`, valid `polly` block in the context | Transcribe/Polly adapter (`adapters/tts-pipeline.js`), see below |
| `voice_tts` without one | refused, `unsupported_voice` |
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
| `VOICE_AWS_REGION` | Region for Transcribe and Polly (set from the stack region; falls back to `AWS_REGION`) |
| `VOICE_TURN_SILENCE_MS` | `voice_tts` silence after a Transcribe final that ends a turn (default 1500) |
| `VOICE_TRANSCRIBE_RENEW_MS` | `voice_tts` Transcribe stream renewal (default 600000, 10 min; Transcribe caps a stream at 4 h). A renewal keeps the turn open and continues it on a new stream |
| `VOICE_POLLY_TIMEOUT_MS` | `voice_tts` deadline for one Polly synthesis, covering the send and the incremental read (default 10000) |
| `TEXT_GENERATION_TIMEOUT_MS` | Deadline for one typed or voice text-generation request; on expiry it is aborted and reported (default 120000) |

## voice_tts (Transcribe, text chat, Polly)

Student audio (16 kHz PCM16 mono) goes to Amazon Transcribe streaming. A turn ends on `end-audio` (after Transcribe drains) or after `VOICE_TURN_SILENCE_MS` following a final or partial result. Results are applied in speaking order, and a renewal does not split the turn. A leftover partial is kept as final text when its stream ends; a turn with no usable text emits `voice-turn-dropped` `{reason: "no_speech"}` and nothing is posted. Buffered results are capped (64 KB; overflow is a visible error and discards the turn) and a drain that never ends is aborted with "Speech recognition timed out." Typed `text-input` skips Transcribe. Each turn is posted to the existing `/student/text_generation?stream=true&voice_turn=true` Lambda with a fresh random `request_id` query parameter (16-64 characters of `A-Za-z0-9_-`; anything else is ignored). `voice_turn=true` is honoured only with a valid `request_id` and opts the request in to the voice-only events (`user_message` with the saved id, and the `blocked` marker); typed browser requests never send it and never receive them. Input guardrails, retrieval, the chat's pinned model and saving both messages stay in the text path. Matching runs only on turns that are not the opening prompt and whose persona has key questions (`has_key_questions`, run on the handler's own cursor in a short transaction with a 2 s `statement_timeout`; it fails open). On a question-cache miss (a voice-first chat or an expired cache) the matcher primes the cache once and then matches.

The Lambda echoes `request_id` in every `/stream-callback` body. The socket server dispatches by `request_id` and session; callbacks with an unknown or retired id are dropped with a 200. A callback with no id is delivered only when the session has exactly one registered request and it is the legacy typed `text-stream` relay, so an untagged callback can never reach a voice sink (`TODO(remove after rollout)`: drop this fallback once the Lambda always sends `request_id`). `voice_tts` therefore needs the Lambda and the socket server deployed together. A route stays registered until its request settles, so a late `user_message` or `session_complete` is still delivered after barge-in. A correlated `error` event fails that request visibly.

Sentences are synthesized by Polly with up to two ahead and emitted in order; bracketed vocal cues are not spoken and are shown as parentheticals. Queued audio, pending text (blocked text 16 KB), sentence length and Polly output are all bounded; exceeding a bound is a visible error, never silent truncation. Polly output is read incrementally with the byte cap enforced as chunks arrive, must be an even number of PCM bytes and at most 90 s, and is aborted by `VOICE_POLLY_TIMEOUT_MS`, barge-in, stop or an authoritative rewrite. When the final `end.content` differs from what was streamed: if the streamed text is a prefix, only the missing tail is spoken; otherwise the reply is replaced by the authoritative text.

One text request is in flight per voice session. Distinct turns queue in order (at most 4) and are never merged; a queued turn starts only when nothing is in flight, the student is not speaking and no commit is pending. Speech during a reply, or a typed turn (`reason: "typed"`), interrupts it (`voice-interrupted`) and increases `generation_id`; replies from older generations are never synthesized or emitted. The server cannot see playback, so it estimates the playback window from the bytes emitted (32 bytes/ms) and treats speech inside that window as barge-in even after the reply finished generating; a client playback acknowledgement is an option for 5c. After the conversation is completed, further turns are refused and queued ones are cleared.

A turn blocked by the input guardrail emits `turn-start` (assistant), `text-message` with `blocked: true`, and `voice-turn-blocked` `{message}`, with no Polly call. `diagnosis-complete` is emitted once, after the reply has drained and the completion arrived.

Client gate: `start-voice-session` may carry `capabilities` (array of strings, at most 16). A `voice_tts` run is refused with "This voice mode needs an updated app." unless it includes `voice_tts`; the same gate applies to a reattach, which is refused (`nova-error` with `reason: "client_unsupported"`, then `voice-session-ended`) before the client attaches to the run. The current frontend sends none, so `voice_tts` is unreachable from it until the later frontend slice (5c).

Events added for this mode (Sonic runs are unchanged):

| Event | Payload |
|---|---|
| `voice-transcript-partial` / `voice-transcript-final` | `{text}` |
| `voice-user-message` | `{text, message_id}`: the saved student message (the Lambda publishes `user_message` on the callback only for `voice_turn=true` streams) |
| `voice-turn-dropped` | `{reason: "no_speech"}`: the turn had no usable text and nothing was posted |
| `voice-interrupted` | `{reason: "barge_in" or "typed", generation_id}` |
| `audio-chunk` | adds `generation_id` (the frontend discards ids lower than the latest seen) |
| `voice-turn-blocked` | `{message}`: the input guardrail refused the turn |
| `text-message` | adds `blocked: true` on a refusal (voice turns only) |
| `voice-started` | `output_format` is 16 kHz PCM16 for `voice_tts` (24 kHz for Sonic) |

Voices: the persona's `voice_id` is a lowercase Polly voice name from the table in `helpers/polly_voices.py` (checked against the Polly documentation snapshot; no aliases). One engine is chosen by preference generative, neural, standard (never long-form); no runtime fallback. A voice with no such engine in the region, an unknown voice, or none set is refused with a 422. Supported regions are `ca-central-1` and `us-east-1`; any other is refused with "Text-to-speech is not configured for <region>.". The socket server sends `voice_region` (its `VOICE_AWS_REGION`) to the context route, which returns `polly: {voice_id, engine, language_code, region}`; the adapter uses `context.polly.region` for Transcribe and Polly. Note: any snapshot voice available in the region resolves for TTS, not only the catalogue voices, and `cdk/lambda/lib/instructor/pollyVoices.js` lists voices beyond the catalogue (not changed here). The task role needs `transcribe:StartStreamTranscription` and `polly:SynthesizeSpeech`.

Known limits: the student speaks first (no patient greeting); Polly audio picked up by a microphone can cause false barge-in, so the browser needs echo cancellation; an interrupted Lambda request still completes and saves its messages. The browser side (sending `capabilities`, partial/final transcripts, `voice-interrupted`, `voice-turn-blocked`, generation filtering, 16 kHz playback) is the later frontend slice (5c).

Tests: `cd cdk/socket-server && npm test`.
