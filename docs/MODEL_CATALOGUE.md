# Model catalogue

`cdk/shared/models/catalogue.json` defines model keys, supported purposes, capabilities, and defaults. The role Lambda library uses a byte-identical copy at `cdk/lambda/lib/shared/modelCatalogue.json`. Instructors see only enabled models, public selector metadata and the catalogue `defaults`; admins can also see disabled entries, reasons, and deployment metadata. Phase 4A step 3 wires them into the role Lambdas: `GET /instructor/model_catalogue` and `GET /admin/model_catalogue` list entries by role, persona, group and organization routes validate and store selections, `PUT /instructor/group_model_settings` and `PUT /admin/group_model_settings` update a group's empathy and debrief selections, and `POST /student/create_session` pins the resolved selection on the chat (`config_snapshot`, `catalogue_version`). Students never receive model keys or the snapshot. The group and organization routes reject, with 400, a save after which the effective empathy judge and sample (selection, then organization default, then catalogue default) would be the same model; an organization update also rejects defaults that would cause that for any of its groups. Unchanged stored keys are not revalidated. Callers that read the pinned snapshot are not wired yet.

| Purpose | Selection order (NULL inherits) |
|---|---|
| Base | Persona, organization, catalogue |
| Debrief, empathy judge, empathy sample | Simulation group, organization, catalogue, independently per purpose |
| Matching, analytics | Catalogue only |
| Voice | Persona module (default `voice_llm`). Native voice uses the persona's speech model or the catalogue default. `voice_tts` uses the resolved base model with no speech model. |

Organization admins can update group model settings only in their own organization; super admins can update any group. Both `group_model_settings` routes conceal inaccessible groups with `403`; a super admin who bypasses the organization check receives `404` for an unknown group. The admin catalogue itself is static, but ordinary admins need organization membership to read it. See [Admin roles](ADMIN_ROLES.md).

Unknown, disabled, or incompatible selected keys fail instead of falling back. Empathy judge and sample must differ in both key and foundation model, even if their inference-profile regions differ.

At chat creation, pin only the four selectable text keys and the voice choice under `chats.config_snapshot.resolved`; preserve sibling entries and store the version also in `chats.catalogue_version`. Chats without a pin resolve live. A pin keeps its original keys and version, but is checked against the current catalogue. Invocation resolves the current model ID from its SSM slot via `MODEL_PARAMETERS` (or the legacy text environment variables when that map is absent) and records the actual ID and region in `model_runs`. Legacy native voice uses its catalogue ID until a deployment map is provided. `us.` and `ca.` profiles use `us-east-1` and `ca-central-1`; other IDs use the Lambda region.

To add a model, update the canonical entry and version, refresh the Lambda copy, and add or reuse a provider implementation. Before enabling it, qualify its purposes and configure its CDK SSM slot and Bedrock permissions for the deployment. No caller orchestration changes or re-embedding are needed; model implementations receive retrieved text, not vectors. See the [Bedrock model cards](https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html) and [migration 006](DATABASE_MIGRATIONS.md).

### Enabling a model

A `meta_llama` entry must not be enabled yet. Text generation still builds a `ChatBedrock` through `chat_model()`, so Llama prompt framing (`frame_prompt`) and `invoke_body` with `max_gen_len` are not used on the generation path. Before enabling any `meta_llama` entry, route generation (after shared retrieval) through `frame_prompt`/`invoke_body`, passing the retrieved excerpts, history, system prompt, user message and `max_gen_len`, then set `GENERATION_WIRED = True` in `cdk/shared/models/implementations/meta_llama.py`. A catalogue test fails while an enabled entry uses an implementation whose `GENERATION_WIRED` is false.

Conversation analytics calls the Bedrock Converse API with the implementation's `converse_kwargs`, so an analytics model needs an implementation that provides it (temperature is sent only when the capability allows).
