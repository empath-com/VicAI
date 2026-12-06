"""Canonical model metadata and selection validation."""

import json
import re
from copy import deepcopy
from pathlib import Path

PURPOSES = ("base", "debrief", "matching", "empathy_judge", "empathy_sample", "analytics", "voice_llm")
_KEY = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
_KEY_UNDERSCORE = re.compile(r"[a-z][a-z0-9_]*")
_CAPABILITIES = {"tool_use", "streaming", "temperature", "system_prompt"}
_IMPLEMENTATIONS = {
    "anthropic_claude": ("anthropic", "text"),
    "amazon_nova": ("amazon", "text"),
    "meta_llama": ("meta", "text"),
    "nova_sonic": ("amazon", "speech"),
}
DISTINCT_ERROR = "Empathy judge and sample models must differ."


class ModelSelectionError(ValueError):
    """A model selection or deployment failure safe to show to a caller."""


def _validate_catalogue(data):
    def check(condition, message):
        if not condition:
            raise ValueError(f"Invalid model catalogue: {message}")

    def nonempty(value):
        return isinstance(value, str) and bool(value.strip())

    check(isinstance(data, dict) and nonempty(data.get("version")), "missing version")
    purposes = data.get("purposes")
    check(isinstance(purposes, list) and len(purposes) == len(PURPOSES)
          and all(purpose in purposes for purpose in PURPOSES), "invalid purposes")
    models, defaults = data.get("models"), data.get("defaults")
    check(isinstance(models, dict) and models, "missing models")
    check(isinstance(defaults, dict) and defaults.keys() == set(PURPOSES), "missing or unknown default purpose")
    slots = set()
    for key, entry in models.items():
        check(isinstance(key, str) and _KEY.fullmatch(key), "bad key format")
        check(isinstance(entry, dict), f"invalid entry for {key}")
        model_type = (entry.get("provider"), entry.get("modality"))
        impl = entry.get("implementation")
        check(isinstance(impl, str) and _IMPLEMENTATIONS.get(impl) == model_type,
              f"invalid implementation for {key}")
        purposes = entry.get("purposes")
        check(isinstance(purposes, list) and purposes and all(p in PURPOSES for p in purposes)
              and len(set(purposes)) == len(purposes), f"invalid purposes for {key}")
        check(all((p == "voice_llm") == (model_type[1] == "speech") for p in purposes),
              f"incompatible modality for {key}")
        caps = entry.get("capabilities")
        check(isinstance(caps, dict) and caps.keys() == _CAPABILITIES
              and all(type(v) is bool for v in caps.values()), f"invalid capabilities for {key}")
        check(type(entry.get("enabled")) is bool, f"invalid enabled flag for {key}")
        check(all(nonempty(entry.get(field)) for field in ("label", "default_model_id", "parameter")),
              f"missing model metadata for {key}")
        check(entry["parameter"] not in slots, f"duplicate parameter slot for {key}")
        slots.add(entry["parameter"])
        check(entry["enabled"] or nonempty(entry.get("disabled_reason")), f"missing disabled reason for {key}")

    check(defaults["empathy_judge"] != defaults["empathy_sample"], DISTINCT_ERROR)
    modules = data.get("voice_modules")
    check(isinstance(modules, dict) and modules, "missing voice modules")
    for name, spec in modules.items():
        check(isinstance(name, str) and _KEY_UNDERSCORE.fullmatch(name), "bad voice module name")
        check(isinstance(spec, dict) and spec.keys() == {"label", "model_purpose"}
              and nonempty(spec["label"]), f"invalid voice module {name}")
        check(spec["model_purpose"] is None or spec["model_purpose"] in PURPOSES, f"invalid voice module {name}")
    check(data.get("default_voice_module") in modules, "invalid default voice module")
    check(type(data.get("output_guardrail_default")) is bool, "invalid output guardrail default")
    for purpose, key in defaults.items():
        entry = models.get(key) if isinstance(key, str) else None
        check(entry and entry["enabled"] and purpose in entry["purposes"], f"invalid default for {purpose}")


with Path(__file__).with_name("catalogue.json").open(encoding="utf-8") as file:
    _CATALOGUE = json.load(file)
_validate_catalogue(_CATALOGUE)
CATALOGUE_VERSION = _CATALOGUE["version"]


def default_key(purpose):
    return _CATALOGUE["defaults"][purpose]


def voice_modules():
    """The voice module names a selection may use, in catalogue order."""
    return tuple(_CATALOGUE["voice_modules"])


def default_voice_module():
    return _CATALOGUE["default_voice_module"]


def default_output_guardrail():
    """Deployment default for screening the patient's replies; the last layer of inheritance."""
    return _CATALOGUE["output_guardrail_default"]


def voice_model_purpose(module):
    """The model purpose a module's model is chosen for, or None when it takes no model."""
    spec = _CATALOGUE["voice_modules"].get(module) if isinstance(module, str) else None
    if spec is None:
        raise ModelSelectionError("Selected voice module is not recognized.")
    return spec["model_purpose"]


def get_entry(key):
    """Return a detached copy, or None for an unknown key."""
    return deepcopy(_CATALOGUE["models"].get(key)) if isinstance(key, str) else None


def require(key, purpose=None):
    entry = get_entry(key)
    if entry is None:
        raise ModelSelectionError("Selected model is not recognized.")
    if not entry["enabled"]:
        raise ModelSelectionError("Selected model is disabled.")
    if purpose is not None and purpose not in entry["purposes"]:
        raise ModelSelectionError("Selected model is not available for this purpose.")
    return entry


def list_for(purpose=None, include_disabled=False):
    """List detached entries with their catalogue keys."""
    return [
        {"key": key, **deepcopy(entry)}
        for key, entry in _CATALOGUE["models"].items()
        if (include_disabled or entry["enabled"]) and (purpose is None or purpose in entry["purposes"])
    ]
