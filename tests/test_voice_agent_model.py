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
]
# Only the explicitly enabled Sonic ID is allowed: not the original Sonic, the disabled 2.5 entry, a us. profile
# (none exists for Sonic), or lookalikes.
REJECTED = [
    ("us.amazon.nova-2-sonic-v1:0", None),
    ("amazon.nova-2-5-sonic", None),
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
    client = sonic.NovaSonic(output_guardrail=False, websocket=Mock(), model_id=SONIC_ID, model_region="us-east-1",
                             cognito_token="old")
    assert client.model_id == SONIC_ID
    assert client.region == "us-east-1"
    assert sonic.NovaSonic(output_guardrail=False, websocket=Mock()).model_id == SONIC_ID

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


def _pass_all(client, monkeypatch):
    monkeypatch.setenv("BEDROCK_GUARDRAIL_ID", "gr")
    monkeypatch.setenv("BEDROCK_GUARDRAIL_VERSION", "3")
    client._bedrock_client = MagicMock()
    client._bedrock_client.apply_guardrail.return_value = {"action": "NONE"}


def test_agent_reports_turn_end_then_saves_and_flushes_everything_on_end_session(sonic, monkeypatch):
    client = sonic.NovaSonic(output_guardrail=False, websocket=Mock(), session_id="s1")
    _pass_all(client, monkeypatch)
    sent = []
    client.ws.send_json = AsyncMock(side_effect=sent.append)
    client._clean_transcript = lambda text: text
    client._save_message_to_db = Mock(side_effect=lambda *a, **k: "ai-1" if "Hello" in str(a) + str(k) else ("m-user" if "chest" in str(a) + str(k) else "ai-2"))
    client._call_matching_endpoint = Mock()
    client.send_event = AsyncMock()
    client.stream = MagicMock()
    client.stream.input_stream.close = AsyncMock()

    async def run():
        for event in (
            {"contentStart": {"role": "ASSISTANT"}},
            {"textOutput": {"content": "Hello"}},
            {"contentEnd": {"stopReason": "END_TURN"}},
            {"contentStart": {"role": "USER"}},
            {"textOutput": {"content": "my chest hurts"}},
            {"contentStart": {"role": "ASSISTANT"}},
            {"textOutput": {"content": "Where?"}},
        ):
            await client._handle_event({"event": event})
        await client.end_session()

    asyncio.run(run())
    kinds = [m["type"] for m in sent]
    assert kinds.count("assistant-turn-end") == 2 and "turn-start" not in kinds
    assert kinds.index("assistant-turn-end") < kinds.index("ai-saved") < kinds.index("user-turn-start")
    assert [m["message_id"] for m in sent if m["type"] == "ai-saved"] == ["ai-1", "ai-2"]
    assert [(m["turn"], m["text"]) for m in sent if m["type"] == "user-saved"] == [(1, "my chest hurts")]
    assert not client._save_tasks


def test_consecutive_user_blocks_are_one_student_turn(sonic, monkeypatch):
    client = sonic.NovaSonic(output_guardrail=False, websocket=Mock(), session_id="s1")
    _pass_all(client, monkeypatch)
    sent = []
    client.ws.send_json = AsyncMock(side_effect=sent.append)
    client._clean_transcript = lambda text: text
    client._save_message_to_db = Mock(return_value="m1")
    client._call_matching_endpoint = Mock()
    client.send_event = AsyncMock()

    async def run():
        for event in (
            {"contentStart": {"role": "USER"}},
            {"textOutput": {"content": "my chest"}},
            {"contentStart": {"role": "USER"}},
            {"textOutput": {"content": "hurts"}},
            {"contentStart": {"role": "ASSISTANT"}},
            {"contentStart": {"role": "USER"}},
        ):
            await client._handle_event({"event": event})
        await client._drain_screens()

    asyncio.run(run())
    starts = [m for m in sent if m["type"] == "user-turn-start"]
    assert len(starts) == 2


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

    run({"model_id": SONIC_ID, "model_region": "us-east-1", "output_guardrail": True})
    assert created[0]["model_id"] == SONIC_ID and created[0]["model_region"] == "us-east-1"

    created.clear()
    ws = run({"model_id": "anthropic.claude-3-haiku-20240307-v1:0"})
    assert created == []
    assert ws.send_json.await_args.args[0]["error"] == "invalid_model"


def _agent_with_guardrail(sonic, monkeypatch, output_guardrail, actions):
    monkeypatch.setenv("BEDROCK_GUARDRAIL_ID", "gr")
    monkeypatch.setenv("BEDROCK_GUARDRAIL_VERSION", "3")
    monkeypatch.setenv("AWS_REGION", "ca-central-1")
    client = sonic.NovaSonic(websocket=Mock(), session_id="s1", output_guardrail=output_guardrail)
    sent = []
    client.ws.send_json = AsyncMock(side_effect=sent.append)
    client._clean_transcript = lambda text: text
    client._save_message_to_db = Mock(return_value="m1")
    client._call_matching_endpoint = Mock()
    guard = MagicMock()
    guard.apply_guardrail.side_effect = actions
    client._bedrock_client = guard
    return client, guard, sent


def test_output_block_replaces_the_reply_and_drops_the_rest_of_the_turn(sonic, monkeypatch):
    client, guard, sent = _agent_with_guardrail(sonic, monkeypatch, True, [{"action": "GUARDRAIL_INTERVENED", "outputs": [{"text": "Refused"}]}])

    async def run():
        for event in (
            {"contentStart": {"role": "ASSISTANT"}},
            {"textOutput": {"content": "Unsafe"}},
            {"audioOutput": {"content": "AAAA"}},
            {"textOutput": {"content": "more"}},
            {"contentEnd": {"stopReason": "END_TURN"}},
        ):
            await client._handle_event({"event": event})
        await client._drain_screens()

    asyncio.run(run())
    kinds = [m["type"] for m in sent]
    # Audio is never held for a verdict, so audio sent before it may precede the replacement; none follows it.
    assert [k for k in kinds if k != "audio"] == ["reply-replaced", "assistant-turn-end", "ai-saved"]
    assert "audio" not in kinds[kinds.index("reply-replaced"):]
    assert guard.apply_guardrail.call_args.kwargs["guardrailVersion"] == "3"
    assert client._save_message_to_db.call_args.args[2] == "Refused"


def test_output_is_not_screened_when_the_setting_is_off_but_input_always_is(sonic, monkeypatch):
    client, guard, sent = _agent_with_guardrail(sonic, monkeypatch, False, [{"action": "GUARDRAIL_INTERVENED", "outputs": [{"text": "No"}]}])

    async def run():
        for event in (
            {"contentStart": {"role": "ASSISTANT"}},
            {"textOutput": {"content": "Fine"}},
            {"contentEnd": {"stopReason": "END_TURN"}},
        ):
            await client._handle_event({"event": event})
        assert guard.apply_guardrail.call_count == 0
        for event in (
            {"contentStart": {"role": "USER"}},
            {"textOutput": {"content": "rude"}},
            {"contentStart": {"role": "ASSISTANT"}},
        ):
            await client._handle_event({"event": event})
        await client._drain_screens()

    asyncio.run(run())
    assert guard.apply_guardrail.call_count == 1
    assert [m["text"] for m in sent if m["type"] == "reply-replaced"] == ["No"]


def test_a_guardrail_that_cannot_run_is_retried_once_then_fails_closed(sonic, monkeypatch):
    client, guard, _ = _agent_with_guardrail(sonic, monkeypatch, True, [RuntimeError("down"), RuntimeError("down")])
    assert client._apply_guardrail("hello", "OUTPUT") == (False, sonic.GUARDRAIL_FALLBACK_MESSAGE)
    assert guard.apply_guardrail.call_count == 2


def _verdicts(client, blocked_words, refusal="Refused"):
    def apply(**kwargs):
        text = kwargs["content"][0]["text"]["text"]
        if any(word in text for word in blocked_words):
            return {"action": "GUARDRAIL_INTERVENED", "outputs": [{"text": refusal}]}
        return {"action": "NONE"}

    client._bedrock_client.apply_guardrail.side_effect = apply


def test_the_block_latch_lasts_the_whole_response_and_is_released_by_the_student_turn(sonic, monkeypatch):
    client, guard, sent = _agent_with_guardrail(sonic, monkeypatch, True, [])
    _verdicts(client, ["unsafe"])
    client.send_event = AsyncMock()

    async def run():
        for event in (
            {"contentStart": {"role": "ASSISTANT"}},
            {"textOutput": {"content": "unsafe"}},
            {"contentEnd": {"stopReason": "PARTIAL_TURN"}},
            {"contentStart": {"role": "ASSISTANT"}},
            {"textOutput": {"content": "second block"}},
            {"audioOutput": {"content": "AAAA"}},
            {"contentEnd": {"stopReason": "END_TURN"}},
            {"textOutput": {"content": "after the end turn"}},
        ):
            await client._handle_event({"event": event})
            await client._drain_screens()
        assert client._reply_blocked is True
        await client._handle_event({"event": {"contentStart": {"role": "USER"}}})
        assert client._reply_blocked is False

    asyncio.run(run())
    kinds = [m["type"] for m in sent]
    assert kinds.count("reply-replaced") == 1 and kinds.count("ai-saved") == 1
    assert "audio" not in kinds and not any(m.get("text") in ("second block", "after the end turn") for m in sent)


def test_the_latch_is_released_by_completion_end(sonic, monkeypatch):
    client, _, _ = _agent_with_guardrail(sonic, monkeypatch, True, [])
    _verdicts(client, ["unsafe"])

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "unsafe"}}})
        await client._drain_screens()
        assert client._reply_blocked is True
        await client._handle_event({"event": {"completionEnd": {}}})
        assert client._reply_blocked is False

    asyncio.run(run())


