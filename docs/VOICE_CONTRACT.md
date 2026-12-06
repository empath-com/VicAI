# Voice socket contract

The student voice screen talks to the ECS socket server (`cdk/socket-server/`) over Socket.IO. The server, not the browser, decides prompts, voice, model and which module runs. The browser speaks one canonical event set and takes the audio formats from `voice-started`; it never branches on the module. For the transport trace see [VOICE_PATH_INVENTORY.md](VOICE_PATH_INVENTORY.md).

This is a breaking contract: there are no aliases, capability flags or legacy event names. The server and the browser ship together.

**Deploy order:** rebuild and redeploy the agent image (`cdk/voice-agent/`) first, then the CDK stacks (socket server image, Lambda), then push the frontend, because Amplify builds `main` automatically. Any other order breaks voice: there is no compatibility with an older AgentCore image, an older server or an older browser.

## Events

Client to server:

| Event | Payload | Notes |
|---|---|---|
| `start-voice-session` | `{session_id, patient_id, simulation_group_id, attempt_id}` | `attempt_id` is a client-generated id (`A-Za-z0-9_-`, 8-64 characters) naming this start; a start without a valid one is refused. All three ids must be UUIDs; they are lowercased before any check. An invalid id is a visible error with no lookup. Starts within 2 s of the previous start on the same socket are dropped. A start while this socket's own start is in flight is rejected. Other fields are ignored. |
| `stop-voice-session` | `{attempt_id}` | Stops only that attempt. A start still in flight for that id is cancelled and answered with `voice-session-ended` `{reason: "cancelled"}`; an id that is not the socket's current attempt is ignored, so a late stop cannot end a newer run. |
| `audio-input` | `{data}` base64 PCM16, at the input rate from `voice-started` | Non-empty chunks only; there is no start marker. Dropped when no run is active. |
| `end-audio` | none | The student finished (mute). |
| `text-input` | `{text}` | A typed turn (modules with the `typed_input` feature). |
| `refresh-token` | `{token}` | New id token for the same user (`sub` and `email` must match the handshake token). Success emits `token-refreshed`; failure emits `voice-error` with `code: "token_refresh_failed"` and leaves the session running. |

Server to client:

| Event | Payload |
|---|---|
| `token-refreshed` | `{attempt_id?}`. Acknowledges a `refresh-token`; the browser adopts the new token only on this event. |
| `voice-started` | `{attempt_id, module, resumed, input_format, output_format, features}`. Formats are `{encoding: "pcm16", sample_rate, channels}`. `resumed` is true when the start reattached to a run already going. `features` is a list from `barge_in`, `live_transcript`, `typed_input`. |
| `voice-error` | `{attempt_id?, code, message}`. Non-terminal: the session keeps running (`token_refresh_failed`) or the start was rejected without disturbing another run (`conflict` from a second socket). Terminal failures send `voice-error` and then `voice-session-ended`. |
| `voice-session-ended` | `{attempt_id?, reason, message}`. The browser ignores `voice-started`, `voice-error`, `voice-session-ended` and `token-refreshed` whose `attempt_id` is not its current attempt. Emitted once per run (`cancelled` for a start cancelled by `stop-voice-session`, `client_stop`, `session_limit`, `session_timeout`, `stream_error`, `process_exit`, `idle_timeout`, or a terminal failure such as `spawn_failed`, `start_failed`, `context_failed`, `access_denied`, `invalid_request`, `conflict`, `context_mismatch`, `unsupported_model`). Not emitted for a run replaced by a new start or reaped after the client is gone. |
| `voice-transcript-partial`, `voice-transcript-final` | `{turn_id, text}`. Cumulative text of the student turn; each event replaces the previous one. |
| `voice-user-message` | `{turn_id, text, message_id}`. The saved student message. |
| `voice-turn-dropped` | `{turn_id, reason}`. `no_speech`, `queue_full` or `discarded`; nothing was saved. |
| `voice-turn-blocked` | `{turn_id, message}`. The input guardrail refused the turn. |
| `voice-reply-start` | `{generation_id, turn_id?}`. `turn_id` is the student turn the reply answers (consecutive USER blocks are one turn). |
| `voice-reply-text` | `{generation_id, text, blocked?}`. A delta: append it. Later pieces carry their leading space. `blocked: true` is a refusal notice, not patient speech. |
| `audio-chunk` | `{generation_id, data}` base64 PCM16 at the output rate. |
| `voice-reply-end` | `{generation_id, turn_id?, text}`. The authoritative final text; it replaces the deltas. |
| `voice-reply-saved` | `{generation_id, message_id}`. The reply was saved (see Deviations). |
| `voice-interrupted` | `{generation_id, reason, superseded_generation_id?}`. `generation_id` is the new floor: audio and text below it are stale. `reason` is `barge_in`, `typed` or `rewrite`. A `rewrite` carries `superseded_generation_id`, the exact generation being replaced; only that reply's unsaved text is removed. |
| `diagnosis-complete` | `{message}`. Emitted once, after the reply drained. Replayed on reattach if it was missed while detached. |

