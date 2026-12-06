import json
from pathlib import Path
from unittest.mock import Mock

import langchain_aws
import pytest

from shared.models import catalogue, get_speech_model, get_text_model
from shared.models.catalogue import ModelSelectionError
from shared.models.implementations import meta_llama
from shared.models.resolver import chat_configuration, deployment, ensure_distinct, pin_snapshot, resolve_selection

SONNET = "claude-sonnet-4-6"
HAIKU = "claude-haiku-5-5"
NOVA = "nova-lite"
SONIC = "nova-2-sonic"
LLAMA = "llama3-70b"


@pytest.fixture
def catalogue_file():
    return json.loads(Path(catalogue.__file__).with_name("catalogue.json").read_text(encoding="utf-8"))


def test_catalogue_file_and_filtered_listing(catalogue_file):
    catalogue._validate_catalogue(catalogue_file)
    assert {m["key"] for m in catalogue.list_for("base")} == {SONNET}
    assert {m["key"] for m in catalogue.list_for("base", include_disabled=True)} == {SONNET, LLAMA, "nova-2-lite"}
    entry = catalogue.get_entry(SONNET)
    entry["purposes"].clear()
    assert catalogue.require(SONNET, "base")["purposes"]


@pytest.mark.parametrize(("mutate", "error"), [
    (lambda data: data["purposes"].append("unknown"), "invalid purposes"),
    (lambda data: data["models"][SONNET]["purposes"].append("unknown"), "invalid purposes"),
    (lambda data: data["defaults"].update(base=LLAMA), "invalid default for base"),
    (lambda data: data["defaults"].update(base=HAIKU), "invalid default for base"),
    (lambda data: data["defaults"].update(base="absent"), "invalid default for base"),
    (lambda data: data["defaults"].update(empathy_sample=HAIKU), "must differ"),
    (lambda data: data["models"].update({"Bad_Key": data["models"][SONNET]}), "bad key format"),
    (lambda data: data["models"][SONIC].update(purposes=["base"]), "incompatible modality"),
    (lambda data: data["models"][LLAMA].pop("disabled_reason"), "missing disabled reason"),
])
def test_invalid_catalogue(catalogue_file, mutate, error):
    mutate(catalogue_file)
    with pytest.raises(ValueError, match=error):
        catalogue._validate_catalogue(catalogue_file)


FIELDS = ("base_model_key", "default_base_model_key", "debrief_model_key", "default_debrief_model_key",
          "empathy_model_key", "default_empathy_model_key", "empathy_sample_model_key",
          "default_empathy_sample_model_key", "voice_module_key", "voice_model_key",
          "persona_output_guardrail", "group_output_guardrail", "default_output_guardrail")


def row(**overrides):
    return {**dict.fromkeys(FIELDS), **overrides}


@pytest.fixture
def cursor():
    return Mock(spec=["execute", "fetchone"])


@pytest.mark.parametrize(("purpose", "field", "original"), [
    ("base", "base_model_key", SONNET),
    ("debrief", "debrief_model_key", SONNET),
    ("empathy_judge", "empathy_model_key", HAIKU),
    ("empathy_sample", "empathy_sample_model_key", SONNET),
])
def test_precedence_for_each_selectable_text_purpose(cursor, monkeypatch, purpose, field, original):
    models = catalogue._CATALOGUE["models"]
    for key in ("test-override", "test-org"):
        monkeypatch.setitem(models, key, {**models[original], "purposes": [purpose]})
    for override, group_default, expected in (
        ("test-override", "test-org", "test-override"),
        (None, "test-org", "test-org"),
        (None, None, original),
    ):
        cursor.reset_mock()
        cursor.fetchone.return_value = row(**{field: override, f"default_{field}": group_default})
        models_resolved = resolve_selection(cursor, persona_id="person", group_id="group")["models"]
        assert models_resolved[purpose] == expected
        assert (models_resolved["matching"], models_resolved["analytics"]) == (SONNET, NOVA)
        cursor.execute.assert_called_once()
        assert cursor.execute.call_args.args[1] == ("person", "group")


