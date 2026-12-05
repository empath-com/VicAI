"""Local child (cdk/socket-server/voice/modules/sonic/nova_sonic.py): model selection, env wiring, token refresh and typed input."""

import asyncio
import importlib.util
import json
import os
import sys
from unittest.mock import AsyncMock, MagicMock

import pytest

from test_voice_agent_model import ACCEPTED, REJECTED, SONIC_ID

SERVER_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "cdk", "socket-server")
SONIC_PATH = os.path.join(SERVER_DIR, "voice", "modules", "sonic", "nova_sonic.py")
STUBS = (
    "boto3", "requests", "aws_sdk_bedrock_runtime", "aws_sdk_bedrock_runtime.client",
    "aws_sdk_bedrock_runtime.models", "aws_sdk_bedrock_runtime.config", "smithy_aws_core",
    "smithy_aws_core.credentials_resolvers", "smithy_aws_core.credentials_resolvers.environment",
    "langchain_chat_history", "psycopg2", "psycopg2.pool", "langchain_aws", "langchain_community",
    "langchain_community.vectorstores",
)


@pytest.fixture
def sonic(monkeypatch):
    for stub in STUBS:
        monkeypatch.setitem(sys.modules, stub, MagicMock(__version__="0"))
    for key in ("VOICE_MODEL_ID", "VOICE_MODEL_REGION"):
        monkeypatch.delenv(key, raising=False)
    spec = importlib.util.spec_from_file_location("socket_server_nova_sonic", SONIC_PATH)
    module = importlib.util.module_from_spec(spec)
    monkeypatch.setitem(sys.modules, "socket_server_nova_sonic", module)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("model_id,region,expected", ACCEPTED)
def test_select_model_accepts_only_the_enabled_sonic_id(sonic, model_id, region, expected):
    assert sonic.select_model(model_id, region) == expected


@pytest.mark.parametrize("model_id,region", REJECTED)
def test_select_model_rejects_everything_else(sonic, model_id, region):
    with pytest.raises(ValueError):
        sonic.select_model(model_id, region)


def test_agent_allowlists_equal_the_catalogue(sonic, monkeypatch):
    # The agent images cannot read the catalogue, so each embeds the same list; they must not drift.
    import json as _json
    from test_voice_agent_model import load

    catalogue_path = os.path.join(os.path.dirname(SERVER_DIR), "shared", "models", "catalogue.json")
    with open(catalogue_path, encoding="utf-8") as handle:
        models = _json.load(handle)["models"]
    speech = [m for m in models.values() if m["modality"] == "speech" and m["enabled"]]
    assert speech
    for entry in speech:
        assert entry["default_model_id"] in entry["allowed_model_ids"]
    # Enabling a speech model in the catalogue means adding its IDs to both agents' allowlists.
    expected = tuple(model_id for entry in speech for model_id in entry["allowed_model_ids"])
    assert sonic.ALLOWED_MODEL_IDS == expected
    assert load(monkeypatch, "nova_sonic.py", "voice_agent_nova_sonic_allowlist").ALLOWED_MODEL_IDS == expected


def test_child_reads_the_model_the_server_resolved_from_its_env(sonic, monkeypatch):
    assert sonic.NovaSonic().model_id == SONIC_ID
    monkeypatch.setenv("VOICE_MODEL_ID", SONIC_ID)
    monkeypatch.setenv("VOICE_MODEL_REGION", "us-east-1")
    client = sonic.NovaSonic(voice_id="amy", session_id="s1")
    assert (client.model_id, client.region) == (SONIC_ID, "us-east-1")
    # No us. inference profile exists for Sonic, and Nova 2.5 Sonic is not enabled yet.
    for unsupported in ("us.amazon.nova-2-sonic-v1:0", "amazon.nova-2-5-sonic"):
        monkeypatch.setenv("VOICE_MODEL_ID", unsupported)
        with pytest.raises(ValueError):
            sonic.NovaSonic()


def test_an_unsupported_model_is_reported_to_the_server_and_exits(sonic, monkeypatch, capsys):
    monkeypatch.setenv("VOICE_MODEL_ID", "amazon.nova-2-5-sonic")
    with pytest.raises(SystemExit) as exit_info:
        asyncio.run(sonic.main())
    assert exit_info.value.code == 1
    reported = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    assert reported[-1]["error"] == "invalid_model"


class Reader:
    def __init__(self, *messages):
        self.lines = [json.dumps(m).encode() + b"\n" for m in messages]

    async def readline(self):
        return self.lines.pop(0) if self.lines else b""


def test_stdin_applies_set_token_and_forwards_typed_text(sonic, monkeypatch):
    monkeypatch.setenv("COGNITO_TOKEN", "old")
    client = MagicMock()
    client.send_text_input = AsyncMock()

    async def run():
        await sonic.handle_stdin(client, Reader(
            {"type": "set_token", "token": "new"}, {"type": "set_token", "token": " "},
            {"type": "text", "text": "How are you?"}, {"type": "text", "text": ""},
        ))
        await asyncio.sleep(0)

    asyncio.run(run())
    assert os.environ["COGNITO_TOKEN"] == "new"
    client.send_text_input.assert_awaited_once_with("How are you?")
    client._spawn_user_save.assert_called_once_with("How are you?")


def _records(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]


def _child_with_turn(sonic):
    client = sonic.NovaSonic(session_id="s1")
    client._clean_transcript = lambda text: text
    client._save_message_to_db = MagicMock(side_effect=["ai-1", "ai-2"])
    client._call_matching_endpoint = MagicMock()
    sonic.langchain_chat_history.add_message = MagicMock()
    return client


def test_assistant_turn_end_reports_the_turn_then_the_saved_reply(sonic, capsys):
    client = _child_with_turn(sonic)

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "Hello there"}}})
        await client._handle_event({"event": {"contentEnd": {"stopReason": "PARTIAL_TURN"}}})
        await client._handle_event({"event": {"contentEnd": {"stopReason": "END_TURN"}}})
        await client._handle_event({"event": {"completionEnd": {}}})

    asyncio.run(run())
    kinds = [r["type"] for r in _records(capsys)]
    assert kinds == ["text", "assistant-turn-end", "ai-saved"]


def test_end_session_flushes_the_final_reply_and_the_spoken_turn(sonic, capsys):
    client = _child_with_turn(sonic)
    client.send_event = AsyncMock()
    client.stream = MagicMock()
    client.stream.input_stream.close = AsyncMock()

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "USER"}}})
        await client._handle_event({"event": {"textOutput": {"content": "my chest hurts"}}})
        client._user_audio_active = False
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "Where exactly?"}}})
        await client.end_session()

    asyncio.run(run())
    records = _records(capsys)
    saved = {r["type"]: r for r in records if r["type"] in ("user-saved", "ai-saved")}
    assert saved["user-saved"]["turn"] == 1 and saved["user-saved"]["text"] == "my chest hurts"
    assert saved["ai-saved"]["message_id"] in ("ai-1", "ai-2")
    assert [r["type"] for r in records].count("assistant-turn-end") == 1
    assert not client._save_tasks


def test_typed_text_is_sent_as_a_user_text_turn(sonic):
    client = sonic.NovaSonic()
    client.send_event = AsyncMock()
    asyncio.run(client.send_text_input("Hello"))
    events = [call.args[0]["event"] for call in client.send_event.await_args_list]
    start, text, end = (list(e.values())[0] for e in events)
    assert start["type"] == "TEXT" and start["role"] == "USER"
    assert text["content"] == "Hello"
    assert start["contentName"] == text["contentName"] == end["contentName"]
