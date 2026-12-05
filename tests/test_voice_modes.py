"""The voice modes named by the socket server, the Python resolver and the catalogue must be the same set."""

import json
import os
import re

import pytest

from helpers.voice_context import MODULE_RESOLVERS
from shared.models.catalogue import (
    ModelSelectionError,
    default_voice_module,
    voice_model_purpose,
    voice_modules,
)
from shared.models.resolver import _check_keys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MODULES_DIR = os.path.join(ROOT, "cdk", "socket-server", "voice", "modules")


def _socket_server_modes():
    modes = set()
    for name in os.listdir(MODULES_DIR):
        index = os.path.join(MODULES_DIR, name, "index.js")
        if os.path.isfile(index):
            with open(index, encoding="utf-8") as handle:
                match = re.search(r'^const key = "([a-z_]+)";', handle.read(), re.MULTILINE)
            assert match, f"{name} declares no mode key"
            modes.add(match.group(1))
    return modes


def test_registry_resolvers_and_catalogue_name_the_same_modes():
    assert _socket_server_modes() == set(MODULE_RESOLVERS) == set(voice_modules())


def test_the_default_mode_is_a_catalogued_mode():
    assert default_voice_module() in voice_modules()


def test_lambda_catalogue_copy_lists_the_same_modes():
    path = os.path.join(ROOT, "cdk", "lambda", "lib", "shared", "modelCatalogue.json")
    with open(path, encoding="utf-8") as handle:
        copy = json.load(handle)
    assert tuple(copy["voice_modules"]) == voice_modules()
    assert copy["default_voice_module"] == default_voice_module()


def test_an_unlisted_mode_is_rejected():
    with pytest.raises(ModelSelectionError, match="not recognized"):
        voice_model_purpose("voice_removed")
    models = {"base": "claude-sonnet-4-6", "debrief": "claude-sonnet-4-6", "empathy_judge": "claude-haiku-5-5",
              "empathy_sample": "claude-sonnet-4-6"}
    with pytest.raises(ModelSelectionError, match="not recognized"):
        _check_keys(models, {"module": "voice_removed", "model": None})
