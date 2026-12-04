# Model catalogue

`cdk/shared/models/catalogue.json` defines model keys, supported purposes, capabilities, and defaults. The role Lambda library uses a byte-identical copy at `cdk/lambda/lib/shared/modelCatalogue.json`. Instructors see only enabled models and public selector metadata; admins can also see disabled entries, reasons, defaults, and deployment metadata. Phase 4A step 3 wires them into the role Lambdas: `GET /instructor/model_catalogue` and `GET /admin/model_catalogue` list entries by role, persona, group and organization routes validate and store selections, `PUT /instructor/group_model_settings` and `PUT /admin/group_model_settings` update a group's empathy and debrief selections, and `POST /student/create_session` pins the resolved selection on the chat (`config_snapshot`, `catalogue_version`). Students never receive model keys or the snapshot. Callers that read the pinned snapshot are not wired yet.

| Purpose | Selection order (NULL inherits) |
|---|---|
| Base | Persona, organization, catalogue |
| Debrief, empathy judge, empathy sample | Simulation group, organization, catalogue, independently per purpose |
| Matching, analytics | Catalogue only |
| Voice | Persona module (default `voice_llm`). Native voice uses the persona's speech model or the catalogue default. `voice_tts` uses the resolved base model with no speech model. |

Both `group_model_settings` routes return `403` for either an unknown group or a group the caller cannot access, so they do not disclose whether the group exists. They return `404` if the group disappears after authorization.

Unknown, disabled, or incompatible selected keys fail instead of falling back. Empathy judge and sample must differ in both key and foundation model, even if their inference-profile regions differ.

At chat creation, pin only the four selectable text keys and the voice choice under `chats.config_snapshot.resolved`; preserve sibling entries and store the version also in `chats.catalogue_version`. Chats without a pin resolve live. A pin keeps its original keys and version, but is checked against the current catalogue. Invocation resolves the current model ID from its SSM slot via `MODEL_PARAMETERS` (or the legacy text environment variables when that map is absent) and records the actual ID and region in `model_runs`. Legacy native voice uses its catalogue ID until a deployment map is provided. `us.` and `ca.` profiles use `us-east-1` and `ca-central-1`; other IDs use the Lambda region.

To add a model, update the canonical entry and version, refresh the Lambda copy, and add or reuse a provider implementation. Before enabling it, qualify its purposes and configure its CDK SSM slot and Bedrock permissions for the deployment. No caller orchestration changes or re-embedding are needed; model implementations receive retrieved text, not vectors. See the [Bedrock model cards](https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html) and [migration 006](DATABASE_MIGRATIONS.md).