@pytest.mark.parametrize(("fields", "expected"), [
    ({}, {"module": "voice_llm", "model": SONIC}),
    ({"voice_model_key": "test-voice"}, {"module": "voice_llm", "model": "test-voice"}),
    ({"voice_module_key": "voice_tts", "voice_model_key": SONIC}, {"module": "voice_tts", "model": None}),
])
def test_voice_precedence(cursor, monkeypatch, fields, expected):
    monkeypatch.setitem(catalogue._CATALOGUE["models"], "test-voice", catalogue.get_entry(SONIC))
    cursor.fetchone.return_value = tuple(row(**fields).values())
    assert resolve_selection(cursor)["voice"] == expected


@pytest.mark.parametrize(("fields", "error"), [
    ({"base_model_key": ""}, "not recognized"),
    ({"base_model_key": LLAMA}, "disabled"),
    ({"debrief_model_key": HAIKU}, "not available for this purpose"),
    ({"voice_module_key": "other"}, "voice module"),
    ({"voice_model_key": SONNET}, "not available for this purpose"),
    ({"empathy_sample_model_key": HAIKU}, "must differ"),
])
def test_invalid_override_never_falls_back(cursor, fields, error):
    cursor.fetchone.return_value = row(default_base_model_key=SONNET, **fields)
    with pytest.raises(ModelSelectionError, match=error):
        resolve_selection(cursor)


@pytest.mark.parametrize(("persona", "group", "org", "expected"), [
    (False, True, True, False),
    (None, False, True, False),
    (None, None, False, False),
    (None, None, None, True),
    (True, False, False, True),
])
def test_output_guardrail_precedence_is_persona_group_organization_catalogue(cursor, persona, group, org, expected):
    cursor.fetchone.return_value = row(
        default_base_model_key=SONNET, persona_output_guardrail=persona,
        group_output_guardrail=group, default_output_guardrail=org,
    )
    assert resolve_selection(cursor)["output_guardrail"] is expected


def test_chat_pinned_before_the_output_filter_is_refused_with_a_student_message(cursor):
    cursor.fetchone.return_value = row()
    pinned = pin_snapshot(resolve_selection(cursor))
    del pinned["output_guardrail"]
    cursor.fetchone.return_value = (True, pinned, "persona", "group")
    with pytest.raises(ModelSelectionError) as refused:
        chat_configuration(cursor, "chat")
    assert str(refused.value) == "This chat was started before a settings change. Start a new chat."


@pytest.mark.parametrize("value", [None, "true", 1])
def test_non_boolean_output_guardrail_is_invalid_when_pinned_or_read(cursor, value):
    cursor.fetchone.return_value = row()
    selection = resolve_selection(cursor)
    with pytest.raises(ModelSelectionError, match="true or false"):
        pin_snapshot({**selection, "output_guardrail": value})
    pinned = pin_snapshot(selection)
    pinned["output_guardrail"] = value
    cursor.fetchone.return_value = (True, pinned, "persona", "group")
    with pytest.raises(ModelSelectionError, match="invalid"):
        chat_configuration(cursor, "chat")


def test_chat_pin_is_preserved_and_revalidated(cursor, monkeypatch):
    cursor.fetchone.return_value = row()
    pinned = pin_snapshot(resolve_selection(cursor))
    assert pinned == {
        "catalogue_version": catalogue.CATALOGUE_VERSION,
        "models": {"base": SONNET, "debrief": SONNET, "empathy_judge": HAIKU, "empathy_sample": SONNET},
        "voice": {"module": "voice_llm", "model": SONIC},
        "output_guardrail": True,
    }
    pinned["catalogue_version"] = "previous-version"
    cursor.reset_mock()
    cursor.fetchone.return_value = (True, pinned, "persona", "group")
    assert chat_configuration(cursor, "chat") == pinned
    cursor.execute.assert_called_once()
    assert "config_snapshot -> 'resolved'" in cursor.execute.call_args.args[0]
    monkeypatch.setitem(catalogue._CATALOGUE["models"][SONNET], "enabled", False)
    with pytest.raises(ModelSelectionError, match="disabled"):
        chat_configuration(cursor, "chat")