def test_output_is_screened_cumulatively_and_stale_verdicts_are_ignored(sonic, monkeypatch):
    client, guard, sent = _agent_with_guardrail(sonic, monkeypatch, True, [])
    _verdicts(client, ["too late"])

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "Hello"}}})
        await client._handle_event({"event": {"textOutput": {"content": "there"}}})
        await client._drain_screens()
        texts = [c.kwargs["content"][0]["text"]["text"] for c in guard.apply_guardrail.call_args_list]
        assert texts == ["Hello", "Hello there"]
        # A verdict that arrives after the response ended is dropped.
        await client._handle_event({"event": {"textOutput": {"content": "too late"}}})
        client._end_response()
        await client._drain_screens()

    asyncio.run(run())
    assert not any(m["type"] == "reply-replaced" for m in sent)
    assert not any(m.get("text") == "too late" for m in sent)


def test_a_slow_verdict_does_not_hold_up_the_event_loop(sonic, monkeypatch):
    import threading
    import time

    client, guard, sent = _agent_with_guardrail(sonic, monkeypatch, True, [])
    gate = threading.Event()
    seen = []

    def slow(**kwargs):
        gate.wait(5)
        return {"action": "NONE"}

    guard.apply_guardrail.side_effect = slow

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        started = time.monotonic()
        await client._handle_event({"event": {"textOutput": {"content": "Hello"}}})
        await client._handle_event({"event": {"audioOutput": {"content": "AAAA"}}})
        seen.append(time.monotonic() - started)
        gate.set()
        await client._drain_screens()

    asyncio.run(run())
    assert seen[0] < 1


