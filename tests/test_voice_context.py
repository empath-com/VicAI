"""Trusted voice context: server-only runtime configuration for the socket server."""

import importlib
import json
from unittest.mock import Mock

import pytest

from helpers.voice_context import VoiceContextError, build_voice_context, caller_is_trusted
from test_empathy_endpoint import Database

SECRET = "shared-secret"
SONIC_ID = "amazon.nova-2-sonic-v1:0"


@pytest.fixture
def ctx(monkeypatch):
    monkeypatch.setenv("MODEL_PARAMETERS", json.dumps({"nova-2-sonic": "/sonic"}))
    db = Database()
    db.sql.executescript("""
        ALTER TABLE personas ADD COLUMN persona_name;
        ALTER TABLE personas ADD COLUMN persona_prompt;
        ALTER TABLE personas ADD COLUMN voice_persona_prompt;
        ALTER TABLE personas ADD COLUMN llm_completion;
        ALTER TABLE personas ADD COLUMN voice_id;
        ALTER TABLE personas ADD COLUMN voice_enabled;
        ALTER TABLE simulation_groups ADD COLUMN system_prompt;
        ALTER TABLE simulation_groups ADD COLUMN admin_voice_enabled;
        ALTER TABLE simulation_groups ADD COLUMN instructor_voice_enabled;
        UPDATE personas SET persona_name='Pat', persona_prompt='text prompt', voice_persona_prompt='voice prompt',
                            llm_completion=1, voice_id=' Amy ';
        UPDATE simulation_groups SET system_prompt='group prompt';
    """)
    get_parameter = Mock(return_value=SONIC_ID)

    def build(**overrides):
        with db.cursor() as cur:
            return build_voice_context(
                cur, session_id="chat", group_id="group", persona_id="persona",
                get_parameter=get_parameter, region="ca-central-1", **overrides,
            )

    yield db, build, get_parameter
    db.sql.close()


def test_context_uses_server_prompts_voice_and_resolved_model(ctx):
    _, build, get_parameter = ctx
    context = build()
    assert context["patient_name"] == "Pat"
    assert context["patient_prompt"] == "voice prompt"
    assert context["system_prompt"] == "group prompt"
    assert context["llm_completion"] is True
    assert context["voice_id"] == "amy"
    assert context["module"] == "voice_llm"
    assert context["model"]["key"] == "nova-2-sonic"
    assert context["model"]["enabled"] is True
    assert context["model"]["id"] == SONIC_ID
    assert context["model"]["region"] == "us-east-1"  # Sonic is not served from the Lambda region
    get_parameter.assert_called_once_with("/sonic")


def test_text_prompt_is_the_fallback_when_there_is_no_voice_prompt(ctx):
    db, build, _ = ctx
    db.sql.execute("UPDATE personas SET voice_persona_prompt=NULL")
    assert build()["patient_prompt"] == "text prompt"


def test_voice_not_in_the_models_catalogue_is_a_visible_error(ctx):
    db, build, _ = ctx
    db.sql.execute("UPDATE personas SET voice_id='nobody'")
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 422


def test_pinned_voice_choice_wins_over_later_persona_edits(ctx):
    db, build, _ = ctx
    from shared.models.resolver import chat_configuration

    with db.cursor() as cur:
        config = chat_configuration(cur, "chat")
    config["voice"] = {"module": "voice_tts", "model": None}
    db.sql.execute("UPDATE chats SET config_snapshot=json_set(config_snapshot,'$.resolved',json(?)) WHERE chat_id='chat'",
                   (json.dumps(config),))
    db.sql.execute("UPDATE personas SET voice_model_key='nova-2-sonic', voice_module_key='voice_llm'")
    context = build()
    assert context["module"] == "voice_tts"
    assert context["model"] is None
    assert context["polly"] == {"voice_id": "Amy", "engine": "generative", "language_code": "en-GB", "region": "ca-central-1"}


def _pin_tts(db):
    from shared.models.resolver import chat_configuration

    with db.cursor() as cur:
        config = chat_configuration(cur, "chat")
    config["voice"] = {"module": "voice_tts", "model": None}
    db.sql.execute("UPDATE chats SET config_snapshot=json_set(config_snapshot,'$.resolved',json(?)) WHERE chat_id='chat'",
                   (json.dumps(config),))


