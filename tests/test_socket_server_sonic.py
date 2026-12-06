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
    monkeypatch.setenv("OUTPUT_GUARDRAIL", "false")
    monkeypatch.setenv("BEDROCK_GUARDRAIL_ID", "gr")
    monkeypatch.setenv("BEDROCK_GUARDRAIL_VERSION", "3")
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
    client._handle_typed_input = MagicMock(return_value="screening")

    async def run():
        await sonic.handle_stdin(client, Reader(
            {"type": "set_token", "token": "new"}, {"type": "set_token", "token": " "},
            {"type": "text", "text": "How are you?"}, {"type": "text", "text": ""},
        ))
        await asyncio.sleep(0)

    asyncio.run(run())
    assert os.environ["COGNITO_TOKEN"] == "new"
    # Typed text goes through screening, never straight to the model.
    client._handle_typed_input.assert_called_once_with("How are you?")
    client._track.assert_called_once_with(client._typed_tasks, "screening")


def _records(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]


def _child_with_turn(sonic):
    client = sonic.NovaSonic(session_id="s1")
    client._clean_transcript = lambda text: text
    client._save_message_to_db = MagicMock(side_effect=["ai-1", "ai-2"])
    client._call_matching_endpoint = MagicMock()
    sonic.langchain_chat_history.add_message = MagicMock()
    client._bedrock_client = MagicMock()
    client._bedrock_client.apply_guardrail.return_value = {"action": "NONE"}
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


def _guarded(sonic, monkeypatch, output_guardrail, actions):
    monkeypatch.setenv("OUTPUT_GUARDRAIL", "true" if output_guardrail else "false")
    monkeypatch.setenv("BEDROCK_GUARDRAIL_ID", "gr")
    monkeypatch.setenv("BEDROCK_GUARDRAIL_VERSION", "3")
    monkeypatch.setenv("AWS_REGION", "ca-central-1")
    client = _child_with_turn(sonic)
    guard = MagicMock()
    guard.apply_guardrail.side_effect = actions
    client._bedrock_client = guard
    return client, guard


def _intervened(text):
    return {"action": "GUARDRAIL_INTERVENED", "outputs": [{"text": text}]}


def test_output_is_screened_only_when_the_setting_is_on_and_a_block_replaces_the_reply(sonic, monkeypatch, capsys):
    client, guard = _guarded(sonic, monkeypatch, True, [_intervened("Refused")])

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "Something unsafe"}}})
        await client._handle_event({"event": {"audioOutput": {"content": "AAAA"}}})
        await client._handle_event({"event": {"textOutput": {"content": "more"}}})
        await client._handle_event({"event": {"contentEnd": {"stopReason": "END_TURN"}}})
        await client._drain_screens()

    asyncio.run(run())
    kinds = [r["type"] for r in _records(capsys)]
    # Audio is never held for a verdict, so audio sent before it may precede the replacement; none follows it.
    assert [k for k in kinds if k != "audio"] == ["reply-replaced", "assistant-turn-end", "ai-saved"]
    assert "audio" not in kinds[kinds.index("reply-replaced"):]
    assert guard.apply_guardrail.call_count == 1
    assert guard.apply_guardrail.call_args.kwargs["guardrailVersion"] == "3"
    assert client._reply_blocked is True  # latched until the student's turn or completion

    off, off_guard = _guarded(sonic, monkeypatch, False, [])
    asyncio.run(off._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}}))
    asyncio.run(off._handle_event({"event": {"textOutput": {"content": "Fine"}}}))
    off_guard.apply_guardrail.assert_not_called()


def test_a_guardrail_that_cannot_run_is_retried_once_then_blocks(sonic, monkeypatch):
    client, guard = _guarded(sonic, monkeypatch, True, [RuntimeError("down"), RuntimeError("down")])
    passed, message = client._apply_guardrail("hello", "OUTPUT")
    assert passed is False and message == sonic.GUARDRAIL_FALLBACK_MESSAGE
    assert guard.apply_guardrail.call_count == 2

    retried, _ = _guarded(sonic, monkeypatch, True, [RuntimeError("blip"), {"action": "NONE"}])
    assert retried._apply_guardrail("hello", "INPUT") == (True, None)


def test_a_blocked_student_turn_shows_the_refusal_instead_of_the_patient_answer(sonic, monkeypatch, capsys):
    client, _ = _guarded(sonic, monkeypatch, False, [_intervened("Not allowed")])

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "USER"}}})
        await client._handle_event({"event": {"textOutput": {"content": "bad words"}}})
        client._user_audio_active = False
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._drain_screens()
        await client._handle_event({"event": {"textOutput": {"content": "Patient answer"}}})
        await client._handle_event({"event": {"audioOutput": {"content": "AAAA"}}})
        await client._handle_event({"event": {"contentEnd": {"stopReason": "END_TURN"}}})
        await client._drain_screens()

    asyncio.run(run())
    records = _records(capsys)
    kinds = [r["type"] for r in records]
    assert "audio" not in kinds and not any(r.get("text") == "Patient answer" for r in records)
    assert [r["text"] for r in records if r["type"] == "reply-replaced"] == ["Not allowed"]