def test_blocked_typed_input_is_not_forwarded_or_saved_and_a_passing_one_is(sonic, monkeypatch):
    client, guard, sent = _agent_with_guardrail(sonic, monkeypatch, False, [])
    _verdicts(client, ["rude"])
    client.send_event = AsyncMock()

    async def run():
        await client._handle_typed_input("rude words")
        assert client.send_event.await_count == 0
        client._save_message_to_db.reset_mock()
        await client._handle_typed_input("How are you?")
        await client._drain_screens()
        await asyncio.gather(*list(client._save_tasks), return_exceptions=True)

    asyncio.run(run())
    assert [m["text"] for m in sent if m["type"] == "reply-replaced"] == ["Refused"]
    assert client.send_event.await_count == 3
    saved = [c.args[2] for c in client._save_message_to_db.call_args_list if c.args[1] is True]
    assert saved == ["How are you?"]
    assert client._reply_blocked is False


def test_end_session_screens_the_pending_spoken_input_and_a_blocked_one_is_not_saved(sonic, monkeypatch):
    client, _, sent = _agent_with_guardrail(sonic, monkeypatch, False, [])
    _verdicts(client, ["rude"])
    client.send_event = AsyncMock()
    client.stream = MagicMock()
    client.stream.input_stream.close = AsyncMock()

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "USER"}}})
        await client._handle_event({"event": {"textOutput": {"content": "rude words"}}})
        await client.end_session()

    asyncio.run(run())
    assert [m["text"] for m in sent if m["type"] == "reply-replaced"] == ["Refused"]
    assert not any(m["type"] == "user-saved" for m in sent)
    assert not any(c.args[1] is True for c in client._save_message_to_db.call_args_list)


@pytest.mark.parametrize("guardrail_id,version", [(None, "3"), ("gr", None), ("  ", "3"), ("gr", "")])
def test_an_unconfigured_guardrail_fails_closed_with_a_distinct_log(sonic, monkeypatch, caplog, guardrail_id, version):
    client, guard, _ = _agent_with_guardrail(sonic, monkeypatch, True, [])
    for key, value in (("BEDROCK_GUARDRAIL_ID", guardrail_id), ("BEDROCK_GUARDRAIL_VERSION", version)):
        if value is None:
            monkeypatch.delenv(key)
        else:
            monkeypatch.setenv(key, value)
    assert client._apply_guardrail("hello", "INPUT") == (False, sonic.GUARDRAIL_FALLBACK_MESSAGE)
    assert "NOT CONFIGURED" in caplog.text
    guard.apply_guardrail.assert_not_called()


def test_the_guardrail_client_uses_the_deployment_region_and_a_bounded_config(sonic, monkeypatch):
    monkeypatch.setenv("AWS_REGION", "ca-central-1")
    client = sonic.NovaSonic(websocket=Mock(), output_guardrail=False, model_region="us-east-1")
    created = MagicMock()
    monkeypatch.setattr(sonic.boto3, "client", created)
    client._get_bedrock_client()
    assert created.call_args.kwargs["region_name"] == "ca-central-1"
    assert created.call_args.kwargs["config"] is sonic.GUARDRAIL_CLIENT_CONFIG