_CATALOGUE_VOICES = [
    ("tiffany", "Tiffany", "en-US"), ("matthew", "Matthew", "en-US"), ("amy", "Amy", "en-GB"),
    ("olivia", "Olivia", "en-AU"), ("kiara", "Kiara", "en-IN"), ("arjun", "Arjun", "en-IN"),
    ("lupe", "Lupe", "es-US"), ("carlos", "Carlos", "es-US"),
]


@pytest.mark.parametrize("region", ["ca-central-1", "us-east-1"])
@pytest.mark.parametrize("voice,polly_id,language", _CATALOGUE_VOICES)
def test_tts_maps_each_catalogue_voice_to_the_same_named_polly_voice(ctx, voice, polly_id, language, region):
    db, build, _ = ctx
    _pin_tts(db)
    db.sql.execute("UPDATE personas SET voice_id=?", (voice,))
    polly = build(voice_region=region)["polly"]
    assert polly == {"voice_id": polly_id, "engine": "generative", "language_code": language, "region": region}


def test_tts_region_defaults_to_the_lambda_region(ctx):
    db, build, _ = ctx
    _pin_tts(db)
    assert build()["polly"]["region"] == "ca-central-1"


@pytest.mark.parametrize("voice", ["nobody", "", "patrick"])  # patrick is long-form only, which is not used
def test_tts_refuses_voices_that_are_not_catalogue_voices(ctx, voice):
    db, build, _ = ctx
    _pin_tts(db)
    db.sql.execute("UPDATE personas SET voice_id=?", (voice,))
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 422


def test_tts_refuses_a_region_without_a_voice_table(ctx):
    db, build, _ = ctx
    _pin_tts(db)
    with pytest.raises(VoiceContextError) as err:
        build(voice_region="eu-west-1")
    assert err.value.status == 422
    assert "not configured for eu-west-1" in str(err.value)


@pytest.mark.parametrize("sql,message", [
    ("UPDATE personas SET voice_enabled=0", "Voice is turned off for this patient."),
    ("UPDATE simulation_groups SET admin_voice_enabled=0", "Voice is turned off for this group."),
    ("UPDATE simulation_groups SET instructor_voice_enabled=0", "Voice is turned off for this group."),
])
def test_voice_toggles_off_are_a_specific_403(ctx, sql, message):
    db, build, _ = ctx
    db.sql.execute(sql)
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 403
    assert str(err.value) == message


def test_null_toggles_mean_allowed(ctx):
    _, build, _ = ctx
    assert build()["voice_id"] == "amy"


@pytest.mark.parametrize("deployed", ["amazon.nova-2-sonic-v1:0"])
def test_deployed_id_matching_the_catalogue_is_accepted(ctx, deployed):
    _, build, get_parameter = ctx
    get_parameter.return_value = deployed
    assert build()["model"]["id"] == deployed


def test_deployed_id_that_differs_from_the_catalogue_is_a_422(ctx):
    _, build, get_parameter = ctx
    get_parameter.return_value = "amazon.nova-2-5-sonic"
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 422
    assert "does not match" in str(err.value)


@pytest.mark.parametrize("deployed", [
    "us.amazon.nova-2-sonic-v1:0",  # no inference profile exists for Sonic
    "xx.amazon.nova-2-sonic-v1:0",  # a prefix that is not an inference profile for this model
    "eu.amazon.nova-2-sonic-v1:0",
    "amazon.nova-2-sonic-v2:0",  # wrong version
    "us.amazon.nova-2-sonic-v2:0",
    "AMAZON.NOVA-2-SONIC-V1:0",
])
def test_unsupported_prefix_or_version_is_a_422(ctx, deployed):
    _, build, get_parameter = ctx
    get_parameter.return_value = deployed
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 422


def test_unknown_pinned_model_key_is_a_422(ctx):
    db, build, _ = ctx
    from shared.models.resolver import chat_configuration

    with db.cursor() as cur:
        config = chat_configuration(cur, "chat")
    config["voice"] = {"module": "voice_llm", "model": "no-such-model"}
    db.sql.execute("UPDATE chats SET config_snapshot=json_set(config_snapshot,'$.resolved',json(?)) WHERE chat_id='chat'",
                   (json.dumps(config),))
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 422


