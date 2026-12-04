"""AgentCore voice agent: model/region selection from the init message and token refresh."""

import asyncio
import importlib.util
import os
import sys
import types
from unittest.mock import AsyncMock, MagicMock, Mock

import pytest

AGENT_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cdk", "voice-agent")
SONIC_ID = "amazon.nova-2-sonic-v1:0"
STUBS = (
    "psycopg2", "psycopg2.pool", "aws_sdk_bedrock_runtime", "aws_sdk_bedrock_runtime.client",
    "aws_sdk_bedrock_runtime.models", "aws_sdk_bedrock_runtime.config", "smithy_aws_core",
    "smithy_aws_core.identity", "chat_history",
)


def load(monkeypatch, filename, name):
    for stub in STUBS:
        monkeypatch.setitem(sys.modules, stub, MagicMock())
    spec = importlib.util.spec_from_file_location(name, os.path.join(AGENT_DIR, filename))
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, name, module)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def sonic(monkeypatch):
    return load(monkeypatch, "nova_sonic.py", "voice_agent_nova_sonic")


ACCEPTED = [
    (None, None, (SONIC_ID, "us-east-1")),
    ("", "", (SONIC_ID, "us-east-1")),
    (SONIC_ID, "eu-north-1", (SONIC_ID, "eu-north-1")),
    ("us.amazon.nova-2-sonic-v1:0", None, ("us.amazon.nova-2-sonic-v1:0", "us-east-1")),
]
# Only the explicitly enabled Sonic ID is allowed: not the original Sonic, the disabled 2.5 entry, or lookalikes.
REJECTED = [
    ("amazon.nova-sonic-v1:0", None),
    ("amazon.nova-2-5-sonic-v1:0", None),
    ("us.amazon.nova-2-5-sonic-v1:0", None),
    ("amazon.nova-2-sonic-v2:0", None),
    ("xx.amazon.nova-2-sonic-v1:0", None),
    ("eu.amazon.nova-2-sonic-v1:0", None),
    ("us.amazon.nova-2-sonic-v2:0", None),
    ("anthropic.claude-3-sonnet-20240229-v1:0", None),
    ("amazon.nova-2-lite-v1:0", None),
    ("amazon.nova-2-sonic-v1:0/../x", None),
    (SONIC_ID, "us-east-1.evil.example"),
    (SONIC_ID, "not a region"),
    (5, None),
]


@pytest.mark.parametrize("model_id,region,expected", ACCEPTED)
def test_select_model_defaults_and_accepts_the_enabled_sonic_id(sonic, model_id, region, expected):
    assert sonic.select_model(model_id, region) == expected


@pytest.mark.parametrize("model_id,region", REJECTED)
def test_select_model_rejects_everything_else(sonic, model_id, region):
    with pytest.raises(ValueError):
        sonic.select_model(model_id, region)


def test_client_uses_requested_model_and_region_and_accepts_token_refresh(sonic):
    client = sonic.NovaSonic(websocket=Mock(), model_id="us.amazon.nova-2-sonic-v1:0", model_region="us-east-1",
                             cognito_token="old")
    assert client.model_id == "us.amazon.nova-2-sonic-v1:0"
    assert client.region == "us-east-1"
    assert sonic.NovaSonic(websocket=Mock()).model_id == SONIC_ID

    class Socket:
        def __init__(self, messages):
            self.messages = list(messages)

        async def receive_json(self):
            if not self.messages:
                raise asyncio.CancelledError
            return self.messages.pop(0)

    client.ws = Socket([{"type": "set_token", "token": "new"}, {"type": "set_token", "token": ""},
                        {"type": "end_session"}])
    client.end_session = AsyncMock()
    try:
        asyncio.run(client.handle_websocket())
    except BaseException:
        pass
    assert client.cognito_token == "new"


def test_bot_passes_model_to_the_agent_and_rejects_bad_models(monkeypatch, sonic):
    class App:
        def entrypoint(self, fn):
            return fn

        def websocket(self, fn):
            return fn

    agentcore = types.ModuleType("bedrock_agentcore")
    agentcore.BedrockAgentCoreApp = App
    monkeypatch.setitem(sys.modules, "bedrock_agentcore", agentcore)
    created = []

    class FakeNova:
        def __init__(self, **kwargs):
            created.append(kwargs)
            self.start_session = AsyncMock()
            self.handle_websocket = AsyncMock()

    fake = types.ModuleType("nova_sonic")
    fake.NovaSonic = FakeNova
    fake.select_model = sonic.select_model
    monkeypatch.setitem(sys.modules, "nova_sonic", fake)
    bot = load(monkeypatch, "bot.py", "voice_agent_bot")

    def run(init):
        ws = Mock()
        ws.accept, ws.send_json, ws.close = AsyncMock(), AsyncMock(), AsyncMock()
        ws.receive_json = AsyncMock(return_value={"type": "init", "session_id": "s", **init})
        asyncio.run(bot.websocket_handler(ws, None))
        return ws

    run({"model_id": SONIC_ID, "model_region": "us-east-1"})
    assert created[0]["model_id"] == SONIC_ID and created[0]["model_region"] == "us-east-1"

    created.clear()
    ws = run({"model_id": "anthropic.claude-3-haiku-20240307-v1:0"})
    assert created == []
    assert ws.send_json.await_args.args[0]["error"] == "invalid_model"
