# VicAI agent operating guide

VicAI is a fork of GENRx2. Keep the GENRx2 repository name, code identifiers, APIs and patient-facing behaviour. The EC import is source material for a phased merge, not a second application to build.

For EC history, use `git log 9dde047 -- <path inside EC>`: `git log --follow -- legacy/ec/...` shows nothing because the import is a merge.

## Operating rules

- Never deploy from an agent, including through a wrapper, CI trigger or release script. The owner runs deployments. Exception, granted by the owner 2026-11-30 "for now": VicAI **staging** only, profile `vicai-stg`, with `--no-frontend`, including its one-time account setup. Never production, Empath or GENRx accounts, and never a destroy. Ask again if the scope is unclear. For Phase 0, do not call AWS, including for CDK lookups or a diff.
- Keep account IDs, VPC IDs, credentials and other private deployment values out of this public tree. Ask the owner privately for missing inputs.
- Work on `main` for this merge; do not create a merge branch. Respect file ownership in the shared worktree. `legacy/ec/` is read-only reference until Phase 8; do not format, fix or test the imported copy.
- Preserve request shapes, role/ownership checks, schema names, voice events and CDK logical IDs. Escalate possible resource replacement or data-handling changes to the owner rather than testing against a live stack.

## Repository map today

| For a change to... | Start here |
|---|---|
| CDK wiring | `cdk/bin/cdk.ts`; stack definitions in `cdk/lib/`, notably `api-service-stack.ts` and `ecs-socket-stack.ts` |
| REST behaviour | `cdk/OpenAPI_Swagger_Definition.yaml`; `cdk/lambda/lib/studentFunction.js`, `instructorFunction.js` (same directory), and `cdk/lambda/adminFunction/` |
| Data and generation | `cdk/lambda/db_setup/`, `cdk/data_ingestion/`, `cdk/text_generation/src/helpers/chat.py` |
| Realtime text/voice | `cdk/socket-server/server.js`, `cdk/voice-agent/bot.py` and `cdk/voice-agent/nova_sonic.py`; follow [the voice inventory](docs/VOICE_PATH_INVENTORY.md) before touching transport |
| React UI | `frontend/src/pages/` for screens; `frontend/src/components/`, `hooks/` and `services/` under `frontend/src/` for UI, state and API calls |
| Verification and guidance | `cdk/test/`, `cdk/lambda/lib/__tests__/`, `tests/`, `docs/ARCHITECTURE_DEEP_DIVE.md` and `docs/VICAI_PROGRESS.md` |

When moving Lambda code, check each handler and its relative imports against the deployed asset directory in `cdk/lib/api-service-stack.ts`; a repository-local import resolving is not proof the packaged handler can load it.

## Target layout (proposal, not today's map)

`MERGE_PROPOSAL.md` plans to split the API stack into `cdk/lib/constructs/`, split role handlers into domain routes over a shared request pipeline, and introduce `cdk/shared/` for generation and voice policy with per-model implementations. EC features move into the TypeScript frontend. Do not assume those modules or EC's CI guards are installed. For the VicAI socket edge, use the decisions in [the tracker](docs/VICAI_PROGRESS.md), not the proposal's CloudFront target.

## Verify before handoff

Check commands against the current package scripts and `pytest.ini`. With dependencies available, use these local checks from the indicated directory:

| Directory | Commands |
|---|---|
| `cdk/` | `npm run build`, `npm test` |
| `frontend/` | `npm run lint`, `npm run build`, `npm test` |
| Repository root | `python -m pytest` (default collection: `tests/`) |

Report what actually ran, failures and skipped checks. Coordinate before a CDK build in a shared worktree: TypeScript emits beside the source. Document changed workflows and update the tracker with evidence; a green local build is not a successful deployment.