def test_chat_pinned_before_the_output_filter_gets_the_start_a_new_chat_422(ctx):
    db, build, _ = ctx
    from shared.models.resolver import chat_configuration

    with db.cursor() as cur:
        config = chat_configuration(cur, "chat")
    del config["output_guardrail"]
    db.sql.execute("UPDATE chats SET config_snapshot=json_set(config_snapshot,'$.resolved',json(?)) WHERE chat_id='chat'",
                   (json.dumps(config),))
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status == 422
    assert str(err.value) == "This chat was started before a settings change. Start a new chat."


def test_unknown_patient_fails_closed(ctx):
    db, build, _ = ctx
    db.sql.execute("DELETE FROM personas")
    with pytest.raises(VoiceContextError) as err:
        build()
    assert err.value.status in (404, 422)


@pytest.mark.parametrize("headers,expected,trusted", [
    ({"x-callback-token": SECRET}, SECRET, True),
    ({"X-Callback-Token": SECRET}, SECRET, True),
    ({"x-callback-token": "wrong"}, SECRET, False),
    ({}, SECRET, False),
    (None, SECRET, False),
    ({"x-callback-token": ""}, "", False),
    ({"x-callback-token": "anything"}, None, False),
])
def test_caller_trust_fails_closed(headers, expected, trusted):
    assert caller_is_trusted(headers, expected) is trusted


def test_every_socket_server_voice_module_has_exactly_one_context_resolver():
    # Adding or deleting a module touches its socket-server folder and its entry here; they must match.
    import re
    from pathlib import Path

    from helpers.voice_context import MODULE_RESOLVERS

    modules = Path(__file__).resolve().parents[1] / "cdk" / "socket-server" / "voice" / "modules"
    keys = {
        re.search(r'^const key = "([^"]+)";', (folder / "index.js").read_text(encoding="utf-8"), re.M).group(1)
        for folder in modules.iterdir()
        if (folder / "index.js").is_file()
    }
    assert keys and keys == set(MODULE_RESOLVERS)


@pytest.fixture
def handler(monkeypatch):
    for key in ("SM_DB_CREDENTIALS", "RDS_PROXY_ENDPOINT", "BEDROCK_LLM_PARAM", "EMBEDDING_MODEL_PARAM",
                "TABLE_NAME_PARAM"):
        monkeypatch.setenv(key, key)
    monkeypatch.setenv("REGION", "ca-central-1")
    monkeypatch.setenv("MODEL_PARAMETERS", json.dumps({"nova-2-sonic": "/sonic"}))
    main = importlib.import_module("main")
    db = Database()
    db.sql.executescript("""
        ALTER TABLE personas ADD COLUMN persona_name;
        ALTER TABLE personas ADD COLUMN persona_prompt;
        ALTER TABLE personas ADD COLUMN voice_persona_prompt;
        ALTER TABLE personas ADD COLUMN llm_completion;
        ALTER TABLE personas ADD COLUMN voice_id;
        ALTER TABLE personas ADD COLUMN voice_enabled;
        ALTER TABLE simulation_groups ADD COLUMN system_prompt;
        ALTER TABLE simulation_groups ADD COLUMN admin_voice_enabled;
        ALTER TABLE simulation_groups ADD COLUMN instructor_voice_enabled;
        UPDATE personas SET persona_name='Pat', persona_prompt='p', llm_completion=0, voice_id='amy';
    """)
    authorize = Mock(return_value=(None, "chat"))
    monkeypatch.setattr(main, "stream_callback_token", lambda: SECRET)
    monkeypatch.setattr(main, "authorize_generation", authorize)
    monkeypatch.setattr(main, "connect_to_db", lambda: db)
    monkeypatch.setattr(main, "get_parameter", Mock(return_value=SONIC_ID))
    monkeypatch.setattr(main, "REGION", "ca-central-1")
    monkeypatch.setattr(main, "initialize_constants", Mock(side_effect=AssertionError("Entered chat dispatch")))

    def call(headers=None, *, mode="voice_context", **extra):
        event = {
            "requestContext": {"authorizer": {"email": "learner@example.test"}},
            "headers": headers or {},
            "queryStringParameters": {
                "simulation_group_id": "group", "session_id": "chat", "patient_id": "persona", "mode": mode,
            },
            "body": json.dumps(extra),
        }
        return main.handler(event, None)

    yield call, authorize, db
    db.sql.close()


