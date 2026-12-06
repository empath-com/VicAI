# Content guardrails (text and voice)

Status 2026-12-06. Describes what the code does. Nothing here has been tested against AWS or a deployed stack.

## What is screened

Every path screens the student's message and refuses to continue if the screening service or its configuration (`BEDROCK_GUARDRAIL_ID`, `BEDROCK_GUARDRAIL_VERSION`, region) is missing or failing. Text and `voice_tts` screen before the model answers; Sonic screens while it is already answering (see Outstanding). Screening the patient's reply is the **Output filter** setting.

### Output filter setting

A **Default / On / Off** choice (Default inherits), stored as nullable booleans: `personas.output_guardrail`, `simulation_groups.output_guardrail`, `organizations.default_output_guardrail`. Order: persona, group, organization, then the catalogue's `output_guardrail_default` (currently on). It is resolved when the chat session is created and pinned in the chat's `config_snapshot`, so changes apply to chats started after saving. A pinned snapshot without the value is invalid and the chat is refused on text and voice with "This chat was started before a settings change. Start a new chat." There is no fallback or backfill, so every chat created before this change (for example existing staging chats) is refused and the student must start a new chat. The same value is used by typed chat, `voice_tts` and `voice_llm`. Instructors and admins set it in the persona editor and group model settings; admins also on the organization.

## How each path behaves

| Path | Student input | Patient reply (filter on) | If the guardrail service fails |
|---|---|---|---|
| Typed chat | Screened before the model is called; blocked turns are not answered or saved | Screened once the reply is complete; a block replaces the reply in the `end` event, in the saved message and in the stored conversation history (one conditional `UpdateItem` on the last AI entry; if it fails it is logged and the replacement is still returned) | Fails closed (one retry, then a neutral reply; on output the AI entry is removed from model history and the neutral text is saved) |
| `voice_tts` | Same text path; the refusal is shown but not spoken | Same text path. Sentences stream to Polly as they arrive, so a block lands after earlier sentences were spoken. The authoritative `end` carries `replaced: true`; the browser gets a `rewrite` interrupt and the replacement is **shown, not spoken** (`blocked: true`), also after stream overflow | Fails closed; the neutral text is shown, not spoken |
| `voice_llm`, AgentCore | Spoken turn screened when it ends (and any pending input on stop); typed `text` input screened before it is forwarded or saved | The cumulative reply so far is screened off the event loop; a block suppresses the rest of that whole response (text and audio) until the role returns to USER, and replaces it. The replacement is shown, not spoken | Fails closed (one retry, bounded timeouts) |
| `voice_llm`, local child | Same code; runs with the ECS task role (no browser-identity credentials) | Same | Same |

All guardrail calls use the published version (`BEDROCK_GUARDRAIL_VERSION`) and the guardrail's region (`AWS_REGION`; the Sonic agents use their deployment region); neither has a default. The guardrail ID and ARN come from the API stack; the version is handed to the socket stack through an SSM parameter (`/<id>/BedrockGuardrailVersion`), not a CloudFormation export, so a later version change does not hit "export in use". Rollout: deploy the API stack (updates the parameter), then redeploy the socket stack to pick it up. The text Lambda's `ApplyGuardrail` grant, the socket task role and the AgentCore runtime role are scoped to that guardrail's ARN; the data-ingestion Lambda has none. A missing or blank ID or version fails closed on every path with an error log ("not configured") distinct from a content intervention. Manual AgentCore setups must set both variables and grant `bedrock:ApplyGuardrail` ([setup](AGENTCORE_VOICE_AGENT_SETUP.md)).

## Sonic specifics

- The flag arrives only from the server-resolved voice context: in the AgentCore init message (`output_guardrail`, required boolean) or the child's `OUTPUT_GUARDRAIL` env. The browser cannot set it.
- A blocked reply (input or output) makes the agent emit `reply-replaced {text}`. The translator closes any open reply, emits `voice-interrupted` `reason: "rewrite"`, and starts a replacement reply with the refusal text. Blocked typed or spoken input is not saved and not forwarded to the model; the saved transcript holds the refusal. A blocked spoken turn still appears in the student's live transcript, because the `user-text` record is sent before screening. See [Voice contract](VOICE_CONTRACT.md).
- An empty or missing `BEDROCK_GUARDRAIL_ID` or `BEDROCK_GUARDRAIL_VERSION` fails closed (every turn refused), it does not disable screening.

## Deploy

The guardrail version is a CDK resource. Changing the guardrail's definition does not itself publish a new version: `CfnGuardrailVersion` only republishes when the guardrail is replaced or its version properties change, and `ApplyGuardrail` runs the version the stack outputs. Confirm in the `cdk diff` that a changed definition produces a new version before relying on it.

## Outstanding

1. **Audio is not pre-screened.** Sonic speaks as it generates text, and text fragments are screened as they arrive. The first words of a blocked reply can be heard before the block lands. The same is true for `voice_tts` sentences streamed before the end-of-reply check. Holding audio until its text passes would close this at a latency cost (to be measured in the bake-off).
2. **Sonic input is screened after Sonic has started answering.** Speech-to-speech means the model hears the audio before a transcript exists. A blocked student turn replaces the reply but cannot stop the first spoken words.
3. **Spoken Sonic input is shown live before screening.** A blocked spoken turn is not saved, but the browser has already displayed the transcript.
4. **Voice preview.** `cdk/socket-server/voice_preview_tts.py` has its own `_apply_guardrail` (fixed `us-east-1`, `DRAFT`, fails open). It is the admin preview, not student chat, and was not changed.
5. **Version caveat** above: a guardrail definition change needs a new published version to take effect.
6. **Text server-side error echo.** For pre-change chats `text-stream.js` also emits a generic `HTTP 422` error after the specific message; the frontend ignores it.
7. **Not tested:** replacement after `streamOverflow` in `voice_tts` (the pending limits cancel the reply first).
8. **Not verified against AWS.** The refusal message, the retry timing, the chat-history update against a live table (shape checked against LangChain's `History` list of `{type, data.content}`), and `ApplyGuardrail` with Sonic fragments are untested live.
