# VicAI development guide

Read [AGENTS.md](AGENTS.md) first for execution rules and local verification commands. Never deploy from an agent. Use [the progress tracker](docs/VICAI_PROGRESS.md) for merge status and owner decisions. VicAI is the product name; GENRx2 remains the repository and codebase.

## Current architecture and map

VicAI supports healthcare students practicing patient interactions, instructors designing scenarios and reviewing progress, and administrators managing organizations. Preserve GENRx2 chat, question matching, assessment and debrief behaviour; the proposed EC empathy coach is not the baseline.

- **Browser:** React 19, TypeScript, Vite and Tailwind. Trace a screen from `frontend/src/App.tsx` into `frontend/src/pages/`; API calls live in `frontend/src/services/`. The student voice screen uses `frontend/src/lib/socketio-audio-client.ts`, not the WebRTC client.
- **Requests and data:** `cdk/OpenAPI_Swagger_Definition.yaml` describes the REST surface. Follow it through `cdk/lib/api-service-stack.ts` to the role handlers under `cdk/lambda/`. Cognito authenticates users; preserve application authorization checks. PostgreSQL setup is in `cdk/lambda/db_setup/`. Consult `docs/DATABASE_MIGRATIONS.md` before changing the schema.
- **Model calls:** `cdk/data_ingestion/` indexes documents for retrieval; `cdk/text_generation/src/helpers/chat.py` handles chat, matching and debriefs. `cdk/socket-server/server.js` serves the ECS socket connection for text streaming and proxies voice to the separately configured AgentCore runtime under `cdk/voice-agent/`. See [the source trace](docs/VOICE_PATH_INVENTORY.md) and `docs/AGENTCORE_VOICE_AGENT_SETUP.md`.
- **Infrastructure:** `cdk/bin/cdk.ts` composes stacks in `cdk/lib/`. Follow `vpc-stack.ts` for networking, `database-stack.ts` for RDS, `ecs-socket-stack.ts` for socket hosting, `cicd-stack.ts` for image pipelines and `amplify-stack.ts` for frontend hosting. Stack names alone do not prove a feature is in use.
- **Reference:** `legacy/ec/` is read-only until Phase 8. Its package scripts, routes, tests and deployment examples are not instructions for this fork.
- **EC history:** Use `git log 9dde047 -- <path inside EC>`: `git log --follow -- legacy/ec/...` shows nothing because the import is a merge.

## Target layout (planned in MERGE_PROPOSAL.md)

The plan keeps the TS screens and GENRx2 schema, decomposes the CDK stack into constructs and the Lambdas into domain routes, and moves common Python policy and model implementations under `cdk/shared/`. Native Sonic and the Transcribe/LLM/Polly path are planned as separate voice modes. Do not conflate model choice with browser transport or hosting, or retire the native speech runtime before parity. Today's VicAI private socket edge changes network ingress only; it is not the Phase 5 voice migration.