def _verdicts(client, blocked_words, refusal="Refused"):
    def apply(**kwargs):
        text = kwargs["content"][0]["text"]["text"]
        if any(word in text for word in blocked_words):
            return {"action": "GUARDRAIL_INTERVENED", "outputs": [{"text": refusal}]}
        return {"action": "NONE"}

    client._bedrock_client.apply_guardrail.side_effect = apply


def test_the_block_latch_lasts_the_whole_response_and_is_released_by_the_student_turn(sonic, monkeypatch, capsys):
    client, _ = _guarded(sonic, monkeypatch, True, [])
    _verdicts(client, ["unsafe"])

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
    records = _records(capsys)
    kinds = [r["type"] for r in records]
    assert kinds.count("reply-replaced") == 1 and kinds.count("ai-saved") == 1
    assert "audio" not in kinds and not any(r.get("text") in ("second block", "after the end turn") for r in records)


def test_the_latch_is_released_by_completion_end(sonic, monkeypatch):
    client, _ = _guarded(sonic, monkeypatch, True, [])
    _verdicts(client, ["unsafe"])

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "unsafe"}}})
        await client._drain_screens()
        assert client._reply_blocked is True
        await client._handle_event({"event": {"completionEnd": {}}})
        assert client._reply_blocked is False

    asyncio.run(run())


def test_output_is_screened_cumulatively_and_stale_verdicts_are_ignored(sonic, monkeypatch, capsys):
    client, guard = _guarded(sonic, monkeypatch, True, [])
    _verdicts(client, ["too late"])

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "ASSISTANT"}}})
        await client._handle_event({"event": {"textOutput": {"content": "Hello"}}})
        await client._handle_event({"event": {"textOutput": {"content": "there"}}})
        await client._drain_screens()
        texts = [c.kwargs["content"][0]["text"]["text"] for c in guard.apply_guardrail.call_args_list]
        assert texts == ["Hello", "Hello there"]
        await client._handle_event({"event": {"textOutput": {"content": "too late"}}})
        client._end_response()
        await client._drain_screens()

    asyncio.run(run())
    records = _records(capsys)
    assert not any(r["type"] == "reply-replaced" for r in records)
    assert not any(r.get("text") == "too late" for r in records)


def test_a_slow_verdict_does_not_hold_up_the_event_loop(sonic, monkeypatch):
    import threading
    import time

    client, guard = _guarded(sonic, monkeypatch, True, [])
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


def test_blocked_typed_input_is_not_forwarded_or_saved_and_a_passing_one_is(sonic, monkeypatch, capsys):
    client, _ = _guarded(sonic, monkeypatch, False, [])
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
    assert [r["text"] for r in _records(capsys) if r["type"] == "reply-replaced"] == ["Refused"]
    assert client.send_event.await_count == 3
    saved = [c.args[2] for c in client._save_message_to_db.call_args_list if c.args[1] is True]
    assert saved == ["How are you?"]
    assert client._reply_blocked is False


def test_end_session_screens_the_pending_spoken_input_and_a_blocked_one_is_not_saved(sonic, monkeypatch, capsys):
    client, _ = _guarded(sonic, monkeypatch, False, [])
    _verdicts(client, ["rude"])
    client.send_event = AsyncMock()
    client.stream = MagicMock()
    client.stream.input_stream.close = AsyncMock()

    async def run():
        await client._handle_event({"event": {"contentStart": {"role": "USER"}}})
        await client._handle_event({"event": {"textOutput": {"content": "rude words"}}})
        await client.end_session()

    asyncio.run(run())
    records = _records(capsys)
    assert [r["text"] for r in records if r["type"] == "reply-replaced"] == ["Refused"]
    assert not any(r["type"] == "user-saved" for r in records)
    assert not any(c.args[1] is True for c in client._save_message_to_db.call_args_list)


@pytest.mark.parametrize("guardrail_id,version", [(None, "3"), ("gr", None), ("  ", "3"), ("gr", "")])
def test_an_unconfigured_guardrail_fails_closed_with_a_distinct_log(sonic, monkeypatch, caplog, guardrail_id, version):
    client, guard = _guarded(sonic, monkeypatch, True, [])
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
    monkeypatch.setenv("VOICE_MODEL_REGION", "us-east-1")
    client = sonic.NovaSonic(session_id="s1")
    created = MagicMock()
    monkeypatch.setattr(sonic.boto3, "client", created)
    client._get_bedrock_client()
    assert created.call_args.kwargs["region_name"] == "ca-central-1"
    assert created.call_args.kwargs["config"] is sonic.GUARDRAIL_CLIENT_CONFIG