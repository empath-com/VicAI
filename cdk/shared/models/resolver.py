"""Resolve already-authorized selection context into keys or invocable deployments."""

import json
import os
import re
from collections.abc import Mapping
from typing import TypedDict

from .catalogue import (
    CATALOGUE_VERSION,
    DISTINCT_ERROR,
    ModelSelectionError,
    default_key,
    default_output_guardrail,
    default_voice_module,
    require,
    voice_model_purpose,
)

PRE_OUTPUT_FILTER_CHAT = "This chat was started before a settings change. Start a new chat."

_PINNED = {
    "base": "base_model_key",
    "debrief": "debrief_model_key",
    "empathy_judge": "empathy_model_key",
    "empathy_sample": "empathy_sample_model_key",
}
_FIELDS = tuple(name for field in _PINNED.values() for name in (field, f"default_{field}")) + (
    "voice_module_key", "voice_model_key",
    "persona_output_guardrail", "group_output_guardrail", "default_output_guardrail",
)
_LEGACY_PARAMETERS = {
    "bedrock_llm": "BEDROCK_LLM_PARAM",
    "empathy_judge": "EMPATHY_MODEL_PARAM",
    "conversation_analytics": "CONVERSATION_ANALYTICS_MODEL_PARAM",
}


class Deployment(TypedDict):
    key: str
    id: str
    region: str


def _first(*values):
    return next(value for value in values if value is not None)


def _check_keys(models, voice):
    module, key = voice.get("module"), voice.get("model")
    purpose = voice_model_purpose(module)
    if purpose is not None:
        require(key, purpose)
    elif key is not None:
        raise ModelSelectionError("This voice module does not use a speech model.")
    if models.get("empathy_judge") == models.get("empathy_sample"):
        raise ModelSelectionError(DISTINCT_ERROR)
    for purpose in _PINNED:
        require(models.get(purpose), purpose)


def resolve_selection(cur, *, persona_id=None, group_id=None):
    """Return models (including fixed matching/analytics) and the separate voice choice."""
    cur.execute("""
        WITH requested AS (SELECT %s::uuid AS persona_id, %s::uuid AS group_id)
        SELECT p.base_model_key, o.default_base_model_key,
               g.debrief_model_key, o.default_debrief_model_key,
               g.empathy_model_key, o.default_empathy_model_key,
               g.empathy_sample_model_key, o.default_empathy_sample_model_key,
               p.voice_module_key, p.voice_model_key,
               p.output_guardrail AS persona_output_guardrail, g.output_guardrail AS group_output_guardrail,
               o.default_output_guardrail
        FROM requested r
        LEFT JOIN personas p ON p.persona_id = r.persona_id
        LEFT JOIN simulation_groups g ON g.simulation_group_id = COALESCE(r.group_id, p.simulation_group_id)
        LEFT JOIN organizations o ON o.organization_id = g.organization_id
        WHERE (r.persona_id IS NULL OR p.persona_id IS NOT NULL)
          AND (r.group_id IS NULL OR g.simulation_group_id IS NOT NULL)
          AND (p.persona_id IS NULL OR p.simulation_group_id = g.simulation_group_id)
    """, (persona_id, group_id))
    row = cur.fetchone()
    if row is None:
        raise ModelSelectionError("Model configuration context was not found or does not match.")
    fields = row if isinstance(row, Mapping) else dict(zip(_FIELDS, row, strict=True))
    models = {
        purpose: _first(fields[field], fields[f"default_{field}"], default_key(purpose))
        for purpose, field in _PINNED.items()
    }
    models.update((purpose, default_key(purpose)) for purpose in ("matching", "analytics"))
    module = _first(fields["voice_module_key"], default_voice_module())
    purpose = voice_model_purpose(module)
    voice = {
        "module": module,
        "model": _first(fields["voice_model_key"], default_key(purpose)) if purpose is not None else None,
    }
    _check_keys(models, voice)
    output_guardrail = _first(
        fields["persona_output_guardrail"], fields["group_output_guardrail"],
        fields["default_output_guardrail"], default_output_guardrail(),
    )
    return {"models": models, "voice": voice, "output_guardrail": output_guardrail}