def test_legacy_chat_reads_live_selection_but_invalid_pin_does_not(cursor):
    cursor.fetchone.side_effect = [(False, None, "persona", "group"), row(voice_module_key="voice_tts"),
                                   (True, None, "persona", "group")]
    assert chat_configuration(cursor, "chat")["voice"] == {"module": "voice_tts", "model": None}
    assert [call.args[1] for call in cursor.execute.call_args_list] == [("chat",), ("persona", "group")]
    with pytest.raises(ModelSelectionError, match="Pinned chat"):
        chat_configuration(cursor, "chat")


def test_missing_context_does_not_resolve_defaults(cursor):
    cursor.fetchone.return_value = None
    with pytest.raises(ModelSelectionError, match="context"):
        resolve_selection(cursor, persona_id="persona", group_id="group")


@pytest.mark.parametrize(("prefix", "expected_region"), [
    ("us.", "us-east-1"), ("ca.", "ca-central-1"), ("eu.", "eu-west-2"),
    ("global.", "eu-west-2"), ("", "eu-west-2"),
])
def test_model_parameters_and_regions(monkeypatch, prefix, expected_region):
    monkeypatch.setenv("MODEL_PARAMETERS", '{"bedrock_llm":"/configured/base"}')
    monkeypatch.setenv("BEDROCK_LLM_PARAM", "/legacy/base")
    monkeypatch.setenv("AWS_REGION", "eu-west-2")
    model_id = f"{prefix}anthropic.fake"
    lookup = Mock(return_value=model_id)
    assert deployment(SONNET, lookup, None) == {"key": SONNET, "id": model_id, "region": expected_region}
    lookup.assert_called_once_with("/configured/base")


@pytest.mark.parametrize(("key", "legacy_env"), [
    (SONNET, "BEDROCK_LLM_PARAM"), (HAIKU, "EMPATHY_MODEL_PARAM"), (NOVA, "CONVERSATION_ANALYTICS_MODEL_PARAM"),
])
def test_legacy_model_parameters(monkeypatch, key, legacy_env):
    monkeypatch.delenv("MODEL_PARAMETERS", raising=False)
    monkeypatch.setenv(legacy_env, "/legacy/model")
    lookup = Mock(return_value="provider.model")
    assert deployment(key, lookup, "ap-southeast-2")["region"] == "ap-southeast-2"
    lookup.assert_called_once_with("/legacy/model")


def test_missing_slot_does_not_use_legacy_env_when_map_exists(monkeypatch):
    monkeypatch.setenv("MODEL_PARAMETERS", "{}")
    monkeypatch.setenv("BEDROCK_LLM_PARAM", "/legacy/base")
    lookup = Mock()
    with pytest.raises(ModelSelectionError, match="no deployment parameter"):
        deployment(SONNET, lookup, "ca-central-1")
    lookup.assert_not_called()


def test_legacy_sonic_and_configured_sonic(monkeypatch):
    monkeypatch.delenv("MODEL_PARAMETERS", raising=False)
    lookup = Mock(return_value="amazon.other-sonic")
    config = deployment(SONIC, lookup, "ca-central-1")
    lookup.assert_not_called()
    speech = get_speech_model(config)
    assert (speech.id, speech.region, speech.protocol) == (
        "amazon.nova-2-sonic-v1:0", "ca-central-1", "InvokeModelWithBidirectionalStream",
    )
    assert "tiffany" in speech.voice_ids
    with pytest.raises(ModelSelectionError, match="not a text model"):
        get_text_model(config)
    monkeypatch.setenv("MODEL_PARAMETERS", '{"nova-2-sonic":"/models/sonic"}')
    assert deployment(SONIC, lookup, "us-west-2")["id"] == "amazon.other-sonic"
    lookup.assert_called_once_with("/models/sonic")


@pytest.mark.parametrize("prefix", ["us.", "eu.", "global.", ""])
def test_distinct_checks_foundation_not_profile(prefix):
    judge = {"key": HAIKU, "id": "ca.anthropic.judge", "region": "ca-central-1"}
    sample = {"key": SONNET, "id": "us.anthropic.sample", "region": "us-east-1"}
    ensure_distinct(judge, sample)
    with pytest.raises(ModelSelectionError, match="must differ"):
        ensure_distinct(judge, {**sample, "id": f"{prefix}anthropic.judge"})
    with pytest.raises(ModelSelectionError, match="must differ"):
        ensure_distinct(judge, {**sample, "key": HAIKU})


