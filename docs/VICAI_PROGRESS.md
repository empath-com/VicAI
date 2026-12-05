# VicAI merge progress

Baseline: GENRx2 on `main`. `MERGE_PROPOSAL.md` (the owner's local file, not in the repository) defines the merge phases; the decisions below supersede its branch and VicAI network instructions. **Deployable is an acceptance goal, not a deployment result.**

## Status at a glance - 2026-12-03

| Phase | Deliverable | Status |
|---|---|---|
| 0 | Import, tooling isolation, inventory and guides | Complete, with pre-existing gaps noted below |
| 1 | CDK restructure and CI/CD integration | Complete for the owner's scope: restructure and idle mode verified offline and by a live staging diff; CI/CD connections deferred by the owner |
| 2 | Schema union, data and Cognito user migration | Built and tested locally; no data or user migration run (owner instruction); migrations 004–006 apply on the next deploy |
| 3 | Role Lambdas on a shared request pipeline | Complete offline and deployed to VicAI staging (2026-12-03, `be3dcd7a`): routes moved 1:1 behind a shared pipeline, EC routes added and exposed; role smoke tests still to do. Analytics generation and model selection wait for Phases 4/4A |
| 4 | Split Python generation helpers and prompts | Complete offline: `chat.py` split, shared Python package, empathy evaluation endpoint and conversation analytics; deployed to VicAI staging 2026-12-03, smoke tests still to do. Model catalogue and per-group selection wait for Phase 4A |
| 4A | Model catalogue, selection persistence and routing | Complete offline: catalogue, resolver, CDK slots/IAM, selection fields, chat pinning and per-request routing; deployed to VicAI staging 2026-12-03 and model access checked. Qualification of disabled models still to do |
| 5 | Two voice modules, shared contract and transport decision | In progress: 5a (socket foundation) built and reviewed offline; existing Sonic path retained |
| 6 | Port EC features to the TS frontend | Pending |
| 7 | Docs, ADRs, CI guards and test union | Pending |
| 8 | Rehearsal, cutover and decommission | Pending; keep `legacy/ec/` |

## Phase 0 checklist (proposal order)

1. [x] Record EC provenance (owner-reported): EC `main` has two unpushed commits, `1e204ba` and `9dde047`; the imported revision is **`9dde0470`**. Three untouched EC stashes were **not imported**: `2026-03-19 empathfix`, `2026-01-13 server side optimizations`, `2025-12-15 intervpc`. These are not merge inputs; no sibling-repo action is needed.
2. [x] EC history is imported under `legacy/ec/`, with cruft removed from the import (owner-confirmed). The proposal's `merge/ec` branch is intentionally omitted.
3. [x] Isolate the top-level `legacy/` tree in CDK TypeScript/Jest, all three frontend TypeScript configs and frontend ESLint. Root `.gitignore` already covers `cdk.out/`, `dist/` and `__pycache__/` at any depth; `frontend/.gitignore` now covers `/stress-reports/`. Root `pytest.ini` already sets `testpaths = tests`. No new broad JS ignore rule.
4. [x] Trace the active and dormant voice paths in [VOICE_PATH_INVENTORY.md](VOICE_PATH_INVENTORY.md); leave transport removal to Phase 5.
5. [x] Adapt the root [AGENTS.md](../AGENTS.md) and [CLAUDE.md](../CLAUDE.md) with separate current and target maps. EC workflows are not part of this step.

- [x] Phase exit, run locally 2026-11-30 (Windows, Node 24). CDK `npm run build` and `npm test`: pass, 318 test runs in 11 suites (TypeScript suites also run as compiled `.js`, so the count includes duplicates). Frontend `npm run build`: pass. CDK synth: pass.
  - Pre-existing, not introduced here: frontend lint reports 247 errors in `src/`; the frontend has no test files, so `npm test` exits 1; all 54 root pytest tests skip without the Python runtime dependencies installed.

## Phase 1 checklist (proposal order)

Owner scope, 2026-12-02: complete Phase 1 with Copilot workers, but keep the one-command deploy; online CI/CD (CodeConnections) is not required now.

- [x] Split `cdk/lib/api-service-stack.ts` (2,633 lines) into factories in `cdk/lib/constructs/`: layers, Cognito auth and roles, API Gateway with the regional WAF, the three GENRx2 JWT authorizers (kept, not EC's group factory), conversation table, AppSync streaming, guardrail, role and generation Lambdas, file Lambdas, docs distribution and monitoring. Factories create resources on the stack scope with the original construct IDs and `overrideLogicalId` calls. `791d5fe9`.
  - Gate: offline synth of the default and the VicAI staging configuration compared with the previous revision: every template identical (DBFlow differs only by its build timestamp). This covers both image sources (default ECR with pipeline; VicAI local assets).
  - Reviewed by Gemini 4 Neon and GPT-6.1 Sol: no correctness problems in the split; their bundle-test findings were fixed.
- [x] Lambda bundle-integrity test ported from EC (`cdk/test/lambda-bundle-integrity.test.ts`): finds Node.js Lambdas through the TypeScript AST and loads each handler from a copy of its asset folder; unexpected skips fail. 10 handlers pass.
- [x] Opt-in idle mode (`IDLE_MODE=true`): socket service scaled to zero, no provisioned concurrency on the text-generation alias, one-day RDS backups, enhanced monitoring off. The RDS proxy, WAFs and security settings stay. Default templates unchanged; all idle changes update in place. Reviewed by Gemini 4 Carbon; caveats documented in [VICAI_DEPLOYMENT.md](VICAI_DEPLOYMENT.md#idle-mode). Not deployed.
- [x] Live diff against VicAI staging, 2026-12-02 (`npm run diff -- --profile vicai-stg` at `7a9391ad`, read-only, after the owner signed in): 7 of 8 stacks report no differences; DBFlow differs only by its build timestamp and the derived Lambda version. No replacements.
- Deferred or satisfied otherwise (owner decision or no consumer yet):
  - CodeConnections source for the pipeline and the Docker build context move to `cdk/` for `cdk/shared`: deferred by the owner; the pipeline stays off for VicAI. `cdk/shared` arrives in Phase 4.
  - Amplify GitHub App: connected by the owner in the console; the deploy script's stack policy stops CloudFormation overwriting it. CDK still creates new apps with the token.
  - EC's VPC adoption parameters: VicAI already uses the existing VPC through the context-gated network configuration.
  - EC log metric filters, error-budget alarms and ops dashboard: move to Phase 3; they count events only EC's request pipeline writes.
  - Purpose-specific model parameters (`EMPATHY_MODEL_PARAM` etc.), Polly and extra invoke permissions: move to Phases 3 and 4A with their first consumer, to avoid unused permissions.
  - `VITE_SIMULATED_ROLE`/`VITE_PRACTITIONER_ROLE`: never present in GENRx2.
  - `TurnServerStack` and the voice-agent pipeline entry stay until the Phase 5 transport decision.

## Phase 2 checklist

Owner scope, 2026-12-02: set up the user migration scripts but do not migrate any users or data.

- [x] Schema union migrations 004–006 (`cbb43bec`): EC empathy and lifecycle columns, EC prompt-history and conversation-analytics tables keyed by `chat_id`, nullable model/voice selection fields and evaluation run provenance. Existing GENRx2 personas backfilled to `voice_llm` / `nova-2-sonic`; base, sample and debrief model keys stay NULL so the deployed defaults apply; existing groups get `claude-haiku-5-5` as empathy judge. Verified with `node cdk/scripts/test-migrations.mjs` (Postgres 16 container): up from empty, down to 003, up again, backfills, constraints and grants. They run automatically on the next deploy of the DBFlow stack.
- [x] EC data migration scripts (`9052ac14`, `cdk/scripts/ec-migration/`): restore EC data into `ec_legacy`, copy in one transaction with UUIDs preserved, verify counts, references and mapped values. Preflight aborts on email/key conflicts, NULL sender flags and unresolvable enrollments; database statement timeouts are lifted per session. Reviewed by Gemini 4 Neon (two high findings fixed). `test-local.sh` passes against two throwaway containers with synthetic data. **Not run against any real database.**
- [x] Cognito user migration trigger (`b5866d93`), off unless `EC_USER_POOL_ID`/`EC_USER_POOL_CLIENT_ID`/`EC_USER_POOL_REGION` are set; cross-account forgotten-password lookups through an optional `EC_MIGRATION_ROLE_ARN`; `cognito_sub` backfill on sign-in within Cognito's time limit; browser password-flow retry only when built with `VITE_EC_MIGRATION_SIGNIN=true`. Reviewed by GPT-6.1 Sol (five findings fixed). With the keys unset, templates are unchanged. **Not enabled.** See [EC_USER_MIGRATION.md](EC_USER_MIGRATION.md).
- [ ] Owner decisions before a real migration: EC pool account and role, migration window, `docs/dbschema.png` regeneration, S3 object copy and re-ingestion.
- Note: `simulation_groups.analytics_enabled` defaults to true as the proposal specifies, so existing GENRx2 groups will produce analytics jobs once Phase 3/4 wire analytics into conclude.

## Phase 3 checklist

- [x] Shared request pipeline and helpers in `cdk/lambda/lib/shared/` (`93872b2c`, `e162efda`), with an equivalence harness that replays every pre-Phase-3 route against frozen copies of the old handlers (SQL, parameters, SDK calls, status, body and headers).
- [x] Routes moved 1:1 into domain modules: admin 48 (`1bb04692`), student 27 (`67a0cfea`), instructor 68 (`78a81af2`). Equivalence suite unchanged.
- [x] EC routes added (`21f5ca07`): persona duplication and prompt history, Polly voices and samples, empathy summaries, conversation analytics (read-only), session activity and chat rename, admin stats and the natural-language analytics query (read-only transaction, 3 s timeout, 200-row cap, server-generated organization filter).
- [x] OpenAPI paths for the 13 new operations, a 1:1 OpenAPI-to-router parity test and a legacy-identifier SQL test (`c4d9774c`).
- [x] Review by GPT-6.1 Sol; findings fixed (`6c123998`): admin access on the new routes scoped to the caller's organization; persona duplication wired to the ingestion bucket with prefix-scoped `PutObject` and independent cleanup; heartbeats credit at most server-observed time; objective rates count evaluated student attempts only; the admin empathy prompt falls back to the global seed.
- Intentional behaviour change: `PUT /instructor/edit_patient` now requires group ownership (admins: same organization) and that the persona belongs to the group. Before, any instructor could edit any persona by ID. It also records prompt history.
- Not exposed, deliberately (listed in the parity test): router routes that GENRx2 never put in OpenAPI (`/student/patient_context`, `/session/messages`, `/instructor/update_voice_settings`, `/admin/update_user_token_limit`, `/admin/update_all_token_limits`). The socket server calls `/student/patient_context` through the text-generation endpoint; check that path in Phase 5.
- OpenAPI drift fixed (`9f181331`): `/instructor/generate_access_code` and `get_access_code` were routed to the admin Lambda and always failed; they now reach the instructor Lambda, and `generate_access_code` gained a group ownership check (admins: same organization). Removed the four `/admin/*coverage*`/`*analytics` paths and `/student/update_session_name`, which had no handler. The parity test has no remaining drift exceptions.
- Superseded 2026-12-03: all admin routes are now organization-scoped (see [Organization scoping](#organization-scoping-and-super-admins)).
- Deferred: conversation-analytics backfill routes and the conclude-time analytics fold-in (Phase 4, needs the generator); model-selection fields (Phase 4A); EC log metric filters, alarms and dashboard (follow the pipeline's log events once deployed).
- [x] Deployed to VicAI staging with Phases 4 and 4A (2026-12-03, `be3dcd7a`, `--no-frontend`): all stacks `UPDATE_COMPLETE`.
- [ ] Smoke-test each role on staging.

## Phase 4 checklist

- [x] Python tests run again (`85991e64`): all 54 were skipped because `tests/conftest.py` stubbed `boto3` as a plain module. Dev requirements in `tests/requirements-dev.txt`. One strict xfail records an existing bug: the recommendation contradiction filter rejects identical text containing both "initiate" and "discontinue".
- [x] `chat.py` split into clients, conversation, debrief, degraded, guardrails, matching, streaming and submissions modules (`85991e64`); a frozen copy and an AST test check each moved definition.
- [x] `cdk/shared/` Python package (`7dabd5a2`): empathy tool schemas (no `example` fields, schema version 2), sample pass, completion instruction, prompt and empathy-settings resolution, Cohere embeddings. The text-generation image builds from `cdk/` and includes `shared/`.
- [x] `POST /student/empathy_evaluation?message_id=` on the text-generation Lambda (`29058616`): owner-only, one judge call (Haiku 5.5 `ca.` profile; `EMPATHY_MODEL_ID` overrides), one batched sample call per coaching point on the student-response deployment, runs in `model_runs`. Text chat does not evaluate inline.
- [x] Conversation analytics (`fe956861`): generated after conclude and by an organization-scoped admin backfill; Nova Lite (`ca.amazon.nova-lite-v1:0`).
- [x] Reviews by GPT-6.1 Sol and Gemini 4 Carbon; fixes in `9f84bce1` and `cfec128a`. Two pre-existing GENRx2 gaps in text generation are closed: the stream callback token went to any caller-supplied URL (now only the socket server's URL from SSM), and chat requests did not check chat ownership.
- Intentional behaviour changes: `/student/text_generation` now returns 403/404 for chats the caller does not own, and the instructor test modes require group access; instructor playground history is scoped to the caller; admin empathy prompt save/restore reject prompts without `{patient_context}` and `{user_text}`; the new analytics and empathy paths count only `student` enrollments (GENRx2's existing instructor analytics still count instructor enrollments).
- Cost note: `analytics_enabled` defaults to true, so after deploy each concluded student chat makes one Nova Lite call. A student can re-run their own empathy evaluation with `force=true`; there is no per-user limit yet.
- Deferred: model catalogue, per-group model selection and `llm.py` registry (Phase 4A); socket-server Python tests and voice use of `cdk/shared` (Phase 5). CI/CD's `check_and_build.sh` compares only `HEAD~1`, so a multi-commit push can skip a needed image rebuild.
- [x] Deployed to VicAI staging (2026-12-03, `be3dcd7a`); migrations 004–006 applied ("Database migrations completed"). node-pg-migrate's "Can't determine timestamp" lines are noise about the unprefixed file names.
- [ ] Smoke-test chat, empathy evaluation and analytics on staging.

## Phase 4A checklist

- [x] Catalogue and resolver (`2e4bd5f4`): `cdk/shared/models/catalogue.json` is the single source (JS copy checked byte-for-byte); see [MODEL_CATALOGUE.md](MODEL_CATALOGUE.md). Enabled: Sonnet 4.6 (base, debrief, matching, empathy samples), Haiku 5.5 (empathy judge), Nova Lite (analytics), Nova 2 Sonic (voice). Disabled until qualified: Llama 3 70B, Nova 2 Lite, Nova 2.5 Sonic; their model IDs are unverified.
- [x] Precedence: persona/group selection, then organization default, then catalogue default; matching and analytics use catalogue defaults only. Invalid or disabled selections fail visibly; nothing falls back silently. Judge and sample must differ, including the same model through different regional profiles.
- [x] CDK (`f4b88afa`): existing model parameters keep their names, values and logical IDs; new enabled keys get `/<id>/Models/<key>` (context `modelIds` overrides); `MODEL_PARAMETERS` maps slots to parameters; per-model Bedrock grants from the catalogue. The unused `EmpathySampleModelId` parameter is removed. Sonnet's original wildcard grant is kept so student chat cannot lose access.
- [x] Text generation (`f4b88afa`): no global model; each request resolves the chat's pinned keys (live selection for older chats). Debriefs record `model_runs` provenance. Prompt Playground and test debrief accept validated preview-only model overrides. Also fixed: embedding setup had been unreachable since `9f84bce1`.
- [x] Role Lambdas (`2ae76943`, `13bf7975`): `GET /{instructor,admin}/model_catalogue` (instructors see enabled entries without model IDs), persona/group/organization selection fields, `PUT /{instructor,admin}/group_model_settings`, chat pinning at `create_session` (409 if the stored selection is unusable). Students never receive model fields. There is no patient export/import route.
- [x] Reviews by GPT-6.1 Sol, Gemini 4 Carbon and GPT-6.2 Astra; text-generation fixes in `3305d7a7` (reconnect after long model calls for debrief and empathy provenance, analytics through the registry's Converse request, debrief run status reflects only the debrief model). Pre-existing GENRx2 gap closed: `create_patient` and `view_patients` did not check group access.
- Intentional behaviour changes: Prompt Playground no longer writes preview messages to PostgreSQL; `create_patient`/`view_patients` return 403 for groups the caller cannot manage; `group_model_settings` returns 403 (not 404) for unknown groups so it does not reveal group existence.
- [x] Deployed to VicAI staging together with Phases 3-4 (2026-12-03, `be3dcd7a`).
- [x] Live check, 2026-12-03 (read-only plus one 5-token Converse call per text model, with the owner's staging credentials): `MODEL_PARAMETERS` on the `live` alias maps four slots; each parameter holds the catalogue ID. Sonnet (`us.` in us-east-1), Haiku 5.5 and Nova Lite (`ca.` in ca-central-1) answered. Nova 2 Sonic exists only in us-east-1, where the voice agent already calls it; Phase 5 must route `voice_llm` to us-east-1, because the region-by-prefix rule would pick the Lambda region for an unprefixed ID. The Lambda role's own grants were not exercised.
- Disabled-model IDs against Bedrock: `meta.llama3-70b-instruct-v1:0` is listed in both regions; `us.amazon.nova-2-lite-v1:0` is a us-east-1 inference profile; Bedrock lists Nova 2.5 Sonic as `amazon.nova-2-5-sonic` (us-east-1 only), not the catalogue's `amazon.nova-2-5-sonic-v1:0`. Correct that ID before qualifying it.
- [ ] Qualify (baseline CARE/PRISM/NURSE scoring and debriefs) before enabling any disabled model. Llama also needs its prompt framing wired into generation first.

## Phase 5 checklist

Started 2026-12-04. Built in slices; the current AgentCore + Nova 2 Sonic voice path keeps working throughout.

- [x] 5a: socket-server foundation, offline. Voice context comes from a secret-gated `mode=voice_context` on the text-generation Lambda (chat's pinned model, voice toggles, persona voice checked against the catalogue, exact allowed Sonic IDs, Sonic region us-east-1); client-sent prompts, voices and model IDs are ignored. Unified events with `*-nova-sonic` aliases, `refresh-token`, `voice-session-ended` once per run, 60 s reconnect grace keyed by user and chat (re-authorized on reattach), idle reaper, mode factory (`voice_tts` refused until 5b). Text-generation logs no longer contain headers, tokens or student message text. Contract in [VOICE_CONTRACT.md](VOICE_CONTRACT.md). Reviews: GPT-6.2 Sol (twice) and Gemini 4 Carbon; 25 findings fixed. Tests: socket-server 53, pytest 444 passed, jest 1109 + 1593; socket image builds. Not deployed; the browser client is unchanged and uses the legacy aliases.
- [x] 5a follow-ups (client reattach, token refresh, conflict error): done in 5c.
- [x] 5b: `voice_tts`, offline. Transcribe streaming in (16 kHz PCM, turn ends on `end-audio` or 1.5 s silence, stream renewal), each finished turn through the existing `/student/text_generation` request with a per-request `request_id` echoed on every `/stream-callback` (voice and typed sinks never cross; untagged callbacks reach only a single typed request, `TODO(remove after rollout)`), Polly PCM 16 kHz out sentence by sentence with bounded lookahead and read deadlines, barge-in by speech or typing against estimated playback, blocked turns shown but not spoken. Polly voice table in `polly_voices.py` built from live `describe-voices` for ca-central-1 and us-east-1: all eight catalogue voices map to the Polly voice of the same name, generative engine. Matching skipped when the chat has no key questions, and its cache is primed on a miss (voice-first chats). Starts and reattaches require client capability `voice_tts`, so today's browser cannot open it. Task role gains `transcribe:StartStreamTranscription` and `polly:SynthesizeSpeech`, env `VOICE_AWS_REGION`; synth differs only in VicAI-EcsSocket. More student text and provider error bodies removed from logs. Reviews: GPT-6.2 Sol and Gemini 4 Carbon, two rounds (35 findings fixed); final check found the Dockerfile missing three new modules (would crash on start), fixed with a test. Tests: socket-server 105, pytest 480 passed, jest 1109 + 1593; frontend builds; socket image starts. Not deployed; Lambda and socket server must ship in the same deploy.
- [ ] 5b follow-ups: `cdk/lambda/lib/instructor/pollyVoices.js` lists Polly voices beyond the catalogue; playback acknowledgement from the client (5c) to replace the server-side playback estimate; the untagged-callback fallback was removed in 5c.
- [x] 5c: modular voice end state, offline (breaking; owner decision 2026-12-05: no legacy, fallback or compatibility code during development). Socket server: each mode is a module under `voice/modules/<mode>/` (`voice_llm` = Nova Sonic via AgentCore or the local child, `voice_tts` = Transcribe -> text chat -> Polly) registered in one index; session, contract and routing code name no mode, enforced by a test; the Python voice context uses a per-mode resolver table checked against the same list; valid modes come from the catalogue. One canonical event contract for every mode (attempt IDs, `voice-started` descriptor with formats and features, per-turn student transcript and saved message, per-generation reply start/text/audio/end/saved, interruptions, `voice-error`, `voice-session-ended` once), documented in [VOICE_CONTRACT.md](VOICE_CONTRACT.md) with a "Removing a mode" checklist. Removed: `*-nova-sonic`/`nova-*` aliases, `turn-start`, the client capability gate, the untagged callback fallback, the unused WebRTC browser client and `fetchPatientVoiceId`; the admin preview uses `voice-error`. The Sonic agent reports saved messages; stop lets it flush (bounded). Browser: one generic client and transcript reducer driven by the descriptor, single playback context, reconnect with replay of state events, token refresh from the connection's token expiry with server ack, history updates fenced per chat, failed history fetch keeps the visible chat. Reviews: GPT-6.2 Sol (three rounds) and Gemini 4 Carbon (two rounds). Tests: socket-server 122, pytest 489 passed, jest 1109 + 1593, frontend 70; frontend builds; socket image loads all modules. Not deployed and not tried in a browser or on hardware.
- [x] Voice selection, offline: instructors and admins choose the voice mode and, for Sonic, the voice model per patient in the shared patient edit form ("Inherit" follows the catalogue default); options come from the catalogue via `GET /instructor/voice_options`, and server validation follows the catalogue's `voice_modules` (no hard-coded modes). Persona voices are the enabled speech models' voices (now including lupe and carlos); create and update validate against them. Not done: no group-level voice choice (groups have no voice columns; the resolver goes persona -> catalogue default); the voice preview always uses the Sonic preview path.
- [x] Sonic IDs checked against Bedrock on staging (2026-12-05): Nova 2 Sonic `amazon.nova-2-sonic-v1:0` and Nova 2.5 Sonic `amazon.nova-2-5-sonic`, both us-east-1 only, no inference profiles. Catalogue corrected (the `us.` Sonic ID and the `-v1:0` 2.5 ID did not exist). Nova 2.5 statically compatible with the agent (AWS: same API surface, voices and languages); it stays disabled until a staging test. Enabling it = catalogue `enabled` plus its ID in both agent allowlists (a test enforces this); the AgentCore Bedrock grant and the model parameter follow the catalogue.
- [ ] Voice release order (breaking): rebuild and redeploy the AgentCore voice agent image, then the CDK stacks (text Lambda and socket server together), then push the frontend (Amplify builds `main` automatically). Then test both modes in a browser on staging.
- [ ] 5c follow-ups: client playback acknowledgement to replace the server playback estimate; Sonic input-guardrail failure still fails open; `media-bridge.js` and TURN credential code in `server.js` look unused (decide with TURN in 5d); remaining review partials in `.copilot-work/p5c-findings3-gpt.md` to retest in a browser.
- [ ] 5d: direct ECS-hosted Sonic and Nova 2.5 Sonic qualification; bake-off against owner-agreed latency and quality budgets; transport (TURN/WebRTC) and AgentCore hosting decisions.

## Organization scoping and super admins

- [x] Super admins and organization-scoped admins (`3942cec7`), admin UI gating and Members control (`9f5d947e`), authorization sweep of all 107 instructor and student routes (`38ce3e5f`), standalone file/media/message Lambdas and staff text-generation modes (`972cdb23`). See [ADMIN_ROLES.md](ADMIN_ROLES.md).
- [x] Reviews: Gemini 4 Carbon (twice) and GPT-6.1 Sol; 31 findings fixed. Pre-existing GENRx2 gaps closed: global admin bypasses on student and instructor routes; instructors could read any group's transcripts by ID; any user could conclude another user's chat; patient media, voice IDs, profile pictures and patient files (including answer keys) were readable without enrollment; admins could delete other organizations' files and messages.
- Behaviour changes: admins without an organization get 403 on admin routes; organization create/update/delete, global system prompt and all-user token limits are super-admin only; `PUT /admin/user_organization` assigns staff (moves remove the instructor's enrollments in other organizations); demoting a user to student clears their organization; session activity is recorded only by the session owner.
- [x] Two super admins added to the Cognito `superadmin` group in VicAI staging (2026-12-04).
- [ ] Owner: assign existing admins and instructors to organizations.

## Today: VicAI deployable

- [x] Record scope: ship GENRx2 as it behaves today. No EC feature port, schema migration, model switch or transport cleanup is required to deploy this fork.
- [x] Context-gated VicAI configuration synthesizes 8 stacks (pipeline off): private ALB behind private NLB in the front subnets, explicit socket-to-database rule, no IGW/NAT/socket CloudFront, external `wss` URL in SSM. Default GENRx2 synth compared with the pre-change baseline: 8 of 9 templates byte-identical; DBFlow differs only by the build timestamp it already embedded.
- [x] One owner-run command: `npm run deploy -- --profile vicai-stg`, settings in a private `cdk/.env.vicai-stg`. Account mismatch, unknown keys and unlisted CDK options are refused.
- [x] All four container images build locally (text generation, data ingestion, socket server amd64; voice agent arm64).
- [x] Copilot reviews: deploy tooling (GPT-6.2 Astra), infrastructure (GPT-6.1 Sol), behaviour and Phase 0 (Gemini 4 Neon); fixes applied, then a final review by Claude.
- [x] Read-only preflight against the target account: VPC, CIDR, subnets, routes and Lambda concurrency pass.
- [x] One-time staging account setup (agent-run with owner approval; the owner created the GitHub token secret). Preflight at `0d84c1c4`: 0 failures, 3 expected warnings about VPC endpoints.
- [x] AgentCore runtime created by CDK when `ENABLE_VOICE_AGENT=true`; `local-env` configures the local website against staging. Both locally verified only; reviewed by Gemini 4 Neon and GPT-6.1 Sol.
- [ ] In progress: external DNS/TLS for the socket host pointed at the NLB; requested from UBC by the owner 2026-12-02, expected 2026-12-03.
- [x] Staging backend, agent-run 2026-11-30 under the owner's exception, revision `0d84c1c4`, `--no-frontend`: 7 of 8 stacks created (all but Amplify). Read-only checks: migrations completed, database and proxy available, socket service 1/1 and healthy, AgentCore runtime `READY`, bastion online in SSM, new flow log delivering. Earlier attempts: one stopped before creating stacks (stale static keys, fixed in `409064ea`); one failed on organization policy.
- [x] Local testing path: SSM tunnel to the socket `/health` and Socket.IO polling handshake pass; API CORS preflight passes; local site serves. `frontend/.env.local` was first written from stack outputs, then regenerated by `npm run local-env -- --profile vicai-stg --tunnel` once Amplify existed; the settings were identical.
- [x] Amplify, agent-run 2026-12-02, same revision and flags: all 8 stacks deployed, exit 0. The first attempt was refused by GitHub (403 listing repository webhooks) until the owner changed the token's permissions; CDK replaced the rolled-back stack. Frontend release not started (`--no-frontend`).
- [x] Amplify frontend build, 2026-12-02: job 7 succeeded (build, deploy, verify) after the owner reconnected the app to the repository through the Amplify GitHub App in the console. The console connection is not managed by CDK and drifts from the template (repository URL case). The deploy script now sets a stack policy that denies CloudFormation updates to the `AWS::Amplify::App` before every deploy, so a deploy that would change the app fails instead of overwriting the connection; applied to staging and read back; a staging diff shows no Amplify changes. To change app settings deliberately, edit them in the console, or lift the policy for that one deploy with the owner's approval.
- History: `main` pushed to the VicAI repository (owner-approved, 2026-12-02). Jobs 1–6 failed in the first build step with "Unable to assume specified IAM Role", before compiling. Adding a VicAI-only, permissionless Amplify build role (`21b32d09`, deployed) did not change it; CloudTrail shows no Amplify role assumption in the account in either region. Read-only comparison with Empath staging's working app (same organization, last build 2026-10-09): Empath's build role has no trust conditions and no permissions; its repository clone method is SSH where VicAI's is TOKEN; other app and branch settings match. Matching the trust policy exactly (`08f4332b`, deployed) did not change it either (job 6); CloudTrail still shows no Amplify call into the account. Next: AWS Support case (app and job IDs) and ask UBC whether an organization resource control policy affects Amplify.
- [ ] Not yet tested: sign-in, text streaming, Bedrock model calls, mic/audio round trip, transcript persistence, question matching, completion/debrief.

## Decisions log

| Date | Decision | Consequence |
|---|---|---|
| 2026-11-30 | VicAI is the product and originates as a fork of GENRx2. | Keep the repository name, code identifiers and product behaviour. Work on `main`, not a new merge branch. |
| 2026-11-30 | VicAI follows EC's **current** network, not the proposal's CloudFront `VpcOrigin` socket target. | Use the existing VPC and `{prefix}-front-*` / `{prefix}-back-*` private subnets. Traffic reaches the private ALB via the NLB; `wss` TLS terminates externally. This does not retire other uses of CloudFront or authorize changes to deployed GENRx2 origins. |
| 2026-11-30 | Pull forward only Phase 1 items needed for a single-command deployment. | Gate VicAI-specific infrastructure behind explicit CDK context keys; keep defaults compatible. Do not mark the construct split or Phase 1 accepted on this basis. |
| 2026-11-30 | Select VicAI deployment settings by AWS profile using dotenv. | Keep per-account files private; require an explicit profile or env file, and verify the caller's account before any AWS-backed command. |
| 2026-11-30 | Owner permits agent deploys to VicAI staging "for now", without the frontend. Target repository is `empath-com/VicAI`. | Exception recorded in AGENTS.md; production, Empath and GENRx remain off limits. |
| 2026-11-30 | Preserve the imported source and working voice configuration. | `legacy/ec/` is reference-only until Phase 8. Removal of TURN/WebRTC needs a Phase 5 decision; removal of AgentCore additionally needs a replacement that passes parity. |
| 2026-11-30 | Owner approved deleting the one failed VPC stack (protection disabled for it only) and retaining flow logs. | One-time exception; no standing permission to destroy stacks. |
| 2026-12-03 | Organization model: Cognito `superadmin` group (assigned in the console, several people allowed) manages all organizations; other admins are limited to their own; instructors belong to at most one organization and their groups take it; students need none and may be enrolled across organizations. | See [ADMIN_ROLES.md](ADMIN_ROLES.md). Admins without an organization lose the admin screens until a super admin assigns one. |
| 2026-11-30 | Prefer opt-in CDK management of the VicAI AgentCore voice runtime; keep the manual fallback. | `ENABLE_VOICE_AGENT=true` uses asset images and Empath backend subnets without an SSM ARN. The Canada Central AZ ID list still needs owner confirmation. |
| 2026-12-04 | `voice_tts` reuses the text-chat Lambda: the socket server does Transcribe and Polly only and sends each finished student turn through `/student/text_generation`, which already applies the guardrail, retrieval, pinned base model, message saving and matching. | Supersedes the proposal's port of EC's `voice_runtime.py`, RAG chain and `voice_session_store.py`; one generation and persistence path for text and voice. Adds roughly one Lambda hop per turn, to be measured in the 5d bake-off. |
| 2026-12-05 | No legacy, fallback or compatibility code during development; voice modes are modular and equal in the frontend. | Breaking changes are acceptable until release. Every voice mode uses one event contract and one browser client; a mode can be added or removed without dead code. Client, socket server, text Lambda and voice agent ship together (agent -> CDK -> frontend). |

## Known issues left in place (no feature changes)

- Text generation CORS matches exact origins only, so direct calls from the default `amplifyapp.com` domain fail; `FRONTEND_ORIGIN` must be the site address.
- GENRx2's existing (PAT) pipeline reads the wrong ECR scan field and never blocks on critical findings. Fixed only for `CICD_SOURCE=codeconnections`.
- EC history contains a removed socket-server private key (already public on EC's origin); rotate it if still in use before pushing this import.
- Voice guardrails are inactive: the voice agent only screens text when `BEDROCK_GUARDRAIL_ID` is set, which the GENRx2 setup never does, and it looks in `us-east-1` while the guardrail is created in the stack's region. Text chat is not affected.
- The voice agent copies its temporary AWS credentials into environment variables at session start, so a runtime instance reused past their expiry could fail until recycled.
- With the optional pipeline on, it can update Lambda code outside CDK, as in Empath.

- The organization denies creating VPC endpoints and deleting flow logs. VicAI staging uses `SKIP_VPC_ENDPOINTS=true`; its flow log is retained (`0d84c1c4`). One orphaned flow log and its log group from the failed attempt need removal by the cloud team. Preflight does not detect such policies.

## Owner questions / blockers

Supply environment-specific answers privately; record only the decision or a non-sensitive reference here.

| Needed from owner | Why |
|---|---|
| DNS and external TLS termination for the confirmed socket host (`ws.staging.vicai.pharmsci.ubc.ca`) | Must forward Socket.IO upgrades to the NLB. Account, profile, region and network are resolved and kept in the private env file. |
| Is `us-east-1` allowed for WAF? Separately, is it allowed for Bedrock/Sonic processing? | A WAF control-plane requirement is not consent for cross-region model invocation. |
| GitHub owner/repo for CI/CD and who can authorize the source/hosting integration | Ensure builds use the intended fork and revision. |
| AgentCore runtime availability, region, deployed voice-agent image, runtime ARN delivery and invoke permissions | CDK and the socket server need a reachable, configured runtime for native speech parity. |
| Backfill organizations for existing groups that have none? | Not done; a super admin can assign groups through the routes, or the owner approves a one-off backfill. |

## How to update

Update the dated table and the relevant checklist together. For a completed check, add the revision, configuration, command and observed result, or cite the owner's confirmation; redact private values. Leave unrun, failed or blocked checks unchecked and name the next decision needed. Record deviations here rather than rewriting the proposal. Only the owner records live deployment and smoke-test results.