def test_route_requires_the_shared_secret_before_any_work(handler):
    call, authorize, _ = handler
    for headers in (None, {"x-callback-token": "wrong"}):
        assert call(headers)["statusCode"] == 403
    authorize.assert_not_called()


def test_route_still_enforces_session_authorization(handler):
    call, authorize, db = handler
    authorize.return_value = (403, None)
    result = call({"x-callback-token": SECRET})
    assert result["statusCode"] == 403
    assert not any("FROM personas" in q for q in db.queries)


def test_trusted_caller_gets_context_and_ignores_client_model_fields(handler):
    call, authorize, _ = handler
    result = call({"x-callback-token": SECRET}, model_id="evil", voice_id="evil", patient_prompt="evil")
    assert result["statusCode"] == 200
    body = json.loads(result["body"])
    assert body["model"]["id"] == SONIC_ID
    assert body["voice_id"] == "amy"
    assert body["patient_prompt"] == "p"
    assert authorize.call_args.args[2] == "voice_context"


def test_handler_logs_never_contain_secrets_or_tokens(handler, caplog):
    call, _, _ = handler
    jwt = "eyJhbGciOiJSUzI1NiJ9.payload.signature"
    caplog.set_level("DEBUG")
    call({"x-callback-token": SECRET, "Authorization": jwt}, model_id="evil")
    event_headers = {"x-callback-token": SECRET, "Authorization": jwt}
    import main

    main.handler({
        "headers": event_headers, "multiValueHeaders": {k: [v] for k, v in event_headers.items()},
        "queryStringParameters": {"simulation_group_id": "group", "session_id": "chat", "patient_id": "persona",
                                  "mode": "voice_context"},
        "requestContext": {"authorizer": {"email": "learner@example.test"}}, "body": "{}",
    }, None)
    logged = caplog.text
    for secret in (SECRET, jwt, "eyJhbGci", "learner@example.test"):
        assert secret not in logged


def test_ordinary_chat_logs_no_body_or_student_content(handler, monkeypatch, caplog):
    import main
    import helpers.conversation
    import helpers.matching
    import helpers.vectorstore

    call, _, _ = handler
    marker = "DISTINCTIVE-BODY-MARKER-7731"
    seen = {}

    def get_response(**kwargs):
        seen["query"] = kwargs["query"]
        return {"llm_output": "hello", "llm_verdict": "ok"}

    monkeypatch.setattr(main, "initialize_constants", lambda: None)
    for name, value in (("embeddings", None), ("TABLE_NAME", "t"), ("DB_SECRET_NAME", "s"), ("RDS_PROXY_ENDPOINT", "h")):
        monkeypatch.setattr(main, name, value, raising=False)
    monkeypatch.setattr(main, "get_system_prompt", lambda group: "SYSTEM-PROMPT-MARKER")
    monkeypatch.setattr(main, "get_persona_details", lambda persona: ("Pat", 30, "PERSONA-PROMPT-MARKER", True))
    monkeypatch.setattr(main, "_selected_config", lambda session_id, playground_context=None: {
        "models": {"base": "nova-2-lite"}, "output_guardrail": False})
    monkeypatch.setattr(main, "_text_deployment", lambda key: None)
    monkeypatch.setattr(main, "get_text_model", lambda model: Mock())
    monkeypatch.setattr(main, "_matching_model", lambda: Mock())
    monkeypatch.setattr(main, "get_secret", lambda name: {"dbname": "d", "username": "u", "password": "p", "port": 1})
    monkeypatch.setattr(helpers.matching, "fetch_org_thresholds", lambda group: {"key_question_threshold": 0.5})
    monkeypatch.setattr(helpers.vectorstore, "get_vectorstore_retriever", lambda **kwargs: Mock())
    monkeypatch.setattr(helpers.conversation, "get_response", get_response)
    caplog.set_level("DEBUG")

    result = call({"Authorization": "eyJhbGciOiJSUzI1NiJ9.payload.signature"}, mode="chat", message_content=marker)

    assert result["statusCode"] == 200
    assert marker in seen["query"]  # the marker really reached the generation path
    for content in (marker, "SYSTEM-PROMPT-MARKER", "PERSONA-PROMPT-MARKER", "message_content"):
        assert content not in caplog.text