def test_registry_and_alternating_warm_model_builds(monkeypatch):
    class ChatBedrock:
        def __init__(self, **kwargs):
            self.options = kwargs

    monkeypatch.setattr(langchain_aws, "ChatBedrock", ChatBedrock)
    sonnet = get_text_model({"key": SONNET, "id": "us.anthropic.a", "region": "us-east-1"})
    nova = get_text_model({"key": NOVA, "id": "ca.amazon.b", "region": "ca-central-1"})
    judge = get_text_model({"key": HAIKU, "id": "ca.anthropic.c", "region": "ca-central-1"})
    assert [type(model).__name__ for model in (sonnet, nova, judge)] == ["AnthropicClaude", "AmazonNova", "AnthropicClaude"]
    builds = [model.chat_model(streaming) for model, streaming in [(sonnet, True), (nova, False), (sonnet, False)]]
    assert [(b.options["model_id"], b.options["region_name"], b.options["streaming"]) for b in builds] == [
        ("us.anthropic.a", "us-east-1", True), ("ca.amazon.b", "ca-central-1", False),
        ("us.anthropic.a", "us-east-1", False),
    ]
    assert all(b.options["temperature"] == 0 and "guardrails" not in b.options for b in builds)
    assert builds[1].options["beta_use_converse_api"]
    assert "temperature" not in judge.chat_model(False).options


def test_no_enabled_model_uses_unwired_generation(catalogue_file):
    from importlib import import_module

    for key, entry in catalogue_file["models"].items():
        module = import_module(f"shared.models.implementations.{entry['implementation']}")
        assert not entry["enabled"] or getattr(module, "GENERATION_WIRED", True), (
            f"{key} is enabled but {entry['implementation']} generation is not wired")
    assert meta_llama.GENERATION_WIRED is False


def test_payload_framing_is_provider_specific(monkeypatch):
    monkeypatch.setitem(catalogue._CATALOGUE["models"][LLAMA], "enabled", True)
    llama = get_text_model({"key": LLAMA, "id": "meta.llama", "region": "us-east-1"})
    assert isinstance(llama, meta_llama.MetaLlama)
    body = llama.invoke_body(system_prompt="Be the patient.", excerpts=["Retrieved text."],
                             history=[("assistant", "Previous answer.")], user_message="Next question?",
                             max_tokens=123)
    assert body["prompt"] == (
        "<|begin_of_text|><|start_header_id|>system<|end_header_id|>\n\nBe the patient.<|eot_id|>"
        "<|start_header_id|>documents<|end_header_id|>\n\nRetrieved text.<|eot_id|>"
        "<|start_header_id|>assistant<|end_header_id|>\n\nPrevious answer.<|eot_id|>"
        "<|start_header_id|>user<|end_header_id|>\n\nNext question?<|eot_id|>"
        "<|start_header_id|>assistant<|end_header_id|>\n\n"
    )
    assert (body["max_gen_len"], body["temperature"]) == (123, 0)
    framing = Mock(side_effect=AssertionError("Llama framing called for a non-Llama deployment"))
    monkeypatch.setattr(meta_llama, "frame_prompt", framing)
    for key in (SONNET, HAIKU, NOVA):
        model = get_text_model({"key": key, "id": "example", "region": "ca-central-1"})
        messages = [{"role": "user", "content": [{"text": "Question"}]}]
        tools = [{"toolSpec": {"name": "evaluate"}}]
        tool_choice = {"tool": {"name": "evaluate"}}
        request = model.converse_kwargs(messages=messages, system_prompt="System", excerpts=["Excerpt"],
                                        tools=tools, tool_choice=tool_choice, max_tokens=123)
        assert request["system"] == [{"text": "System\n\nExcerpt"}]
        assert request["messages"] == messages
        assert request["toolConfig"] == {"tools": tools, "toolChoice": tool_choice}
        assert request["inferenceConfig"] == ({"maxTokens": 123} if key == HAIKU else
                                              {"maxTokens": 123, "temperature": 0})
        assert "<|" not in json.dumps(request)
    framing.assert_not_called()
