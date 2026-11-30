# VicAI merge progress

Baseline: GENRx2 on `main`. [MERGE_PROPOSAL.md](../MERGE_PROPOSAL.md) defines the merge phases; the decisions below supersede its branch and VicAI network instructions. **Deployable is an acceptance goal, not a deployment result.**

## Status at a glance - 2026-11-30

| Phase | Deliverable | Status |
|---|---|---|
| 0 | Import, tooling isolation, inventory and guides | Source/config work recorded below; execution checks pending |
| 1 | CDK restructure and CI/CD integration | Selected deployment work pulled forward; full restructure and no-replacement diff pending |
| 2 | Schema union, data and Cognito user migration | Pending |
| 3 | Role Lambdas on a shared request pipeline | Pending |
| 4 | Split Python generation helpers and prompts | Pending |
| 4A | Model catalogue, selection persistence and routing | Pending |
| 5 | Two voice modules, shared contract and transport decision | Pending; retain existing Sonic path |
| 6 | Port EC features to the TS frontend | Pending |
| 7 | Docs, ADRs, CI guards and test union | Pending |
| 8 | Rehearsal, cutover and decommission | Pending; keep `legacy/ec/` |

## Phase 0 checklist (proposal order)

1. [x] Record EC provenance (owner-reported): EC `main` has two unpushed commits, `1e204ba` and `9dde047`; the imported revision is **`9dde0470`**. Three untouched EC stashes were **not imported**: `2026-03-19 empathfix`, `2026-01-13 server side optimizations`, `2025-12-15 intervpc`. These are not merge inputs; no sibling-repo action is needed.
2. [x] EC history is imported under `legacy/ec/`, with cruft removed from the import (owner-confirmed). The proposal's `merge/ec` branch is intentionally omitted.
3. [x] Isolate the top-level `legacy/` tree in CDK TypeScript/Jest, all three frontend TypeScript configs and frontend ESLint. Root `.gitignore` already covers `cdk.out/`, `dist/` and `__pycache__/` at any depth; `frontend/.gitignore` now covers `/stress-reports/`. Root `pytest.ini` already sets `testpaths = tests`. No new broad JS ignore rule.
4. [x] Trace the active and dormant voice paths in [VOICE_PATH_INVENTORY.md](VOICE_PATH_INVENTORY.md); leave transport removal to Phase 5.
5. [x] Adapt the root [AGENTS.md](../AGENTS.md) and [CLAUDE.md](../CLAUDE.md) with separate current and target maps. EC workflows are not part of this step.

- [ ] Phase exit: run local discovery, CDK build/Jest, frontend lint/build/tests and root pytest; record actual results. An authorized owner must verify synth with the intended inputs. No run result is recorded here.

## Today: VicAI deployable

- [x] Record scope: ship GENRx2 as it behaves today. No EC feature port, schema migration, model switch or transport cleanup is required to deploy this fork.
- [ ] Verify the context-gated VicAI configuration in CDK and confirm the default GENRx2 path is unchanged. Check existing VPC adoption, front/back private subnet selection, private ALB behind the NLB, externally terminated `wss` and no CloudFront **socket** edge.
- [ ] Verify `cdk/scripts/deploy.mjs` and `docs/VICAI_DEPLOYMENT.md` from the parallel deployment work agree on one owner-run command, required inputs, prerequisites and failure handling. Do not treat either artifact's presence as acceptance.
- [ ] Resolve the owner inputs below, including the existing AgentCore runtime or a documented owner provisioning step. Do not assume a fresh account has a working runtime.
- [ ] Record local build/test results and owner-reviewed synth/diff for both configurations; reject unexpected replacements, especially Cognito, API Gateway and the existing socket origin.
- [ ] Owner only: run the single command and verify sign-in, text streaming, mic/audio round trip, transcript persistence, question matching and completion/debrief in VicAI. No AWS calls or deployments were performed as part of this Phase 0 handoff.

## Decisions log

| Date | Decision | Consequence |
|---|---|---|
| 2026-11-30 | VicAI is the product and originates as a fork of GENRx2. | Keep the repository name, code identifiers and product behaviour. Work on `main`, not a new merge branch. |
| 2026-11-30 | VicAI follows EC's **current** network, not the proposal's CloudFront `VpcOrigin` socket target. | Use the existing VPC and `{prefix}-front-*` / `{prefix}-back-*` private subnets. Traffic reaches the private ALB via the NLB; `wss` TLS terminates externally. This does not retire other uses of CloudFront or authorize changes to deployed GENRx2 origins. |
| 2026-11-30 | Pull forward only Phase 1 items needed for a single-command deployment. | Gate VicAI-specific infrastructure behind explicit CDK context keys; keep defaults compatible. Do not mark the construct split or Phase 1 accepted on this basis. |
| 2026-11-30 | Select VicAI deployment settings by AWS profile using dotenv. | Keep per-account files private; require an explicit profile or env file, and verify the caller's account before any AWS-backed command. |
| 2026-11-30 | Preserve the imported source and working voice configuration. | `legacy/ec/` is reference-only until Phase 8. Removal of TURN/WebRTC needs a Phase 5 decision; removal of AgentCore additionally needs a replacement that passes parity. |

## Owner questions / blockers

Supply environment-specific answers privately; record only the decision or a non-sensitive reference here.

| Needed from owner | Why |
|---|---|
| VicAI AWS account ID, CLI profile and deployment region | Prevent deployment to the source account; confirm the target is bootstrapped. |
| Existing VPC ID and CIDR; subnet name prefix and intended front/back subnet assignments | Select the correct private network, availability zones and ingress rules. |
| Socket domain and who owns DNS, external TLS termination and forwarding to the NLB | Confirm the frontend `wss` URL routes Socket.IO upgrades to the private ALB. |
| Is `us-east-1` allowed for WAF? Separately, is it allowed for Bedrock/Sonic processing? | A WAF control-plane requirement is not consent for cross-region model invocation. |
| GitHub owner/repo for CI/CD and who can authorize the source/hosting integration | Ensure builds use the intended fork and revision. |
| AgentCore runtime availability, region, deployed voice-agent image, runtime ARN delivery and invoke permissions | CDK and the socket server need a reachable, configured runtime for native speech parity. |

## How to update

Update the dated table and the relevant checklist together. For a completed check, add the revision, configuration, command and observed result, or cite the owner's confirmation; redact private values. Leave unrun, failed or blocked checks unchecked and name the next decision needed. Record deviations here rather than rewriting the proposal. Only the owner records live deployment and smoke-test results.
