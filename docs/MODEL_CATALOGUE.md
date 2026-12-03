# Model catalogue

`cdk/shared/models/catalogue.json` defines model keys, supported purposes, capabilities, and defaults. The role Lambda library uses a byte-identical copy at `cdk/lambda/lib/shared/modelCatalogue.json`. Instructors see only enabled models and public selector metadata; admins can also see disabled entries, reasons, defaults, and deployment metadata. Phase 4A step 1 adds these libraries without wiring them into existing callers.

| Purpose | Selection order (NULL inherits) |
|---|---|
| Base | Persona, organization, catalogue |
| Debrief, empathy judge, empathy sample | Simulation group, organization, catalogue, independently per purpose |
| Matching, analytics | Catalogue only |
| Voice | Persona module (default `voice_llm`). Native voice uses the persona's speech model or the catalogue default. `voice_tts` uses the resolved base model with no speech model. |

Unknown, disabled, or incompatible selected keys fail instead of falling back. Empathy judge and sample must differ in both key and foundation model, even if their inference-profile regions differ.

At chat creation, pin only the four selectable text keys and the voice choice under `chats.config_snapshot.resolved`; preserve sibling entries and store the version also in `chats.catalogue_version`. Chats without a pin resolve live. A pin keeps its original keys and version, but is checked against the current catalogue. Invocation resolves the current model ID from its SSM slot via `MODEL_PARAMETERS` (or the legacy text environment variables when that map is absent) and records the actual ID and region in `model_runs`. Legacy native voice uses its catalogue ID until a deployment map is provided. `us.` and `ca.` profiles use `us-east-1` and `ca-central-1`; other IDs use the Lambda region.

To add a model, update the canonical entry and version, refresh the Lambda copy, and add or reuse a provider implementation. Before enabling it, qualify its purposes and configure its CDK SSM slot and Bedrock permissions for the deployment. No caller orchestration changes or re-embedding are needed; model implementations receive retrieved text, not vectors. See the [Bedrock model cards](https://docs.aws.amazon.com/bedrock/latest/userguide/model-cards.html) and [migration 006](DATABASE_MIGRATIONS.md).