@pytest.mark.parametrize("mode,logged", [("chat", "chat"), ("voice_context", "voice_context"), ("<script>x</script>", "other")])
def test_request_log_mode_is_a_known_label_or_other(mode, logged):
    import main

    fields = main._request_log_fields({"queryStringParameters": {"mode": mode}})
    assert fields["mode"] == logged


def test_disabled_pinned_model_is_a_student_visible_422(handler, monkeypatch):
    call, _, _ = handler
    from shared.models import catalogue

    models = catalogue._CATALOGUE["models"]
    monkeypatch.setitem(models, "nova-2-sonic", {**models["nova-2-sonic"], "enabled": False})
    result = call({"x-callback-token": SECRET})
    assert result["statusCode"] == 422
    assert json.loads(result["body"])["error"]


GROUP, PERSONA, CHAT = ("00000000-0000-4000-8000-00000000000%d" % n for n in (1, 2, 3))
OTHER = "00000000-0000-4000-8000-0000000000ff"


@pytest.mark.parametrize("row,query_group,query_persona,status", [
    (("other@example.test", GROUP, PERSONA), GROUP, PERSONA, 403),  # someone else's chat
    (("learner@example.test", GROUP, PERSONA), OTHER, PERSONA, 403),  # persona/group from another group
    (("learner@example.test", GROUP, PERSONA), GROUP, OTHER, 403),  # session of another persona
    (None, GROUP, PERSONA, 404),
])
def test_real_authorization_denies_before_any_context_work(handler, monkeypatch, row, query_group, query_persona, status):
    import main
    from uuid import UUID

    call, _, _ = handler
    from helpers.authz import authorize_generation

    monkeypatch.setattr(main, "authorize_generation", authorize_generation)
    queries = []

    class Cursor:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def execute(self, sql, params=None):
            queries.append(sql)
            assert "FROM chats c" in sql, "no other query may run before authorization passes"

        def fetchone(self):
            return None if row is None else (row[0], UUID(row[1]), UUID(row[2]))

    class Connection:
        def cursor(self):
            return Cursor()

    monkeypatch.setattr(main, "connect_to_db", lambda: Connection())
    get_parameter = Mock()
    monkeypatch.setattr(main, "get_parameter", get_parameter)
    event = {
        "requestContext": {"authorizer": {"email": "learner@example.test"}},
        "headers": {"x-callback-token": SECRET},
        "queryStringParameters": {"simulation_group_id": query_group, "session_id": CHAT,
                                  "patient_id": query_persona, "mode": "voice_context"},
        "body": "{}",
    }
    assert main.handler(event, None)["statusCode"] == status
    assert len(queries) == 1
    get_parameter.assert_not_called()


@pytest.mark.parametrize("callback,voice,expected", [
    ("http://socket", True, True),
    ("http://socket", False, False),  # typed turns never get the voice-only event
])
def test_socket_stream_reports_the_saved_student_message_id(monkeypatch, callback, voice, expected):
    from helpers import conversation, streaming

    published = []
    monkeypatch.setattr(streaming, "_stream_callback_url", callback)
    monkeypatch.setattr(streaming, "_stream_voice_turn", voice)
    monkeypatch.setattr(conversation, "save_message_to_db", Mock(return_value="m1"))
    monkeypatch.setattr(conversation, "publish_to_appsync", lambda sid, data: published.append(data))
    chain = Mock()
    chain.stream.return_value = iter(["Hello."])
    conversation.generate_streaming_response(chain, "hi", "chat", "Pat", "30", "prompt", student_user_id="u", output_guardrail=False)
    user_events = [event for event in published if event["type"] == "user_message"]
    assert user_events == ([{"type": "user_message", "message_id": "m1"}] if expected else [])
    ai_events = [event for event in published if event["type"] == "ai_message"]
    assert ai_events == ([{"type": "ai_message", "message_id": "m1"}] if expected else [])