Typed `text-generation` / `text-stream` events are separate and unchanged. `/stream-callback` requires a string `request_id`; without one it returns 400.

Generations are opaque, strictly increasing integers per run; the browser compares them and never assumes a first value (a Sonic run's first reply is 1, `voice_tts` starts at 2). After a rewrite the new reply uses the generation the interrupt announced. A fresh run (`resumed: false`) renumbers from the start, so the browser resets its floor and transcript on it; a resumed run keeps them.

**Event semantics.**

- `voice-transcript-partial` / `-final` are cumulative for the turn (replace). `voice-reply-text` is a delta (append). `voice-reply-end` carries the full final text and replaces the deltas; it fires once per reply when the reply is complete (Sonic: at the assistant turn end, before the reply is saved; `voice_tts`: after the last sentence). A `voice-reply-end` for a generation the browser has not seen creates the entry.
- `voice-interrupted.generation_id` is the new floor. `barge_in` and `typed` cut audio and keep the text spoken so far. `rewrite` also removes unsaved patient text and audio below the floor, because the same reply is being replaced.
- A turn is closed by exactly one of `voice-user-message`, `voice-turn-dropped` or `voice-turn-blocked`. A reply is closed by `voice-reply-end` and, when the agent saved it, `voice-reply-saved`.
- The agents emit `assistant-turn-end` before `ai-saved`, and on a barge-in flip before `user-turn-start`; the translator turns the playback estimate (48 bytes/ms for Sonic output) into `barge_in`.

**Detached replay.** While the socket is gone, the events in `REPLAYED_EVENTS` (`voice-user-message`, `voice-turn-blocked`, `voice-turn-dropped`, `voice-reply-end`, `voice-reply-saved`, `voice-interrupted`, `diagnosis-complete`) are buffered (at most 200, oldest dropped) and replayed in order after the reattach's `voice-started`. Audio and partials are not buffered. Reply text missed while detached is replayed per generation as `voice-reply-start`, one merged `voice-reply-text` (capped at 20000 characters) and then the buffered `voice-reply-end` and `voice-reply-saved`.

**Graceful stop.** `stop-voice-session` (or a completed run) asks the adapter to finish: the agent flushes the open turn and saves, the server relays the final ids, and only then emits `voice-session-ended`. A child or agent that does not finish within `VOICE_STOP_GRACE_MS` is killed or closed and the run ends anyway. The run's key stays reserved until the stop settles, so a start for the same chat during the flush gets `conflict` rather than racing the saves.

## Server modules

`cdk/socket-server/voice/modules/index.js` is the only place modes are registered. `session.js`, `contract.js`, `context.js` and `stream-routes.js` are mode-agnostic (a test fails if they name a module). A module exports `{key, describe, validate, createAdapter}` and its adapter drives a sink that emits only the canonical events.

| Module (`context.module`) | Behaviour |
|---|---|
| `voice_llm` (`modules/sonic/`) | Speech-to-speech Nova Sonic, 16 kHz in and 24 kHz out. AgentCore runtime when `VOICE_AGENT_ENDPOINT` is set (init message carries `model_id`, `model_region`), otherwise the local child `voice/modules/sonic/nova_sonic.py` (`VOICE_MODEL_ID`, `VOICE_MODEL_REGION`). The agents emit records; `translator.js` maps them to the canonical events. |
| `voice_tts` (`modules/tts/`) | Transcribe, the text chat Lambda, Polly. 16 kHz in and out. Needs a valid `polly` block in the context, otherwise `unsupported_voice`. |
| anything else | `unsupported_model` |

**Add a mode:** create `modules/<name>/index.js` exporting `{key, describe, validate, createAdapter}`, add it to `MODULES` in `modules/index.js`, add its entry to `MODULE_RESOLVERS` in `cdk/text_generation/src/helpers/voice_context.py`, and a catalogue entry (plus an agent if it has one). Also list the mode under `voice_modules` in both catalogue copies (see below). `tests/test_voice_modes.py` fails unless the registry keys, `MODULE_RESOLVERS` keys and catalogue `voice_modules` are identical.

**Removing a mode** (the browser does not change):

1. Delete `cdk/socket-server/voice/modules/<name>/` and its entry in `modules/index.js`.
2. Remove its `MODULE_RESOLVERS` entry and helpers in `cdk/text_generation/src/helpers/voice_context.py`.
3. Remove it from `voice_modules` (and change `default_voice_module` if needed) and its models from `cdk/shared/models/catalogue.json` and the byte-identical `cdk/lambda/lib/shared/modelCatalogue.json`.
4. Remove its agent folders, and its IAM permissions and environment in `cdk/lib/ecs-socket-stack.ts` and settings in `server.js` (Sonic settings, TTS region) if nothing else uses them.
5. Handle persisted data: the DB constraint and pinned values (`cdk/lambda/db_setup/migrations/006_model_voice_settings.js`, `docs/DATABASE_MIGRATIONS.md`) need a new migration; do not edit the applied one. Escalate to the owner first.
6. Remove the mode's tests and update this document and `VOICE_PATH_INVENTORY.md`.

The resolver takes the valid modes and the default from the catalogue's `voice_modules`, so it needs no code change.

The Sonic module's Python lives with it (`voice/modules/sonic/nova_sonic.py`, `langchain_chat_history.py`); the Dockerfile copies `voice/` and a test checks every script the server can run is copied.

Both Sonic agents accept only the exact full IDs in the catalogue entry's `allowed_model_ids` (Nova 2 Sonic: `amazon.nova-2-sonic-v1:0` and `us.amazon.nova-2-sonic-v1:0`) and plausible region names. The context route checks the deployed ID against the same list (422 otherwise). The agent images cannot read the catalogue, so each embeds the list and a test asserts both equal it.

Records from the agent or the local child are validated (object, string `type`, field types) before dispatch; invalid ones are dropped and debug-logged. The agents save the messages. They report `user-turn-start {turn}`, `user-saved {turn, message_id}` and `ai-saved {message_id}` so the server can emit `voice-user-message` and `voice-reply-saved`.

## Reconnect

Runs are keyed by authenticated user and canonical chat session, not by socket. A start reserves its key before any await. A second start for the same key while one is starting, or while the run is attached to another live socket, gets `voice-error` (`conflict`, "Voice is already starting for this chat in another window.") and `voice-session-ended`; nothing is displaced.

When a socket disconnects the run keeps going for `VOICE_DISCONNECT_GRACE_MS` (default 60000). Only such a detached run can be claimed, by a `start-voice-session` from the same user for the same chat. The deadline is checked when the start arrives and again when it commits: an expired run is stopped (`client_gone`) and the start proceeds as a fresh one. A reattach re-runs the full context authorization and must name the run's own `patient_id` and `simulation_group_id`; the run keeps its pinned model. A denied or mismatched reattach shows its error and leaves the run untouched. A successful reattach sends `voice-started` with `resumed: true`, forwards the latest token and replays a missed `diagnosis-complete`. After the grace period the sweeper stops the run with `client_gone`.

## Trusted context

A start first checks session ownership, then the socket server calls `POST /student/text_generation?mode=voice_context` with the user's token and the shared stream-callback secret (`x-callback-token`). The route:

- requires the secret (403 otherwise, before any other work) and still runs the normal session/group/persona authorization;
- reads the chat's pinned voice module/model (`chat_configuration`), the persona's voice prompt (falling back to the text prompt), the group's system prompt, `llm_completion` and a voice ID validated against the model's catalogue `voice_ids`;
- returns the resolved model ID and region (Nova Sonic is always `us-east-1`).

A disabled or unknown pinned model, a voice outside the catalogue list, or a deployed model ID that does not match the catalogue returns 422, and the student sees the message. Voice turned off on the patient (`voice_enabled`) or the group (`admin_voice_enabled`, `instructor_voice_enabled`) returns 403; NULL toggles mean allowed. The fetch is bounded by `VOICE_START_TIMEOUT_MS`. The public `GET /student/patient_context` carries no model data. The route logs only an allowlist of request fields, never headers, bodies, student messages, tokens or the secret.

## Environment

| Variable | Use |
|---|---|
| `VOICE_AGENT_ENDPOINT` | AgentCore runtime ARN; unset selects the local child |
| `TEXT_GENERATION_ENDPOINT` | API base for the context route |
| `SM_STREAM_CALLBACK_SECRET` | Secrets Manager name of the shared secret, here and on the Lambda |
| `VOICE_IDLE_TIMEOUT_MS` | Idle limit before a run is stopped (default 600000) |
| `VOICE_DISCONNECT_GRACE_MS` | How long a run survives a disconnected socket (default 60000) |
| `VOICE_STOP_GRACE_MS` | How long a stopping run waits for the agent's final saves before it is killed (default 5000) |
| `VOICE_START_TIMEOUT_MS` | Bound on the context fetch and the AgentCore handshake (default 15000) |
| `VOICE_AWS_REGION` | Region for Transcribe and Polly (falls back to `AWS_REGION`) |
| `VOICE_TURN_SILENCE_MS` | `voice_tts` silence after a Transcribe final that ends a turn (default 1500) |
| `VOICE_TRANSCRIBE_RENEW_MS` | `voice_tts` Transcribe stream renewal (default 600000); a renewal keeps the turn open |
| `VOICE_POLLY_TIMEOUT_MS` | `voice_tts` deadline for one Polly synthesis (default 10000) |
| `TEXT_GENERATION_TIMEOUT_MS` | Deadline for one typed or voice text-generation request (default 120000) |

## voice_tts (Transcribe, text chat, Polly)

Student audio goes to Amazon Transcribe streaming. A turn ends on `end-audio` (after Transcribe drains) or after `VOICE_TURN_SILENCE_MS` following a result. Results are applied in speaking order. A turn with no usable text emits `voice-turn-dropped` `no_speech` and nothing is posted. Buffered results are capped (64 KB; overflow is a visible error and discards the turn) and a drain that never ends is aborted. Typed `text-input` skips Transcribe. Each turn is posted to the existing `/student/text_generation?stream=true&voice_turn=true` Lambda with a fresh random `request_id` (16-64 characters of `A-Za-z0-9_-`). `voice_turn=true` is honoured only with a valid `request_id` and opts the request in to the voice-only callback events (`user_message` with the saved id, `ai_message` with the saved reply id, and the `blocked` marker); typed browser requests never receive them. Guardrails, retrieval, the pinned model and saving both messages stay in the text path. Matching runs only on turns that are not the opening prompt and whose persona has key questions; it fails open.

The Lambda echoes `request_id` in every `/stream-callback` body. The socket server dispatches by `request_id` and session; callbacks with an unknown or retired id are dropped with a 200 and a callback without an id is rejected with 400. A route stays registered until its request settles, so a late `user_message` or `session_complete` is still delivered after barge-in. A correlated `error` event fails that request visibly. `voice_tts` needs the Lambda and the socket server deployed together.

Sentences are synthesized by Polly with up to two ahead and emitted in order; bracketed vocal cues are not spoken and are shown as parentheticals. Queued audio, pending text, sentence length and Polly output are all bounded; exceeding a bound is a visible error, never silent truncation. Polly output is read incrementally, must be an even number of PCM bytes and at most 90 s, and is aborted by `VOICE_POLLY_TIMEOUT_MS`, barge-in, stop or a rewrite. When the final text differs from what was streamed: if the streamed text is a prefix only the missing tail is spoken; otherwise the reply is interrupted (`reason: "rewrite"`) and replaced.

One text request is in flight per voice session. Distinct turns queue in order (at most 4) and are never merged. Speech during a reply, or a typed turn, interrupts it (`voice-interrupted`) and raises the generation. The server cannot see playback, so it estimates the playback window from the bytes emitted (32 bytes/ms) and treats speech inside that window as barge-in. After the conversation is completed, further turns are refused and queued ones are cleared. A blocked turn emits `voice-reply-text` with `blocked: true` and `voice-turn-blocked`, with no Polly call.

Voices: the persona's `voice_id` is a lowercase Polly voice name from `helpers/polly_voices.py`. One engine is chosen by preference generative, neural, standard (never long-form); no runtime fallback. An unknown voice or none set is refused with a 422. Supported regions are `ca-central-1` and `us-east-1`. The context route returns `polly: {voice_id, engine, language_code, region}`. The task role needs `transcribe:StartStreamTranscription` and `polly:SynthesizeSpeech`.

## Browser client

`frontend/src/lib/socketio-audio-client.ts` (screen: `StudentChatPage.tsx`). The server picks the module from the chat's pinned configuration; no instructor/admin screen can currently pin `voice_tts`.

- **Start:** in the click, synchronously opens playback and the capture context and registers every listener, then asks for the microphone, emits `start-voice-session` with a fresh `attempt_id`, and gives up after 15 s without `voice-started`. On that timeout it emits `stop-voice-session` with the attempt id and ends with `start_timeout`; events from other attempts are ignored, so a late `voice-started` of an abandoned attempt cannot revive it. Capture starts from `voice-started` (`pcm16` is required; the capture context is recreated if the announced input rate differs). A stop during the permission prompt releases the microphone and sends nothing, because no start was sent. The page reuses its one authenticated socket; it never opens a second one for voice.
- **Playback** (`voice-playback.ts`): one context, opened once. `audio-chunk` below the interrupt floor is dropped; `voice-interrupted` raises the floor and stops scheduled audio; a new generation does not flush earlier audio.
- **Transcript** (`voice-transcript.ts`, hook `useVoiceTranscript`): one entry per `turn_id` and per `generation_id`, built from the canonical events as described above. After a refetch (`voice-history.ts`), live entries whose saved id is in the list are dropped; a refetch that raced a new event retries and then reconciles by id rather than clearing. Each fetch is guarded per chat: a typed send, a chat switch or a route change invalidates in-flight fetches, and a stale result is discarded (an empty fresh result is applied).
- **Lifecycle:** after a socket disconnect the UI shows "Reconnecting..." and pauses input; on `connect` within 55 s it re-sends the same start and a `resumed: true` start keeps the microphone and transcript; later it ends with `connection_lost`. A `refresh-token` goes out about 5 minutes before the connection token expires (the expiry is read from the token the socket last authenticated with, re-read on every reconnect; a refreshed token becomes the clock only when `token-refreshed` arrives; fixed 45 minutes if unreadable; retry after 1 minute on `token_refresh_failed` or when no ack arrives within 30 s). `voice-error` is shown without ending the session; `voice-session-ended` ends it and releases the microphone once.
- **Stop:** the student's stop (`stop()`) closes the open turn (`end-audio`), emits `stop-voice-session` and waits up to 8 s for `voice-session-ended` before releasing. A saved id or reply that arrives after `voice-user-message`/`voice-reply-saved` is still applied; reply drains are matched by `turn_id`, not by time. On `diagnosis-complete` the client pauses capture, waits until no reply is open and playback has drained and the stream has been quiet, then stops the same way (drain capped at 20 s). The message limit pauses capture at once and waits until the reply to the last saved student message has started and ended (an older reply does not count); a `voice-error` with no reply on its way releases that wait. The page then refetches the saved messages. If that fetch fails, the visible messages are kept and an error is shown instead of silently showing a shorter list; saved messages are deduplicated by `message_id` only.

## Deviations and limits

- `voice-reply-saved` is an addition to the proposed event set so the browser can drop a live reply once the saved list contains it. At client stop the agent now flushes before the run ends, so the last reply's id is relayed too.
- The message limit counts saved student messages plus live turns the server confirmed saving; a turn still in flight is not counted.
- The client sends no playback acknowledgement; the playback window is estimated on the server. Echo from speakers and barge-in on real hardware are not verified.
- Sonic barge-in emits `voice-interrupted` on any user turn start while a reply is open.
- The admin voice preview in `server.js` (`VoicePreview.tsx`) is a separate feature. It now reports failures as `voice-error` `{code, message}` (`rate_limited`, `preview_start_failed`, `preview_failed`; the old `nova-error` is gone) and `audio-chunk` carries `generation_id`.
- Agent-side guardrail (Sonic): the voice context carries the pinned `output_guardrail` boolean (init message for AgentCore, `OUTPUT_GUARDRAIL` env for the local child; the agent refuses an init without it). Input screening always runs, including typed input; a missing or blank `BEDROCK_GUARDRAIL_ID` or `BEDROCK_GUARDRAIL_VERSION` fails closed. The call uses the agent's deployment region and `BEDROCK_GUARDRAIL_VERSION`, retries once, runs off the event loop, and fails closed (the turn is refused and the fallback message shown). When a turn or reply is blocked the agent emits a `reply-replaced {text}` record; the translator turns it into `voice-interrupted` with `reason: "rewrite"` (when a reply is open) followed by a replacement reply carrying the refusal text, then the normal `voice-reply-end` and `voice-reply-saved`. For `voice_tts` the authoritative callback `end` carries `replaced: true` when the reply was replaced or withheld by the output filter; the pipeline aborts synthesis, sends `voice-interrupted` (`rewrite`) if a reply was open, then `voice-reply-start`, `voice-reply-text {blocked: true}`, `voice-reply-end` and `voice-reply-saved`; the replacement is shown, not spoken, and no `voice-turn-blocked` is sent. Sonic audio is not held back, so words spoken before the block was detected have been heard.
- Not verified live: nothing here was tested against AWS or a deployed stack.

Tests: `cd cdk/socket-server && npm test`; `python -m pytest` from the repository root; browser client: `cd frontend && npm test`.