def pin_snapshot(selection):
    """Return only the value of config_snapshot.resolved, not the surrounding document."""
    models = {purpose: selection["models"][purpose] for purpose in _PINNED}
    voice = {field: selection["voice"][field] for field in ("module", "model")}
    _check_keys(models, voice)
    if type(selection.get("output_guardrail")) is not bool:
        raise ModelSelectionError("Output filter setting must be true or false.")
    return {
        "catalogue_version": CATALOGUE_VERSION, "models": models, "voice": voice,
        "output_guardrail": selection["output_guardrail"],
    }


def chat_configuration(cur, chat_id):
    """Return the validated resolved snapshot, or its live equivalent for a legacy chat."""
    cur.execute("""
        SELECT c.config_snapshot ? 'resolved' AS has_resolved,
               c.config_snapshot -> 'resolved' AS resolved, si.persona_id, e.simulation_group_id
        FROM chats c
        JOIN student_interactions si ON si.student_interaction_id = c.student_interaction_id
        LEFT JOIN enrollments e ON e.enrollment_id = si.enrollment_id
        WHERE c.chat_id = %s
    """, (chat_id,))
    row = cur.fetchone()
    if row is None:
        raise ModelSelectionError("Chat model configuration was not found.")
    if isinstance(row, Mapping):
        row = tuple(row[field] for field in ("has_resolved", "resolved", "persona_id", "simulation_group_id"))
    has_resolved, resolved, persona_id, group_id = row
    if not has_resolved:
        return pin_snapshot(resolve_selection(cur, persona_id=persona_id, group_id=group_id))
    if isinstance(resolved, dict) and "output_guardrail" not in resolved:
        raise ModelSelectionError(PRE_OUTPUT_FILTER_CHAT)
    if (not isinstance(resolved, dict) or not isinstance(resolved.get("catalogue_version"), str)
            or not resolved["catalogue_version"] or not isinstance(resolved.get("models"), dict)
            or not isinstance(resolved.get("voice"), dict) or "model" not in resolved["voice"]
            or type(resolved.get("output_guardrail")) is not bool):
        raise ModelSelectionError("Pinned chat model configuration is invalid.")
    _check_keys(resolved["models"], resolved["voice"])
    return resolved


def deployment(key, get_parameter, region) -> Deployment:
    """Resolve the current ID without caching or silently ignoring an SSM mapping."""
    entry = require(key)
    slot = entry["parameter"]
    if "MODEL_PARAMETERS" in os.environ:
        try:
            parameters = json.loads(os.environ["MODEL_PARAMETERS"])
        except ValueError as exc:
            raise ModelSelectionError("Model parameter configuration is invalid.") from exc
        if not isinstance(parameters, dict):
            raise ModelSelectionError("Model parameter configuration is invalid.")
        name = parameters.get(slot)
    elif slot in _LEGACY_PARAMETERS:
        name = os.environ.get(_LEGACY_PARAMETERS[slot])
    else:
        # Native voice predates deployment slots and uses the catalogue ID in legacy mode.
        name = None
        if slot == "nova-2-sonic":
            return _deployment(key, entry["default_model_id"], region)
    if not isinstance(name, str) or not name.strip():
        raise ModelSelectionError("Selected model has no deployment parameter configured.")
    return _deployment(key, get_parameter(name), region)


def _deployment(key, model_id, region) -> Deployment:
    if not isinstance(model_id, str) or not model_id.strip():
        raise ModelSelectionError("Selected model has no deployment ID configured.")
    model_id = model_id.strip()
    prefix = model_id.split(".", 1)[0]
    target_region = {"us": "us-east-1", "ca": "ca-central-1"}.get(prefix, region or os.getenv("AWS_REGION"))
    if not target_region:
        raise ModelSelectionError("Selected model has no deployment region configured.")
    return {"key": key, "id": model_id, "region": target_region}


def ensure_distinct(judge: Deployment, sample: Deployment):
    def foundation_id(model_id):
        return re.sub(r"^(?:ca|us|eu|global)\.", "", model_id, count=1)

    if judge["key"] == sample["key"] or foundation_id(judge["id"]) == foundation_id(sample["id"]):
        raise ModelSelectionError(DISTINCT_ERROR)
